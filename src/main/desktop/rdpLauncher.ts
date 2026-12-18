import { execFile, spawn } from 'child_process'
import { randomBytes, randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import http, { type Server as HttpServer } from 'http'
import net, { type Socket } from 'net'
import tls, { type TLSSocket } from 'tls'
import { WebSocketServer, type WebSocket } from 'ws'
import type { RdpCredentialsPayload, RdpSessionInfo } from '@shared/types'
import type { EphemeralTunnelHandle } from '../ssh/portForward'
import type { ConnectedSshBundle, SshManager } from '../ssh/sshManager'
import type { HavenStore } from '../storage/store'
import {
  buildRDCleanPathError,
  buildRDCleanPathResponse,
  decodeRDCleanPathPdu,
  parseX224ConfirmNegotiation,
  RDCLEANPATH_ERR,
  RDCLEANPATH_VERSION_1
} from './rdcleanpath'

interface ExternalMstscHandle {
  credentialTarget?: string
}

interface ManagedRdpSession {
  info: RdpSessionInfo
  token: string
  username: string
  domain: string
  password: string
  sshBundle?: ConnectedSshBundle
  tunnel?: EphemeralTunnelHandle
  activeSockets: Set<Socket | TLSSocket>
  activeWs: Set<WebSocket>
  externalHandles: Set<ExternalMstscHandle>
}

const CONNECT_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 15_000

function runCmdKey(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile('cmdkey.exe', args, { windowsHide: true }, () => resolve())
  })
}

export function splitUsernameDomain(
  rawUser: string,
  explicitDomain: string
): { username: string; domain: string } {
  let domain = explicitDomain.trim()
  if (domain === '.') domain = ''

  const trimmedUser = rawUser.trim()
  const sepIdx = trimmedUser.search(/[\\/]/)
  if (sepIdx >= 0) {
    const prefix = trimmedUser.slice(0, sepIdx).trim()
    const userPart = trimmedUser.slice(sepIdx + 1).trim()
    if (userPart) {
      if (prefix === '.') {
        // `.\user` 或 `./user` 明确表示目标机本地账号，清空域
        return { username: userPart, domain: '' }
      }
      if (!domain) {
        return { username: userPart, domain: prefix }
      }
      if (prefix.toLowerCase() === domain.toLowerCase()) {
        return { username: userPart, domain }
      }
    }
  }
  return { username: trimmedUser, domain }
}

function mapNodeErrToRDCleanPath(err: unknown): { errorCode: number; wsaLastError?: number } {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { errorCode: RDCLEANPATH_ERR.DNS_RESOLUTION_FAILED }
    case 'ECONNREFUSED':
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE, wsaLastError: 10061 }
    case 'ETIMEDOUT':
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE, wsaLastError: 10060 }
    case 'EHOSTUNREACH':
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE, wsaLastError: 10065 }
    case 'ENETUNREACH':
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE, wsaLastError: 10051 }
    case 'EACCES':
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE, wsaLastError: 10013 }
    default:
      return { errorCode: RDCLEANPATH_ERR.TARGET_UNREACHABLE }
  }
}

function wsRawDataToBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (Array.isArray(data)) return Buffer.concat(data.map((item) => wsRawDataToBuffer(item)))
  return Buffer.from(String(data))
}

function connectTcpWithTimeout(
  host: string,
  port: number,
  timeoutMs: number,
  onSocketCreated?: (socket: Socket) => void
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    onSocketCreated?.(socket)
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      const err = new Error(`TCP connection to ${host}:${port} timed out`) as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      reject(err)
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }

    const onConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.setNoDelay(true)
      resolve(socket)
    }

    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }

    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`TCP connection to ${host}:${port} aborted`))
    }

    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

