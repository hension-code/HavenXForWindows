import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { RdpCapturedKeyEvent } from '@shared/rdpKeyboard'
import type {
  AppLockState,
  AppSettings,
  BackupImportResult,
  ConnectionProfile,
  DiscoveredHost,
  HavenStoreSnapshot,
  HostKeyPrompt,
  PasswordPrompt,
  PortForwardRule,
  PreviewOpenPayload,
  RdpClipboardFileDescriptor,
  RdpCredentialsPayload,
  RdpLocalClipboardFilesSnapshot,
  RdpSessionInfo,
  SftpEntry,
  SnippetRecord,
  SshKeyRecord,
  TerminalSessionInfo,
  TransferTask,
  UpdateCheckResult,
  UpdateDownloadProgress,
  VncSessionInfo,
  WindowsAuthResult
} from '@shared/types'

export interface HavenApi {
  // Window controls
  windowMinimize: () => Promise<void>
  windowMaximizeToggle: () => Promise<boolean>
  windowClose: () => Promise<void>
  windowIsMaximized: () => Promise<boolean>
  onWindowMaximizedChange: (cb: (maximized: boolean) => void) => () => void

  // Store & CRUD
  getSnapshot: () => Promise<HavenStoreSnapshot>
  saveProfile: (profile: ConnectionProfile) => Promise<HavenStoreSnapshot>
  deleteProfile: (id: string) => Promise<HavenStoreSnapshot>
  reorderProfile: (id: string, direction: 'up' | 'down') => Promise<HavenStoreSnapshot>
  reorderProfiles: (orderedIds: string[]) => Promise<HavenStoreSnapshot>
  discoverLanHosts: () => Promise<DiscoveredHost[]>
  importSshConfig: (useDefaultPath: boolean) => Promise<{ cancelled: boolean; importedCount: number; skippedCount: number }>
  clearConnectionLogs: () => Promise<HavenStoreSnapshot>
  onTrayQuickConnect: (cb: (profileId: string) => void) => () => void
  onTrayLock: (cb: () => void) => () => void
  savePortForward: (rule: PortForwardRule) => Promise<HavenStoreSnapshot>
  deletePortForward: (id: string) => Promise<HavenStoreSnapshot>
  saveSnippet: (snippet: SnippetRecord) => Promise<HavenStoreSnapshot>
  deleteSnippet: (id: string) => Promise<HavenStoreSnapshot>
  deleteKnownHost: (hostname: string, port: number) => Promise<HavenStoreSnapshot>
  updateSettings: (patch: Partial<AppSettings>) => Promise<HavenStoreSnapshot>
  setAppLockPassword: (password: string | null) => Promise<HavenStoreSnapshot>
  verifyAppLockPassword: (password: string) => Promise<boolean>
  getAppLockState: () => Promise<AppLockState>
  lockAppNow: () => Promise<boolean>
  reportUserActivity: () => void
  unlockAppWithWindows: () => Promise<WindowsAuthResult>
  enableWindowsAppLock: () => Promise<{ result: WindowsAuthResult; snapshot: HavenStoreSnapshot }>
  disableAppLock: (
    password?: string,
    useWindows?: boolean
  ) => Promise<{ result: WindowsAuthResult; snapshot: HavenStoreSnapshot }>
  resetAppLockPasswordWithWindows: (
    newPassword: string | null
  ) => Promise<{ result: WindowsAuthResult; snapshot: HavenStoreSnapshot }>
  onAppLockStateChange: (cb: (state: AppLockState) => void) => () => void
  clearTransferHistory: () => Promise<HavenStoreSnapshot>
  onStoreUpdated: (cb: (snapshot: HavenStoreSnapshot) => void) => () => void

  // SSH Keys
  generateSshKey: (label: string, algorithm: string) => Promise<SshKeyRecord>
  importSshKeyFromFile: (label: string, passphrase?: string) => Promise<SshKeyRecord | null>
  importSshKeyText: (label: string, content: string, passphrase?: string) => Promise<SshKeyRecord>
  deleteSshKey: (id: string) => Promise<HavenStoreSnapshot>
  deployPublicKey: (profileId: string, keyId: string) => Promise<void>

