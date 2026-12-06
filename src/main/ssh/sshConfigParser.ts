import { randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { basename, isAbsolute, join } from 'path'
import type { ConnectionProfile } from '@shared/types'
import { importSshPrivateKey } from './keyService'
import type { HavenStore } from '../storage/store'

export interface ParsedSshConfigEntry {
  alias: string
  hostName: string
  port: number
  user: string
  identityFile?: string
  proxyJump?: string
}

/**
 * 解析标准 OpenSSH config 文本（支持 Host / HostName / User / Port / IdentityFile / ProxyJump）。
 * 自动跳过含通配符 (* / ?) 的全局匹配段。
 */
export function parseOpenSshConfig(content: string): ParsedSshConfigEntry[] {
  const entries: ParsedSshConfigEntry[] = []
  let currentAliases: string[] = []
  let currentProps: Record<string, string> = {}

  const flush = (): void => {
    for (const alias of currentAliases) {
      if (!alias || alias.includes('*') || alias.includes('?') || alias.startsWith('!')) continue
      const hostName = currentProps['hostname'] || alias
      const portNum = Number(currentProps['port'])
      entries.push({
        alias,
        hostName,
        port: Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 22,
        user: currentProps['user'] || '',
        identityFile: currentProps['identityfile'],
        proxyJump: currentProps['proxyjump']
      })
    }
    currentAliases = []
    currentProps = {}
  }

  for (const rawLine of content.split(/\r?\n/)) {
    // 去掉行尾注释（简单忽略 # 后内容）
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue

    const match = /^([a-zA-Z]+)(?:\s+|\s*=\s*)(.+)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const rawVal = match[2].trim().replace(/^"(.*)"$/, '$1')

    if (key === 'host') {
      flush()
      currentAliases = rawVal.split(/\s+/).filter(Boolean)
    } else if (currentAliases.length > 0 && !(key in currentProps)) {
      // OpenSSH 遵循 first-match-wins 规则
      currentProps[key] = rawVal
    }
  }
  flush()
  return entries
}

function resolveTildePath(p: string): string {
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return join(homedir(), p.slice(2))
  }
  return isAbsolute(p) ? p : join(homedir(), '.ssh', p)
}

export function importSshConfigIntoStore(
  store: HavenStore,
  content: string
): { importedCount: number; skippedCount: number } {
  const parsed = parseOpenSshConfig(content)
  if (parsed.length === 0) return { importedCount: 0, skippedCount: 0 }

  const existing = store.getProfiles()
  const existingKeys = new Set(
    existing
      .filter((p) => p.connectionType === 'SSH')
      .map((p) => `${p.label.toLowerCase()}|${p.host.toLowerCase()}|${p.port}`)
  )
  const aliasToProfileId = new Map<string, string>()
  for (const p of existing) {
    if (p.connectionType === 'SSH') {
      aliasToProfileId.set(p.label.toLowerCase(), p.id)
    }
  }

  const importedKeyCache = new Map<string, string>()
  const createdList: Array<{ entry: ParsedSshConfigEntry; profile: ConnectionProfile }> = []
  let skippedCount = 0

  for (const entry of parsed) {
    const dedupeKey = `${entry.alias.toLowerCase()}|${entry.hostName.toLowerCase()}|${entry.port}`
    if (existingKeys.has(dedupeKey)) {
      skippedCount++
      continue
    }

    let boundKeyId: string | null = null
    if (entry.identityFile) {
      const fullKeyPath = resolveTildePath(entry.identityFile)
      if (importedKeyCache.has(fullKeyPath)) {
        boundKeyId = importedKeyCache.get(fullKeyPath)!
      } else if (existsSync(fullKeyPath)) {
        try {
          const rawKey = readFileSync(fullKeyPath)
          const keyRec = importSshPrivateKey(basename(fullKeyPath), rawKey)
          // 如果指纹已存在则复用已有密钥
          const sameFp = store
            .getAllKeysWithPrivate()
            .find((k) => k.fingerprintSha256 === keyRec.fingerprintSha256)
          if (sameFp) {
            boundKeyId = sameFp.id
          } else {
            store.saveKey(keyRec)
            boundKeyId = keyRec.id
          }
          importedKeyCache.set(fullKeyPath, boundKeyId)
        } catch {
          // 带口令私钥或无法解析的密钥文件跳过自动绑定，仍正常导入主机配置
        }
      }
    }

    const profile: ConnectionProfile = {
      id: randomUUID(),
      label: entry.alias,
      host: entry.hostName,
      port: entry.port,
      username: entry.user || process.env.USERNAME || 'root',
      sshPassword: null,
      authType: boundKeyId ? 'KEY' : 'PASSWORD',
      keyId: boundKeyId,
      colorTag: 0,
      lastConnected: null,
      sortOrder: existing.length + createdList.length,
      connectionType: 'SSH',
      jumpProfileId: null,
      sshOptions: null,
      vncPort: 5900,
      vncPassword: null,
      vncSshForward: true,
      sessionManager: null,
      useMosh: false,
      useEternalTerminal: false,
      etPort: 2022,
      rdpPort: 3389,
      rdpUsername: null,
      rdpDomain: null,
      rdpPassword: null,
      rdpSshForward: false,
      rdpSshProfileId: null,
      smbPort: 445,
      smbShare: null,
      smbDomain: null,
      smbPassword: null,
      smbSshForward: false,
      smbSshProfileId: null,
      smbRequireEncryption: false
    }

    aliasToProfileId.set(entry.alias.toLowerCase(), profile.id)
    existingKeys.add(dedupeKey)
    createdList.push({ entry, profile })
  }

  // 二次遍历解析 ProxyJump 跳板机引用
  for (const item of createdList) {
    if (item.entry.proxyJump) {
      const jumpAlias = item.entry.proxyJump.split(',')[0].trim().split('@').pop()?.toLowerCase()
      if (jumpAlias && aliasToProfileId.has(jumpAlias)) {
        item.profile.jumpProfileId = aliasToProfileId.get(jumpAlias)!
      }
    }
    store.saveProfile(item.profile)
  }

  return { importedCount: createdList.length, skippedCount }
}
