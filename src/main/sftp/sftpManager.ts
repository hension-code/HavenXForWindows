import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { createReadStream, createWriteStream, statSync } from 'fs'
import { basename, posix as posixPath } from 'path'
import type { SFTPWrapper } from 'ssh2'
import type { SftpEntry, TransferTask } from '@shared/types'
import type { ConnectedSshBundle, SshManager } from '../ssh/sshManager'
import type { HavenStore } from '../storage/store'

interface ManagedSftpConnection {
  profileId: string
  bundle: ConnectedSshBundle
  sftp: SFTPWrapper
  homeDir: string
}

interface ActiveTransferControl {
  cancel: () => void
}

function formatUnixMode(mode: number): string {
  const perms = mode & 0o777
  const tri = (val: number): string =>
    `${val & 4 ? 'r' : '-'}${val & 2 ? 'w' : '-'}${val & 1 ? 'x' : '-'}`
  return `${tri((perms >> 6) & 7)}${tri((perms >> 3) & 7)}${tri(perms & 7)}`
}

export class SftpManager extends EventEmitter {
  private readonly store: HavenStore
  private readonly sshManager: SshManager
  private readonly connections = new Map<string, ManagedSftpConnection>()
  private readonly activeTasks = new Map<string, TransferTask>()
  private readonly controls = new Map<string, ActiveTransferControl>()

  constructor(store: HavenStore, sshManager: SshManager) {
    super()
    this.store = store
    this.sshManager = sshManager
  }

