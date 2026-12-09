/**
 * RDCleanPath v1 (version = 3390) ASN.1 DER 编解码器与 X.224/TPKT 辅助函数
 * 严格遵循 Devolutions/IronRDP `ironrdp-rdcleanpath` 协议规范。
 */

export const RDCLEANPATH_BASE_VERSION = 3389
export const RDCLEANPATH_VERSION_1 = RDCLEANPATH_BASE_VERSION + 1 // 3390

export const RDCLEANPATH_ERR = {
  GENERAL: 1,
  NEGOTIATION: 2,
  EXPIRED: 100,
  NOT_YET_VALID: 101,
  REVOKED: 102,
  TARGET_UNREACHABLE: 103,
  DNS_RESOLUTION_FAILED: 104,
  TLS_HANDSHAKE_FAILED: 105
} as const

export interface RDCleanPathErr {
  errorCode: number
  httpStatusCode?: number
  wsaLastError?: number
  tlsAlertCode?: number
}

export interface RDCleanPathPdu {
  version: number
  error?: RDCleanPathErr
  destination?: string
  proxyAuth?: string
  serverAuth?: string
  preconnectionBlob?: string
  x224ConnectionPdu?: Buffer
  serverCertChain?: Buffer[]
  serverAddr?: string
}

// ASN.1 Universal Tags
const TAG_INTEGER = 0x02
const TAG_OCTET_STRING = 0x04
const TAG_UTF8_STRING = 0x0c
const TAG_SEQUENCE = 0x30

// ----- DER 编码原语 -----

