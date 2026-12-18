import { randomBytes, randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import http, { type Server as HttpServer } from 'http'
import net, { type Socket } from 'net'
import { WebSocketServer, type WebSocket } from 'ws'
import type { VncSessionInfo } from '@shared/types'
import type { EphemeralTunnelHandle } from '../ssh/portForward'
import type { ConnectedSshBundle, SshManager } from '../ssh/sshManager'
import type { HavenStore } from '../storage/store'

interface ManagedVncSession {
  info: VncSessionInfo
  token: string
  targetHost: string
  targetPort: number
  sshBundle?: ConnectedSshBundle
  tunnel?: EphemeralTunnelHandle
  activeSockets: Set<Socket>
  activeWs: Set<WebSocket>
}

export class VncBridgeManager extends EventEmitter {
  private readonly store: HavenStore
  private readonly sshManager: SshManager
  private httpServer: HttpServer | null = null
  private wss: WebSocketServer | null = null
  private wsPort = 0
  private readonly sessions = new Map<string, ManagedVncSession>()
  private readonly tokenToSession = new Map<string, string>()

  constructor(store: HavenStore, sshManager: SshManager) {
    super()
    this.store = store
    this.sshManager = sshManager
  }

  private async ensureServer(): Promise<number> {
    if (this.httpServer && this.wsPort > 0) return this.wsPort

    return new Promise<number>((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(404)
        res.end()
      })
      const wss = new WebSocketServer({ noServer: true })

      server.on('upgrade', (req, socket, head) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const token = url.searchParams.get('token') ?? ''
          const sessionId = this.tokenToSession.get(token)
          const managed = sessionId ? this.sessions.get(sessionId) : undefined
          if (!managed) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
            socket.destroy()
            return
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            this.attachBridge(managed, ws)
          })
        } catch {
          socket.destroy()
        }
      })

      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Failed to start local VNC WebSocket bridge'))
          return
        }
        this.httpServer = server
        this.wss = wss
        this.wsPort = addr.port
        resolve(this.wsPort)
      })
    })
  }

  private emitSessionState(managed: ManagedVncSession): void {
    if (this.sessions.get(managed.info.sessionId) !== managed) return
    this.emit('vnc-state', { ...managed.info })
  }

  private attachBridge(managed: ManagedVncSession, ws: WebSocket): void {
    managed.activeWs.add(ws)
    const tcp = net.connect(managed.targetPort, managed.targetHost)
    managed.activeSockets.add(tcp)

    tcp.on('connect', () => {
      if (this.sessions.get(managed.info.sessionId) !== managed) {
        tcp.destroy()
        return
      }
      managed.info.status = 'connected'
      this.emitSessionState(managed)
    })

    tcp.on('data', (chunk) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk)
      }
    })

    tcp.on('error', (err) => {
      if (this.sessions.get(managed.info.sessionId) === managed) {
        managed.info.status = 'error'
        managed.info.error = err.message
        this.emitSessionState(managed)
      }
      if (ws.readyState === ws.OPEN) {
        ws.close(1011, err.message.slice(0, 100))
      }
    })

    tcp.on('close', () => {
      managed.activeSockets.delete(tcp)
      if (ws.readyState === ws.OPEN) {
        ws.close()
      }
    })

    ws.on('message', (data) => {
      if (!tcp.destroyed) {
        if (Buffer.isBuffer(data)) {
          tcp.write(data)
        } else if (data instanceof ArrayBuffer) {
          tcp.write(Buffer.from(data))
        } else if (Array.isArray(data)) {
          tcp.write(Buffer.concat(data))
        }
      }
    })

    ws.on('close', () => {
      managed.activeWs.delete(ws)
      if (!tcp.destroyed) tcp.destroy()
    })

    ws.on('error', () => {
      if (!tcp.destroyed) tcp.destroy()
    })
  }

  getSessions(): VncSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }))
  }

  async openVncSession(profileId: string): Promise<VncSessionInfo> {
    const profile = this.store.getProfile(profileId)
    if (!profile) throw new Error('VNC profile not found')

    const wsPort = await this.ensureServer()
    const sessionId = randomUUID()
    const token = randomBytes(24).toString('hex')
    const vncPort = profile.vncPort || 5900
    const viaSsh = Boolean(profile.vncSshForward)

    let targetHost = profile.host
    let targetPort = vncPort
    let sshBundle: ConnectedSshBundle | undefined
    let tunnel: EphemeralTunnelHandle | undefined

    if (viaSsh) {
      sshBundle = await this.sshManager.connectClient(profile)
      tunnel = await this.sshManager.portForwards.createEphemeralTunnel(
        sshBundle.client,
        '127.0.0.1',
        vncPort
      )
      targetHost = tunnel.localHost
      targetPort = tunnel.localPort
    }

    const info: VncSessionInfo = {
      sessionId,
      profileId: profile.id,
      label: profile.label,
      host: profile.host,
      port: vncPort,
      viaSsh,
      wsUrl: `ws://127.0.0.1:${wsPort}/?token=${token}`,
      password: profile.vncPassword ?? undefined,
      status: 'connecting'
    }

    const managed: ManagedVncSession = {
      info,
      token,
      targetHost,
      targetPort,
      sshBundle,
      tunnel,
      activeSockets: new Set(),
      activeWs: new Set()
    }

    this.sessions.set(sessionId, managed)
    this.tokenToSession.set(token, sessionId)
    this.store.touchProfileLastConnected(profile.id)
    this.emitSessionState(managed)

    return { ...info }
  }

  closeVncSession(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      this.emit('vnc-closed', { sessionId })
      return
    }
    this.sessions.delete(sessionId)
    this.tokenToSession.delete(managed.token)

    for (const ws of managed.activeWs) {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    for (const sock of managed.activeSockets) {
      sock.destroy()
    }
    managed.tunnel?.close()
    managed.sshBundle?.dispose()

    this.emit('vnc-closed', { sessionId })
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeVncSession(id)
    }
    this.wss?.close()
    this.httpServer?.close()
    this.wss = null
    this.httpServer = null
    this.wsPort = 0
  }
}
