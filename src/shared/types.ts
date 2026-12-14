export type ConnectionType = 'SSH' | 'VNC' | 'RDP' | 'SMB'

export type TerminalTransportType = 'SSH' | 'MOSH' | 'ET'

export type AuthType = 'PASSWORD' | 'KEY'

export type SessionManagerType = 'NONE' | 'TMUX' | 'ZELLIJ' | 'SCREEN' | 'BYOBU'

export type ThemeMode = 'SYSTEM' | 'LIGHT' | 'DARK'

export type LanguageMode = 'SYSTEM' | 'ENGLISH' | 'CHINESE_SIMPLIFIED'

export type AppLockMode = 'WINDOWS' | 'PASSWORD'

export type LockTimeout =
  | 'ONE_MINUTE'
  | 'THREE_MINUTES'
  | 'FIVE_MINUTES'
  | 'TEN_MINUTES'
  | 'FIFTEEN_MINUTES'
  | 'THIRTY_MINUTES'
  | 'ONE_HOUR'
  | 'NEVER'

export type WindowsAuthResultStatus = 'verified' | 'canceled' | 'failed' | 'unavailable'

export interface WindowsAuthResult {
  status: WindowsAuthResultStatus
  method?: 'windows_hello' | 'credui'
  message?: string
}

export interface AppLockState {
  locked: boolean
  enabled: boolean
  mode: AppLockMode
  authenticating: boolean
}

export type TerminalColorSchemeId =
  | 'HAVEN'
  | 'CLASSIC_GREEN'
  | 'LIGHT'
  | 'SOLARIZED_DARK'
  | 'DRACULA'
  | 'MONOKAI'

export type TerminalFontId = 'SYSTEM' | 'FIRA_CODE' | 'JETBRAINS_MONO' | 'CASCADIA_MONO'

export type TerminalLocalEchoMode = 'AUTO' | 'ALWAYS' | 'OFF'

export type SftpSortMode = 'NAME_ASC' | 'NAME_DESC' | 'SIZE_ASC' | 'SIZE_DESC' | 'DATE_DESC' | 'DATE_ASC'

export type NavScreen = 'connections' | 'terminal' | 'desktop' | 'sftp' | 'keys' | 'settings'

export interface ConnectionProfile {
  id: string
  label: string
  host: string
  port: number
  username: string
  sshPassword?: string | null
  authType: AuthType
  keyId?: string | null
  colorTag: number
  lastConnected?: number | null
  sortOrder: number
  connectionType: ConnectionType
  jumpProfileId?: string | null
  sshOptions?: string | null
  vncPort?: number | null
  vncPassword?: string | null
  vncSshForward: boolean
  sessionManager?: SessionManagerType | null
  useMosh?: boolean
  useEternalTerminal?: boolean
  etPort?: number
  rdpPort: number
  rdpUsername?: string | null
  rdpDomain?: string | null
  rdpPassword?: string | null
  rdpSshForward: boolean
  rdpSshProfileId?: string | null
  smbPort?: number
  smbShare?: string | null
  smbDomain?: string | null
  smbPassword?: string | null
  smbSshForward?: boolean
  smbSshProfileId?: string | null
  smbRequireEncryption?: boolean
  /** 仅用于向后兼容 Android 备份中的额外字段（如 Reticulum） */
  extraFields?: Record<string, unknown>
}

export interface SshKeyRecord {
  id: string
  label: string
  keyType: string
  /** 仅在主进程内部或解密导出时使用，渲染进程列表不传私钥 */
  privateKeyBase64?: string
  publicKeyOpenSsh: string
  fingerprintSha256: string
  createdAt: number
}

export interface KnownHostRecord {
  hostname: string
  port: number
  keyType: string
  publicKeyBase64: string
  fingerprint: string
  firstSeen: number
}

export interface PortForwardRule {
  id: string
  profileId: string
  type: 'LOCAL' | 'REMOTE'
  bindAddress: string
  bindPort: number
  targetHost: string
  targetPort: number
  enabled: boolean
}