function encodeLength(len: number): Buffer {
  if (len < 0) throw new Error(`Invalid DER length: ${len}`)
  if (len < 0x80) {
    return Buffer.from([len])
  }
  const bytes: number[] = []
  let remaining = len
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function encodeTlv(tag: number, content: Buffer): Buffer {
  const lenBuf = encodeLength(content.length)
  return Buffer.concat([Buffer.from([tag]), lenBuf, content])
}

function encodeUnsignedInteger(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid unsigned integer for DER: ${value}`)
  }
  if (value === 0) {
    return encodeTlv(TAG_INTEGER, Buffer.from([0x00]))
  }
  const bytes: number[] = []
  let v = BigInt(value)
  while (v > 0n) {
    bytes.unshift(Number(v & 0xffn))
    v >>= 8n
  }
  // 最高位为 1 时必须补前导 0x00 以表示为正整数
  if (bytes[0] & 0x80) {
    bytes.unshift(0x00)
  }
  return encodeTlv(TAG_INTEGER, Buffer.from(bytes))
}

function encodeUtf8String(str: string): Buffer {
  return encodeTlv(TAG_UTF8_STRING, Buffer.from(str, 'utf8'))
}

function encodeOctetString(buf: Buffer): Buffer {
  return encodeTlv(TAG_OCTET_STRING, buf)
}

function encodeSequence(items: Buffer[]): Buffer {
  return encodeTlv(TAG_SEQUENCE, Buffer.concat(items))
}

function encodeContextExplicit(tagNumber: number, innerTlv: Buffer): Buffer {
  return encodeTlv(0xa0 | tagNumber, innerTlv)
}

// ----- DER 解码原语 -----

interface DerTlv {
  tag: number
  value: Buffer
  nextOffset: number
}

function readTlv(buf: Buffer, offset: number): DerTlv {
  if (offset >= buf.length) {
    throw new Error('Unexpected end of DER input while reading tag')
  }
  const tag = buf[offset]
  let pos = offset + 1
  if (pos >= buf.length) {
    throw new Error('Unexpected end of DER input while reading length')
  }

  const firstLen = buf[pos++]
  let length = 0
  if ((firstLen & 0x80) === 0) {
    length = firstLen
  } else {
    const numOctets = firstLen & 0x7f
    if (numOctets === 0 || numOctets > 4) {
      throw new Error(`Unsupported DER length octets: ${numOctets}`)
    }
    if (pos + numOctets > buf.length) {
      throw new Error('Unexpected end of DER input while reading multi-byte length')
    }
    for (let i = 0; i < numOctets; i++) {
      length = (length << 8) | buf[pos++]
    }
  }

  if (pos + length > buf.length) {
    throw new Error('DER element extends beyond buffer boundary')
  }

  return {
    tag,
    value: buf.subarray(pos, pos + length),
    nextOffset: pos + length
  }
}

function decodeUnsignedInteger(tlv: DerTlv): number {
  if (tlv.tag !== TAG_INTEGER || tlv.value.length === 0) {
    throw new Error(`Expected DER INTEGER, got tag 0x${tlv.tag.toString(16)}`)
  }
  if (tlv.value[0] & 0x80) {
    throw new Error('Unexpected negative DER INTEGER')
  }
  let v = 0n
  for (const byte of tlv.value) {
    v = (v << 8n) | BigInt(byte)
  }
  return Number(v)
}

function decodeUtf8String(tlv: DerTlv): string {
  if (tlv.tag !== TAG_UTF8_STRING) {
    throw new Error(`Expected DER UTF8String, got tag 0x${tlv.tag.toString(16)}`)
  }
  return tlv.value.toString('utf8')
}

function decodeOctetString(tlv: DerTlv): Buffer {
  if (tlv.tag !== TAG_OCTET_STRING) {
    throw new Error(`Expected DER OCTET STRING, got tag 0x${tlv.tag.toString(16)}`)
  }
  return Buffer.from(tlv.value)
}

function decodeRDCleanPathErr(buf: Buffer): RDCleanPathErr {
  const seq = readTlv(buf, 0)
  if (seq.tag !== TAG_SEQUENCE) {
    throw new Error('RDCleanPathErr must be a DER SEQUENCE')
  }

  let errorCode: number | undefined
  let httpStatusCode: number | undefined
  let wsaLastError: number | undefined
  let tlsAlertCode: number | undefined

  let pos = 0
  while (pos < seq.value.length) {
    const field = readTlv(seq.value, pos)
    pos = field.nextOffset
    const inner = readTlv(field.value, 0)
    switch (field.tag) {
      case 0xa0:
        errorCode = decodeUnsignedInteger(inner)
        break
      case 0xa1:
        httpStatusCode = decodeUnsignedInteger(inner)
        break
      case 0xa2:
        wsaLastError = decodeUnsignedInteger(inner)
        break
      case 0xa3:
        tlsAlertCode = decodeUnsignedInteger(inner)
        break
      default:
        break
    }
  }

  if (errorCode === undefined) {
    throw new Error('RDCleanPathErr missing required field errorCode')
  }

  return { errorCode, httpStatusCode, wsaLastError, tlsAlertCode }
}

function encodeRDCleanPathErr(err: RDCleanPathErr): Buffer {
  const fields: Buffer[] = [encodeContextExplicit(0, encodeUnsignedInteger(err.errorCode))]
  if (err.httpStatusCode !== undefined) {
    fields.push(encodeContextExplicit(1, encodeUnsignedInteger(err.httpStatusCode)))
  }
  if (err.wsaLastError !== undefined) {
    fields.push(encodeContextExplicit(2, encodeUnsignedInteger(err.wsaLastError)))
  }
  if (err.tlsAlertCode !== undefined) {
    fields.push(encodeContextExplicit(3, encodeUnsignedInteger(err.tlsAlertCode)))
  }
  return encodeSequence(fields)
}

// ----- 公开 RDCleanPath PDU 编解码 -----

export function decodeRDCleanPathPdu(src: Buffer): RDCleanPathPdu {
  const outer = readTlv(src, 0)
  if (outer.tag !== TAG_SEQUENCE) {
    throw new Error(`RDCleanPathPdu must start with SEQUENCE (0x30), got 0x${outer.tag.toString(16)}`)
  }

  let version: number | undefined
  let error: RDCleanPathErr | undefined
  let destination: string | undefined
  let proxyAuth: string | undefined
  let serverAuth: string | undefined
  let preconnectionBlob: string | undefined
  let x224ConnectionPdu: Buffer | undefined
  let serverCertChain: Buffer[] | undefined
  let serverAddr: string | undefined

  let pos = 0
  while (pos < outer.value.length) {
    const field = readTlv(outer.value, pos)
    pos = field.nextOffset

    switch (field.tag) {
      case 0xa0:
        version = decodeUnsignedInteger(readTlv(field.value, 0))
        break
      case 0xa1:
        error = decodeRDCleanPathErr(field.value)
        break
      case 0xa2:
        destination = decodeUtf8String(readTlv(field.value, 0))
        break
      case 0xa3:
        proxyAuth = decodeUtf8String(readTlv(field.value, 0))
        break
      case 0xa4:
        serverAuth = decodeUtf8String(readTlv(field.value, 0))
        break
      case 0xa5:
        preconnectionBlob = decodeUtf8String(readTlv(field.value, 0))
        break
      case 0xa6:
        x224ConnectionPdu = decodeOctetString(readTlv(field.value, 0))
        break
      case 0xa7: {
        const seq = readTlv(field.value, 0)
        if (seq.tag !== TAG_SEQUENCE) {
          throw new Error('server_cert_chain must be a SEQUENCE')
        }
        const certs: Buffer[] = []
        let cPos = 0
        while (cPos < seq.value.length) {
          const item = readTlv(seq.value, cPos)
          cPos = item.nextOffset
          certs.push(decodeOctetString(item))
        }
        serverCertChain = certs
        break
      }
      case 0xa9:
        serverAddr = decodeUtf8String(readTlv(field.value, 0))
        break
      default:
        // 忽略未知的可选扩展 tag
        break
    }
  }

  if (version === undefined) {
    throw new Error('RDCleanPathPdu missing required field version')
  }

  return {
    version,
    error,
    destination,
    proxyAuth,
    serverAuth,
    preconnectionBlob,
    x224ConnectionPdu,
    serverCertChain,
    serverAddr
  }
}

export function encodeRDCleanPathPdu(pdu: RDCleanPathPdu): Buffer {
  const fields: Buffer[] = [encodeContextExplicit(0, encodeUnsignedInteger(pdu.version))]

  if (pdu.error !== undefined) {
    fields.push(encodeContextExplicit(1, encodeRDCleanPathErr(pdu.error)))
  }
  if (pdu.destination !== undefined) {
    fields.push(encodeContextExplicit(2, encodeUtf8String(pdu.destination)))
  }
  if (pdu.proxyAuth !== undefined) {
    fields.push(encodeContextExplicit(3, encodeUtf8String(pdu.proxyAuth)))
  }
  if (pdu.serverAuth !== undefined) {
    fields.push(encodeContextExplicit(4, encodeUtf8String(pdu.serverAuth)))
  }
  if (pdu.preconnectionBlob !== undefined) {
    fields.push(encodeContextExplicit(5, encodeUtf8String(pdu.preconnectionBlob)))
  }
  if (pdu.x224ConnectionPdu !== undefined) {
    fields.push(encodeContextExplicit(6, encodeOctetString(pdu.x224ConnectionPdu)))
  }
  if (pdu.serverCertChain !== undefined) {
    const certItems = pdu.serverCertChain.map((c) => encodeOctetString(c))
    fields.push(encodeContextExplicit(7, encodeSequence(certItems)))
  }
  if (pdu.serverAddr !== undefined) {
    fields.push(encodeContextExplicit(9, encodeUtf8String(pdu.serverAddr)))
  }

  return encodeSequence(fields)
}

export function buildRDCleanPathResponse(params: {
  serverAddr: string
  x224ConnectionPdu: Buffer
  serverCertChain: Buffer[]
}): Buffer {
  return encodeRDCleanPathPdu({
    version: RDCLEANPATH_VERSION_1,
    x224ConnectionPdu: params.x224ConnectionPdu,
    serverCertChain: params.serverCertChain,
    serverAddr: params.serverAddr
  })
}

export function buildRDCleanPathError(
  errorCode: number,
  extra?: {
    httpStatusCode?: number
    wsaLastError?: number
    tlsAlertCode?: number
    x224ConnectionPdu?: Buffer
  }
): Buffer {
  return encodeRDCleanPathPdu({
    version: RDCLEANPATH_VERSION_1,
    error: {
      errorCode,
      httpStatusCode: extra?.httpStatusCode,
      wsaLastError: extra?.wsaLastError,
      tlsAlertCode: extra?.tlsAlertCode
    },
    x224ConnectionPdu: extra?.x224ConnectionPdu
  })
}

// ----- TPKT / X.224 协商结果解析 -----

export interface X224NegotiationResult {
  kind: 'response' | 'failure' | 'none'
  /** 仅当 kind === 'response' 时有效；0 = PROTOCOL_RDP, 1 = SSL, 2 = HYBRID, 8 = HYBRID_EX */
  selectedProtocol?: number
  /** 仅当 kind === 'failure' 时有效 */
  failureCode?: number
}

/**
 * 解析服务端 X.224 Connection Confirm 里的 RDP Negotiation 结构（MS-RDPBCGR 2.2.1.2）
 */
export function parseX224ConfirmNegotiation(tpkt: Buffer): X224NegotiationResult {
  // TPKT(4) + X.224 CC 固定头(7) = 11 字节
  if (tpkt.length < 11) {
    return { kind: 'none' }
  }
  // 校验 TPKT v3 与 X.224 CC (0xD0)
  if (tpkt[0] !== 0x03 || (tpkt[5] & 0xf0) !== 0xd0) {
    return { kind: 'none' }
  }
  // 附加协商结构体至少 8 字节：type(1) + flags(1) + length(2 LE = 8) + value(4 LE)
  if (tpkt.length < 19) {
    return { kind: 'none' }
  }
  const negType = tpkt[11]
  const negLen = tpkt.readUInt16LE(13)
  if (negLen < 8) {
    return { kind: 'none' }
  }
  const value = tpkt.readUInt32LE(15)
  if (negType === 0x02) {
    return { kind: 'response', selectedProtocol: value }
  }
  if (negType === 0x03) {
    return { kind: 'failure', failureCode: value }
  }
  return { kind: 'none' }
}
