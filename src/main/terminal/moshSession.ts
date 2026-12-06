import dgram, { type Socket } from 'dgram'
import { deflateSync, inflateSync } from 'zlib'
import {
  decodeMoshHostMessage,
  decodeMoshTransportInstruction,
  encodeMoshTransportInstruction,
  encodeMoshUserMessage,
  MOSH_DIRECTION_TO_CLIENT,
  MOSH_DIRECTION_TO_SERVER,
  MOSH_PROTOCOL_VERSION,
  MoshCrypto,
  type MoshUserAction
} from './moshProtocol'

const TIMESTAMP_LEN = 4
const FRAG_HEADER_LEN = 10
const MAX_FRAG_PAYLOAD = 1200

interface FragmentAssembly {
  totalExpected: number
  fragments: Map<number, Buffer>
}

export class MoshTransport {
  private readonly serverHost: string
  private readonly serverPort: number
  private readonly crypto: MoshCrypto
  private readonly onOutput: (data: Buffer) => void
  private readonly onDisconnect?: (clean: boolean, error?: string) => void

  private socket: Socket | null = null
  private sendNonceSeq = 0n
  private fragmentIdCounter = 0n
  private lastReceivedTimestamp = 0

  private actions: MoshUserAction[] = []
  private remoteStateNum = 0n
  private serverAckedOurNum = 0n
  private lastAckSent = 0n
  private lastSentNewNum = 0n
  private lastSendTimeMs = 0
  private fragmentBuffer = new Map<string, FragmentAssembly>()