  // Backup (HAVEN_BACKUP_V1)
  exportBackup: (password: string) => Promise<{ saved: boolean; filePath?: string }>
  importBackup: (password: string) => Promise<{ cancelled: boolean; result?: BackupImportResult }>

  // SSH Terminal
  openTerminal: (profileId: string, cols: number, rows: number) => Promise<TerminalSessionInfo>
  writeTerminal: (sessionId: string, data: string) => void
  resizeTerminal: (sessionId: string, cols: number, rows: number) => void
  closeTerminal: (sessionId: string) => Promise<void>
  reconnectTerminal: (sessionId: string) => Promise<TerminalSessionInfo>
  cancelTerminalReconnect: (sessionId: string) => Promise<void>
  exportTerminalLog: (defaultFileName: string, content: string) => Promise<{ saved: boolean; filePath?: string }>
  listTerminals: () => Promise<TerminalSessionInfo[]>
  onTerminalData: (cb: (payload: { sessionId: string; data: string }) => void) => () => void
  onTerminalState: (cb: (info: TerminalSessionInfo) => void) => () => void
  onTerminalClosed: (cb: (payload: { sessionId: string }) => void) => () => void

  // Auth / TOFU Prompts
  onHostKeyPrompt: (cb: (prompt: HostKeyPrompt) => void) => () => void
  respondHostKey: (requestId: string, accepted: boolean) => Promise<void>
  onPasswordPrompt: (cb: (prompt: PasswordPrompt) => void) => () => void
  respondPassword: (requestId: string, password: string | null) => Promise<void>

  // SFTP
  sftpListDir: (profileId: string, path?: string) => Promise<{ path: string; entries: SftpEntry[] }>
  sftpDisconnect: (profileId: string) => Promise<void>
  sftpMkdir: (profileId: string, remotePath: string) => Promise<void>
  sftpRename: (profileId: string, oldPath: string, newPath: string) => Promise<void>
  sftpDelete: (profileId: string, remotePath: string, isDirectory: boolean) => Promise<void>
  sftpReadText: (profileId: string, remotePath: string) => Promise<string>
  sftpWriteText: (profileId: string, remotePath: string, content: string) => Promise<void>
  sftpReadImageDataUrl: (profileId: string, remotePath: string) => Promise<string>
  sftpCreateMediaStreamUrl: (
    profileId: string,
    remotePath: string
  ) => Promise<{ url: string; mimeType: string; token: string }>
  sftpRevokeMediaToken: (token: string) => Promise<void>
  sftpPickAndUpload: (profileId: string, remoteDir: string) => Promise<TransferTask[]>
  sftpUploadLocalPaths: (
    profileId: string,
    localPaths: string[],
    remoteDir: string
  ) => Promise<TransferTask[]>
  sftpDownloadWithDialog: (profileId: string, remotePath: string) => Promise<TransferTask | null>
  sftpCancelTransfer: (taskId: string) => Promise<void>
  sftpGetActiveTransfers: () => Promise<TransferTask[]>
  onTransferUpdate: (cb: (task: TransferTask) => void) => () => void

  // Desktop (VNC & RDP)
  vncOpen: (profileId: string) => Promise<VncSessionInfo>
  vncClose: (sessionId: string) => Promise<void>
  vncList: () => Promise<VncSessionInfo[]>
  onVncState: (cb: (info: VncSessionInfo) => void) => () => void
  onVncClosed: (cb: (payload: { sessionId: string }) => void) => () => void