function readTpktFrame(socket: Socket, timeoutMs: number): Promise<{ frame: Buffer; extra: Buffer }> {
  return new Promise((resolve, reject) => {
    let acc: Buffer = Buffer.alloc(0)
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Timed out waiting for X.224 Connection Confirm from RDP server'))
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }

    const onData = (chunk: Buffer): void => {
      acc = acc.length === 0 ? chunk : Buffer.concat([acc, chunk])
      if (acc.length < 4) return
      if (acc[0] !== 0x03) {
        settled = true
        cleanup()
        reject(new Error(`Invalid TPKT header byte: 0x${acc[0].toString(16)}`))
        return
      }
      const totalLen = acc.readUInt16BE(2)
      if (totalLen < 4) {
        settled = true
        cleanup()
        reject(new Error(`Invalid TPKT length: ${totalLen}`))
        return
      }
      if (acc.length >= totalLen) {
        settled = true
        cleanup()
        resolve({
          frame: acc.subarray(0, totalLen),
          extra: acc.length > totalLen ? acc.subarray(totalLen) : Buffer.alloc(0)
        })
      }
    }

    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('RDP server closed connection before completing X.224 negotiation'))
    }

    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

const BORINGSSL_RSA_FALLBACK_CIPHERS = 'AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA:AES128-SHA'
const BORINGSSL_TLS12_BROAD_CIPHERS =
  'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-SHA:ECDHE-RSA-AES128-SHA:AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA:AES128-SHA'
const BORINGSSL_LEGACY_TLS1_CIPHERS =
  'ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-SHA:ECDHE-RSA-AES128-SHA:AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA:AES128-SHA:DES-CBC3-SHA'

export interface TlsHandshakeProfile {
  name: string
  minVersion?: tls.SecureVersion
  maxVersion?: tls.SecureVersion
  ciphers?: string
  disableSni?: boolean
}

export const TLS_HANDSHAKE_PROFILES: readonly TlsHandshakeProfile[] = [
  // 1. 现代默认 TLS（支持 TLS 1.3 / 1.2 + ECDHE/RSA）
  { name: 'default' },
  // 2. Windows 11 / Server 默认自签名 RDP 证书缺少 Digital Signature KeyUsage，回退到 TLS 1.2 纯 RSA
  { name: 'tls12-rsa', maxVersion: 'TLSv1.2', ciphers: BORINGSSL_RSA_FALLBACK_CIPHERS },
  // 3. 域加固 Windows Server（禁用纯 RSA 或对 TLS 1.3 / SNI 敏感）：TLS 1.2 宽套件且不发 SNI
  {
    name: 'tls12-broad-no-sni',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: BORINGSSL_TLS12_BROAD_CIPHERS,
    disableSni: true
  },
  // 4. 旧版 Windows Server 2008 R2 / 2012 / Win7：兼容 TLS 1.0/1.1 与传统套件且不发 SNI
  {
    name: 'legacy-tls1-no-sni',
    minVersion: 'TLSv1',
    maxVersion: 'TLSv1.2',
    ciphers: BORINGSSL_LEGACY_TLS1_CIPHERS,
    disableSni: true
  }
]

function isTlsHandshakeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: string; reason?: string; message?: string; isTlsStage?: boolean }
  if (e.isTlsStage) return true
  const code = String(e.code ?? '')
  const msg = String(e.message ?? '').toLowerCase()
  return (
    code.startsWith('ERR_SSL_') ||
    code.startsWith('ERR_TLS_') ||
    e.reason === 'KEY_USAGE_BIT_INCORRECT' ||
    msg.includes('key_usage_bit_incorrect') ||
    msg.includes('tls') ||
    msg.includes('ssl')
  )
}

function formatErrorBrief(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err)
  const e = err as { code?: string; reason?: string; message?: string }
  const parts: string[] = []
  if (e.code) parts.push(e.code)
  if (e.reason && !e.code?.includes(e.reason)) parts.push(e.reason)
  if (e.message && (!e.code || !e.message.startsWith(e.code))) parts.push(e.message)
  return parts.join(' - ') || String(err)
}

