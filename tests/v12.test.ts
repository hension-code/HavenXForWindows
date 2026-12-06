import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { importSshConfigIntoStore, parseOpenSshConfig } from '../src/main/ssh/sshConfigParser'
import { HavenStore, type SecretCipher } from '../src/main/storage/store'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('OpenSSH Config Parser & Importer', () => {
  const sampleConfig = `
# Global wildcard should be skipped
Host *
  ServerAliveInterval 60

Host bastion
  HostName 203.0.113.10
  User ops
  Port 2222

Host app-prod
  HostName 10.20.0.15
  User deploy
  ProxyJump bastion
`

  it('parses Host blocks, skips wildcards, and preserves ProxyJump', () => {
    const parsed = parseOpenSshConfig(sampleConfig)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({
      alias: 'bastion',
      hostName: '203.0.113.10',
      user: 'ops',
      port: 2222
    })
    expect(parsed[1]).toMatchObject({
      alias: 'app-prod',
      hostName: '10.20.0.15',
      user: 'deploy',
      port: 22,
      proxyJump: 'bastion'
    })
  })

  it('imports into HavenStore, links ProxyJump IDs, and deduplicates on re-import', () => {
    const dir = mkdtempSync(join(tmpdir(), 'havenx-v12-'))
    tempDirs.push(dir)
    const cipher: SecretCipher = { encrypt: (p) => p, decrypt: (s) => s }
    const store = new HavenStore(join(dir, 'data.json'), cipher)

    const first = importSshConfigIntoStore(store, sampleConfig)
    expect(first).toEqual({ importedCount: 2, skippedCount: 0 })

    const profiles = store.getProfiles()
    const bastion = profiles.find((p) => p.label === 'bastion')!
    const appProd = profiles.find((p) => p.label === 'app-prod')!
    expect(bastion.port).toBe(2222)
    expect(appProd.jumpProfileId).toBe(bastion.id)

    const second = importSshConfigIntoStore(store, sampleConfig)
    expect(second).toEqual({ importedCount: 0, skippedCount: 2 })
  })
})

describe('Connection Audit Logs', () => {
  it('records, trims to 100 entries, and clears connection logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'havenx-logs-'))
    tempDirs.push(dir)
    const cipher: SecretCipher = { encrypt: (p) => p, decrypt: (s) => s }
    const store = new HavenStore(join(dir, 'data.json'), cipher)

    for (let i = 0; i < 115; i++) {
      store.addConnectionLog({
        label: `Host-${i}`,
        host: `10.0.0.${i % 255}:22`,
        protocol: 'SSH',
        status: i % 5 === 0 ? 'failed' : 'connected',
        message: i % 5 === 0 ? 'Timeout' : undefined
      })
    }

    const snap = store.getSnapshot()
    expect(snap.connectionLogs).toHaveLength(100)
    expect(snap.connectionLogs[0].label).toBe('Host-114')

    store.clearConnectionLogs()
    expect(store.getSnapshot().connectionLogs).toHaveLength(0)
  })
})