  async ensureConnection(profileId: string): Promise<ManagedSftpConnection> {
    const existing = this.connections.get(profileId)
    if (existing) return existing

    const profile = this.store.getProfile(profileId)
    if (!profile) throw new Error('Connection profile not found')

    const bundle = await this.sshManager.connectClient(profile)
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      bundle.client.sftp((err, wrapper) => {
        if (err) {
          bundle.dispose()
          reject(err)
          return
        }
        resolve(wrapper)
      })
    })

    const homeDir = await new Promise<string>((resolve) => {
      sftp.realpath('.', (err, absPath) => {
        resolve(err || !absPath ? '/' : absPath)
      })
    })

    const conn: ManagedSftpConnection = { profileId, bundle, sftp, homeDir }
    this.connections.set(profileId, conn)

    const cleanup = (): void => {
      if (this.connections.get(profileId) === conn) {
        this.connections.delete(profileId)
      }
    }
    bundle.client.once('close', cleanup)
    bundle.client.once('error', cleanup)
    sftp.once('close', cleanup)

    return conn
  }

  disconnect(profileId: string): void {
    const conn = this.connections.get(profileId)
    if (!conn) return
    this.connections.delete(profileId)
    try {
      conn.sftp.end()
    } catch {
      // ignore
    }
    conn.bundle.dispose()
  }

  async listDirectory(
    profileId: string,
    targetPath?: string
  ): Promise<{ path: string; entries: SftpEntry[] }> {
    const conn = await this.ensureConnection(profileId)
    const dirPath = targetPath && targetPath.trim() ? posixPath.normalize(targetPath) : conn.homeDir

    const rawList = await new Promise<
      Array<{
        filename: string
        attrs: {
          mode: number
          size: number
          mtime: number
          uid: number
          gid: number
          isDirectory(): boolean
          isSymbolicLink(): boolean
        }
      }>
    >((resolve, reject) => {
      conn.sftp.readdir(dirPath, (err, list) => {
        if (err) reject(err)
        else resolve(list)
      })
    })

    const entries: SftpEntry[] = rawList.map((item) => {
      const fullPath = posixPath.join(dirPath, item.filename)
      return {
        name: item.filename,
        path: fullPath,
        isDirectory: item.attrs.isDirectory(),
        isSymlink: item.attrs.isSymbolicLink(),
        size: item.attrs.size,
        modifyTime: item.attrs.mtime * 1000,
        permissions: formatUnixMode(item.attrs.mode),
        owner: item.attrs.uid,
        group: item.attrs.gid
      }
    })

    // 记住最后访问目录
    const settings = this.store.getSettings()
    this.store.updateSettings({
      sftpLastPaths: { ...settings.sftpLastPaths, [profileId]: dirPath }
    })

    return { path: dirPath, entries }
  }

  async createDirectory(profileId: string, remotePath: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await new Promise<void>((resolve, reject) => {
      conn.sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()))
    })
  }

  async renamePath(profileId: string, oldPath: string, newPath: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await new Promise<void>((resolve, reject) => {
      conn.sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()))
    })
  }

  async deletePath(profileId: string, remotePath: string, isDirectory: boolean): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    if (!isDirectory) {
      await new Promise<void>((resolve, reject) => {
        conn.sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve()))
      })
      return
    }
    // 递归删除目录内容
    const { entries } = await this.listDirectory(profileId, remotePath)
    for (const entry of entries) {
      await this.deletePath(profileId, entry.path, entry.isDirectory)
    }
    await new Promise<void>((resolve, reject) => {
      conn.sftp.rmdir(remotePath, (err) => (err ? reject(err) : resolve()))
    })
  }

  async readTextFile(profileId: string, remotePath: string, maxBytes = 4 * 1024 * 1024): Promise<string> {
    const conn = await this.ensureConnection(profileId)
    const stat = await new Promise<{ size: number }>((resolve, reject) => {
      conn.sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats)))
    })
    if (stat.size > maxBytes) {
      throw new Error(`File exceeds text editor limit (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`)
    }

    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      const stream = conn.sftp.createReadStream(remotePath)
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    })
  }

  async writeTextFile(profileId: string, remotePath: string, content: string): Promise<void> {
    const conn = await this.ensureConnection(profileId)
    await new Promise<void>((resolve, reject) => {
      const stream = conn.sftp.createWriteStream(remotePath)
      stream.on('error', reject)
      stream.on('close', () => resolve())
      stream.end(Buffer.from(content, 'utf-8'))
    })
  }

  async readFileBuffer(profileId: string, remotePath: string, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
    const conn = await this.ensureConnection(profileId)
    const stat = await new Promise<{ size: number }>((resolve, reject) => {
      conn.sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats)))
    })
    if (stat.size > maxBytes) {
      throw new Error(`Image exceeds preview limit (${(maxBytes / 1024 / 1024).toFixed(0)} MB)`)
    }
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      const stream = conn.sftp.createReadStream(remotePath)
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(Buffer.concat(chunks)))
    })
  }

  async statFile(profileId: string, remotePath: string): Promise<{ size: number }> {
    const conn = await this.ensureConnection(profileId)
    return new Promise((resolve, reject) => {
      conn.sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve({ size: stats.size })))
    })
  }

  async createRangeReadStream(
    profileId: string,
    remotePath: string,
    start: number,
    end: number
  ): Promise<NodeJS.ReadableStream> {
    const conn = await this.ensureConnection(profileId)
    return conn.sftp.createReadStream(remotePath, { start, end })
  }

  getActiveTransfers(): TransferTask[] {
    return Array.from(this.activeTasks.values())
  }

  private emitTransferUpdate(task: TransferTask): void {
    this.emit('transfer-update', { ...task })
  }

  cancelTransfer(taskId: string): void {
    const ctrl = this.controls.get(taskId)
    if (ctrl) ctrl.cancel()
  }

  async downloadFile(
    profileId: string,
    remotePath: string,
    localPath: string
  ): Promise<TransferTask> {
    const conn = await this.ensureConnection(profileId)
    const profile = this.store.getProfile(profileId)
    const stat = await this.statFile(profileId, remotePath)

    const task: TransferTask = {
      id: randomUUID(),
      profileId,
      profileLabel: profile?.label ?? profileId,
      direction: 'download',
      fileName: posixPath.basename(remotePath),
      remotePath,
      localPath,
      totalBytes: stat.size,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      status: 'running',
      createdAt: Date.now()
    }
    this.activeTasks.set(task.id, task)
    this.emitTransferUpdate(task)

    return new Promise<TransferTask>((resolve) => {
      const readStream = conn.sftp.createReadStream(remotePath)
      const writeStream = createWriteStream(localPath)
      let cancelled = false
      let lastTick = Date.now()
      let bytesSinceTick = 0

      this.controls.set(task.id, {
        cancel: () => {
          cancelled = true
          readStream.destroy()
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
        readStream.destroy()
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('close', () => {
        if (task.status === 'running') {
          if (cancelled) finish('cancelled')
          else finish('completed')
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
    const remotePath = posixPath.join(remoteDir, fileName)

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

    return new Promise<TransferTask>((resolve) => {
      const readStream = createReadStream(localPath)
      const writeStream = conn.sftp.createWriteStream(remotePath)
      let cancelled = false
      let lastTick = Date.now()
      let bytesSinceTick = 0

      this.controls.set(task.id, {
        cancel: () => {
          cancelled = true
          readStream.destroy()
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
        readStream.destroy()
        finish(cancelled ? 'cancelled' : 'failed', cancelled ? undefined : err.message)
      })
      writeStream.on('close', () => {
        if (task.status === 'running') {
          if (cancelled) finish('cancelled')
          else finish('completed')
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