function upgradeToTls(
  socket: Socket,
  servername: string | undefined,
  timeoutMs: number,
  profile: TlsHandshakeProfile
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const options: tls.ConnectionOptions = {
      socket,
      rejectUnauthorized: false
    }
    if (!profile.disableSni && servername && !net.isIP(servername)) {
      options.servername = servername
    }
    if (profile.minVersion) options.minVersion = profile.minVersion
    if (profile.maxVersion) options.maxVersion = profile.maxVersion
    if (profile.ciphers) options.ciphers = profile.ciphers

    const tagTlsErr = (err: Error): Error => {
      ;(err as Error & { isTlsStage?: boolean }).isTlsStage = true
      return err
    }

    let tlsSocket: TLSSocket
    try {
      tlsSocket = tls.connect(options)
    } catch (syncErr) {
      reject(tagTlsErr(syncErr instanceof Error ? syncErr : new Error(String(syncErr))))
      return
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.destroy()
      reject(tagTlsErr(new Error('TLS handshake with RDP server timed out')))
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      tlsSocket.removeListener('secureConnect', onSecureConnect)
      tlsSocket.removeListener('error', onError)
      tlsSocket.removeListener('close', onClose)
    }

    const onSecureConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(tlsSocket)
    }

    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.destroy()
      reject(tagTlsErr(err))
    }

    const onClose = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(tagTlsErr(new Error('RDP server closed connection during TLS handshake')))
    }

    tlsSocket.once('secureConnect', onSecureConnect)
    tlsSocket.once('error', onError)
    tlsSocket.once('close', onClose)
  })
}

function extractPeerCertChain(tlsSocket: TLSSocket): Buffer[] {
  const chain: Buffer[] = []
  const seen = new Set<string>()
  let cert = tlsSocket.getPeerCertificate(true) as
    | (tls.DetailedPeerCertificate & { raw?: Buffer })
    | undefined

  while (cert && cert.raw && cert.raw.length > 0) {
    const fp = cert.fingerprint256 || cert.raw.toString('hex')
    if (seen.has(fp)) break
    seen.add(fp)
    chain.push(Buffer.from(cert.raw))
    const next = cert.issuerCertificate as (tls.DetailedPeerCertificate & { raw?: Buffer }) | undefined
    if (!next || next === cert) break
    cert = next
  }

  return chain
}

function formatServerAddr(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
}