export interface SnippetRecord {
  id: string
  name: string
  command: string
  autoReturn: boolean
  sortOrder: number
}

export interface AppSettings {
  theme: ThemeMode
  languageMode: LanguageMode
  minimizeToTray: boolean
  autoCheckUpdates: boolean
  terminalFontSize: number
  terminalFont: TerminalFontId
  terminalColorScheme: TerminalColorSchemeId
  terminalLocalEcho: TerminalLocalEchoMode
  sessionManager: SessionManagerType
  autoReconnect: boolean
  sftpSortMode: SftpSortMode
  sftpShowHidden: boolean
  sftpFavoriteDirs: Record<string, string[]>
  sftpLastPaths: Record<string, string>
  /** RDP 远程复制文件自动同步到本机剪贴板的大小阈值（MB），0 表示始终手动确认 */
  rdpAutoSyncMaxMB: number
  appLockEnabled: boolean
  appLockMode: AppLockMode
  appLockTimeout: LockTimeout
  appLockOnSystemLock: boolean
  appLockHasPassword?: boolean
  appLockHash?: string | null
  appLockSalt?: string | null
}

export const RDP_AUTO_SYNC_PRESETS_MB = [0, 50, 100, 256] as const
export const RDP_AUTO_SYNC_DEFAULT_MB = 50
export const RDP_AUTO_SYNC_MAX_MB = 256

export function normalizeRdpAutoSyncMaxMB(value: unknown): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return RDP_AUTO_SYNC_DEFAULT_MB
  if (num <= 0) return 0
  if (num <= 50) return 50
  if (num <= 100) return 100
  return RDP_AUTO_SYNC_MAX_MB
}

export function normalizeTerminalLocalEchoMode(value: unknown): TerminalLocalEchoMode {
  if (value === 'AUTO' || value === 'ALWAYS' || value === 'OFF') return value
  return 'AUTO'
}

export const LOCK_TIMEOUT_VALUES: readonly LockTimeout[] = [
  'ONE_MINUTE',
  'THREE_MINUTES',
  'FIVE_MINUTES',
  'TEN_MINUTES',
  'FIFTEEN_MINUTES',
  'THIRTY_MINUTES',
  'ONE_HOUR',
  'NEVER'
] as const

export function normalizeAppLockMode(value: unknown): AppLockMode {
  if (value === 'PASSWORD' || value === 'WINDOWS') return value
  return 'WINDOWS'
}

export function normalizeLockTimeout(value: unknown): LockTimeout {
  if (value === 'IMMEDIATE' || value === 'THIRTY_SECONDS') return 'ONE_MINUTE'
  if (typeof value === 'string' && (LOCK_TIMEOUT_VALUES as readonly string[]).includes(value)) {
    return value as LockTimeout
  }
  return 'FIVE_MINUTES'
}

export function lockTimeoutToMs(timeout: LockTimeout): number {
  switch (timeout) {
    case 'ONE_MINUTE':
      return 60_000
    case 'THREE_MINUTES':
      return 3 * 60_000
    case 'FIVE_MINUTES':
      return 5 * 60_000
    case 'TEN_MINUTES':
      return 10 * 60_000
    case 'FIFTEEN_MINUTES':
      return 15 * 60_000
    case 'THIRTY_MINUTES':
      return 30 * 60_000
    case 'ONE_HOUR':
      return 60 * 60_000
    case 'NEVER':
      return Number.POSITIVE_INFINITY
  }
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'DARK',
  languageMode: 'SYSTEM',
  minimizeToTray: true,
  autoCheckUpdates: true,
  terminalFontSize: 14,
  terminalFont: 'JETBRAINS_MONO',
  terminalColorScheme: 'HAVEN',
  terminalLocalEcho: 'AUTO',
  sessionManager: 'NONE',
  autoReconnect: true,
  sftpSortMode: 'NAME_ASC',
  sftpShowHidden: false,
  sftpFavoriteDirs: {},
  sftpLastPaths: {},
  rdpAutoSyncMaxMB: RDP_AUTO_SYNC_DEFAULT_MB,
  appLockEnabled: false,
  appLockMode: 'WINDOWS',
  appLockTimeout: 'FIVE_MINUTES',
  appLockOnSystemLock: true,
  appLockHash: null,
  appLockSalt: null
}

