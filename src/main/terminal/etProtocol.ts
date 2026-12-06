import nacl from 'tweetnacl'

export const ET_PROTOCOL_VERSION = 6
export const ET_KEY_BYTES = 32
export const ET_NONCE_BYTES = 24
export const ET_MAC_BYTES = 16
export const ET_CLIENT_SERVER_NONCE_MSB = 0
export const ET_SERVER_CLIENT_NONCE_MSB = 1

export const ET_HEADER_HEARTBEAT = 254
export const ET_HEADER_INITIAL_PAYLOAD = 253
export const ET_HEADER_INITIAL_RESPONSE = 252
export const ET_HEADER_KEEP_ALIVE = 0
export const ET_HEADER_TERMINAL_BUFFER = 1
export const ET_HEADER_TERMINAL_INFO = 2

export const ET_STATUS_NEW_CLIENT = 1
export const ET_STATUS_RETURNING_CLIENT = 2
export const ET_STATUS_INVALID_KEY = 3
export const ET_STATUS_MISMATCHED_PROTOCOL = 4

/**
 * XSalsa20-Poly1305（libsodium crypto_secretbox_easy / open_easy）
 * 严格兼容原版 et-kotlin EtCrypto.kt：
 * - 32 字节 key
 * - 24 字节 nonce，末字节存放方向位（0 = C->S, 1 = S->C）
 * - 每次 encrypt/decrypt 前按小端序递增 nonce
 */
export class EtCrypto {
  private readonly key: Uint8Array
  private readonly nonce: Uint8Array

  constructor(key: Buffer | Uint8Array, nonceMsb: number) {
    if (key.length !== ET_KEY_BYTES) {
      throw new Error(`ET key must be ${ET_KEY_BYTES} bytes, got ${key.length}`)
    }
    this.key = new Uint8Array(key)
    this.nonce = new Uint8Array(ET_NONCE_BYTES)
    this.nonce[ET_NONCE_BYTES - 1] = nonceMsb & 0xff
  }

  private incrementNonce(): void {
    for (let i = 0; i < ET_NONCE_BYTES; i++) {
      const carry = this.nonce[i] + 1
      this.nonce[i] = carry & 0xff
      if ((carry & 0x100) === 0) break
    }
  }

  encrypt(plaintext: Buffer | Uint8Array): Buffer {
    this.incrementNonce()
    const boxed = nacl.secretbox(new Uint8Array(plaintext), this.nonce, this.key)
    return Buffer.from(boxed)
  }

  decrypt(macAndCiphertext: Buffer | Uint8Array): Buffer {
    if (macAndCiphertext.length < ET_MAC_BYTES) {
      throw new Error('ET ciphertext too short')
    }
    this.incrementNonce()
    const opened = nacl.secretbox.open(new Uint8Array(macAndCiphertext), this.nonce, this.key)
    if (!opened) {
      throw new Error('ET Poly1305 authentication failed')
    }
    return Buffer.from(opened)
  }
}

// ---- ET Wire & Minimal Protobuf Helpers ----

function encodeVarint(value: number): Buffer {
  let v = value >>> 0
  const out: number[] = []
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v & 0x7f)
  return Buffer.from(out)
}

function decodeVarint(buf: Buffer, start: number): { value: number; nextPos: number } {
  let result = 0
  let shift = 0
  let pos = start
  while (pos < buf.length) {
    const b = buf[pos++]
    result |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value: result, nextPos: pos }
    shift += 7
    if (shift >= 35) throw new Error('ET varint overflow')
  }
  throw new Error('Truncated ET varint')
}

function skipField(buf: Buffer, pos: number, tag: number): number {
  switch (tag & 0x07) {
    case 0:
      return decodeVarint(buf, pos).nextPos
    case 1:
      return pos + 8
    case 2: {
      const d = decodeVarint(buf, pos)
      return d.nextPos + d.value
    }
    case 5:
      return pos + 4
    default:
      throw new Error(`Unknown ET wire type in tag ${tag}`)
  }
}

export function frameEtHandshake(payload: Buffer): Buffer {
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(payload.length), 0)
  return Buffer.concat([len, payload])
}

export function frameEtDataPacket(encrypted: boolean, header: number, payload: Buffer): Buffer {
  const buf = Buffer.alloc(6 + payload.length)
  buf.writeUInt32BE(2 + payload.length, 0)
  buf[4] = encrypted ? 1 : 0
  buf[5] = header & 0xff
  payload.copy(buf, 6)
  return buf
}

export function encodeEtConnectRequest(clientId: string, version = ET_PROTOCOL_VERSION): Buffer {
  const idBytes = Buffer.from(clientId, 'utf-8')
  return Buffer.concat([
    Buffer.from([0x0a]),
    encodeVarint(idBytes.length),
    idBytes,
    Buffer.from([0x10]),
    encodeVarint(version)
  ])
}

export function decodeEtConnectResponse(data: Buffer): { status: number; error?: string } {
  let status = 0
  let error: string | undefined
  let pos = 0
  while (pos < data.length) {
    const tag = data[pos++]
    if (tag === 0x08) {
      const d = decodeVarint(data, pos)
      status = d.value
      pos = d.nextPos
    } else if (tag === 0x12) {
      const d = decodeVarint(data, pos)
      error = data.subarray(d.nextPos, d.nextPos + d.value).toString('utf-8')
      pos = d.nextPos + d.value
    } else {
      pos = skipField(data, pos, tag)
    }
  }
  return { status, error }
}

export function encodeEtInitialPayload(jumphost = false): Buffer {
  return Buffer.from([0x08, jumphost ? 1 : 0])
}

export function decodeEtInitialResponse(data: Buffer): string | undefined {
  let error: string | undefined
  let pos = 0
  while (pos < data.length) {
    const tag = data[pos++]
    if (tag === 0x0a) {
      const d = decodeVarint(data, pos)
      error = data.subarray(d.nextPos, d.nextPos + d.value).toString('utf-8')
      pos = d.nextPos + d.value
    } else {
      pos = skipField(data, pos, tag)
    }
  }
  return error
}

export function encodeEtTerminalBuffer(buffer: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x0a]), encodeVarint(buffer.length), buffer])
}

export function decodeEtTerminalBuffer(data: Buffer): Buffer {
  let pos = 0
  while (pos < data.length) {
    const tag = data[pos++]
    if (tag === 0x0a) {
      const d = decodeVarint(data, pos)
      return Buffer.from(data.subarray(d.nextPos, d.nextPos + d.value))
    }
    pos = skipField(data, pos, tag)
  }
  return Buffer.alloc(0)
}

export function encodeEtTerminalInfo(rows: number, cols: number, width = 0, height = 0): Buffer {
  return Buffer.concat([
    Buffer.from([0x10]),
    encodeVarint(rows),
    Buffer.from([0x18]),
    encodeVarint(cols),
    Buffer.from([0x20]),
    encodeVarint(width),
    Buffer.from([0x28]),
    encodeVarint(height)
  ])
}

export function parseEtBootstrapOutput(output: string): { clientId: string; passkey: string } {
  const marker = 'IDPASSKEY:'
  const idx = output.indexOf(marker)
  if (idx < 0) {
    throw new Error(
      `etterminal not found or failed on remote host (install with "apt install et"). Output: ${output.slice(0, 200)}`
    )
  }
  const rest = output.slice(idx + marker.length).trim().slice(0, 49)
  const parts = rest.split('/')
  if (parts.length < 2 || parts[0].length !== 16 || parts[1].length !== 32) {
    throw new Error(`Unexpected etterminal output: ${rest}`)
  }
  return { clientId: parts[0], passkey: parts[1] }
}
