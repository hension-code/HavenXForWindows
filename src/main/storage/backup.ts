import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'crypto'
import type {
  AppSettings,
  BackupImportResult,
  ConnectionProfile,
  ConnectionType,
  LanguageMode,
  LockTimeout,
  SessionManagerType,
  TerminalColorSchemeId,
  TerminalFontId,
  ThemeMode
} from '@shared/types'
import type { HavenStore } from './store'

const BACKUP_VERSION = 1
const MAGIC = 'HAVEN_BACKUP_V1'
const MAGIC_BUF = Buffer.from(MAGIC, 'ascii')
const SALT_LENGTH = 16
const IV_LENGTH = 12
const TAG_LENGTH = 16
const PBKDF2_ITERATIONS = 100_000
const KEY_LENGTH = 32

/**
 * 与 Android 版 HavenX (BackupService.kt) 字节级兼容的加密/解密函数：
 * Format: "HAVEN_BACKUP_V1" (15B) + salt (16B) + iv (12B) + ciphertext + gcmTag (16B)
 * KDF: PBKDF2WithHmacSHA256 (100,000 iterations, 256-bit key)
 * Cipher: AES-256-GCM
 */
export function encryptBackupPayload(plaintext: Buffer, password: string): Buffer {
  const salt = randomBytes(SALT_LENGTH)
  const key = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha256')
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([MAGIC_BUF, salt, iv, encrypted, tag])
}

export function decryptBackupPayload(data: Buffer, password: string): Buffer {
  const minLen = MAGIC_BUF.length + SALT_LENGTH + IV_LENGTH + TAG_LENGTH
  if (data.length < minLen) {
    throw new Error('Invalid or truncated Haven backup file')
  }
  const magic = data.subarray(0, MAGIC_BUF.length).toString('ascii')
  if (magic !== MAGIC) {
    throw new Error('Not a Haven backup file (invalid magic header)')
  }
  let offset = MAGIC_BUF.length
  const salt = data.subarray(offset, offset + SALT_LENGTH)
  offset += SALT_LENGTH
  const iv = data.subarray(offset, offset + IV_LENGTH)
  offset += IV_LENGTH
  const ciphertext = data.subarray(offset, data.length - TAG_LENGTH)
  const tag = data.subarray(data.length - TAG_LENGTH)

  const key = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha256')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function normalizeConnectionType(raw: unknown): ConnectionType {
  if (raw === 'VNC' || raw === 'RDP' || raw === 'SSH' || raw === 'SMB') return raw
  return 'SSH'
}

export function exportHavenBackup(store: HavenStore, password: string): Buffer {
  const profiles = store.getProfiles()
  const keys = store.getAllKeysWithPrivate()
  const knownHosts = store.getKnownHosts()
  const portForwards = store.getPortForwards()
  const settings = store.getSettings()

  const payload = {
    version: BACKUP_VERSION,
    created: Date.now(),
    connections: profiles.map((p) => ({
      ...(p.extraFields ?? {}),
      id: p.id,
      label: p.label,
      host: p.host,
      port: p.port,
      username: p.username,
      sshPassword: p.sshPassword ?? null,
      authType: p.authType,
      keyId: p.keyId ?? null,
      colorTag: p.colorTag,
      lastConnected: p.lastConnected ?? null,
      sortOrder: p.sortOrder,
      connectionType: p.connectionType,
      jumpProfileId: p.jumpProfileId ?? null,
      sshOptions: p.sshOptions ?? null,
      vncPort: p.vncPort ?? null,
      vncPassword: p.vncPassword ?? null,
      vncSshForward: p.vncSshForward,
      sessionManager: p.sessionManager ?? null,
      useMosh: Boolean(p.useMosh),
      useEternalTerminal: Boolean(p.useEternalTerminal),
      etPort: p.etPort ?? 2022,
      rdpPort: p.rdpPort,
      rdpUsername: p.rdpUsername ?? null,
      rdpDomain: p.rdpDomain ?? null,
      rdpPassword: p.rdpPassword ?? null,
      rdpSshForward: p.rdpSshForward,
      rdpSshProfileId: p.rdpSshProfileId ?? null,
      smbPort: p.smbPort ?? 445,
      smbShare: p.smbShare ?? null,
      smbDomain: p.smbDomain ?? null,
      smbPassword: p.smbPassword ?? null,
      smbSshForward: Boolean(p.smbSshForward),
      smbSshProfileId: p.smbSshProfileId ?? null,
      smbRequireEncryption: Boolean(p.smbRequireEncryption)
    })),
    keys: keys.map((k) => ({
      id: k.id,
      label: k.label,
      keyType: k.keyType,
      privateKeyBytes: k.privateKeyBase64 ?? '',
      publicKeyOpenSsh: k.publicKeyOpenSsh,
      fingerprintSha256: k.fingerprintSha256,
      createdAt: k.createdAt
    })),
    knownHosts: knownHosts.map((h) => ({
      hostname: h.hostname,
      port: h.port,
      keyType: h.keyType,
      publicKeyBase64: h.publicKeyBase64,
      fingerprint: h.fingerprint,
      firstSeen: h.firstSeen
    })),
    portForwards: portForwards.map((r) => ({
      id: r.id,
      profileId: r.profileId,
      type: r.type,
      bindAddress: r.bindAddress,
      bindPort: r.bindPort,
      targetHost: r.targetHost,
      targetPort: r.targetPort,
      enabled: r.enabled
    })),
    settings: {
      theme: settings.theme,
      language_mode: settings.languageMode,
      terminal_font_size: settings.terminalFontSize,
      terminal_font: settings.terminalFont,
      terminal_color_scheme: settings.terminalColorScheme,
      session_manager: settings.sessionManager,
      sftp_sort_mode: settings.sftpSortMode,
      sftp_show_hidden: settings.sftpShowHidden,
      lock_timeout: settings.appLockTimeout
    }
  }

  return encryptBackupPayload(Buffer.from(JSON.stringify(payload), 'utf-8'), password)
}

