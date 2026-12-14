import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import {
  DEFAULT_APP_SETTINGS,
  normalizeAppLockMode,
  normalizeLockTimeout,
  normalizeRdpAutoSyncMaxMB,
  normalizeTerminalLocalEchoMode,
  type AppSettings,
  type ConnectionLogRecord,
  type ConnectionProfile,
  type HavenStoreSnapshot,
  type KnownHostRecord,
  type PortForwardRule,
  type SnippetRecord,
  type SshKeyRecord,
  type TransferTask
} from '@shared/types'

const ENC_PREFIX = 'DPAPI$'

export interface SecretCipher {
  encrypt(plain: string): string
  decrypt(stored: string): string
}

function createElectronCipher(): SecretCipher {
  return {
    encrypt(plain: string): string {
      if (!plain) return plain
      try {
        if (safeStorage.isEncryptionAvailable()) {
          const buf = safeStorage.encryptString(plain)
          return ENC_PREFIX + buf.toString('base64')
        }
      } catch {
        // Fallback when OS keystore unavailable
      }
      return plain
    },
    decrypt(stored: string): string {
      if (!stored || !stored.startsWith(ENC_PREFIX)) return stored
      try {
        const buf = Buffer.from(stored.slice(ENC_PREFIX.length), 'base64')
        return safeStorage.decryptString(buf)
      } catch {
        return ''
      }
    }
  }
}

interface PersistedData {
  version: number
  profiles: ConnectionProfile[]
  keys: SshKeyRecord[]
  knownHosts: KnownHostRecord[]
  portForwards: PortForwardRule[]
  snippets: SnippetRecord[]
  settings: AppSettings
  transferHistory: TransferTask[]
  connectionLogs: ConnectionLogRecord[]
}

const DEFAULT_SNIPPETS: SnippetRecord[] = [
  { id: 'builtin-1', name: 'System Info', command: 'uname -a && uptime', autoReturn: true, sortOrder: 0 },
  { id: 'builtin-2', name: 'Disk Usage', command: 'df -h', autoReturn: true, sortOrder: 1 },
  { id: 'builtin-3', name: 'Docker PS', command: 'docker ps', autoReturn: true, sortOrder: 2 }
]

export class HavenStore {
  private readonly filePath: string
  private readonly cipher: SecretCipher
  private data: PersistedData

  constructor(customFilePath?: string, customCipher?: SecretCipher) {
    this.filePath = customFilePath ?? join(app.getPath('userData'), 'havenx-data.json')
    this.cipher = customCipher ?? createElectronCipher()
    this.data = this.load()
  }

  private createEmpty(): PersistedData {
    return {
      version: 1,
      profiles: [],
      keys: [],
      knownHosts: [],
      portForwards: [],
      snippets: [...DEFAULT_SNIPPETS],
      settings: { ...DEFAULT_APP_SETTINGS },
      transferHistory: [],
      connectionLogs: []
    }
  }

  private encryptSecret(val?: string | null): string | null | undefined {
    if (val === undefined || val === null || val === '') return val
    if (val.startsWith(ENC_PREFIX)) return val
    return this.cipher.encrypt(val)
  }

  private decryptSecret(val?: string | null): string | null | undefined {
    if (val === undefined || val === null || val === '') return val
    return this.cipher.decrypt(val)
  }

