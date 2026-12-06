import { createCipheriv, createDecipheriv } from 'crypto'

export const MOSH_KEY_LEN = 16
export const MOSH_OCB_NONCE_LEN = 12
export const MOSH_TAG_LEN = 16
export const MOSH_WIRE_NONCE_LEN = 8
export const MOSH_DIRECTION_TO_SERVER = 0n
export const MOSH_DIRECTION_TO_CLIENT = 1n << 63n
export const MOSH_PROTOCOL_VERSION = 2

/**
 * AES-128-OCB3 加密层（直接使用 Node/OpenSSL 原生 aes-128-ocb），
 * 与原版 mosh-kotlin MoshCrypto.kt 线格式完全一致：
 * [8-byte BE nonceVal][ciphertext][16-byte OCB auth tag]
 */
export class MoshCrypto {
  private readonly key: Buffer

  constructor(keyBase64: string) {
    const trimmed = keyBase64.trim()
    const mod = trimmed.length % 4
    const padded = mod === 2 ? `${trimmed}==` : mod === 3 ? `${trimmed}=` : trimmed
    const decoded = Buffer.from(padded, 'base64')
    if (decoded.length !== MOSH_KEY_LEN) {
      throw new Error(`Mosh key must be ${MOSH_KEY_LEN} bytes, got ${decoded.length}`)
    }
    this.key = decoded
  }

  private makeOcbNonce(nonceVal: bigint): Buffer {
    const nonce = Buffer.alloc(MOSH_OCB_NONCE_LEN, 0)
    nonce.writeBigUInt64BE(BigInt.asUintN(64, nonceVal), 4)
    return nonce
  }

  encrypt(nonceVal: bigint, plaintext: Buffer): Buffer {
    const u64 = BigInt.asUintN(64, nonceVal)
    const nonce12 = this.makeOcbNonce(u64)
    const cipher = createCipheriv('aes-128-ocb', this.key, nonce12, {
      authTagLength: MOSH_TAG_LEN
    })
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const wireNonce = Buffer.alloc(MOSH_WIRE_NONCE_LEN)
    wireNonce.writeBigUInt64BE(u64, 0)
    return Buffer.concat([wireNonce, ciphertext, tag])
  }

  decrypt(packet: Buffer): { nonceVal: bigint; plaintext: Buffer } {
    if (packet.length < MOSH_WIRE_NONCE_LEN + MOSH_TAG_LEN) {
      throw new Error(`Mosh packet too short: ${packet.length}`)
    }
    const nonceVal = packet.readBigUInt64BE(0)
    const nonce12 = this.makeOcbNonce(nonceVal)
    const ciphertext = packet.subarray(MOSH_WIRE_NONCE_LEN, packet.length - MOSH_TAG_LEN)
    const tag = packet.subarray(packet.length - MOSH_TAG_LEN)

    const decipher = createDecipheriv('aes-128-ocb', this.key, nonce12, {
      authTagLength: MOSH_TAG_LEN
    })
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return { nonceVal, plaintext }
  }
}

// ---- Minimal Protobuf helpers (zero dependency) ----

function encodeVarint(value: bigint | number): Buffer {
  let v = typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt(value >>> 0)
  const out: number[] = []
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v & 0x7fn))
  return Buffer.from(out)
}

function decodeVarint(buf: Buffer, start: number): { value: bigint; nextPos: number } {
  let result = 0n
  let shift = 0n
  let pos = start
  while (pos < buf.length) {
    const b = buf[pos++]
    result |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) {
      return { value: result, nextPos: pos }
    }
    shift += 7n
    if (shift >= 64n) throw new Error('Protobuf varint overflow')
  }
  throw new Error('Truncated protobuf varint')
}

function skipField(buf: Buffer, pos: number, wireType: number): number {
  switch (wireType) {
    case 0:
      return decodeVarint(buf, pos).nextPos
    case 1:
      return pos + 8
    case 2: {
      const { value, nextPos } = decodeVarint(buf, pos)
      return nextPos + Number(value)
    }
    case 5:
      return pos + 4
    default:
      throw new Error(`Unknown protobuf wire type: ${wireType}`)
  }
}

function encodeLengthDelimited(fieldNum: number, payload: Buffer): Buffer {
  const tag = encodeVarint((fieldNum << 3) | 2)
  const len = encodeVarint(payload.length)
  return Buffer.concat([tag, len, payload])
}

function encodeVarintField(fieldNum: number, value: bigint | number): Buffer {
  const tag = encodeVarint((fieldNum << 3) | 0)
  return Buffer.concat([tag, encodeVarint(value)])
}

export interface MoshTransportInstruction {
  protocolVersion: number
  oldNum: bigint
  newNum: bigint
  ackNum: bigint
  throwawayNum: bigint
  diff?: Buffer
}

export function encodeMoshTransportInstruction(inst: MoshTransportInstruction): Buffer {
  const parts: Buffer[] = []
  parts.push(encodeVarintField(1, inst.protocolVersion))
  parts.push(encodeVarintField(2, inst.oldNum))
  parts.push(encodeVarintField(3, inst.newNum))
  parts.push(encodeVarintField(4, inst.ackNum))
  parts.push(encodeVarintField(5, inst.throwawayNum))
  if (inst.diff && inst.diff.length > 0) {
    parts.push(encodeLengthDelimited(6, inst.diff))
  }
  return Buffer.concat(parts)
}

