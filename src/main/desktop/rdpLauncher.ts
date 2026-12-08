import { execFile, spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import { unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { RdpSessionInfo } from '@shared/types'
import type { EphemeralTunnelHandle } from '../ssh/portForward'
import type { ConnectedSshBundle, SshManager } from '../ssh/sshManager'
import type { HavenStore } from '../storage/store'

interface ManagedRdpSession {
  info: RdpSessionInfo
  rdpFilePath: string
  credentialTarget?: string
  sshBundle?: ConnectedSshBundle
  tunnel?: EphemeralTunnelHandle
  process?: ChildProcess
}

function runCmdKey(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile('cmdkey.exe', args, { windowsHide: true }, () => resolve())
  })
}

export class RdpLauncherManager extends EventEmitter {
  private readonly store: HavenStore
  private readonly sshManager: SshManager
  private readonly sessions = new Map<string, ManagedRdpSession>()

  constructor(store: HavenStore, sshManager: SshManager) {
    super()
    this.store = store
    this.sshManager = sshManager
  }

  getSessions(): RdpSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }))
  }

  async launchRdpSession(profileId: string): Promise<RdpSessionInfo> {
    const profile = this.store.getProfile(profileId)
    if (!profile) throw new Error('RDP profile not found')

    const sessionId = randomUUID()
    const rdpPort = profile.rdpPort || 3389
    const viaSsh = Boolean(profile.rdpSshForward)

    let connectHost = profile.host
    let connectPort = rdpPort
    let sshBundle: ConnectedSshBundle | undefined
    let tunnel: EphemeralTunnelHandle | undefined

    if (viaSsh) {
      const sshProfile = profile.rdpSshProfileId
        ? this.store.getProfile(profile.rdpSshProfileId)
        : profile
      if (!sshProfile) {
        throw new Error('Selected SSH tunnel profile for RDP does not exist')
      }
      sshBundle = await this.sshManager.connectClient(sshProfile)
      const remoteRdpHost =
        profile.rdpSshProfileId && profile.host && profile.host !== sshProfile.host
          ? profile.host
          : '127.0.0.1'
      tunnel = await this.sshManager.portForwards.createEphemeralTunnel(
        sshBundle.client,
        remoteRdpHost,
        rdpPort
      )
      connectHost = tunnel.localHost
      connectPort = tunnel.localPort
    }

    const rdpUser = profile.rdpUsername || profile.username || ''
    const fullUser = profile.rdpDomain && rdpUser ? `${profile.rdpDomain}\\${rdpUser}` : rdpUser
    const fullAddress = connectPort === 3389 ? connectHost : `${connectHost}:${connectPort}`

    let credentialTarget: string | undefined
    if (profile.rdpPassword && fullUser) {
      credentialTarget = `TERMSRV/${connectHost}`
      await runCmdKey([`/generic:${credentialTarget}`, `/user:${fullUser}`, `/pass:${profile.rdpPassword}`])
    }

    const rdpContent = [
      `full address:s:${fullAddress}`,
      fullUser ? `username:s:${fullUser}` : '',
      'screen mode id:i:1',
      'use multimon:i:0',
      'desktopwidth:i:1440',
      'desktopheight:i:900',
      'session bpp:i:32',
      'smart sizing:i:1',
      'dynamic resolution:i:1',
      'redirectclipboard:i:1',
      'audiomode:i:0',
      'compression:i:1',
      'prompt for credentials:i:1',
      'negotiate security layer:i:1',
      'authentication level:i:2'
    ]
      .filter(Boolean)
      .join('\r\n')

    const rdpFilePath = join(tmpdir(), `havenx-rdp-${sessionId}.rdp`)
    writeFileSync(rdpFilePath, rdpContent, 'utf-8')

    const info: RdpSessionInfo = {
      sessionId,
      profileId: profile.id,
      label: profile.label,
      targetHost: profile.host,
      targetPort: rdpPort,
      localHost: connectHost,
      localPort: connectPort,
      viaSsh,
      status: 'running',
      startedAt: Date.now()
    }

    const managed: ManagedRdpSession = {
      info,
      rdpFilePath,
      credentialTarget,
      sshBundle,
      tunnel
    }
    this.sessions.set(sessionId, managed)
    this.store.touchProfileLastConnected(profile.id)

    this.spawnMstsc(managed)
    this.emit('rdp-state', { ...info })

    return { ...info }
  }

  private spawnMstsc(managed: ManagedRdpSession): void {
    const child = spawn('mstsc.exe', [managed.rdpFilePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    managed.process = child

    child.once('error', (err) => {
      managed.info.status = 'error'
      managed.info.error = err.message
      this.emit('rdp-state', { ...managed.info })
    })

    child.once('exit', () => {
      // 若为直连模式，mstsc 退出即可自动清理；若带 SSH 隧道，则自动清理隧道和临时凭据
      this.closeRdpSession(managed.info.sessionId)
    })
  }

  relaunchMstsc(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    spawn('mstsc.exe', [managed.rdpFilePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
  }

  closeRdpSession(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    this.sessions.delete(sessionId)

    try {
      unlinkSync(managed.rdpFilePath)
    } catch {
      // ignore
    }
    if (managed.credentialTarget) {
      void runCmdKey([`/delete:${managed.credentialTarget}`])
    }
    managed.tunnel?.close()
    managed.sshBundle?.dispose()

    managed.info.status = 'closed'
    this.emit('rdp-closed', { sessionId })
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeRdpSession(id)
    }
  }
}