  private load(): PersistedData {
    if (!existsSync(this.filePath)) {
      return this.createEmpty()
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as Partial<PersistedData>
      const empty = this.createEmpty()
      const profiles = (raw.profiles ?? []).map((p) => ({
        ...p,
        sshPassword: this.decryptSecret(p.sshPassword),
        vncPassword: this.decryptSecret(p.vncPassword),
        rdpPassword: this.decryptSecret(p.rdpPassword),
        smbPassword: this.decryptSecret(p.smbPassword)
      }))
      const keys = (raw.keys ?? []).map((k) => ({
        ...k,
        privateKeyBase64: this.decryptSecret(k.privateKeyBase64) ?? ''
      }))
      const rawSettings: Partial<AppSettings> = raw.settings ?? {}
      const hasLegacyPassword = Boolean(rawSettings.appLockHash && rawSettings.appLockSalt)
      const resolvedAppLockMode =
        rawSettings.appLockMode !== undefined
          ? normalizeAppLockMode(rawSettings.appLockMode)
          : hasLegacyPassword
            ? 'PASSWORD'
            : DEFAULT_APP_SETTINGS.appLockMode
      return {
        version: raw.version ?? 1,
        profiles,
        keys,
        knownHosts: raw.knownHosts ?? [],
        portForwards: raw.portForwards ?? [],
        snippets: raw.snippets ?? empty.snippets,
        settings: {
          ...DEFAULT_APP_SETTINGS,
          ...rawSettings,
          appLockMode: resolvedAppLockMode,
          appLockTimeout: normalizeLockTimeout(
            rawSettings.appLockTimeout ?? DEFAULT_APP_SETTINGS.appLockTimeout
          ),
          appLockOnSystemLock:
            typeof rawSettings.appLockOnSystemLock === 'boolean'
              ? rawSettings.appLockOnSystemLock
              : DEFAULT_APP_SETTINGS.appLockOnSystemLock,
          terminalLocalEcho: normalizeTerminalLocalEchoMode(
            rawSettings.terminalLocalEcho ?? DEFAULT_APP_SETTINGS.terminalLocalEcho
          ),
          rdpAutoSyncMaxMB: normalizeRdpAutoSyncMaxMB(
            rawSettings.rdpAutoSyncMaxMB ?? DEFAULT_APP_SETTINGS.rdpAutoSyncMaxMB
          )
        },
        transferHistory: raw.transferHistory ?? [],
        connectionLogs: raw.connectionLogs ?? []
      }
    } catch {
      return this.createEmpty()
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    const encryptedPayload: PersistedData = {
      ...this.data,
      profiles: this.data.profiles.map((p) => ({
        ...p,
        sshPassword: this.encryptSecret(p.sshPassword),
        vncPassword: this.encryptSecret(p.vncPassword),
        rdpPassword: this.encryptSecret(p.rdpPassword),
        smbPassword: this.encryptSecret(p.smbPassword)
      })),
      keys: this.data.keys.map((k) => ({
        ...k,
        privateKeyBase64: this.encryptSecret(k.privateKeyBase64) ?? ''
      }))
    }
    writeFileSync(this.filePath, JSON.stringify(encryptedPayload, null, 2), 'utf-8')
  }

  /** 返回发给渲染进程的安全快照（不含 SSH 私钥原始字节） */
  getSnapshot(): HavenStoreSnapshot {
    return {
      profiles: this.getProfiles(),
      keys: this.data.keys.map(({ privateKeyBase64: _omit, ...pub }) => pub),
      knownHosts: [...this.data.knownHosts],
      portForwards: [...this.data.portForwards],
      snippets: [...this.data.snippets].sort((a, b) => a.sortOrder - b.sortOrder),
      settings: {
        ...this.data.settings,
        appLockHasPassword: Boolean(this.data.settings.appLockHash && this.data.settings.appLockSalt),
        appLockHash: undefined,
        appLockSalt: undefined
      },
      transferHistory: [...this.data.transferHistory],
      connectionLogs: [...this.data.connectionLogs]
    }
  }

  // ---- Profiles ----
  getProfiles(): ConnectionProfile[] {
    return [...this.data.profiles].sort((a, b) => a.sortOrder - b.sortOrder)
  }

  getProfile(id: string): ConnectionProfile | undefined {
    return this.data.profiles.find((p) => p.id === id)
  }

  saveProfile(profile: ConnectionProfile): ConnectionProfile {
    const idx = this.data.profiles.findIndex((p) => p.id === profile.id)
    if (idx >= 0) {
      this.data.profiles[idx] = { ...profile }
    } else {
      this.data.profiles.push({ ...profile })
    }
    this.persist()
    return profile
  }

  deleteProfile(id: string): void {
    this.data.profiles = this.data.profiles.filter((p) => p.id !== id)
    // 清理级联的端口转发与跳板机引用
    this.data.portForwards = this.data.portForwards.filter((r) => r.profileId !== id)
    this.data.profiles = this.data.profiles.map((p) => ({
      ...p,
      jumpProfileId: p.jumpProfileId === id ? null : p.jumpProfileId,
      rdpSshProfileId: p.rdpSshProfileId === id ? null : p.rdpSshProfileId,
      smbSshProfileId: p.smbSshProfileId === id ? null : p.smbSshProfileId
    }))
    this.persist()
  }

  reorderProfile(id: string, direction: 'up' | 'down'): void {
    const sorted = this.getProfiles()
    const idx = sorted.findIndex((p) => p.id === id)
    if (idx < 0) return
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1
    if (targetIdx < 0 || targetIdx >= sorted.length) return
    const temp = sorted[idx]
    sorted[idx] = sorted[targetIdx]
    sorted[targetIdx] = temp
    sorted.forEach((p, i) => {
      const ref = this.data.profiles.find((item) => item.id === p.id)
      if (ref) ref.sortOrder = i
    })
    this.persist()
  }

  reorderProfiles(orderedIds: string[]): void {
    const current = this.getProfiles()
    const byId = new Map(current.map((p) => [p.id, p]))
    const seen = new Set<string>()
    const nextOrder: ConnectionProfile[] = []

    for (const id of orderedIds) {
      const profile = byId.get(id)
      if (profile && !seen.has(id)) {
        seen.add(id)
        nextOrder.push(profile)
      }
    }
    for (const profile of current) {
      if (!seen.has(profile.id)) {
        seen.add(profile.id)
        nextOrder.push(profile)
      }
    }

    nextOrder.forEach((p, i) => {
      const ref = this.data.profiles.find((item) => item.id === p.id)
      if (ref) ref.sortOrder = i
    })
    this.persist()
  }

  touchProfileLastConnected(id: string): void {
    const p = this.data.profiles.find((item) => item.id === id)
    if (p) {
      p.lastConnected = Date.now()
      this.persist()
    }
  }

  // ---- SSH Keys ----
  getAllKeysWithPrivate(): SshKeyRecord[] {
    return this.data.keys.map((k) => ({ ...k }))
  }

  getKeyWithPrivate(id: string): SshKeyRecord | undefined {
    return this.data.keys.find((k) => k.id === id)
  }

  saveKey(key: SshKeyRecord): SshKeyRecord {
    const idx = this.data.keys.findIndex((k) => k.id === key.id)
    if (idx >= 0) {
      this.data.keys[idx] = { ...key }
    } else {
      this.data.keys.push({ ...key })
    }
    this.persist()
    const { privateKeyBase64: _omit, ...pub } = key
    return pub
  }

  deleteKey(id: string): void {
    this.data.keys = this.data.keys.filter((k) => k.id !== id)
    this.data.profiles = this.data.profiles.map((p) =>
      p.keyId === id ? { ...p, keyId: null } : p
    )
    this.persist()
  }

  // ---- Known Hosts ----
  getKnownHosts(): KnownHostRecord[] {
    return [...this.data.knownHosts]
  }

  findKnownHost(hostname: string, port: number): KnownHostRecord | undefined {
    return this.data.knownHosts.find((h) => h.hostname === hostname && h.port === port)
  }

  upsertKnownHost(host: KnownHostRecord): void {
    const idx = this.data.knownHosts.findIndex(
      (h) => h.hostname === host.hostname && h.port === host.port
    )
    if (idx >= 0) {
      this.data.knownHosts[idx] = { ...host }
    } else {
      this.data.knownHosts.push({ ...host })
    }
    this.persist()
  }

  deleteKnownHost(hostname: string, port: number): void {
    this.data.knownHosts = this.data.knownHosts.filter(
      (h) => !(h.hostname === hostname && h.port === port)
    )
    this.persist()
  }

  // ---- Port Forward Rules ----
  getPortForwards(profileId?: string): PortForwardRule[] {
    if (!profileId) return [...this.data.portForwards]
    return this.data.portForwards.filter((r) => r.profileId === profileId)
  }

  savePortForward(rule: PortForwardRule): PortForwardRule {
    const idx = this.data.portForwards.findIndex((r) => r.id === rule.id)
    if (idx >= 0) {
      this.data.portForwards[idx] = { ...rule }
    } else {
      this.data.portForwards.push({ ...rule })
    }
    this.persist()
    return rule
  }

  deletePortForward(id: string): void {
    this.data.portForwards = this.data.portForwards.filter((r) => r.id !== id)
    this.persist()
  }

  // ---- Snippets ----
  getSnippets(): SnippetRecord[] {
    return [...this.data.snippets].sort((a, b) => a.sortOrder - b.sortOrder)
  }

  saveSnippet(snippet: SnippetRecord): SnippetRecord {
    const idx = this.data.snippets.findIndex((s) => s.id === snippet.id)
    if (idx >= 0) {
      this.data.snippets[idx] = { ...snippet }
    } else {
      this.data.snippets.push({ ...snippet })
    }
    this.persist()
    return snippet
  }

  deleteSnippet(id: string): void {
    this.data.snippets = this.data.snippets.filter((s) => s.id !== id)
    this.persist()
  }

  // ---- Settings & App Lock ----
  getSettings(): AppSettings {
    return { ...this.data.settings }
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const {
      appLockHash: _h,
      appLockSalt: _s,
      appLockHasPassword: _hp,
      ...safePatch
    } = patch
    if (safePatch.rdpAutoSyncMaxMB !== undefined) {
      safePatch.rdpAutoSyncMaxMB = normalizeRdpAutoSyncMaxMB(safePatch.rdpAutoSyncMaxMB)
    }
    if (safePatch.terminalLocalEcho !== undefined) {
      safePatch.terminalLocalEcho = normalizeTerminalLocalEchoMode(safePatch.terminalLocalEcho)
    }
    if (safePatch.appLockMode !== undefined) {
      safePatch.appLockMode = normalizeAppLockMode(safePatch.appLockMode)
    }
    if (safePatch.appLockTimeout !== undefined) {
      safePatch.appLockTimeout = normalizeLockTimeout(safePatch.appLockTimeout)
    }
    const nextSettings: AppSettings = { ...this.data.settings, ...safePatch }
    if (
      nextSettings.appLockEnabled &&
      nextSettings.appLockMode === 'PASSWORD' &&
      (!nextSettings.appLockHash || !nextSettings.appLockSalt)
    ) {
      nextSettings.appLockEnabled = false
    }
    this.data.settings = nextSettings
    this.persist()
    return this.getSettings()
  }

  setAppLockPassword(password: string | null): void {
    if (!password) {
      if (this.data.settings.appLockMode === 'PASSWORD') {
        this.data.settings.appLockEnabled = false
      }
      this.data.settings.appLockHash = null
      this.data.settings.appLockSalt = null
    } else {
      const salt = randomBytes(16).toString('hex')
      const hash = scryptSync(password, salt, 64).toString('hex')
      this.data.settings.appLockEnabled = true
      this.data.settings.appLockMode = 'PASSWORD'
      this.data.settings.appLockSalt = salt
      this.data.settings.appLockHash = hash
    }
    this.persist()
  }

  verifyAppLockPassword(password: string): boolean {
    const { appLockHash, appLockSalt } = this.data.settings
    if (!appLockHash || !appLockSalt) return true
    const derived = scryptSync(password, appLockSalt, 64)
    const stored = Buffer.from(appLockHash, 'hex')
    if (derived.length !== stored.length) return false
    return timingSafeEqual(derived, stored)
  }

  // ---- Transfer History ----
  recordTransfer(task: TransferTask): void {
    const idx = this.data.transferHistory.findIndex((t) => t.id === task.id)
    if (idx >= 0) {
      this.data.transferHistory[idx] = { ...task }
    } else {
      this.data.transferHistory.unshift({ ...task })
      if (this.data.transferHistory.length > 200) {
        this.data.transferHistory = this.data.transferHistory.slice(0, 200)
      }
    }
    this.persist()
  }

  clearTransferHistory(): void {
    this.data.transferHistory = []
    this.persist()
  }

  // ---- Connection Audit Logs ----
  addConnectionLog(entry: Omit<ConnectionLogRecord, 'id' | 'timestamp'>): void {
    this.data.connectionLogs.unshift({
      ...entry,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now()
    })
    if (this.data.connectionLogs.length > 100) {
      this.data.connectionLogs = this.data.connectionLogs.slice(0, 100)
    }
    this.persist()
  }

  clearConnectionLogs(): void {
    this.data.connectionLogs = []
    this.persist()
  }
}