export function importHavenBackup(
  store: HavenStore,
  data: Buffer,
  password: string
): BackupImportResult {
  const plaintext = decryptBackupPayload(data, password)
  const json = JSON.parse(plaintext.toString('utf-8')) as Record<string, unknown>
  const version = typeof json.version === 'number' ? json.version : 1
  if (version > BACKUP_VERSION) {
    return {
      count: 0,
      errors: [`Backup version ${version} is newer than supported (${BACKUP_VERSION})`]
    }
  }

  let count = 0
  const errors: string[] = []

  // 1. SSH Keys (connections reference keyId)
  if (Array.isArray(json.keys)) {
    for (let i = 0; i < json.keys.length; i++) {
      try {
        const k = json.keys[i] as Record<string, unknown>
        store.saveKey({
          id: String(k.id),
          label: String(k.label ?? 'Imported Key'),
          keyType: String(k.keyType ?? 'ED25519'),
          privateKeyBase64: String(k.privateKeyBytes ?? ''),
          publicKeyOpenSsh: String(k.publicKeyOpenSsh ?? ''),
          fingerprintSha256: String(k.fingerprintSha256 ?? ''),
          createdAt: typeof k.createdAt === 'number' ? k.createdAt : Date.now()
        })
        count++
      } catch (e) {
        errors.push(`Key ${i}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  // 2. Connections
  if (Array.isArray(json.connections)) {
    for (let i = 0; i < json.connections.length; i++) {
      try {
        const c = json.connections[i] as Record<string, unknown>
        const rawType = String(c.connectionType ?? 'SSH')
        // 保留 Android 端独有协议字段，防止导出时丢失
        const extraFields: Record<string, unknown> = {}
        for (const extraKey of ['destinationHash', 'reticulumHost', 'reticulumPort']) {
          if (extraKey in c && c[extraKey] !== null && c[extraKey] !== undefined) {
            extraFields[extraKey] = c[extraKey]
          }
        }
        const profile: ConnectionProfile = {
          id: String(c.id),
          label: String(c.label ?? c.host ?? 'Untitled'),
          host: String(c.host ?? ''),
          port: typeof c.port === 'number' ? c.port : 22,
          username: String(c.username ?? ''),
          sshPassword: typeof c.sshPassword === 'string' ? c.sshPassword : null,
          authType: c.authType === 'KEY' ? 'KEY' : 'PASSWORD',
          keyId: typeof c.keyId === 'string' ? c.keyId : null,
          colorTag: typeof c.colorTag === 'number' ? c.colorTag : 0,
          lastConnected: typeof c.lastConnected === 'number' ? c.lastConnected : null,
          sortOrder: typeof c.sortOrder === 'number' ? c.sortOrder : i,
          connectionType: normalizeConnectionType(rawType),
          jumpProfileId: typeof c.jumpProfileId === 'string' ? c.jumpProfileId : null,
          sshOptions: typeof c.sshOptions === 'string' ? c.sshOptions : null,
          vncPort: typeof c.vncPort === 'number' ? c.vncPort : 5900,
          vncPassword: typeof c.vncPassword === 'string' ? c.vncPassword : null,
          vncSshForward: typeof c.vncSshForward === 'boolean' ? c.vncSshForward : true,
          sessionManager:
            typeof c.sessionManager === 'string' ? (c.sessionManager as SessionManagerType) : null,
          useMosh: typeof c.useMosh === 'boolean' ? c.useMosh : false,
          useEternalTerminal:
            typeof c.useEternalTerminal === 'boolean' ? c.useEternalTerminal : false,
          etPort: typeof c.etPort === 'number' ? c.etPort : 2022,
          rdpPort: typeof c.rdpPort === 'number' ? c.rdpPort : 3389,
          rdpUsername: typeof c.rdpUsername === 'string' ? c.rdpUsername : null,
          rdpDomain: typeof c.rdpDomain === 'string' ? c.rdpDomain : null,
          rdpPassword: typeof c.rdpPassword === 'string' ? c.rdpPassword : null,
          rdpSshForward: typeof c.rdpSshForward === 'boolean' ? c.rdpSshForward : false,
          rdpSshProfileId: typeof c.rdpSshProfileId === 'string' ? c.rdpSshProfileId : null,
          smbPort: typeof c.smbPort === 'number' ? c.smbPort : 445,
          smbShare: typeof c.smbShare === 'string' ? c.smbShare : null,
          smbDomain: typeof c.smbDomain === 'string' ? c.smbDomain : null,
          smbPassword: typeof c.smbPassword === 'string' ? c.smbPassword : null,
          smbSshForward: typeof c.smbSshForward === 'boolean' ? c.smbSshForward : false,
          smbSshProfileId: typeof c.smbSshProfileId === 'string' ? c.smbSshProfileId : null,
          smbRequireEncryption:
            typeof c.smbRequireEncryption === 'boolean' ? c.smbRequireEncryption : false,
          extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined
        }
        store.saveProfile(profile)
        count++
      } catch (e) {
        errors.push(`Connection ${i}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  // 3. Known Hosts
  if (Array.isArray(json.knownHosts)) {
    for (let i = 0; i < json.knownHosts.length; i++) {
      try {
        const h = json.knownHosts[i] as Record<string, unknown>
        store.upsertKnownHost({
          hostname: String(h.hostname),
          port: typeof h.port === 'number' ? h.port : 22,
          keyType: String(h.keyType ?? 'ssh-ed25519'),
          publicKeyBase64: String(h.publicKeyBase64 ?? ''),
          fingerprint: String(h.fingerprint ?? ''),
          firstSeen: typeof h.firstSeen === 'number' ? h.firstSeen : Date.now()
        })
        count++
      } catch (e) {
        errors.push(`KnownHost ${i}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  // 4. Port Forwards
  if (Array.isArray(json.portForwards)) {
    for (let i = 0; i < json.portForwards.length; i++) {
      try {
        const r = json.portForwards[i] as Record<string, unknown>
        store.savePortForward({
          id: String(r.id),
          profileId: String(r.profileId),
          type: r.type === 'REMOTE' ? 'REMOTE' : 'LOCAL',
          bindAddress: String(r.bindAddress ?? '127.0.0.1'),
          bindPort: Number(r.bindPort ?? 0),
          targetHost: String(r.targetHost ?? 'localhost'),
          targetPort: Number(r.targetPort ?? 0),
          enabled: typeof r.enabled === 'boolean' ? r.enabled : true
        })
        count++
      } catch (e) {
        errors.push(`PortForward ${i}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  // 5. Settings
  if (json.settings && typeof json.settings === 'object') {
    const s = json.settings as Record<string, unknown>
    const patch: Partial<AppSettings> = {}
    if (s.theme === 'SYSTEM' || s.theme === 'LIGHT' || s.theme === 'DARK') {
      patch.theme = s.theme as ThemeMode
    }
    if (
      s.language_mode === 'SYSTEM' ||
      s.language_mode === 'ENGLISH' ||
      s.language_mode === 'CHINESE_SIMPLIFIED'
    ) {
      patch.languageMode = s.language_mode as LanguageMode
    }
    if (typeof s.terminal_font_size === 'number') {
      patch.terminalFontSize = Math.min(32, Math.max(8, Math.round(s.terminal_font_size)))
    }
    if (
      s.terminal_font === 'SYSTEM' ||
      s.terminal_font === 'FIRA_CODE' ||
      s.terminal_font === 'JETBRAINS_MONO' ||
      s.terminal_font === 'CASCADIA_MONO'
    ) {
      patch.terminalFont = s.terminal_font as TerminalFontId
    }
    if (
      s.terminal_color_scheme === 'HAVEN' ||
      s.terminal_color_scheme === 'CLASSIC_GREEN' ||
      s.terminal_color_scheme === 'LIGHT' ||
      s.terminal_color_scheme === 'SOLARIZED_DARK' ||
      s.terminal_color_scheme === 'DRACULA' ||
      s.terminal_color_scheme === 'MONOKAI'
    ) {
      patch.terminalColorScheme = s.terminal_color_scheme as TerminalColorSchemeId
    }
    if (
      s.session_manager === 'NONE' ||
      s.session_manager === 'TMUX' ||
      s.session_manager === 'ZELLIJ' ||
      s.session_manager === 'SCREEN' ||
      s.session_manager === 'BYOBU'
    ) {
      patch.sessionManager = s.session_manager as SessionManagerType
    }
    if (typeof s.sftp_show_hidden === 'boolean') {
      patch.sftpShowHidden = s.sftp_show_hidden
    }
    if (
      s.lock_timeout === 'IMMEDIATE' ||
      s.lock_timeout === 'THIRTY_SECONDS' ||
      s.lock_timeout === 'ONE_MINUTE' ||
      s.lock_timeout === 'FIVE_MINUTES' ||
      s.lock_timeout === 'NEVER'
    ) {
      patch.appLockTimeout = s.lock_timeout as LockTimeout
    }
    if (Object.keys(patch).length > 0) {
      store.updateSettings(patch)
      count++
    }
  }

  return { count, errors }
}
