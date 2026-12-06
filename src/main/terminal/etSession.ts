import net, { type Socket } from 'net'
import {
  decodeEtConnectResponse,
  decodeEtInitialResponse,
  decodeEtTerminalBuffer,
  encodeEtConnectRequest,
  encodeEtInitialPayload,
  encodeEtTerminalBuffer,
  encodeEtTerminalInfo,
  ET_CLIENT_SERVER_NONCE_MSB,
  ET_HEADER_INITIAL_PAYLOAD,
  ET_HEADER_INITIAL_RESPONSE,
  ET_HEADER_KEEP_ALIVE,
  ET_HEADER_TERMINAL_BUFFER,
  ET_HEADER_TERMINAL_INFO,
  ET_PROTOCOL_VERSION,
  ET_SERVER_CLIENT_NONCE_MSB,
  ET_STATUS_INVALID_KEY,
  ET_STATUS_MISMATCHED_PROTOCOL,
  ET_STATUS_NEW_CLIENT,
  ET_STATUS_RETURNING_CLIENT,
  EtCrypto,
  frameEtDataPacket,
  frameEtHandshake
} from './etProtocol'

type EtPhase = 'handshake' | 'initial_response' | 'steady'

export class EtTransport {
  private readonly serverHost: string
  private readonly serverPort: number
  private readonly clientId: string
  private readonly passkey: string
  private readonly onOutput: (data: Buffer) => void
  private readonly onConnected?: () => void
  private readonly onDisconnect?: (clean: boolean, error?: string) => void

  private socket: Socket | null = null
  private phase: EtPhase = 'handshake'
  private recvBuffer = Buffer.alloc(0)
  private writer: EtCrypto | null = null
  private reader: EtCrypto | null = null
  private closed = false

  constructor(options: {
    serverHost: string
    serverPort: number
    clientId: string
    passkey: string
    onOutput: (data: Buffer) => void
    onConnected?: () => void
    onDisconnect?: (clean: boolean, error?: string) => void
  }) {
    this.serverHost = options.serverHost
    this.serverPort = options.serverPort
    this.clientId = options.clientId
    this.passkey = options.passkey
    this.onOutput = options.onOutput
    this.onConnected = options.onConnected
    this.onDisconnect = options.onDisconnect
  }

  start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('ET transport already closed'))
        return
      }
      let settled = false
      const settle = (err?: Error): void => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }

      const sock = net.connect(this.serverPort, this.serverHost)
      sock.setNoDelay(true)
      sock.setTimeout(15_000)
      this.socket = sock

      sock.once('connect', () => {
        sock.setTimeout(0)
        const req = encodeEtConnectRequest(this.clientId, ET_PROTOCOL_VERSION)
        sock.write(frameEtHandshake(req))
      })

      sock.on('data', (chunk: Buffer) => {
        if (this.closed) return
        this.recvBuffer = Buffer.concat([this.recvBuffer, chunk])
        try {
          this.processBuffer(settle)
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          settle(error)
          this.close()
          this.onDisconnect?.(false, error.message)
        }
      })

      sock.on('timeout', () => {
        const err = new Error('ET connection timed out')
        settle(err)
        sock.destroy()
      })

      sock.on('error', (err) => {
        settle(err)
        if (!this.closed) {
          this.close()
          this.onDisconnect?.(false, err.message)
        }
      })

      sock.on('close', () => {
        if (!settled) settle(new Error('ET connection closed during handshake'))
        if (!this.closed) {
          this.closed = true
          this.onDisconnect?.(true)
        }
      })
    })
  }

  private processBuffer(settleHandshake: (err?: Error) => void): void {
    while (!this.closed) {
      if (this.phase === 'handshake') {
        if (this.recvBuffer.length < 8) return
        const msgLen = Number(this.recvBuffer.readBigUInt64LE(0))
        if (msgLen < 0 || msgLen > 16 * 1024 * 1024) {
          throw new Error(`Invalid ET handshake length: ${msgLen}`)
        }
        if (this.recvBuffer.length < 8 + msgLen) return
        const payload = this.recvBuffer.subarray(8, 8 + msgLen)
        this.recvBuffer = this.recvBuffer.subarray(8 + msgLen)

        const { status, error } = decodeEtConnectResponse(payload)
        if (status === ET_STATUS_INVALID_KEY) {
          throw new Error(error || 'ET server rejected key (INVALID_KEY)')
        }
        if (status === ET_STATUS_MISMATCHED_PROTOCOL) {
          throw new Error(error || 'ET protocol version mismatch')
        }
        if (status !== ET_STATUS_NEW_CLIENT && status !== ET_STATUS_RETURNING_CLIENT) {
          throw new Error(error || `Unknown ET ConnectResponse status: ${status}`)
        }

        const keyBytes = Buffer.from(this.passkey, 'ascii')
        this.writer = new EtCrypto(keyBytes, ET_CLIENT_SERVER_NONCE_MSB)
        this.reader = new EtCrypto(keyBytes, ET_SERVER_CLIENT_NONCE_MSB)

        const initPayload = encodeEtInitialPayload(false)
        this.sendEncryptedPacket(ET_HEADER_INITIAL_PAYLOAD, initPayload)
        this.phase = 'initial_response'
        continue
      }

      // Data packet framing: 4-byte BE length + [encrypted:1B][header:1B][payload]
      if (this.recvBuffer.length < 4) return
      const packetLen = this.recvBuffer.readUInt32BE(0)
      if (packetLen < 2 || packetLen > 16 * 1024 * 1024) {
        throw new Error(`Invalid ET data packet length: ${packetLen}`)
      }
      if (this.recvBuffer.length < 4 + packetLen) return

      const header = this.recvBuffer[5]
      const rawPayload = this.recvBuffer.subarray(6, 4 + packetLen)
      this.recvBuffer = this.recvBuffer.subarray(4 + packetLen)

      const decrypted = this.reader!.decrypt(rawPayload)

      if (this.phase === 'initial_response') {
        if (header === ET_HEADER_INITIAL_RESPONSE) {
          const respErr = decodeEtInitialResponse(decrypted)
          if (respErr) throw new Error(`ET InitialResponse error: ${respErr}`)
        }
        this.phase = 'steady'
        settleHandshake()
        this.onConnected?.()
        continue
      }

      // Steady state
      if (header === ET_HEADER_TERMINAL_BUFFER) {
        const termData = decodeEtTerminalBuffer(decrypted)
        if (termData.length > 0 && !this.closed) {
          this.onOutput(termData)
        }
      } else if (header === ET_HEADER_KEEP_ALIVE) {
        this.sendEncryptedPacket(ET_HEADER_KEEP_ALIVE, Buffer.alloc(0))
      }
    }
  }

  private sendEncryptedPacket(header: number, plaintext: Buffer): void {
    if (this.closed || !this.writer || !this.socket || this.socket.destroyed) return
    const encrypted = this.writer.encrypt(plaintext)
    this.socket.write(frameEtDataPacket(true, header, encrypted))
  }

  sendInput(data: Buffer): void {
    if (this.phase !== 'steady') return
    this.sendEncryptedPacket(ET_HEADER_TERMINAL_BUFFER, encodeEtTerminalBuffer(data))
  }

  resize(cols: number, rows: number): void {
    if (this.phase !== 'steady') return
    this.sendEncryptedPacket(ET_HEADER_TERMINAL_INFO, encodeEtTerminalInfo(rows, cols))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.socket?.destroy()
    } catch {
      // ignore
    }
    this.socket = null
  }
}