  rdpLaunch: (profileId: string) => Promise<RdpSessionInfo>
  rdpGetCredentials: (sessionId: string) => Promise<RdpCredentialsPayload | null>
  rdpSaveCredentials: (sessionId: string, creds: RdpCredentialsPayload) => Promise<void>
  rdpOpenExternal: (sessionId: string) => Promise<void>
  rdpRelaunch: (sessionId: string) => Promise<void>
  rdpClose: (sessionId: string) => Promise<void>
  rdpList: () => Promise<RdpSessionInfo[]>
  rdpSetKeyboardGrab: (enable: boolean) => Promise<boolean>
  rdpIsKeyboardGrabSupported: () => Promise<boolean>
  rdpClipIsSupported: () => Promise<boolean>
  rdpClipSetMonitoring: (sessionId: string, active: boolean) => Promise<void>
  rdpClipGetLocalSnapshot: () => Promise<RdpLocalClipboardFilesSnapshot>
  rdpClipStageLocalPaths: (
    paths: string[]
  ) => Promise<{ batchId: string; files: RdpClipboardFileDescriptor[] }>
  rdpClipPickUploadFiles: () => Promise<{ batchId: string; files: RdpClipboardFileDescriptor[] } | null>
  rdpClipReadChunk: (
    batchId: string,
    fileIndex: number,
    position: number,
    length: number
  ) => Promise<Uint8Array>
  rdpClipBeginRemoteStage: (
    sessionId: string,
    files: RdpClipboardFileDescriptor[]
  ) => Promise<{ batchId: string; batchDir: string }>
  rdpClipWriteRemoteChunk: (
    batchId: string,
    fileIndex: number,
    offset: number,
    chunk: Uint8Array
  ) => Promise<void>
  rdpClipFinishRemoteFile: (
    batchId: string,
    fileIndex: number,
    lastModified?: number
  ) => Promise<string | null>
  rdpClipCommitRemoteStage: (
    batchId: string
  ) => Promise<{ ok: boolean; paths: string[]; seq: number }>
  rdpClipAbortRemoteStage: (batchId: string) => Promise<void>
  rdpClipSaveStagedFile: (payload: {
    batchId: string
    fileIndex: number
    fileName: string
    targetDir?: string
    promptDialog?: boolean
    preserveRelPath?: boolean
  }) => Promise<{ saved: boolean; filePath?: string }>
  onRdpLocalClipboardFiles: (cb: (snapshot: RdpLocalClipboardFilesSnapshot) => void) => () => void
  rdpPickSaveDir: () => Promise<string | null>
  rdpSaveDownloadedFile: (payload: {
    fileName: string
    relativePath?: string
    data: Uint8Array
    targetDir?: string
    promptDialog?: boolean
  }) => Promise<{ saved: boolean; filePath?: string }>
  onRdpState: (cb: (info: RdpSessionInfo) => void) => () => void
  onRdpClosed: (cb: (payload: { sessionId: string }) => void) => () => void
  onRdpExternalExit: (cb: (payload: { sessionId: string }) => void) => () => void
  onRdpCapturedKey: (cb: (ev: RdpCapturedKeyEvent) => void) => () => void
  onRdpKeyboardGrabEscaped: (cb: () => void) => () => void
  onRdpKeyboardGrabRelease: (cb: () => void) => () => void

  // Standalone Preview Window
  openPreviewWindow: (payload: PreviewOpenPayload) => Promise<void>
  getPreviewInitialPayload: () => Promise<PreviewOpenPayload | null>
  onPreviewLoad: (cb: (payload: PreviewOpenPayload) => void) => () => void
  previewWindowMinimize: () => Promise<void>
  previewWindowFullscreenToggle: () => Promise<boolean>
  previewWindowPinToggle: () => Promise<boolean>
  previewWindowClose: () => Promise<void>
  onPreviewFullscreenChange: (cb: (fs: boolean) => void) => () => void

  // App version & Updater
  getAppVersion: () => Promise<string>
  checkForUpdates: () => Promise<UpdateCheckResult>
  downloadAndInstallUpdate: (downloadUrl: string, fileName: string) => Promise<string>
  onUpdateDownloadProgress: (cb: (progress: UpdateDownloadProgress) => void) => () => void

