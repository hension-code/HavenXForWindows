import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { exportHavenBackup, importHavenBackup } from '../src/main/storage/backup'
import { HavenStore, type SecretCipher } from '../src/main/storage/store'
import {
  decodeEtConnectResponse,
  decodeEtTerminalBuffer,
  encodeEtConnectRequest,
  encodeEtTerminalBuffer,
  encodeEtTerminalInfo,
  ET_CLIENT_SERVER_NONCE_MSB,
  ET_SERVER_CLIENT_NONCE_MSB,
  EtCrypto,
  parseEtBootstrapOutput
} from '../src/main/terminal/etProtocol'
import {
  decodeMoshHostMessage,
  decodeMoshTransportInstruction,
  encodeMoshTransportInstruction,
  encodeMoshUserMessage,
  MOSH_DIRECTION_TO_CLIENT,
  MOSH_DIRECTION_TO_SERVER,
  MOSH_PROTOCOL_VERSION,
  MoshCrypto,
  parseMoshBootstrapOutput
} from '../src/main/terminal/moshProtocol'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Mosh Protocol (AES-128-OCB + Protobuf)', () => {
  it('encrypts/decrypts packets with direction bits and rejects tampering', () => {
    // 16-byte key encoded without trailing == padding (matching mosh-server output)
    const rawKey = Buffer.from('0123456789abcdef', 'ascii')
    const keyBase64Unpadded = rawKey.toString('base64').replace(/=+$/, '')
    const crypto = new MoshCrypto(keyBase64Unpadded)

    const nonceToServer = MOSH_DIRECTION_TO_SERVER | 42n
    const pt = Buffer.from('hello-mosh-ocb', 'utf-8')
    const packet = crypto.encrypt(nonceToServer, pt)
    const decoded = crypto.decrypt(packet)
    expect(decoded.nonceVal).toBe(nonceToServer)
    expect(decoded.plaintext.toString('utf-8')).toBe('hello-mosh-ocb')

    const nonceToClient = MOSH_DIRECTION_TO_CLIENT | 7n
    const packet2 = crypto.encrypt(nonceToClient, pt)
    const decoded2 = crypto.decrypt(packet2)
    expect((decoded2.nonceVal & MOSH_DIRECTION_TO_CLIENT) !== 0n).toBe(true)

    // Tamper 1 byte -> must fail authentication
    const tampered = Buffer.from(packet)
    tampered[tampered.length - 1] ^= 0xff
    expect(() => crypto.decrypt(tampered)).toThrow()
  })

  it('encodes/decodes TransportInstruction, UserMessage, HostMessage and bootstrap line', () => {
    const userDiff = encodeMoshUserMessage([
      { type: 'keystroke', byte: 0x61 },
      { type: 'resize', width: 120, height: 40 }
    ])
    expect(userDiff.length).toBeGreaterThan(0)

    const instBytes = encodeMoshTransportInstruction({
      protocolVersion: MOSH_PROTOCOL_VERSION,
      oldNum: 1n,
      newNum: 3n,
      ackNum: 5n,
      throwawayNum: 5n,
      diff: userDiff
    })
    const parsed = decodeMoshTransportInstruction(instBytes)
    expect(parsed.protocolVersion).toBe(MOSH_PROTOCOL_VERSION)
    expect(parsed.oldNum).toBe(1n)
    expect(parsed.newNum).toBe(3n)
    expect(parsed.ackNum).toBe(5n)
    expect(parsed.diff?.equals(userDiff)).toBe(true)

    // Construct a HostMessage containing one HostBytes.hoststring ("hi!")
    const hostBytesField = Buffer.concat([Buffer.from([0x22, 0x03]), Buffer.from('hi!')])
    const instField = Buffer.concat([Buffer.from([0x12, hostBytesField.length]), hostBytesField])
    const hostMsg = Buffer.concat([Buffer.from([0x0a, instField.length]), instField])
    const outputs = decodeMoshHostMessage(hostMsg)
    expect(outputs).toHaveLength(1)
    expect(outputs[0].toString('utf-8')).toBe('hi!')

    const boot = parseMoshBootstrapOutput('\nMOSH CONNECT 60001 4NeCCgvZFe2RnPgrcU1PQw\n')
    expect(boot).toEqual({ port: 60001, key: '4NeCCgvZFe2RnPgrcU1PQw' })
  })
})

