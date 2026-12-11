import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decryptBackupPayload,
  encryptBackupPayload,
  exportHavenBackup,
  importHavenBackup
} from '../src/main/storage/backup'
import { HavenStore, type SecretCipher } from '../src/main/storage/store'
import { generateSshKeyPair, importSshPrivateKey } from '../src/main/ssh/keyService'
import { moveVisibleItemInOrder } from '../src/shared/profileOrder'

const tempDirs: string[] = []

function makeTempStore(): { store: HavenStore; filePath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'havenx-test-'))
  tempDirs.push(dir)
  const filePath = join(dir, 'data.json')
  const testCipher: SecretCipher = {
    encrypt: (plain) => `DPAPI$${Buffer.from(plain, 'utf-8').toString('base64')}`,
    decrypt: (stored) =>
      stored.startsWith('DPAPI$')
        ? Buffer.from(stored.slice(6), 'base64').toString('utf-8')
        : stored
  }
  return { store: new HavenStore(filePath, testCipher), filePath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SSH Key Service', () => {
  it('generates Ed25519, RSA-2048 and ECDSA-256 keys with valid OpenSSH public keys & fingerprints', () => {
    const ed = generateSshKeyPair('my-ed25519', 'ED25519')
    expect(ed.keyType).toBe('ED25519')
    expect(ed.publicKeyOpenSsh.startsWith('ssh-ed25519 ')).toBe(true)
    expect(ed.fingerprintSha256.startsWith('SHA256:')).toBe(true)
    expect(ed.privateKeyBase64).toBeTruthy()

    const rsa = generateSshKeyPair('my-rsa', 'RSA_2048')
    expect(rsa.keyType).toBe('RSA')
    expect(rsa.publicKeyOpenSsh.startsWith('ssh-rsa ')).toBe(true)

    const ecdsa = generateSshKeyPair('my-ecdsa', 'ECDSA_256')
    expect(ecdsa.keyType).toBe('ECDSA')
    expect(ecdsa.publicKeyOpenSsh.startsWith('ecdsa-sha2-nistp256 ')).toBe(true)
  })

  it('re-imports generated private key with identical SHA-256 fingerprint', () => {
    const original = generateSshKeyPair('roundtrip', 'ED25519')
    const pem = Buffer.from(original.privateKeyBase64!, 'base64').toString('utf-8')
    const imported = importSshPrivateKey('imported-copy', pem)
    expect(imported.fingerprintSha256).toBe(original.fingerprintSha256)
    expect(imported.keyType).toBe('ED25519')
  })
})

describe('HavenStore encryption & app lock', () => {
  it('encrypts secrets at rest and hides private keys in renderer snapshot', () => {
    const { store, filePath } = makeTempStore()
    const key = generateSshKeyPair('prod-key', 'ED25519')
    store.saveKey(key)
    store.saveProfile({
      id: 'p1',
      label: 'Prod',
      host: '10.0.0.1',
      port: 22,
      username: 'ubuntu',
      sshPassword: 'super-secret-password',
      authType: 'PASSWORD',
      keyId: null,
      colorTag: 0,
      lastConnected: null,
      sortOrder: 0,
      connectionType: 'SSH',
      jumpProfileId: null,
      sshOptions: null,
      vncPort: 5900,
      vncPassword: null,
      vncSshForward: true,
      sessionManager: null,
      rdpPort: 3389,
      rdpUsername: null,
      rdpDomain: null,
      rdpPassword: null,
      rdpSshForward: false,
      rdpSshProfileId: null
    })

    const rawFile = readFileSync(filePath, 'utf-8')
    expect(rawFile).not.toContain('super-secret-password')
    expect(rawFile).toContain('DPAPI$')

    const snap = store.getSnapshot()
    expect(snap.keys[0].privateKeyBase64).toBeUndefined()
    expect(snap.profiles[0].sshPassword).toBe('super-secret-password')

    store.setAppLockPassword('unlock-me-123')
    expect(store.verifyAppLockPassword('unlock-me-123')).toBe(true)
    expect(store.verifyAppLockPassword('wrong-password')).toBe(false)

    // RDP 自动同步阈值默认 50 MB，上限 256 MB
    expect(store.getSettings().rdpAutoSyncMaxMB).toBe(50)
    expect(store.updateSettings({ rdpAutoSyncMaxMB: 1024 }).rdpAutoSyncMaxMB).toBe(256)
    expect(store.updateSettings({ rdpAutoSyncMaxMB: 0 }).rdpAutoSyncMaxMB).toBe(0)
  })
})