  // Utilities
  openExternalUrl: (url: string) => Promise<void>
  showItemInFolder: (filePath: string) => Promise<void>
  showNotification: (title: string, body: string) => Promise<void>
  getPathForFile: (file: File) => string
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: HavenApi = {
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowMaximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  windowIsMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  onWindowMaximizedChange: (cb) => subscribe('window:maximized-changed', cb),

  getSnapshot: () => ipcRenderer.invoke('store:snapshot'),
  saveProfile: (profile) => ipcRenderer.invoke('store:save-profile', profile),
  deleteProfile: (id) => ipcRenderer.invoke('store:delete-profile', id),
  reorderProfile: (id, direction) => ipcRenderer.invoke('store:reorder-profile', id, direction),
  reorderProfiles: (orderedIds) => ipcRenderer.invoke('store:reorder-profiles', orderedIds),
  discoverLanHosts: () => ipcRenderer.invoke('network:discover-lan'),
  importSshConfig: (useDefaultPath) => ipcRenderer.invoke('ssh:import-config', useDefaultPath),
  clearConnectionLogs: () => ipcRenderer.invoke('store:clear-connection-logs'),
  onTrayQuickConnect: (cb) => subscribe('tray:quick-connect', cb),
  onTrayLock: (cb) => subscribe('tray:lock', cb),
  savePortForward: (rule) => ipcRenderer.invoke('store:save-forward', rule),
  deletePortForward: (id) => ipcRenderer.invoke('store:delete-forward', id),
  saveSnippet: (snippet) => ipcRenderer.invoke('store:save-snippet', snippet),
  deleteSnippet: (id) => ipcRenderer.invoke('store:delete-snippet', id),
  deleteKnownHost: (hostname, port) =>
    ipcRenderer.invoke('store:delete-known-host', hostname, port),
  updateSettings: (patch) => ipcRenderer.invoke('store:update-settings', patch),
  setAppLockPassword: (password) => ipcRenderer.invoke('store:set-app-lock', password),
  verifyAppLockPassword: (password) => ipcRenderer.invoke('store:verify-app-lock', password),
  getAppLockState: () => ipcRenderer.invoke('app-lock:get-state'),
  lockAppNow: () => ipcRenderer.invoke('app-lock:lock'),
  reportUserActivity: () => ipcRenderer.send('app-lock:activity'),
  unlockAppWithWindows: () => ipcRenderer.invoke('app-lock:unlock-windows'),
  enableWindowsAppLock: () => ipcRenderer.invoke('app-lock:enable-windows'),
  disableAppLock: (password, useWindows) =>
    ipcRenderer.invoke('app-lock:disable', password, useWindows),
  resetAppLockPasswordWithWindows: (newPassword) =>
    ipcRenderer.invoke('app-lock:reset-password-with-windows', newPassword),
  onAppLockStateChange: (cb) => subscribe('app-lock:state-changed', cb),
  clearTransferHistory: () => ipcRenderer.invoke('store:clear-transfer-history'),
  onStoreUpdated: (cb) => subscribe('store:updated', cb),

  generateSshKey: (label, algorithm) => ipcRenderer.invoke('keys:generate', label, algorithm),
  importSshKeyFromFile: (label, passphrase) =>
    ipcRenderer.invoke('keys:import-file', label, passphrase),
  importSshKeyText: (label, content, passphrase) =>
    ipcRenderer.invoke('keys:import-text', label, content, passphrase),
  deleteSshKey: (id) => ipcRenderer.invoke('keys:delete', id),
  deployPublicKey: (profileId, keyId) => ipcRenderer.invoke('keys:deploy', profileId, keyId),

  exportBackup: (password) => ipcRenderer.invoke('backup:export', password),
  importBackup: (password) => ipcRenderer.invoke('backup:import', password),

  openTerminal: (profileId, cols, rows) =>
    ipcRenderer.invoke('terminal:open', profileId, cols, rows),
  writeTerminal: (sessionId, data) => ipcRenderer.send('terminal:write', sessionId, data),
  resizeTerminal: (sessionId, cols, rows) =>
    ipcRenderer.send('terminal:resize', sessionId, cols, rows),
  closeTerminal: (sessionId) => ipcRenderer.invoke('terminal:close', sessionId),
  reconnectTerminal: (sessionId) => ipcRenderer.invoke('terminal:reconnect', sessionId),
  cancelTerminalReconnect: (sessionId) => ipcRenderer.invoke('terminal:cancel-reconnect', sessionId),
  exportTerminalLog: (defaultFileName, content) =>
    ipcRenderer.invoke('terminal:export-log', defaultFileName, content),
  listTerminals: () => ipcRenderer.invoke('terminal:list'),
  onTerminalData: (cb) => subscribe('terminal:data', cb),
  onTerminalState: (cb) => subscribe('terminal:state', cb),
  onTerminalClosed: (cb) => subscribe('terminal:closed', cb),

  onHostKeyPrompt: (cb) => subscribe('ssh:host-key-prompt', cb),
  respondHostKey: (requestId, accepted) =>
    ipcRenderer.invoke('ssh:respond-host-key', requestId, accepted),
  onPasswordPrompt: (cb) => subscribe('ssh:password-prompt', cb),
  respondPassword: (requestId, password) =>
    ipcRenderer.invoke('ssh:respond-password', requestId, password),

  sftpListDir: (profileId, path) => ipcRenderer.invoke('sftp:list', profileId, path),
  sftpDisconnect: (profileId) => ipcRenderer.invoke('sftp:disconnect', profileId),
  sftpMkdir: (profileId, remotePath) => ipcRenderer.invoke('sftp:mkdir', profileId, remotePath),
  sftpRename: (profileId, oldPath, newPath) =>
    ipcRenderer.invoke('sftp:rename', profileId, oldPath, newPath),
  sftpDelete: (profileId, remotePath, isDirectory) =>
    ipcRenderer.invoke('sftp:delete', profileId, remotePath, isDirectory),
  sftpReadText: (profileId, remotePath) =>
    ipcRenderer.invoke('sftp:read-text', profileId, remotePath),
  sftpWriteText: (profileId, remotePath, content) =>
    ipcRenderer.invoke('sftp:write-text', profileId, remotePath, content),
  sftpReadImageDataUrl: (profileId, remotePath) =>
    ipcRenderer.invoke('sftp:read-image', profileId, remotePath),
  sftpCreateMediaStreamUrl: (profileId, remotePath) =>
    ipcRenderer.invoke('sftp:media-url', profileId, remotePath),
  sftpRevokeMediaToken: (token) => ipcRenderer.invoke('sftp:revoke-media', token),
  sftpPickAndUpload: (profileId, remoteDir) =>
    ipcRenderer.invoke('sftp:pick-upload', profileId, remoteDir),
  sftpUploadLocalPaths: (profileId, localPaths, remoteDir) =>
    ipcRenderer.invoke('sftp:upload-paths', profileId, localPaths, remoteDir),
  sftpDownloadWithDialog: (profileId, remotePath) =>
    ipcRenderer.invoke('sftp:download-dialog', profileId, remotePath),
  sftpCancelTransfer: (taskId) => ipcRenderer.invoke('sftp:cancel-transfer', taskId),
  sftpGetActiveTransfers: () => ipcRenderer.invoke('sftp:active-transfers'),
  onTransferUpdate: (cb) => subscribe('sftp:transfer-update', cb),

  vncOpen: (profileId) => ipcRenderer.invoke('vnc:open', profileId),
  vncClose: (sessionId) => ipcRenderer.invoke('vnc:close', sessionId),
  vncList: () => ipcRenderer.invoke('vnc:list'),
  onVncState: (cb) => subscribe('vnc:state', cb),
  onVncClosed: (cb) => subscribe('vnc:closed', cb),

  rdpLaunch: (profileId) => ipcRenderer.invoke('rdp:launch', profileId),
  rdpGetCredentials: (sessionId) => ipcRenderer.invoke('rdp:get-credentials', sessionId),
  rdpSaveCredentials: (sessionId, creds) => ipcRenderer.invoke('rdp:save-credentials', sessionId, creds),
  rdpOpenExternal: (sessionId) => ipcRenderer.invoke('rdp:open-external', sessionId),
  rdpRelaunch: (sessionId) => ipcRenderer.invoke('rdp:open-external', sessionId),
  rdpClose: (sessionId) => ipcRenderer.invoke('rdp:close', sessionId),
  rdpList: () => ipcRenderer.invoke('rdp:list'),
  rdpSetKeyboardGrab: (enable) => ipcRenderer.invoke('rdp:set-keyboard-grab', enable),
  rdpIsKeyboardGrabSupported: () => ipcRenderer.invoke('rdp:keyboard-grab-supported'),
  rdpClipIsSupported: () => ipcRenderer.invoke('rdp:clip-supported'),
  rdpClipSetMonitoring: (sessionId, active) =>
    ipcRenderer.invoke('rdp:clip-set-monitoring', sessionId, active),
  rdpClipGetLocalSnapshot: () => ipcRenderer.invoke('rdp:clip-get-local-snapshot'),
  rdpClipStageLocalPaths: (paths) => ipcRenderer.invoke('rdp:clip-stage-local-paths', paths),
  rdpClipPickUploadFiles: () => ipcRenderer.invoke('rdp:clip-pick-upload-files'),
  rdpClipReadChunk: (batchId, fileIndex, position, length) =>
    ipcRenderer.invoke('rdp:clip-read-chunk', batchId, fileIndex, position, length),
  rdpClipBeginRemoteStage: (sessionId, files) =>
    ipcRenderer.invoke('rdp:clip-begin-remote-stage', sessionId, files),
  rdpClipWriteRemoteChunk: (batchId, fileIndex, offset, chunk) =>
    ipcRenderer.invoke('rdp:clip-write-remote-chunk', batchId, fileIndex, offset, chunk),
  rdpClipFinishRemoteFile: (batchId, fileIndex, lastModified) =>
    ipcRenderer.invoke('rdp:clip-finish-remote-file', batchId, fileIndex, lastModified),
  rdpClipCommitRemoteStage: (batchId) =>
    ipcRenderer.invoke('rdp:clip-commit-remote-stage', batchId),
  rdpClipAbortRemoteStage: (batchId) => ipcRenderer.invoke('rdp:clip-abort-remote-stage', batchId),
  rdpClipSaveStagedFile: (payload) => ipcRenderer.invoke('rdp:clip-save-staged-file', payload),
  onRdpLocalClipboardFiles: (cb) => subscribe('rdp:local-clipboard-files', cb),
  rdpPickSaveDir: () => ipcRenderer.invoke('rdp:pick-save-dir'),
  rdpSaveDownloadedFile: (payload) => ipcRenderer.invoke('rdp:save-downloaded-file', payload),
  onRdpState: (cb) => subscribe('rdp:state', cb),
  onRdpClosed: (cb) => subscribe('rdp:closed', cb),
  onRdpExternalExit: (cb) => subscribe('rdp:external-exit', cb),
  onRdpCapturedKey: (cb) => subscribe('rdp:captured-key', cb),
  onRdpKeyboardGrabEscaped: (cb) => subscribe('rdp:keyboard-grab-escaped', cb),
  onRdpKeyboardGrabRelease: (cb) => subscribe('rdp:keyboard-grab-release', cb),

  openPreviewWindow: (payload) => ipcRenderer.invoke('preview:open', payload),
  getPreviewInitialPayload: () => ipcRenderer.invoke('preview:get-initial'),
  onPreviewLoad: (cb) => subscribe('preview:load', cb),
  previewWindowMinimize: () => ipcRenderer.invoke('preview:minimize'),
  previewWindowFullscreenToggle: () => ipcRenderer.invoke('preview:fullscreen-toggle'),
  previewWindowPinToggle: () => ipcRenderer.invoke('preview:pin-toggle'),
  previewWindowClose: () => ipcRenderer.invoke('preview:close'),
  onPreviewFullscreenChange: (cb) => subscribe('preview:fullscreen-changed', cb),

  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadAndInstallUpdate: (downloadUrl, fileName) =>
    ipcRenderer.invoke('updater:download-and-install', downloadUrl, fileName),
  onUpdateDownloadProgress: (cb) => subscribe('updater:download-progress', cb),

  openExternalUrl: (url) => ipcRenderer.invoke('util:open-external', url),
  showItemInFolder: (filePath) => ipcRenderer.invoke('util:show-in-folder', filePath),
  showNotification: (title, body) => ipcRenderer.invoke('util:notify', title, body),
  getPathForFile: (file) => webUtils.getPathForFile(file)
}

contextBridge.exposeInMainWorld('havenApi', api)