export class RdpLauncherManager extends EventEmitter {
  private readonly store: HavenStore
  private readonly sshManager: SshManager
  private httpServer: HttpServer | null = null
  private wss: WebSocketServer | null = null
  private wsPort = 0
  private readonly sessions = new Map<string, ManagedRdpSession>()
  private readonly tokenToSession = new Map<string, string>()
  private readonly launchingByProfile = new Map<string, Promise<RdpSessionInfo>>()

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
          reject(new Error('Failed to start local RDP RDCleanPath WebSocket bridge'))
          return
        }
        this.httpServer = server
        this.wss = wss
        this.wsPort = addr.port
        resolve(this.wsPort)
      })
    })
  }

  private emitSessionState(managed: ManagedRdpSession): void {
    if (this.sessions.get(managed.info.sessionId) !== managed) return
    this.emit('rdp-state', { ...managed.info })
  }

  private attachBridge(managed: ManagedRdpSession, ws: WebSocket): void {
    managed.activeWs.add(ws)
    managed.info.status = 'connecting'
    managed.info.error = undefined
    this.emitSessionState(managed)

    let upstream: Socket | TLSSocket | null = null
    let handshakeDone = false
    let closed = false

    const sendErrorAndClose = (
      errorCode: number,
      extra?: {
        httpStatusCode?: number
        wsaLastError?: number
        tlsAlertCode?: number
        x224ConnectionPdu?: Buffer
      },
      errMessage?: string
    ): void => {
      const sessionAlive = this.sessions.get(managed.info.sessionId) === managed
      if (errMessage && sessionAlive && !closed) {
        managed.info.status = 'error'
        managed.info.error = errMessage
        this.emitSessionState(managed)
      }
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(buildRDCleanPathError(errorCode, extra))
        } catch {
          // ignore
        }
        ws.close(1000)
      }
      if (upstream && !upstream.destroyed) {
        upstream.destroy()
      }
    }

    const cleanupConn = (): void => {
      if (closed) return
      closed = true
      managed.activeWs.delete(ws)
      if (upstream) {
        managed.activeSockets.delete(upstream)
        if (!upstream.destroyed) upstream.destroy()
        upstream = null
      }
    }

    ws.on('close', () => {
      cleanupConn()
      if (this.sessions.get(managed.info.sessionId) === managed && managed.activeWs.size === 0) {
        if (managed.info.status === 'connected') {
          managed.info.status = 'disconnected'
          this.emitSessionState(managed)
        }
      }
    })

    ws.on('error', () => {
      cleanupConn()
    })

    // 接收首帧 RDCleanPathPdu 请求并执行 TCP -> X.224 -> TLS 握手
    ws.once('message', (rawData) => {
      void (async () => {
        try {
          const reqBuf = wsRawDataToBuffer(rawData)
          const req = decodeRDCleanPathPdu(reqBuf)

          if (req.version !== RDCLEANPATH_VERSION_1) {
            sendErrorAndClose(RDCLEANPATH_ERR.GENERAL, { httpStatusCode: 400 }, 'Unsupported RDCleanPath version')
            return
          }
          if (req.proxyAuth !== managed.token) {
            sendErrorAndClose(RDCLEANPATH_ERR.REVOKED, { httpStatusCode: 401 }, 'Invalid RDP proxy auth token')
            return
          }
          if (!req.x224ConnectionPdu || req.x224ConnectionPdu.length === 0) {
            sendErrorAndClose(RDCLEANPATH_ERR.GENERAL, { httpStatusCode: 400 }, 'Missing X.224 connection request')
            return
          }

          const performUpstreamHandshake = async (
            tlsProfile: TlsHandshakeProfile
          ): Promise<{
            transport: Socket | TLSSocket
            x224Resp: Buffer
            trailingBytes: Buffer
            serverAddr: string
            serverCertChain: Buffer[]
            needsTls: boolean
          }> => {
            const tcp = await connectTcpWithTimeout(
              managed.info.localHost,
              managed.info.localPort,
              CONNECT_TIMEOUT_MS,
              (sock) => {
                upstream = sock
                managed.activeSockets.add(sock)
                if (closed || this.sessions.get(managed.info.sessionId) !== managed) {
                  sock.destroy()
                }
              }
            )

            if (closed || ws.readyState !== ws.OPEN || this.sessions.get(managed.info.sessionId) !== managed) {
              managed.activeSockets.delete(tcp)
              tcp.destroy()
              throw new Error('Client closed before upstream handshake completed')
            }

            // 若存在 legacy PCB，先发送 PCB 再发送 X.224 Connection Request
            if (req.preconnectionBlob) {
              tcp.write(Buffer.from(req.preconnectionBlob, 'utf8'))
            }
            tcp.write(req.x224ConnectionPdu!)

            // 读取服务端完整的 TPKT/X.224 Connection Confirm
            const { frame: x224Resp, extra: trailingBytes } = await readTpktFrame(
              tcp,
              HANDSHAKE_TIMEOUT_MS
            )

            if (closed || ws.readyState !== ws.OPEN) {
              tcp.destroy()
              throw new Error('Client closed during X.224 negotiation')
            }

            const neg = parseX224ConfirmNegotiation(x224Resp)
            if (neg.kind === 'failure') {
              const negErr = new Error(
                `RDP protocol negotiation failed (code 0x${(neg.failureCode ?? 0).toString(16)})`
              ) as Error & { x224Resp?: Buffer; isNegFailure?: boolean }
              negErr.x224Resp = x224Resp
              negErr.isNegFailure = true
              tcp.destroy()
              throw negErr
            }

            const remoteIp = tcp.remoteAddress || managed.info.localHost
            const serverAddr = formatServerAddr(remoteIp, managed.info.localPort)
            const needsTls = neg.kind === 'response' && (neg.selectedProtocol ?? 0) !== 0

            if (!needsTls) {
              return {
                transport: tcp,
                x224Resp,
                trailingBytes,
                serverAddr,
                serverCertChain: [],
                needsTls: false
              }
            }

            const tlsSock = await upgradeToTls(
              tcp,
              managed.info.targetHost,
              HANDSHAKE_TIMEOUT_MS,
              tlsProfile
            )
            managed.activeSockets.delete(tcp)
            managed.activeSockets.add(tlsSock)
            upstream = tlsSock

            return {
              transport: tlsSock,
              x224Resp,
              trailingBytes,
              serverAddr,
              serverCertChain: extractPeerCertChain(tlsSock),
              needsTls: true
            }
          }

          let handshakeResult: Awaited<ReturnType<typeof performUpstreamHandshake>> | null = null
          const tlsErrors: string[] = []

          for (let i = 0; i < TLS_HANDSHAKE_PROFILES.length; i++) {
            const profile = TLS_HANDSHAKE_PROFILES[i]
            try {
              handshakeResult = await performUpstreamHandshake(profile)
              break
            } catch (attemptErr) {
              if (upstream && !upstream.destroyed) {
                managed.activeSockets.delete(upstream)
                upstream.destroy()
                upstream = null
              }

              const typedErr = attemptErr as Error & {
                code?: string
                x224Resp?: Buffer
                isNegFailure?: boolean
              }

              if (typedErr.isNegFailure) {
                sendErrorAndClose(
                  RDCLEANPATH_ERR.NEGOTIATION,
                  { x224ConnectionPdu: typedErr.x224Resp },
                  typedErr.message
                )
                return
              }

              if (
                !isTlsHandshakeError(attemptErr) &&
                (typedErr.code === 'ENOTFOUND' ||
                  typedErr.code === 'EAI_AGAIN' ||
                  typedErr.code === 'ECONNREFUSED' ||
                  typedErr.code === 'ETIMEDOUT' ||
                  typedErr.code === 'EHOSTUNREACH' ||
                  typedErr.code === 'ENETUNREACH' ||
                  typedErr.code === 'EACCES')
              ) {
                const mapped = mapNodeErrToRDCleanPath(attemptErr)
                sendErrorAndClose(
                  mapped.errorCode,
                  { wsaLastError: mapped.wsaLastError },
                  typedErr.message
                )
                return
              }

              if (isTlsHandshakeError(attemptErr)) {
                tlsErrors.push(`${profile.name}: ${formatErrorBrief(attemptErr)}`)
                if (!closed && ws.readyState === ws.OPEN && i < TLS_HANDSHAKE_PROFILES.length - 1) {
                  continue
                }
                sendErrorAndClose(
                  RDCLEANPATH_ERR.TLS_HANDSHAKE_FAILED,
                  undefined,
                  `TLS handshake failed (${tlsErrors.join(' | ')})`
                )
                return
              }

              sendErrorAndClose(
                RDCLEANPATH_ERR.NEGOTIATION,
                undefined,
                typedErr.message || String(attemptErr)
              )
              return
            }
          }

          if (!handshakeResult) {
            sendErrorAndClose(
              RDCLEANPATH_ERR.TLS_HANDSHAKE_FAILED,
              undefined,
              `TLS handshake failed (${tlsErrors.join(' | ')})`
            )
            return
          }

          const { transport, x224Resp, trailingBytes, serverAddr, serverCertChain, needsTls } =
            handshakeResult

          if (closed || ws.readyState !== ws.OPEN || this.sessions.get(managed.info.sessionId) !== managed) {
            transport.destroy()
            return
          }

          const respPdu = buildRDCleanPathResponse({
            serverAddr,
            x224ConnectionPdu: x224Resp,
            serverCertChain
          })
          ws.send(respPdu)
          handshakeDone = true

          managed.info.status = 'connected'
          managed.info.error = undefined
          this.emitSessionState(managed)

          // 若非 TLS 且 X.224 响应之后有粘包字节，立即透传
          if (!needsTls && trailingBytes.length > 0 && ws.readyState === ws.OPEN) {
            ws.send(trailingBytes)
          }

          // 进入全双工二进制帧透传
          transport.on('data', (chunk: Buffer) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(chunk)
            }
          })

          transport.on('error', (err) => {
            if (!closed && this.sessions.get(managed.info.sessionId) === managed) {
              managed.info.status = 'error'
              managed.info.error = err.message
              this.emitSessionState(managed)
            }
            if (ws.readyState === ws.OPEN) {
              ws.close(1011, err.message.slice(0, 100))
            }
            cleanupConn()
          })

          transport.on('close', () => {
            if (ws.readyState === ws.OPEN) {
              ws.close()
            }
            cleanupConn()
          })

          ws.on('message', (msg) => {
            if (!handshakeDone || transport.destroyed) return
            transport.write(wsRawDataToBuffer(msg))
          })
        } catch (err) {
          sendErrorAndClose(
            RDCLEANPATH_ERR.GENERAL,
            undefined,
            err instanceof Error ? err.message : String(err)
          )
        }
      })()
    })
  }

  getSessions(): RdpSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }))
  }

  getSessionCredentials(sessionId: string): RdpCredentialsPayload | null {
    const managed = this.sessions.get(sessionId)
    if (!managed) return null
    return {
      username: managed.username,
      password: managed.password,
      domain: managed.domain || undefined
    }
  }

  /**
   * 认证成功后更新内存会话凭据，并加密持久化回对应的 Profile，
   * 确保后续重连、外部 mstsc 打开以及重启应用后均无需重复输入密码。
   */
  updateSessionCredentials(sessionId: string, creds: RdpCredentialsPayload): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    const { username, domain } = splitUsernameDomain(creds.username || '', creds.domain || '')
    const password = creds.password || ''

    managed.username = username
    managed.domain = domain
    managed.password = password
    managed.info.username = username || undefined
    managed.info.domain = domain || undefined
    managed.info.hasPassword = Boolean(password)

    const profile = this.store.getProfile(managed.info.profileId)
    if (profile) {
      this.store.saveProfile({
        ...profile,
        rdpUsername: username,
        rdpDomain: domain,
        rdpPassword: password || profile.rdpPassword || ''
      })
      this.emit('store-updated')
    }

    this.emitSessionState(managed)
  }

  async launchRdpSession(profileId: string): Promise<RdpSessionInfo> {
    // 同一 RDP 主机已存在会话时直接复用，避免新建第二个连接把前一个会话顶掉
    for (const existing of this.sessions.values()) {
      if (existing.info.profileId === profileId) {
        return { ...existing.info }
      }
    }

    // 防止快速双击导致并发建立多条会话/隧道
    const inflight = this.launchingByProfile.get(profileId)
    if (inflight) {
      return inflight
    }

    const launchPromise = this.createRdpSession(profileId).finally(() => {
      this.launchingByProfile.delete(profileId)
    })
    this.launchingByProfile.set(profileId, launchPromise)
    return launchPromise
  }

  private async createRdpSession(profileId: string): Promise<RdpSessionInfo> {
    const profile = this.store.getProfile(profileId)
    if (!profile) throw new Error('RDP profile not found')

    const wsPort = await this.ensureServer()
    const sessionId = randomUUID()
    const token = randomBytes(24).toString('hex')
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

    const fallbackLegacyUser =
      profile.rdpUsername === undefined && profile.username && profile.username !== 'root'
        ? profile.username
        : ''
    const rawUser = (profile.rdpUsername ?? fallbackLegacyUser).trim()
    const { username, domain } = splitUsernameDomain(rawUser, profile.rdpDomain || '')
    const password = profile.rdpPassword || ''
    const destination = formatServerAddr(profile.host, rdpPort)

    const info: RdpSessionInfo = {
      sessionId,
      profileId: profile.id,
      label: profile.label,
      targetHost: profile.host,
      targetPort: rdpPort,
      localHost: connectHost,
      localPort: connectPort,
      viaSsh,
      wsUrl: `ws://127.0.0.1:${wsPort}/?token=${token}`,
      authToken: token,
      destination,
      username: username || undefined,
      domain: domain || undefined,
      hasPassword: Boolean(password),
      status: 'connecting',
      startedAt: Date.now()
    }

    const managed: ManagedRdpSession = {
      info,
      token,
      username,
      domain,
      password,
      sshBundle,
      tunnel,
      activeSockets: new Set(),
      activeWs: new Set(),
      externalHandles: new Set()
    }

    this.sessions.set(sessionId, managed)
    this.tokenToSession.set(token, sessionId)
    this.store.touchProfileLastConnected(profile.id)
    this.emitSessionState(managed)

    return { ...info }
  }

  /**
   * 兜底能力：复用当前会话的直连或 SSH 隧道，按需使用 Windows 系统原生 mstsc.exe 打开
   */
  async openExternalMstsc(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId)
    if (!managed) return

    const fullUser =
      managed.domain && managed.username ? `${managed.domain}\\${managed.username}` : managed.username
    const fullAddress =
      managed.info.localPort === 3389
        ? managed.info.localHost
        : `${managed.info.localHost}:${managed.info.localPort}`

    let credentialTarget: string | undefined
    const hasSavedCreds = Boolean(managed.password && fullUser)
    if (hasSavedCreds) {
      credentialTarget = `TERMSRV/${managed.info.localHost}`
      await runCmdKey([`/generic:${credentialTarget}`, `/user:${fullUser}`, `/pass:${managed.password}`])
    }

    const extHandle: ExternalMstscHandle = { credentialTarget }
    managed.externalHandles.add(extHandle)

    const cleanupExt = (): void => {
      if (!managed.externalHandles.has(extHandle)) return
      managed.externalHandles.delete(extHandle)
      if (extHandle.credentialTarget) {
        void runCmdKey([`/delete:${extHandle.credentialTarget}`])
      }
    }

    // 直接使用命令行 `/v:<address> /f` 启动 mstsc.exe（不经过未签名 .rdp 文件），
    // 可彻底避免 Windows 每次弹出无法勾选记住的“未知发布者”安全警告，并直接读取 cmdkey 免密全屏登录
    const child = spawn('mstsc.exe', [`/v:${fullAddress}`, '/f'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })

    child.once('error', () => {
      cleanupExt()
    })

    child.once('exit', () => {
      cleanupExt()
      if (this.sessions.has(sessionId) && managed.externalHandles.size === 0) {
        this.emit('rdp-external-exit', { sessionId })
      }
    })
  }

  /** 兼容旧调用名称 */
  relaunchMstsc(sessionId: string): Promise<void> {
    return this.openExternalMstsc(sessionId)
  }

  closeRdpSession(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) {
      // 主进程已无记录时仍广播关闭事件，确保前端不会残留无法关闭的页签
      this.emit('rdp-closed', { sessionId })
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
    for (const ext of managed.externalHandles) {
      if (ext.credentialTarget) {
        void runCmdKey([`/delete:${ext.credentialTarget}`])
      }
    }
    managed.externalHandles.clear()
    managed.tunnel?.close()
    managed.sshBundle?.dispose()

    managed.info.status = 'disconnected'
    this.emit('rdp-closed', { sessionId })
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeRdpSession(id)
    }
    this.wss?.close()
    this.httpServer?.close()
    this.wss = null
    this.httpServer = null
    this.wsPort = 0
  }
}
