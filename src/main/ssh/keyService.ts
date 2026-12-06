import { createHash, randomUUID } from 'crypto'
import { utils as sshUtils, type ParsedKey } from 'ssh2'
import type { SshKeyRecord } from '@shared/types'

export type GenerateKeyAlgorithm = 'ED25519' | 'RSA_2048' | 'RSA_4096' | 'ECDSA_256' | 'ECDSA_384'

export function computeSha256Fingerprint(publicKeySshBytes: Buffer): string {
  const hash = createHash('sha256').update(publicKeySshBytes).digest('base64').replace(/=+$/, '')
  return `SHA256:${hash}`
}

export function extractKeyTypeFromBlob(blob: Buffer): string {
  if (blob.length < 4) return 'unknown'
  const len = blob.readUInt32BE(0)
  if (4 + len > blob.length) return 'unknown'
  return blob.subarray(4, 4 + len).toString('ascii')
}

function normalizeDisplayType(sshType: string): string {
  if (sshType.includes('ed25519')) return 'ED25519'
  if (sshType.includes('rsa')) return 'RSA'
  if (sshType.includes('ecdsa')) return 'ECDSA'
  return sshType.toUpperCase()
}

export function generateSshKeyPair(label: string, algorithm: GenerateKeyAlgorithm): SshKeyRecord {
  const comment = label.trim() || 'havenx-windows'
  let lastError: Error | null = null

  for (let attempt = 0; attempt < 4; attempt++) {
    let pair: { public: string; private: string }
    switch (algorithm) {
      case 'ED25519':
        pair = sshUtils.generateKeyPairSync('ed25519', { comment })
        break
      case 'RSA_2048':
        pair = sshUtils.generateKeyPairSync('rsa', { bits: 2048, comment })
        break
      case 'RSA_4096':
        pair = sshUtils.generateKeyPairSync('rsa', { bits: 4096, comment })
        break
      case 'ECDSA_256':
        pair = sshUtils.generateKeyPairSync('ecdsa', { bits: 256, comment })
        break
      case 'ECDSA_384':
        pair = sshUtils.generateKeyPairSync('ecdsa', { bits: 384, comment })
        break
    }

    const parsed = sshUtils.parseKey(pair.private)
    if (parsed instanceof Error) {
      lastError = parsed
      continue
    }
    const keyObj: ParsedKey = Array.isArray(parsed) ? parsed[0] : parsed
    const pubBlob = keyObj.getPublicSSH()
    const fingerprintSha256 = computeSha256Fingerprint(pubBlob)
    const publicKeyOpenSsh = `${keyObj.type} ${pubBlob.toString('base64')} ${comment}`

    return {
      id: randomUUID(),
      label: comment,
      keyType: normalizeDisplayType(keyObj.type),
      privateKeyBase64: Buffer.from(pair.private, 'utf-8').toString('base64'),
      publicKeyOpenSsh,
      fingerprintSha256,
      createdAt: Date.now()
    }
  }

  throw new Error(`Failed to parse generated key: ${lastError?.message ?? 'unknown error'}`)
}

export function importSshPrivateKey(
  label: string,
  privateKeyRaw: string | Buffer,
  passphrase?: string
): SshKeyRecord {
  const parsed = sshUtils.parseKey(privateKeyRaw, passphrase || undefined)
  if (parsed instanceof Error) {
    throw new Error(parsed.message)
  }
  const keyObj: ParsedKey = Array.isArray(parsed) ? parsed[0] : parsed
  const pubBlob = keyObj.getPublicSSH()
  const fingerprintSha256 = computeSha256Fingerprint(pubBlob)
  const comment = label.trim() || keyObj.comment || 'imported-key'
  const publicKeyOpenSsh = `${keyObj.type} ${pubBlob.toString('base64')} ${comment}`

  // 若导入时带口令，导出未加密 OpenSSH 私钥后交由 DPAPI 统一加密保存，免除每次连接重复输入口令
  const unencryptedPem = keyObj.getPrivatePEM()
  const storedPrivate = unencryptedPem
    ? Buffer.from(unencryptedPem, 'utf-8')
    : Buffer.isBuffer(privateKeyRaw)
      ? privateKeyRaw
      : Buffer.from(privateKeyRaw, 'utf-8')

  return {
    id: randomUUID(),
    label: comment,
    keyType: normalizeDisplayType(keyObj.type),
    privateKeyBase64: storedPrivate.toString('base64'),
    publicKeyOpenSsh,
    fingerprintSha256,
    createdAt: Date.now()
  }
}
