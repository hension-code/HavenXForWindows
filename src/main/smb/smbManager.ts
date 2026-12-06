import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { createReadStream, createWriteStream, statSync } from 'fs'
import { basename, posix as posixPath } from 'path'
import SMB2 from '@marsaud/smb2'
import type { SftpEntry, TransferTask } from '@shared/types'
import type { EphemeralTunnelHandle } from '../ssh/portForward'
import type { ConnectedSshBundle, SshManager } from '../ssh/sshManager'
import type { HavenStore } from '../storage/store'

interface ManagedSmbConnection {
  profileId: string
  client: SMB2
  sshBundle?: ConnectedSshBundle
  tunnel?: EphemeralTunnelHandle
}

interface ActiveTransferControl {
  cancel: () => void
}

function toSmbRelPath(uiPath: string): string {
  const normalized = posixPath.normalize(uiPath || '/').replace(/^\/+/, '').replace(/\/+$/, '')
  return normalized.replace(/\//g, '\\')
}

function toUiPath(uiPath: string): string {
  const norm = posixPath.normalize(uiPath || '/')
  return norm.startsWith('/') ? norm : `/${norm}`
}

export class SmbManager extends EventEmitter {
  private readonly store: HavenStore
  private readonly sshManager: SshManager
  private readonly connections = new Map<string, ManagedSmbConnection>()
  private readonly activeTasks = new Map<string, TransferTask>()
  private readonly controls = new Map<string, ActiveTransferControl>()

  constructor(store: HavenStore, sshManager: SshManager) {
    super()
    this.store = store
    this.sshManager = sshManager
  }

  async ensureConnection(profileId: string): Promise<ManagedSmbConnection> {
    const existing = this.connections.get(profileId)
    if (existing) return existing

    const profile = this.store.getProfile(profileId)
    if (!profile) throw new Error('SMB profile not found')
    const shareName = (profile.smbShare ?? '').trim().replace(/^\\+|\\+$/g, '')
    if (!shareName) {
      throw new Error('SMB share name is required (e.g. "Public" or "Documents")')
    }

    const smbPort = profile.smbPort || 445
    let targetHost = profile.host
    let targetPort = smbPort
    let sshBundle: ConnectedSshBundle | undefined
    let tunnel: EphemeralTunnelHandle | undefined

    if (profile.smbSshForward) {
      const sshProfile = profile.smbSshProfileId
        ? this.store.getProfile(profile.smbSshProfileId)
        : profile
      if (!sshProfile) {
        throw new Error('Selected SSH tunnel profile for SMB does not exist')
      }
      sshBundle = await this.sshManager.connectClient(sshProfile)
      const remoteSmbHost =
        profile.smbSshProfileId && profile.host && profile.host !== sshProfile.host
          ? profile.host
          : '127.0.0.1'
      tunnel = await this.sshManager.portForwards.createEphemeralTunnel(
        sshBundle.client,
        remoteSmbHost,
        smbPort
      )
      targetHost = tunnel.localHost
      targetPort = tunnel.localPort
    }

    const client = new SMB2({
      share: `\\\\${targetHost}\\${shareName}`,
      port: targetPort,
      domain: profile.smbDomain || 'WORKGROUP',
      username: profile.username || 'guest',
      password: profile.smbPassword || '',
      autoCloseTimeout: 0
    })

    const conn: ManagedSmbConnection = { profileId, client, sshBundle, tunnel }
    this.connections.set(profileId, conn)
    this.store.touchProfileLastConnected(profile.id)
    return conn
  }

  disconnect(profileId: string): void {
    const conn = this.connections.get(profileId)
    if (!conn) return
    this.connections.delete(profileId)
    try {
      conn.client.disconnect()
    } catch {
      // ignore
    }
    conn.tunnel?.close()
    conn.sshBundle?.dispose()
  }

  async listDirectory(
    profileId: string,
    targetPath?: string
  ): Promise<{ path: string; entries: SftpEntry[] }> {
    const conn = await this.ensureConnection(profileId)
    const uiDir = toUiPath(targetPath || '/')
    const smbDir = toSmbRelPath(uiDir)

    const rawStats = await conn.client.readdir(smbDir, { stats: true })
    const entries: SftpEntry[] = rawStats
      .filter((st) => st.name !== '.' && st.name !== '..')
      .map((st) => {
        const isDir = st.isDirectory()
        return {
          name: st.name,
          path: posixPath.join(uiDir, st.name),
          isDirectory: isDir,
          isSymlink: false,
          size: Number(st.size || 0),
          modifyTime: st.mtime ? new Date(st.mtime).getTime() : Date.now(),
          permissions: isDir ? 'drwxr-xr-x' : '-rw-r--r--'
        }
      })

    const settings = this.store.getSettings()
    this.store.updateSettings({
      sftpLastPaths: { ...settings.sftpLastPaths, [profileId]: uiDir }
    })

    return { path: uiDir, entries }
  }

  async createDirectory(profileId: string, remotePath: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await conn.client.mkdir(toSmbRelPath(remotePath))
  }

  async renamePath(profileId: string, oldPath: string, newPath: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await conn.client.rename(toSmbRelPath(oldPath), toSmbRelPath(newPath))
  }

  async deletePath(profileId: string, remotePath: string, isDirectory: boolean): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    if (!isDirectory) {
      await conn.client.unlink(toSmbRelPath(remotePath))
      return
    }
    const { entries } = await this.listDirectory(profileId, remotePath)
    for (const entry of entries) {
      await this.deletePath(profileId, entry.path, entry.isDirectory)
    }
    await conn.client.rmdir(toSmbRelPath(remotePath))
  }

  async readTextFile(
    profileId: string,
    remotePath: string,
    maxBytes = 4 * 1024 * 1024
  ): Promise<string> {
    const conn = await this.ensureConnection(profileId)
    const smbPath = toSmbRelPath(remotePath)
    const size = await conn.client.getSize(smbPath)
    if (size > maxBytes) {
      throw new Error(`File exceeds text editor limit (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`)
    }
    const buf = await conn.client.readFile(smbPath)
    return buf.toString('utf-8')
  }

  async writeTextFile(profileId: string, remotePath: string, content: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await conn.client.writeFile(toSmbRelPath(remotePath), Buffer.from(content, 'utf-8'))
  }

  async readFileBuffer(
    profileId: string,
    remotePath: string,
    maxBytes = 25 * 1024 * 1024
  ): Promise<Buffer> {
    const conn = await this.ensureConnection(profileId)
    const smbPath = toSmbRelPath(remotePath)
    const size = await conn.client.getSize(smbPath)
    if (size > maxBytes) {
      throw new Error(`Image exceeds preview limit (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`)
    }
    return conn.client.readFile(smbPath)
  }

  async statFile(profileId: string, remotePath: string): Promise<{ size: number }> {
    const conn = await this.ensureConnection(profileId)
    const size = await conn.client.getSize(toSmbRelPath(remotePath))
    return { size: Number(size) }
  }

  async createRangeReadStream(
    profileId: string,
    remotePath: string,
    start: number,
    end: number
  ): Promise<NodeJS.ReadableStream> {
    const conn = await this.ensureConnection(profileId)
    return conn.client.createReadStream(toSmbRelPath(remotePath), { start, end })
  }

  getActiveTransfers(): TransferTask[] {
    return Array.from(this.activeTasks.values())
  }

  cancelTransfer(taskId: string): void {
    this.controls.get(taskId)?.cancel()
  }

  private emitTransferUpdate(task: TransferTask): void {
    this.emit('transfer-update', { ...task })
  }

  async downloadFile(
    profileId: string,
    remotePath: string,
    localPath: string
  ): Promise<TransferTask> {
    const conn = await this.ensureConnection(profileId)
    const profile = this.store.getProfile(profileId)
    const { size } = await this.statFile(profileId, remotePath)

    const task: TransferTask = {
      id: randomUUID(),
      profileId,
      profileLabel: profile?.label ?? profileId,
      direction: 'download',
      fileName: posixPath.basename(remotePath),
      remotePath,
      localPath,
      totalBytes: size,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      status: 'running',
      createdAt: Date.now()
    }
    this.activeTasks.set(task.id, task)
    this.emitTransferUpdate(task)

    const readStream = await conn.client.createReadStream(toSmbRelPath(remotePath))
    const writeStream = createWriteStream(localPath)

    return new Promise<TransferTask>((resolve) => {
      let cancelled = false
      let lastTick = Date.now()
      let bytesSinceTick = 0

      this.controls.set(task.id, {
        cancel: () => {
          cancelled = true
          if ('destroy' in readStream && typeof readStream.destroy === 'function') {
            readStream.destroy()
          }
          writeStream.destroy()
        }
      })

      const finish = (status: TransferTask['status'], error?: string): void => {
        this.controls.delete(task.id)
        this.activeTasks.delete(task.id)
        task.status = status
        task.error = error
        task.speedBytesPerSec = 0
        task.completedAt = Date.now()
        this.store.recordTransfer(task)
        this.emitTransferUpdate(task)
        resolve({ ...task })
      }

      readStream.on('data', (chunk: Buffer | string) => {
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        task.transferredBytes += len
        bytesSinceTick += len
        const now = Date.now()
        if (now - lastTick >= 250) {
          task.speedBytesPerSec = Math.round((bytesSinceTick * 1000) / (now - lastTick))
          lastTick = now
          bytesSinceTick = 0
          this.emitTransferUpdate(task)
        }
      })
      readStream.on('error', (err: Error) => {
        writeStream.destroy()
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('error', (err: Error) => {
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('close', () => {
        if (task.status === 'running') {
          finish(cancelled ? 'cancelled' : 'completed')
        }
      })

      readStream.pipe(writeStream)
    })
  }

  async uploadFile(
    profileId: string,
    localPath: string,
    remoteDir: string
  ): Promise<TransferTask> {
    const conn = await this.ensureConnection(profileId)
    const profile = this.store.getProfile(profileId)
    const st = statSync(localPath)
    const fileName = basename(localPath)
    const remotePath = posixPath.join(toUiPath(remoteDir), fileName)

    const task: TransferTask = {
      id: randomUUID(),
      profileId,
      profileLabel: profile?.label ?? profileId,
      direction: 'upload',
      fileName,
      remotePath,
      localPath,
      totalBytes: st.size,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      status: 'running',
      createdAt: Date.now()
    }
    this.activeTasks.set(task.id, task)
    this.emitTransferUpdate(task)

    const readStream = createReadStream(localPath)
    const writeStream = await conn.client.createWriteStream(toSmbRelPath(remotePath))

    return new Promise<TransferTask>((resolve) => {
      let cancelled = false
      let lastTick = Date.now()
      let bytesSinceTick = 0

      this.controls.set(task.id, {
        cancel: () => {
          cancelled = true
          readStream.destroy()
          if ('destroy' in writeStream && typeof writeStream.destroy === 'function') {
            writeStream.destroy()
          }
        }
      })

      const finish = (status: TransferTask['status'], error?: string): void => {
        this.controls.delete(task.id)
        this.activeTasks.delete(task.id)
        task.status = status
        task.error = error
        task.speedBytesPerSec = 0
        task.completedAt = Date.now()
        this.store.recordTransfer(task)
        this.emitTransferUpdate(task)
        resolve({ ...task })
      }

      readStream.on('data', (chunk: Buffer | string) => {
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        task.transferredBytes += len
        bytesSinceTick += len
        const now = Date.now()
        if (now - lastTick >= 250) {
          task.speedBytesPerSec = Math.round((bytesSinceTick * 1000) / (now - lastTick))
          lastTick = now
          bytesSinceTick = 0
          this.emitTransferUpdate(task)
        }
      })
      readStream.on('error', (err: Error) => {
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('error', (err: Error) => {
        readStream.destroy()
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('finish', () => {
        if (task.status === 'running') {
          finish(cancelled ? 'cancelled' : 'completed')
        }
      })
      writeStream.on('close', () => {
        if (task.status === 'running') {
          finish(cancelled ? 'cancelled' : 'completed')
        }
      })

      readStream.pipe(writeStream)
    })
  }

  disposeAll(): void {
    for (const ctrl of this.controls.values()) ctrl.cancel()
    this.controls.clear()
    for (const id of Array.from(this.connections.keys())) {
      this.disconnect(id)
    }
  }
}