  private heartbeatTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: {
    serverHost: string
    serverPort: number
    key: string
    onOutput: (data: Buffer) => void
    onDisconnect?: (clean: boolean, error?: string) => void
  }) {
    this.serverHost = options.serverHost
    this.serverPort = options.serverPort
    this.crypto = new MoshCrypto(options.key)
    this.onOutput = options.onOutput
    this.onDisconnect = options.onDisconnect
  }

  start(): void {
    if (this.closed) return
    const isIpv6 = this.serverHost.includes(':')
    const sock = dgram.createSocket(isIpv6 ? 'udp6' : 'udp4')
    this.socket = sock

    sock.on('message', (msg) => {
      if (!this.closed) this.handlePacket(msg)
    })

    sock.on('error', (err) => {
      if (!this.closed) {
        this.close()
        this.onDisconnect?.(false, err.message)
      }
    })

    sock.bind(0, () => {
      this.sendState()
      this.heartbeatTimer = setInterval(() => {
        if (this.closed) return
        const now = Date.now()
        const currentNum = BigInt(this.actions.length)
        const hasNewAck = this.remoteStateNum > this.lastAckSent
        const needsRetransmit = currentNum > this.serverAckedOurNum
        if (hasNewAck || (needsRetransmit && now - this.lastSendTimeMs >= 250) || now - this.lastSendTimeMs >= 3000) {
          this.sendState()
        }
      }, 100)
    })
  }

  sendInput(data: Buffer): void {
    if (this.closed) return
    for (const b of data) {
      this.actions.push({ type: 'keystroke', byte: b })
    }
    this.sendState()
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return
    this.actions.push({ type: 'resize', width: cols, height: rows })
    this.sendState()
  }

  private sendState(): void {
    if (this.closed || !this.socket) return
    const currentNum = BigInt(this.actions.length)
    const oldNum = this.serverAckedOurNum
    const slice = this.actions.slice(Number(oldNum))
    const diff = slice.length > 0 ? encodeMoshUserMessage(slice) : undefined

    const instBuf = encodeMoshTransportInstruction({
      protocolVersion: MOSH_PROTOCOL_VERSION,
      oldNum,
      newNum: currentNum,
      ackNum: this.remoteStateNum,
      throwawayNum: this.remoteStateNum,
      diff
    })

    const compressed = deflateSync(instBuf)
    const fragId = this.fragmentIdCounter++ & 0xffffn
    const numFragments = Math.max(1, Math.ceil(compressed.length / MAX_FRAG_PAYLOAD))

    for (let i = 0; i < numFragments; i++) {
      const start = i * MAX_FRAG_PAYLOAD
      const end = Math.min(start + MAX_FRAG_PAYLOAD, compressed.length)
      const chunk = compressed.subarray(start, end)
      this.sendFragment(fragId, i, i === numFragments - 1, chunk)
    }

    this.lastSentNewNum = currentNum
    this.lastAckSent = this.remoteStateNum
    this.lastSendTimeMs = Date.now()
  }

  private sendFragment(fragId: bigint, fragNum: number, isFinal: boolean, data: Buffer): void {
    if (!this.socket) return
    const plaintext = Buffer.alloc(TIMESTAMP_LEN + FRAG_HEADER_LEN + data.length)
    const ts = Date.now() & 0xffff
    plaintext.writeUInt16BE(ts, 0)
    plaintext.writeUInt16BE(this.lastReceivedTimestamp & 0xffff, 2)
    plaintext.writeBigUInt64BE(fragId, 4)
    const combined = ((isFinal ? 1 : 0) << 15) | (fragNum & 0x7fff)
    plaintext.writeUInt16BE(combined, 12)
    data.copy(plaintext, TIMESTAMP_LEN + FRAG_HEADER_LEN)

    const nonceVal = MOSH_DIRECTION_TO_SERVER | this.sendNonceSeq++
    const packet = this.crypto.encrypt(nonceVal, plaintext)
    this.socket.send(packet, this.serverPort, this.serverHost)
  }

  private handlePacket(packet: Buffer): void {
    let decrypted: { nonceVal: bigint; plaintext: Buffer }
    try {
      decrypted = this.crypto.decrypt(packet)
    } catch {
      return
    }

    if ((decrypted.nonceVal & MOSH_DIRECTION_TO_CLIENT) === 0n) return
    const pt = decrypted.plaintext
    if (pt.length < TIMESTAMP_LEN + FRAG_HEADER_LEN) return

    this.lastReceivedTimestamp = pt.readUInt16BE(0)
    const fragId = pt.readBigUInt64BE(TIMESTAMP_LEN)
    const combined = pt.readUInt16BE(TIMESTAMP_LEN + 8)
    const isFinal = (combined & 0x8000) !== 0
    const fragNum = combined & 0x7fff
    const fragPayload = pt.subarray(TIMESTAMP_LEN + FRAG_HEADER_LEN)

    let completeCompressed: Buffer | null = null
    if (isFinal && fragNum === 0) {
      completeCompressed = fragPayload
    } else {
      const key = fragId.toString()
      let assembly = this.fragmentBuffer.get(key)
      if (!assembly) {
        assembly = { totalExpected: -1, fragments: new Map() }
        this.fragmentBuffer.set(key, assembly)
      }
      assembly.fragments.set(fragNum, Buffer.from(fragPayload))
      if (isFinal) assembly.totalExpected = fragNum + 1
      if (assembly.totalExpected > 0 && assembly.fragments.size === assembly.totalExpected) {
        const ordered: Buffer[] = []
        for (let i = 0; i < assembly.totalExpected; i++) {
          const piece = assembly.fragments.get(i)
          if (!piece) return
          ordered.push(piece)
        }
        this.fragmentBuffer.delete(key)
        completeCompressed = Buffer.concat(ordered)
      }
      if (this.fragmentBuffer.size > 32) {
        const oldestKey = this.fragmentBuffer.keys().next().value
        if (oldestKey) this.fragmentBuffer.delete(oldestKey)
      }
    }

    if (!completeCompressed) return

    try {
      const inflated = inflateSync(completeCompressed)
      const inst = decodeMoshTransportInstruction(inflated)

      if (inst.ackNum > this.serverAckedOurNum) {
        this.serverAckedOurNum = inst.ackNum
      }

      if (inst.newNum > this.remoteStateNum) {
        if (inst.diff && inst.diff.length > 0) {
          const chunks = decodeMoshHostMessage(inst.diff)
          for (const chunk of chunks) {
            if (chunk.length > 0 && !this.closed) {
              this.onOutput(chunk)
            }
          }
        }
        this.remoteStateNum = inst.newNum
        if (this.remoteStateNum > this.lastAckSent) {
          this.sendState()
        }
      }
    } catch {
      // ignore malformed frame
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    try {
      this.socket?.close()
    } catch {
      // ignore
    }
    this.socket = null
  }
}