describe('Eternal Terminal Protocol (XSalsa20-Poly1305 + Wire)', () => {
  it('encrypts/decrypts sequential packets with incrementing nonces and detects tampering', () => {
    const key = Buffer.from('0123456789abcdef0123456789abcdef', 'ascii')
    const clientWriter = new EtCrypto(key, ET_CLIENT_SERVER_NONCE_MSB)
    const serverReader = new EtCrypto(key, ET_CLIENT_SERVER_NONCE_MSB)
    const wrongDirReader = new EtCrypto(key, ET_SERVER_CLIENT_NONCE_MSB)

    const c1 = clientWriter.encrypt(Buffer.from('frame-1'))
    const c2 = clientWriter.encrypt(Buffer.from('frame-2'))
    expect(c1.equals(c2)).toBe(false)

    expect(serverReader.decrypt(c1).toString('utf-8')).toBe('frame-1')
    expect(serverReader.decrypt(c2).toString('utf-8')).toBe('frame-2')
    expect(() => wrongDirReader.decrypt(c1)).toThrow()
  })

  it('encodes/decodes ET protobuf messages and parses IDPASSKEY bootstrap', () => {
    const req = encodeEtConnectRequest('XXX1234567890123', 6)
    expect(req.includes(Buffer.from('XXX1234567890123'))).toBe(true)

    // status = 1 (NEW_CLIENT)
    const resp = decodeEtConnectResponse(Buffer.from([0x08, 0x01]))
    expect(resp.status).toBe(1)

    const tb = encodeEtTerminalBuffer(Buffer.from('ls -la\n'))
    expect(decodeEtTerminalBuffer(tb).toString('utf-8')).toBe('ls -la\n')

    const info = encodeEtTerminalInfo(30, 120)
    expect(info.length).toBeGreaterThan(4)

    const boot = parseEtBootstrapOutput(
      'something\nIDPASSKEY:XXX1234567890123/0123456789abcdef0123456789abcdef\n'
    )
    expect(boot.clientId).toBe('XXX1234567890123')
    expect(boot.passkey).toBe('0123456789abcdef0123456789abcdef')
  })
})

describe('v1.1.0 Backup Roundtrip (SMB / Mosh / ET fields)', () => {
  it('preserves SMB, Mosh, and ET configuration fields across backup export/import', () => {
    const dir = mkdtempSync(join(tmpdir(), 'havenx-v11-'))
    tempDirs.push(dir)
    const cipher: SecretCipher = {
      encrypt: (p) => `DPAPI$${Buffer.from(p).toString('base64')}`,
      decrypt: (s) => (s.startsWith('DPAPI$') ? Buffer.from(s.slice(6), 'base64').toString() : s)
    }

    const src = new HavenStore(join(dir, 'src.json'), cipher)
    src.saveProfile({
      id: 'et-1',
      label: 'ET Box',
      host: '10.0.0.5',
      port: 22,
      username: 'dev',
      authType: 'PASSWORD',
      sshPassword: 'pw',
      colorTag: 1,
      sortOrder: 0,
      connectionType: 'SSH',
      vncSshForward: true,
      rdpPort: 3389,
      rdpSshForward: false,
      useMosh: false,
      useEternalTerminal: true,
      etPort: 2029
    })
    src.saveProfile({
      id: 'smb-1',
      label: 'NAS Share',
      host: '192.168.1.50',
      port: 22,
      username: 'nasuser',
      authType: 'PASSWORD',
      colorTag: 3,
      sortOrder: 1,
      connectionType: 'SMB',
      vncSshForward: false,
      rdpPort: 3389,
      rdpSshForward: false,
      smbPort: 445,
      smbShare: 'Media',
      smbDomain: 'HOME',
      smbPassword: 'nas-secret-password',
      smbSshForward: true,
      smbSshProfileId: 'et-1'
    })

    const blob = exportHavenBackup(src, 'sync-pass-v11')
    const dst = new HavenStore(join(dir, 'dst.json'), cipher)
    const res = importHavenBackup(dst, blob, 'sync-pass-v11')
    expect(res.errors).toEqual([])

    const et = dst.getProfile('et-1')!
    expect(et.useEternalTerminal).toBe(true)
    expect(et.etPort).toBe(2029)

    const smb = dst.getProfile('smb-1')!
    expect(smb.connectionType).toBe('SMB')
    expect(smb.smbShare).toBe('Media')
    expect(smb.smbDomain).toBe('HOME')
    expect(smb.smbPassword).toBe('nas-secret-password')
    expect(smb.smbSshForward).toBe(true)
  })
})