export interface HostKeyPrompt {
  requestId: string
  hostname: string
  port: number
  keyType: string
  fingerprint: string
  isChanged: boolean
  previousFingerprint?: string
}

export interface PasswordPrompt {
  requestId: string
  profileId: string
  label: string
  host: string
  username: string
  reason?: string
}

export interface TerminalSessionInfo {
  sessionId: string
  profileId: string
  label: string
  host: string
  port: number
  username: string
  transport: TerminalTransportType
  status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error'
  errorMessage?: string
  reconnectAttempt?: number
  reconnectCountdownSec?: number
  activeForwards: ActiveForwardInfo[]
}

export interface ActiveForwardInfo {
  ruleId: string
  type: 'LOCAL' | 'REMOTE'
  bindAddress: string
  bindPort: number
  targetHost: string
  targetPort: number
  active: boolean
  error?: string
}

export interface SftpEntry {
  name: string
  path: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
  modifyTime: number
  permissions: string
  owner?: number
  group?: number
}

export interface TransferTask {
  id: string
  profileId: string
  profileLabel: string
  direction: 'upload' | 'download'
  fileName: string
  remotePath: string
  localPath: string
  totalBytes: number
  transferredBytes: number
  speedBytesPerSec: number
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  error?: string
  createdAt: number
  completedAt?: number
}

export interface VncSessionInfo {
  sessionId: string
  profileId: string
  label: string
  host: string
  port: number
  viaSsh: boolean
  wsUrl: string
  password?: string
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  error?: string
}

export interface RdpSessionInfo {
  sessionId: string
  profileId: string
  label: string
  targetHost: string
  targetPort: number
  localHost: string
  localPort: number
  viaSsh: boolean
  wsUrl: string
  authToken: string
  destination: string
  username?: string
  domain?: string
  hasPassword: boolean
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  startedAt: number
  error?: string
}

export interface RdpCredentialsPayload {
  username: string
  password: string
  domain?: string
}

export interface RdpClipboardFileDescriptor {
  name: string
  path?: string
  size: number
  lastModified: number
  isDirectory?: boolean
}

export interface RdpLocalClipboardFilesSnapshot {
  seq: number
  hasFiles: boolean
  batchId?: string
  files?: RdpClipboardFileDescriptor[]
  sourceSessionId?: string
}

export interface DiscoveredHost {
  address: string
  hostname?: string
  port: number
  protocol: ConnectionType
}

export interface ConnectionLogRecord {
  id: string
  profileId?: string
  label: string
  host: string
  protocol: string
  status: 'connected' | 'failed'
  message?: string
  timestamp: number
}

export interface PreviewSiblingItem {
  name: string
  path: string
  kind: 'image' | 'video' | 'audio'
}

export interface PreviewOpenPayload {
  profileId: string
  target: PreviewSiblingItem
  siblings: PreviewSiblingItem[]
}

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  releaseUrl: string
  releaseNotes: string
  publishedAt?: string
  assetName?: string
  assetDownloadUrl?: string
  assetSize?: number
}

export interface UpdateDownloadProgress {
  status: 'downloading' | 'ready' | 'error'
  downloadedBytes: number
  totalBytes: number
  percent: number
  filePath?: string
  error?: string
}

export interface BackupImportResult {
  count: number
  errors: string[]
}

export interface HavenStoreSnapshot {
  profiles: ConnectionProfile[]
  keys: SshKeyRecord[]
  knownHosts: KnownHostRecord[]
  portForwards: PortForwardRule[]
  snippets: SnippetRecord[]
  settings: AppSettings
  transferHistory: TransferTask[]
  connectionLogs: ConnectionLogRecord[]
}