describe('HAVEN_BACKUP_V1 Compatibility', () => {
  it('uses HAVEN_BACKUP_V1 magic header and fails on wrong password', () => {
    const plain = Buffer.from('{"version":1,"hello":"world"}', 'utf-8')
    const encrypted = encryptBackupPayload(plain, 'correct-horse')
    expect(encrypted.subarray(0, 15).toString('ascii')).toBe('HAVEN_BACKUP_V1')
    expect(decryptBackupPayload(encrypted, 'correct-horse').toString('utf-8')).toBe(
      plain.toString('utf-8')
    )
    expect(() => decryptBackupPayload(encrypted, 'wrong-password')).toThrow()
  })

  it('roundtrips full store data across two independent stores', () => {
    const { store: source } = makeTempStore()
    const key = generateSshKeyPair('sync-key', 'ED25519')
    source.saveKey(key)
    source.saveProfile({
      id: 'ssh-1',
      label: 'Server A',
      host: 'example.com',
      port: 2222,
      username: 'admin',
      sshPassword: null,
      authType: 'KEY',
      keyId: key.id,
      colorTag: 2,
      lastConnected: 1700000000000,
      sortOrder: 0,
      connectionType: 'SSH',
      jumpProfileId: null,
      sshOptions: null,
      vncPort: 5900,
      vncPassword: null,
      vncSshForward: true,
      sessionManager: 'TMUX',
      rdpPort: 3389,
      rdpUsername: null,
      rdpDomain: null,
      rdpPassword: null,
      rdpSshForward: false,
      rdpSshProfileId: null
    })
    source.savePortForward({
      id: 'pf-1',
      profileId: 'ssh-1',
      type: 'LOCAL',
      bindAddress: '127.0.0.1',
      bindPort: 8080,
      targetHost: '127.0.0.1',
      targetPort: 80,
      enabled: true
    })
    source.upsertKnownHost({
      hostname: 'example.com',
      port: 2222,
      keyType: 'ssh-ed25519',
      publicKeyBase64: 'AAAA',
      fingerprint: 'SHA256:testfp',
      firstSeen: 1700000000000
    })
    source.updateSettings({ terminalColorScheme: 'DRACULA', terminalFontSize: 16 })

    const blob = exportHavenBackup(source, 'backup-pass-2026')

    const { store: target } = makeTempStore()
    const result = importHavenBackup(target, blob, 'backup-pass-2026')

    expect(result.errors).toEqual([])
    expect(result.count).toBeGreaterThanOrEqual(5)
    expect(target.getProfiles()[0].host).toBe('example.com')
    expect(target.getProfiles()[0].sessionManager).toBe('TMUX')
    expect(target.getAllKeysWithPrivate()[0].fingerprintSha256).toBe(key.fingerprintSha256)
    expect(target.getPortForwards('ssh-1')[0].bindPort).toBe(8080)
    expect(target.getKnownHosts()[0].fingerprint).toBe('SHA256:testfp')
    expect(target.getSettings().terminalColorScheme).toBe('DRACULA')
    expect(target.getSettings().terminalFontSize).toBe(16)
  })
})

describe('Profile Drag Reordering', () => {
  it('persists arbitrary profile order via reorderProfiles and tolerates partial/unknown IDs', () => {
    const { store, filePath } = makeTempStore()
    const makeProfile = (id: string, sortOrder: number) => ({
      id,
      label: id.toUpperCase(),
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      sshPassword: null,
      authType: 'PASSWORD' as const,
      keyId: null,
      colorTag: 0,
      lastConnected: null,
      sortOrder,
      connectionType: 'SSH' as const,
      jumpProfileId: null,
      sshOptions: null,
      vncPort: 5900,
      vncPassword: null,
      vncSshForward: true,
      sessionManager: null,
      rdpPort: 3389,
      rdpUsername: null,
      rdpDomain: null,
      rdpPassword: null,
      rdpSshForward: false,
      rdpSshProfileId: null
    })

    store.saveProfile(makeProfile('p1', 0))
    store.saveProfile(makeProfile('p2', 1))
    store.saveProfile(makeProfile('p3', 2))
    store.saveProfile(makeProfile('p4', 3))

    store.reorderProfiles(['p3', 'p1', 'p4', 'p2'])
    expect(store.getProfiles().map((p) => [p.id, p.sortOrder])).toEqual([
      ['p3', 0],
      ['p1', 1],
      ['p4', 2],
      ['p2', 3]
    ])

    // 重新从磁盘加载验证持久化
    const reloaded = new HavenStore(filePath, { encrypt: (v) => v, decrypt: (v) => v })
    expect(reloaded.getProfiles().map((p) => p.id)).toEqual(['p3', 'p1', 'p4', 'p2'])

    // 传入部分 ID、重复 ID 和不存在的 ID 时不丢失数据且保持剩余项原顺序
    reloaded.reorderProfiles(['unknown', 'p2', 'p2', 'p4'])
    expect(reloaded.getProfiles().map((p) => [p.id, p.sortOrder])).toEqual([
      ['p2', 0],
      ['p4', 1],
      ['p3', 2],
      ['p1', 3]
    ])
  })

  it('reorders visible subset while preserving hidden item slots', () => {
    const all = ['ssh-1', 'rdp-1', 'ssh-2', 'vnc-1', 'ssh-3']
    const visible = ['ssh-1', 'ssh-2', 'ssh-3']

    expect(moveVisibleItemInOrder(all, visible, 'ssh-3', 'ssh-1')).toEqual([
      'ssh-3',
      'rdp-1',
      'ssh-1',
      'vnc-1',
      'ssh-2'
    ])
    expect(moveVisibleItemInOrder(all, visible, 'ssh-1', 'ssh-3')).toEqual([
      'ssh-2',
      'rdp-1',
      'ssh-3',
      'vnc-1',
      'ssh-1'
    ])
    expect(moveVisibleItemInOrder(all, visible, 'ssh-2', 'ssh-2')).toEqual(all)
  })
})