export function decodeMoshTransportInstruction(buf: Buffer): MoshTransportInstruction {
  const result: MoshTransportInstruction = {
    protocolVersion: 0,
    oldNum: 0n,
    newNum: 0n,
    ackNum: 0n,
    throwawayNum: 0n
  }
  let pos = 0
  while (pos < buf.length) {
    const { value: tag, nextPos } = decodeVarint(buf, pos)
    pos = nextPos
    const fieldNum = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNum === 1 && wireType === 0) {
      const d = decodeVarint(buf, pos)
      result.protocolVersion = Number(d.value)
      pos = d.nextPos
    } else if (fieldNum === 2 && wireType === 0) {
      const d = decodeVarint(buf, pos)
      result.oldNum = d.value
      pos = d.nextPos
    } else if (fieldNum === 3 && wireType === 0) {
      const d = decodeVarint(buf, pos)
      result.newNum = d.value
      pos = d.nextPos
    } else if (fieldNum === 4 && wireType === 0) {
      const d = decodeVarint(buf, pos)
      result.ackNum = d.value
      pos = d.nextPos
    } else if (fieldNum === 5 && wireType === 0) {
      const d = decodeVarint(buf, pos)
      result.throwawayNum = d.value
      pos = d.nextPos
    } else if (fieldNum === 6 && wireType === 2) {
      const d = decodeVarint(buf, pos)
      const len = Number(d.value)
      result.diff = buf.subarray(d.nextPos, d.nextPos + len)
      pos = d.nextPos + len
    } else {
      pos = skipField(buf, pos, wireType)
    }
  }
  return result
}

export type MoshUserAction =
  | { type: 'keystroke'; byte: number }
  | { type: 'resize'; width: number; height: number }

/**
 * 编码 ClientBuffers.UserMessage:
 * UserMessage { repeated Instruction instruction = 1; }
 * Instruction extension keystroke = 2 { optional bytes keys = 4; }
 * Instruction extension resize = 3 { optional int32 width = 5; optional int32 height = 6; }
 */
export function encodeMoshUserMessage(actions: MoshUserAction[]): Buffer {
  const parts: Buffer[] = []
  for (const action of actions) {
    if (action.type === 'keystroke') {
      const keystrokeMsg = encodeLengthDelimited(4, Buffer.from([action.byte]))
      const instMsg = encodeLengthDelimited(2, keystrokeMsg)
      parts.push(encodeLengthDelimited(1, instMsg))
    } else {
      const resizeMsg = Buffer.concat([
        encodeVarintField(5, action.width),
        encodeVarintField(6, action.height)
      ])
      const instMsg = encodeLengthDelimited(3, resizeMsg)
      parts.push(encodeLengthDelimited(1, instMsg))
    }
  }
  return Buffer.concat(parts)
}

/**
 * 解码 HostBuffers.HostMessage，提取所有 HostBytes.hoststring 输出字节块。
 */
export function decodeMoshHostMessage(buf: Buffer): Buffer[] {
  const outputs: Buffer[] = []
  let pos = 0
  while (pos < buf.length) {
    const { value: tag, nextPos } = decodeVarint(buf, pos)
    pos = nextPos
    const fieldNum = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNum === 1 && wireType === 2) {
      const lenDec = decodeVarint(buf, pos)
      const instBuf = buf.subarray(lenDec.nextPos, lenDec.nextPos + Number(lenDec.value))
      pos = lenDec.nextPos + Number(lenDec.value)

      // Parse Instruction extensions
      let ipos = 0
      while (ipos < instBuf.length) {
        const itag = decodeVarint(instBuf, ipos)
        ipos = itag.nextPos
        const ifield = Number(itag.value >> 3n)
        const iwire = Number(itag.value & 7n)
        if (ifield === 2 && iwire === 2) {
          const hlen = decodeVarint(instBuf, ipos)
          const hostBytesBuf = instBuf.subarray(hlen.nextPos, hlen.nextPos + Number(hlen.value))
          ipos = hlen.nextPos + Number(hlen.value)

          let hpos = 0
          while (hpos < hostBytesBuf.length) {
            const htag = decodeVarint(hostBytesBuf, hpos)
            hpos = htag.nextPos
            const hfield = Number(htag.value >> 3n)
            const hwire = Number(htag.value & 7n)
            if (hfield === 4 && hwire === 2) {
              const slen = decodeVarint(hostBytesBuf, hpos)
              outputs.push(
                Buffer.from(hostBytesBuf.subarray(slen.nextPos, slen.nextPos + Number(slen.value)))
              )
              hpos = slen.nextPos + Number(slen.value)
            } else {
              hpos = skipField(hostBytesBuf, hpos, hwire)
            }
          }
        } else {
          ipos = skipField(instBuf, ipos, iwire)
        }
      }
    } else {
      pos = skipField(buf, pos, wireType)
    }
  }
  return outputs
}

/** 解析 `mosh-server new` 输出中的 `MOSH CONNECT <port> <key>` */
export function parseMoshBootstrapOutput(output: string): { port: number; key: string } {
  const lines = output.split(/\r?\n/)
  const line = lines.find((l) => l.trim().startsWith('MOSH CONNECT '))
  if (!line) {
    throw new Error(
      `mosh-server not found or failed (install with "apt install mosh"). Output: ${output.slice(0, 200)}`
    )
  }
  const parts = line.trim().split(/\s+/)
  if (parts.length < 4) {
    throw new Error(`Unexpected mosh-server output: ${line}`)
  }
  const port = Number(parts[2])
  const key = parts[3]
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !key) {
    throw new Error(`Invalid mosh-server connect parameters: ${line}`)
  }
  return { port, key }
}
