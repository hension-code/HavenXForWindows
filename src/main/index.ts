import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  shell,
  Tray
} from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { basename, extname, join, posix as posixPath, resolve as resolvePath } from 'path'
import { getTranslations } from '@shared/i18n'
import type {
  AppLockState,
  AppSettings,
  ConnectionProfile,
  PortForwardRule,
  PreviewOpenPayload,
  RdpClipboardFileDescriptor,
  SnippetRecord
} from '@shared/types'
import { RdpKeyboardHookManager } from './desktop/keyboardHook'
import { RdpClipboardBridge } from './desktop/rdpClipboardBridge'
import { RdpLauncherManager } from './desktop/rdpLauncher'
import { VncBridgeManager } from './desktop/vncBridge'
import { discoverLanHosts } from './network/discovery'
import { AppLockManager } from './security/appLockManager'
import { verifyWindowsUserIdentity } from './security/windowsAuth'
import { guessMimeType, LocalMediaPreviewServer } from './sftp/mediaServer'
import { SftpManager } from './sftp/sftpManager'
import { SmbManager } from './smb/smbManager'
import {
  generateSshKeyPair,
  importSshPrivateKey,
  type GenerateKeyAlgorithm
} from './ssh/keyService'
import { importSshConfigIntoStore } from './ssh/sshConfigParser'
import { SshManager } from './ssh/sshManager'
import { exportHavenBackup, importHavenBackup } from './storage/backup'
import { HavenStore } from './storage/store'
import { checkForUpdates, downloadInstaller } from './updater/updateChecker'

let mainWindow: BrowserWindow | null = null
let previewWindow: BrowserWindow | null = null
let previewHiddenByLock = false
let latestPreviewPayload: PreviewOpenPayload | null = null
let tray: Tray | null = null
let isQuitting = false
let store: HavenStore
let appLockManager: AppLockManager
let sshManager: SshManager
let sftpManager: SftpManager
let smbManager: SmbManager
let mediaServer: LocalMediaPreviewServer
let vncManager: VncBridgeManager
let rdpManager: RdpLauncherManager
let rdpKeyboardHook: RdpKeyboardHookManager
let rdpClipboardBridge: RdpClipboardBridge

function sanitizeSafeSegment(seg: string): string {
  return seg.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_')
}

function buildUniqueFilePath(dir: string, fileName: string): string {
  const safeName = sanitizeSafeSegment(basename(fileName) || 'download.bin')
  let candidate = join(dir, safeName)
  if (!existsSync(candidate)) return candidate
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  for (let i = 1; i < 10_000; i++) {
    candidate = join(dir, `${stem} (${i})${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  return join(dir, `${stem}-${Date.now()}${ext}`)
}

function getFileBackend(profileId: string): SftpManager | SmbManager {
  const profile = store.getProfile(profileId)
  return profile?.connectionType === 'SMB' ? smbManager : sftpManager
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

function resolveIconFile(fileName: string): string | undefined {
  const candidates = [
    join(app.getAppPath(), 'build', fileName),
    join(process.resourcesPath, 'build', fileName),
    join(__dirname, '../../build', fileName)
  ]
  return candidates.find((p) => existsSync(p))
}

function resolveAppIcon(): Electron.NativeImage | undefined {
  const pngPath = resolveIconFile('icon.png')
  if (!pngPath) return undefined
  try {
    const img = nativeImage.createFromBuffer(readFileSync(pngPath))
    if (!img.isEmpty()) return img
  } catch {
    // ignore
  }
  return undefined
}

function resolveWindowIcon(): string | Electron.NativeImage | undefined {
  if (process.platform === 'win32') {
    const icoPath = resolveIconFile('icon.ico')
    if (icoPath) return icoPath
  }
  return resolveAppIcon()
}

function syncKeyboardHookWindowActive(): void {
  const active = Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized() &&
      mainWindow.isFocused() &&
      !appLockManager?.isLocked()
  )
  if (active && mainWindow && !mainWindow.isDestroyed()) {
    rdpKeyboardHook?.setTargetWindowHandle(mainWindow.getNativeWindowHandle())
  }
  rdpKeyboardHook?.setWindowActive(active)
}

function showAndFocusWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  mainWindow.webContents.focus()
}

function recoverWindowFocus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) return
  // Windows 下外部原生进程（如 mstsc / CredUI）退出后，无边框窗口的 HWND 与 WebContents 焦点可能失步
  // 通过短延迟 blur -> focus -> webContents.focus 重置原生焦点路由
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) {
      return
    }
    if (mainWindow.isFocused()) {
      mainWindow.blur()
      mainWindow.focus()
    }
    mainWindow.webContents.focus()
  }, 60)
}

function rebuildTrayMenu(): void {
  if (!tray || !store) return
  const profiles = store
    .getProfiles()
    .sort((a, b) => (b.lastConnected ?? 0) - (a.lastConnected ?? 0))
    .slice(0, 8)
  const settings = store.getSettings()
  const t = getTranslations(settings.languageMode, app.getLocale())

  const quickConnectItems: Electron.MenuItemConstructorOptions[] =
    profiles.length > 0
      ? profiles.map((p) => ({
          label: `[${p.connectionType}] ${p.label} (${p.host})`,
          click: () => {
            showAndFocusWindow()
            if (!appLockManager?.isLocked()) {
              sendToRenderer('tray:quick-connect', p.id)
            }
          }
        }))
      : [{ label: t.trayNoConnections, enabled: false }]

  const menuTemplate: Electron.MenuItemConstructorOptions[] = [
    { label: t.trayShow, click: () => showAndFocusWindow() },
    { type: 'separator' },
    { label: t.trayQuickConnect, submenu: quickConnectItems },
    ...(settings.appLockEnabled
      ? [
          { type: 'separator' as const },
          {
            label: t.trayLock,
            click: () => {
              appLockManager?.lock()
            }
          }
        ]
      : []),
    { type: 'separator' },
    {
      label: t.trayQuit,
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ]

  tray.setContextMenu(Menu.buildFromTemplate(menuTemplate))
}

function createTray(): void {
  const icon = resolveAppIcon()
  const trayIcon = icon ? icon.resize({ width: 16, height: 16 }) : nativeImage.createEmpty()
  tray = new Tray(trayIcon)
  tray.setToolTip('HavenX — SSH / Mosh / ET / SFTP / SMB / VNC / RDP')
  tray.on('click', () => showAndFocusWindow())
  tray.on('double-click', () => showAndFocusWindow())
  rebuildTrayMenu()
}

function openOrUpdatePreviewWindow(payload: PreviewOpenPayload): void {
  latestPreviewPayload = payload
  const isAudio = payload.target.kind === 'audio'

  if (previewWindow && !previewWindow.isDestroyed()) {
    if (previewWindow.isMinimized()) previewWindow.restore()
    previewWindow.show()
    previewWindow.focus()
    previewWindow.webContents.send('preview:load', payload)
    return
  }

  previewWindow = new BrowserWindow({
    width: isAudio ? 420 : 1080,
    height: isAudio ? 240 : 720,
    minWidth: 340,
    minHeight: 220,
    frame: false,
    title: payload.target.name,
    backgroundColor: '#0e121c',
    icon: resolveWindowIcon(),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  previewWindow.once('ready-to-show', () => {
    previewWindow?.show()
  })

  previewWindow.on('enter-full-screen', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('preview:fullscreen-changed', true)
    }
  })
  previewWindow.on('leave-full-screen', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('preview:fullscreen-changed', false)
    }
  })

  previewWindow.on('closed', () => {
    previewWindow = null
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void previewWindow.loadURL(`${devUrl}#preview`)
  } else {
    void previewWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'preview' })
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 960,
    minHeight: 620,
    frame: false,
    title: 'HavenX',
    backgroundColor: '#131722',
    icon: resolveWindowIcon(),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const hwndBuf = mainWindow.getNativeWindowHandle()
      rdpKeyboardHook?.setTargetWindowHandle(hwndBuf)
      rdpClipboardBridge?.setOwnerWindowHandle(hwndBuf)
    }
    mainWindow?.show()
    syncKeyboardHookWindowActive()
  })

  mainWindow.on('maximize', () => sendToRenderer('window:maximized-changed', true))
  mainWindow.on('unmaximize', () => sendToRenderer('window:maximized-changed', false))
  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const hwndBuf = mainWindow.getNativeWindowHandle()
      rdpKeyboardHook?.setTargetWindowHandle(hwndBuf)
      rdpClipboardBridge?.setOwnerWindowHandle(hwndBuf)
      rdpClipboardBridge?.pollClipboardNow(false)
      mainWindow.webContents.focus()
    }
    syncKeyboardHookWindowActive()
  })
  mainWindow.on('blur', () => {
    rdpKeyboardHook?.setWindowActive(false)
    if (rdpKeyboardHook?.isGrabEnabled()) {
      sendToRenderer('rdp:keyboard-grab-release', undefined)
    }
  })
  mainWindow.on('minimize', () => {
    rdpKeyboardHook?.setWindowActive(false)
  })
  mainWindow.on('hide', () => {
    rdpKeyboardHook?.setWindowActive(false)
  })
  mainWindow.on('restore', () => {
    syncKeyboardHookWindowActive()
  })
  mainWindow.on('show', () => {
    syncKeyboardHookWindowActive()
  })

  mainWindow.webContents.on('before-input-event', (_ev, input) => {
    if ((input.type === 'keyDown' || input.type === 'keyUp') && !input.isComposing) {
      rdpKeyboardHook?.notifyRendererKeyInput()
    }
  })

  mainWindow.on('close', (ev) => {
    if (!isQuitting && tray && store?.getSettings().minimizeToTray) {
      ev.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpcHandlers(): void {
  // Window
  ipcMain.handle('window:minimize', () => mainWindow?.minimize())
  ipcMain.handle('window:maximize-toggle', () => {
    if (!mainWindow) return false
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
      return false
    }
    mainWindow.maximize()
    return true
  })
  ipcMain.handle('window:close', () => mainWindow?.close())
  ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false)

  // Store & CRUD
  ipcMain.handle('store:snapshot', () => store.getSnapshot())
  ipcMain.handle('store:save-profile', (_e, profile: ConnectionProfile) => {
    store.saveProfile(profile)
    rebuildTrayMenu()
    return store.getSnapshot()
  })
  ipcMain.handle('store:delete-profile', (_e, id: string) => {
    store.deleteProfile(id)
    rebuildTrayMenu()
    return store.getSnapshot()
  })
  ipcMain.handle('store:reorder-profile', (_e, id: string, direction: 'up' | 'down') => {
    store.reorderProfile(id, direction)
    rebuildTrayMenu()
    return store.getSnapshot()
  })
  ipcMain.handle('store:reorder-profiles', (_e, orderedIds: string[]) => {
    store.reorderProfiles(orderedIds)
    rebuildTrayMenu()
    return store.getSnapshot()
  })
  ipcMain.handle('network:discover-lan', () => discoverLanHosts())
  ipcMain.handle('ssh:import-config', async (_e, useDefaultPath: boolean) => {
    const defaultConfigPath = join(homedir(), '.ssh', 'config')
    let targetPath: string | null = null
    if (useDefaultPath && existsSync(defaultConfigPath)) {
      targetPath = defaultConfigPath
    } else if (mainWindow) {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Select OpenSSH Config File',
        defaultPath: join(homedir(), '.ssh'),
        properties: ['openFile']
      })
      if (!res.canceled && res.filePaths.length > 0) {
        targetPath = res.filePaths[0]
      }
    }
    if (!targetPath || !existsSync(targetPath)) {
      return { cancelled: true, importedCount: 0, skippedCount: 0 }
    }
    const content = readFileSync(targetPath, 'utf-8')
    const result = importSshConfigIntoStore(store, content)
    rebuildTrayMenu()
    sendToRenderer('store:updated', store.getSnapshot())
    return { cancelled: false, ...result }
  })
  ipcMain.handle('store:clear-connection-logs', () => {
    store.clearConnectionLogs()
    return store.getSnapshot()
  })
  ipcMain.handle('store:save-forward', (_e, rule: PortForwardRule) => {
    store.savePortForward(rule)
    return store.getSnapshot()
  })
  ipcMain.handle('store:delete-forward', (_e, id: string) => {
    store.deletePortForward(id)
    return store.getSnapshot()
  })
  ipcMain.handle('store:save-snippet', (_e, snippet: SnippetRecord) => {
    store.saveSnippet(snippet)
    return store.getSnapshot()
  })
  ipcMain.handle('store:delete-snippet', (_e, id: string) => {
    store.deleteSnippet(id)
    return store.getSnapshot()
  })
  ipcMain.handle('store:delete-known-host', (_e, hostname: string, port: number) => {
    store.deleteKnownHost(hostname, port)
    return store.getSnapshot()
  })
  ipcMain.handle('store:update-settings', (_e, patch: Partial<AppSettings>) => {
    if (
      appLockManager.isLocked() &&
      (patch.appLockEnabled !== undefined ||
        patch.appLockMode !== undefined ||
        patch.appLockTimeout !== undefined ||
        patch.appLockOnSystemLock !== undefined)
    ) {
      throw new Error('Cannot modify lock settings while HavenX is locked')
    }
    if (store.getSettings().appLockEnabled && patch.appLockEnabled === false) {
      throw new Error('Verification required to disable auto-lock')
    }
    store.updateSettings(patch)
    appLockManager.syncSettings()
    rebuildTrayMenu()
    const snap = store.getSnapshot()
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.webContents.send('store:updated', snap)
    }
    return snap
  })
  ipcMain.handle('store:set-app-lock', (_e, password: string | null) => {
    if (appLockManager.isLocked()) {
      throw new Error('Cannot modify lock password while HavenX is locked')
    }
    if (!password && store.getSettings().appLockEnabled) {
      throw new Error('Verification required to disable auto-lock')
    }
    store.setAppLockPassword(password)
    appLockManager.syncSettings()
    rebuildTrayMenu()
    return store.getSnapshot()
  })
  ipcMain.handle('store:verify-app-lock', (_e, password: string) => {
    if (appLockManager.isLocked()) {
      return appLockManager.unlockWithPassword(password)
    }
    return store.verifyAppLockPassword(password)
  })
  ipcMain.handle('app-lock:get-state', () => appLockManager.getState())
  ipcMain.handle('app-lock:lock', () => appLockManager.lock())
  ipcMain.on('app-lock:activity', () => {
    appLockManager?.recordActivity()
  })
  ipcMain.handle('app-lock:unlock-windows', async () => {
    const t = getTranslations(store.getSettings().languageMode, app.getLocale())
    const result = await appLockManager.unlockWithWindows('HavenX', t.appLockVerifyUnlockPrompt)
    recoverWindowFocus()
    return result
  })
  ipcMain.handle('app-lock:enable-windows', async () => {
    if (appLockManager.isLocked()) {
      return {
        result: { status: 'failed' as const, message: 'App is locked' },
        snapshot: store.getSnapshot()
      }
    }
    const t = getTranslations(store.getSettings().languageMode, app.getLocale())
    const result = await appLockManager.verifyWindowsIdentity('HavenX', t.appLockVerifyEnablePrompt)
    recoverWindowFocus()
    if (result.status === 'verified') {
      store.updateSettings({ appLockEnabled: true, appLockMode: 'WINDOWS' })
      appLockManager.syncSettings()
      rebuildTrayMenu()
      const snap = store.getSnapshot()
      sendToRenderer('store:updated', snap)
      return { result, snapshot: snap }
    }
    return { result, snapshot: store.getSnapshot() }
  })
  ipcMain.handle('app-lock:disable', async (_e, password?: string, useWindows?: boolean) => {
    if (appLockManager.isLocked()) {
      return {
        result: { status: 'failed' as const, message: 'App is locked' },
        snapshot: store.getSnapshot()
      }
    }
    const current = store.getSettings()
    if (!current.appLockEnabled) {
      return {
        result: { status: 'verified' as const },
        snapshot: store.getSnapshot()
      }
    }

    if (current.appLockMode === 'PASSWORD' && !useWindows) {
      const ok = typeof password === 'string' && store.verifyAppLockPassword(password)
      if (!ok) {
        return {
          result: { status: 'failed' as const, message: 'Incorrect password' },
          snapshot: store.getSnapshot()
        }
      }
      store.updateSettings({ appLockEnabled: false })
      appLockManager.syncSettings()
      rebuildTrayMenu()
      const snap = store.getSnapshot()
      sendToRenderer('store:updated', snap)
      return { result: { status: 'verified' as const }, snapshot: snap }
    }

    const t = getTranslations(current.languageMode, app.getLocale())
    const result = await appLockManager.verifyWindowsIdentity('HavenX', t.appLockVerifyDisablePrompt)
    recoverWindowFocus()
    if (result.status === 'verified') {
      store.updateSettings({ appLockEnabled: false })
      appLockManager.syncSettings()
      rebuildTrayMenu()
      const snap = store.getSnapshot()
      sendToRenderer('store:updated', snap)
      return { result, snapshot: snap }
    }
    return { result, snapshot: store.getSnapshot() }
  })
  ipcMain.handle(
    'app-lock:reset-password-with-windows',
    async (_e, newPassword: string | null) => {
      const trimmed = typeof newPassword === 'string' ? newPassword.trim() : ''
      if (newPassword !== null && !trimmed) {
        return {
          result: { status: 'failed' as const, message: 'New password cannot be empty' },
          snapshot: store.getSnapshot()
        }
      }
      const current = store.getSettings()
      const t = getTranslations(current.languageMode, app.getLocale())
      const result = await appLockManager.verifyWindowsIdentity('HavenX', t.appLockVerifyResetPrompt)
      recoverWindowFocus()
      if (result.status === 'verified') {
        if (newPassword === null) {
          store.updateSettings({ appLockEnabled: true, appLockMode: 'WINDOWS' })
        } else {
          store.setAppLockPassword(trimmed)
        }
        appLockManager.forceUnlockAfterVerified()
        appLockManager.syncSettings()
        rebuildTrayMenu()
        const snap = store.getSnapshot()
        sendToRenderer('store:updated', snap)
        return { result, snapshot: snap }
      }
      return { result, snapshot: store.getSnapshot() }
    }
  )
  ipcMain.handle('store:clear-transfer-history', () => {
    store.clearTransferHistory()
    return store.getSnapshot()
  })

  // SSH Keys
  ipcMain.handle('keys:generate', (_e, label: string, algorithm: GenerateKeyAlgorithm) => {
    const key = generateSshKeyPair(label, algorithm)
    const pub = store.saveKey(key)
    sendToRenderer('store:updated', store.getSnapshot())
    return pub
  })
  ipcMain.handle('keys:import-file', async (_e, label: string, passphrase?: string) => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Import SSH Private Key',
      properties: ['openFile'],
      filters: [
        { name: 'SSH Private Keys', extensions: ['pem', 'key', 'id_rsa', 'id_ed25519', 'ppk', '*'] }
      ]
    })
    if (res.canceled || res.filePaths.length === 0) return null
    const filePath = res.filePaths[0]
    const raw = readFileSync(filePath)
    const key = importSshPrivateKey(label || basename(filePath), raw, passphrase)
    const pub = store.saveKey(key)
    sendToRenderer('store:updated', store.getSnapshot())
    return pub
  })
  ipcMain.handle('keys:import-text', (_e, label: string, content: string, passphrase?: string) => {
    const key = importSshPrivateKey(label, content, passphrase)
    const pub = store.saveKey(key)
    sendToRenderer('store:updated', store.getSnapshot())
    return pub
  })
  ipcMain.handle('keys:delete', (_e, id: string) => {
    store.deleteKey(id)
    return store.getSnapshot()
  })
  ipcMain.handle('keys:deploy', (_e, profileId: string, keyId: string) =>
    sshManager.deployPublicKey(profileId, keyId)
  )

  // Backup (HAVEN_BACKUP_V1)
  ipcMain.handle('backup:export', async (_e, password: string) => {
    if (!mainWindow) return { saved: false }
    const defaultName = `havenx-backup-${new Date().toISOString().slice(0, 10)}.haven`
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export HavenX Encrypted Backup',
      defaultPath: defaultName,
      filters: [{ name: 'Haven Backup', extensions: ['haven', 'bin'] }]
    })
    if (res.canceled || !res.filePath) return { saved: false }
    const encrypted = exportHavenBackup(store, password)
    writeFileSync(res.filePath, encrypted)
    return { saved: true, filePath: res.filePath }
  })
  ipcMain.handle('backup:import', async (_e, password: string) => {
    if (!mainWindow) return { cancelled: true }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Import HavenX Encrypted Backup',
      properties: ['openFile'],
      filters: [{ name: 'Haven Backup', extensions: ['haven', 'bin', '*'] }]
    })
    if (res.canceled || res.filePaths.length === 0) return { cancelled: true }
    const raw = readFileSync(res.filePaths[0])
    const result = importHavenBackup(store, raw, password)
    sendToRenderer('store:updated', store.getSnapshot())
    return { cancelled: false, result }
  })

  // SSH Terminal
  ipcMain.handle('terminal:open', (_e, profileId: string, cols: number, rows: number) =>
    sshManager.openTerminalSession(profileId, cols, rows)
  )
  ipcMain.on('terminal:write', (_e, sessionId: string, data: string) => {
    sshManager.writeTerminal(sessionId, data)
  })
  ipcMain.on('terminal:resize', (_e, sessionId: string, cols: number, rows: number) => {
    sshManager.resizeTerminal(sessionId, cols, rows)
  })
  ipcMain.handle('terminal:close', (_e, sessionId: string) => {
    sshManager.closeTerminalSession(sessionId)
  })
  ipcMain.handle('terminal:reconnect', (_e, sessionId: string) =>
    sshManager.reconnectTerminalSession(sessionId)
  )
  ipcMain.handle('terminal:cancel-reconnect', (_e, sessionId: string) => {
    sshManager.cancelReconnect(sessionId)
  })
  ipcMain.handle('terminal:export-log', async (_e, defaultFileName: string, content: string) => {
    if (!mainWindow) return { saved: false }
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Terminal Session Log',
      defaultPath: defaultFileName,
      filters: [{ name: 'Log Files', extensions: ['log', 'txt'] }]
    })
    if (res.canceled || !res.filePath) return { saved: false }
    writeFileSync(res.filePath, content, 'utf-8')
    return { saved: true, filePath: res.filePath }
  })
  ipcMain.handle('terminal:list', () => sshManager.getTerminalSessions())

  // Prompts
  ipcMain.handle('ssh:respond-host-key', (_e, requestId: string, accepted: boolean) => {
    sshManager.resolveHostKey(requestId, accepted)
  })
  ipcMain.handle('ssh:respond-password', (_e, requestId: string, password: string | null) => {
    sshManager.resolvePassword(requestId, password)
  })

  // SFTP & SMB Unified File Operations
  ipcMain.handle('sftp:list', (_e, profileId: string, targetPath?: string) =>
    getFileBackend(profileId).listDirectory(profileId, targetPath)
  )
  ipcMain.handle('sftp:disconnect', (_e, profileId: string) => {
    getFileBackend(profileId).disconnect(profileId)
  })
  ipcMain.handle('sftp:mkdir', (_e, profileId: string, remotePath: string) =>
    getFileBackend(profileId).createDirectory(profileId, remotePath)
  )
  ipcMain.handle('sftp:rename', (_e, profileId: string, oldPath: string, newPath: string) =>
    getFileBackend(profileId).renamePath(profileId, oldPath, newPath)
  )
  ipcMain.handle('sftp:delete', (_e, profileId: string, remotePath: string, isDirectory: boolean) =>
    getFileBackend(profileId).deletePath(profileId, remotePath, isDirectory)
  )
  ipcMain.handle('sftp:read-text', (_e, profileId: string, remotePath: string) =>
    getFileBackend(profileId).readTextFile(profileId, remotePath)
  )
  ipcMain.handle('sftp:write-text', (_e, profileId: string, remotePath: string, content: string) =>
    getFileBackend(profileId).writeTextFile(profileId, remotePath, content)
  )
  ipcMain.handle('sftp:read-image', async (_e, profileId: string, remotePath: string) => {
    const buf = await getFileBackend(profileId).readFileBuffer(profileId, remotePath)
    const mime = guessMimeType(remotePath)
    return `data:${mime};base64,${buf.toString('base64')}`
  })
  ipcMain.handle('sftp:media-url', (_e, profileId: string, remotePath: string) =>
    mediaServer.createStreamUrl(profileId, remotePath)
  )
  ipcMain.handle('sftp:revoke-media', (_e, token: string) => {
    mediaServer.revokeToken(token)
  })
  ipcMain.handle('sftp:pick-upload', async (_e, profileId: string, remoteDir: string) => {
    if (!mainWindow) return []
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Upload Files',
      properties: ['openFile', 'multiSelections']
    })
    if (res.canceled || res.filePaths.length === 0) return []
    const backend = getFileBackend(profileId)
    const tasks = []
    for (const filePath of res.filePaths) {
      tasks.push(await backend.uploadFile(profileId, filePath, remoteDir))
    }
    sendToRenderer('store:updated', store.getSnapshot())
    return tasks
  })
  ipcMain.handle(
    'sftp:upload-paths',
    async (_e, profileId: string, localPaths: string[], remoteDir: string) => {
      const backend = getFileBackend(profileId)
      const tasks = []
      for (const filePath of localPaths) {
        if (filePath) {
          tasks.push(await backend.uploadFile(profileId, filePath, remoteDir))
        }
      }
      sendToRenderer('store:updated', store.getSnapshot())
      return tasks
    }
  )
  ipcMain.handle('sftp:download-dialog', async (_e, profileId: string, remotePath: string) => {
    if (!mainWindow) return null
    const fileName = posixPath.basename(remotePath)
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Download File',
      defaultPath: join(app.getPath('downloads'), fileName)
    })
    if (res.canceled || !res.filePath) return null
    const task = await getFileBackend(profileId).downloadFile(profileId, remotePath, res.filePath)
    sendToRenderer('store:updated', store.getSnapshot())
    return task
  })
  ipcMain.handle('sftp:cancel-transfer', (_e, taskId: string) => {
    sftpManager.cancelTransfer(taskId)
    smbManager.cancelTransfer(taskId)
  })
  ipcMain.handle('sftp:active-transfers', () => [
    ...sftpManager.getActiveTransfers(),
    ...smbManager.getActiveTransfers()
  ])

  // VNC & RDP
  ipcMain.handle('vnc:open', async (_e, profileId: string) => {
    const profile = store.getProfile(profileId)
    try {
      const info = await vncManager.openVncSession(profileId)
      if (profile) {
        store.addConnectionLog({
          profileId,
          label: profile.label,
          host: `${profile.host}:${info.port}`,
          protocol: 'VNC',
          status: 'connected'
        })
        sendToRenderer('store:updated', store.getSnapshot())
      }
      return info
    } catch (err) {
      if (profile) {
        store.addConnectionLog({
          profileId,
          label: profile.label,
          host: `${profile.host}:${profile.vncPort || 5900}`,
          protocol: 'VNC',
          status: 'failed',
          message: err instanceof Error ? err.message : String(err)
        })
        sendToRenderer('store:updated', store.getSnapshot())
      }
      throw err
    }
  })
  ipcMain.handle('vnc:close', (_e, sessionId: string) => vncManager.closeVncSession(sessionId))
  ipcMain.handle('vnc:list', () => vncManager.getSessions())

  ipcMain.handle('rdp:launch', async (_e, profileId: string) => {
    const profile = store.getProfile(profileId)
    try {
      const info = await rdpManager.launchRdpSession(profileId)
      if (profile) {
        store.addConnectionLog({
          profileId,
          label: profile.label,
          host: `${profile.host}:${info.targetPort}`,
          protocol: 'RDP',
          status: 'connected'
        })
        sendToRenderer('store:updated', store.getSnapshot())
      }
      return info
    } catch (err) {
      if (profile) {
        store.addConnectionLog({
          profileId,
          label: profile.label,
          host: `${profile.host}:${profile.rdpPort || 3389}`,
          protocol: 'RDP',
          status: 'failed',
          message: err instanceof Error ? err.message : String(err)
        })
        sendToRenderer('store:updated', store.getSnapshot())
      }
      throw err
    }
  })
  ipcMain.handle('rdp:get-credentials', (_e, sessionId: string) =>
    rdpManager.getSessionCredentials(sessionId)
  )
  ipcMain.handle(
    'rdp:save-credentials',
    (_e, sessionId: string, creds: { username: string; password: string; domain?: string }) =>
      rdpManager.updateSessionCredentials(sessionId, creds)
  )
  ipcMain.handle('rdp:open-external', (_e, sessionId: string) =>
    rdpManager.openExternalMstsc(sessionId)
  )
  ipcMain.handle('rdp:relaunch', (_e, sessionId: string) => rdpManager.openExternalMstsc(sessionId))
  ipcMain.handle('rdp:close', (_e, sessionId: string) => rdpManager.closeRdpSession(sessionId))
  ipcMain.handle('rdp:list', () => rdpManager.getSessions())
  ipcMain.handle('rdp:set-keyboard-grab', (_e, enable: boolean) => {
    if (enable && appLockManager?.isLocked()) {
      rdpKeyboardHook.setWindowActive(false)
      return false
    }
    syncKeyboardHookWindowActive()
    return rdpKeyboardHook.setGrabEnabled(Boolean(enable))
  })
  ipcMain.handle('rdp:keyboard-grab-supported', () => rdpKeyboardHook.isSupported())
  ipcMain.handle('rdp:clip-supported', () => rdpClipboardBridge.isNativeSupported())
  ipcMain.handle('rdp:clip-set-monitoring', (_e, sessionId: string, active: boolean) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      rdpClipboardBridge.setOwnerWindowHandle(mainWindow.getNativeWindowHandle())
    }
    rdpClipboardBridge.setSessionMonitoring(sessionId, Boolean(active))
  })
  ipcMain.handle('rdp:clip-get-local-snapshot', () => rdpClipboardBridge.getLocalClipboardSnapshot())
  ipcMain.handle('rdp:clip-stage-local-paths', (_e, paths: string[]) =>
    rdpClipboardBridge.stageLocalPaths(Array.isArray(paths) ? paths : [])
  )
  ipcMain.handle('rdp:clip-pick-upload-files', async () => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Files to Transfer',
      properties: ['openFile', 'multiSelections']
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return rdpClipboardBridge.stageLocalPaths(res.filePaths)
  })
  ipcMain.handle(
    'rdp:clip-read-chunk',
    (_e, batchId: string, fileIndex: number, position: number, length: number) =>
      rdpClipboardBridge.readStagedFileChunk(batchId, fileIndex, position, length)
  )
  ipcMain.handle(
    'rdp:clip-begin-remote-stage',
    (_e, sessionId: string, files: RdpClipboardFileDescriptor[]) =>
      rdpClipboardBridge.beginRemoteStageBatch(sessionId, files)
  )
  ipcMain.handle(
    'rdp:clip-write-remote-chunk',
    (_e, batchId: string, fileIndex: number, offset: number, chunk: Uint8Array) =>
      rdpClipboardBridge.writeRemoteStageChunk(batchId, fileIndex, offset, chunk)
  )
  ipcMain.handle(
    'rdp:clip-finish-remote-file',
    (_e, batchId: string, fileIndex: number, lastModified?: number) =>
      rdpClipboardBridge.finishRemoteStageFile(batchId, fileIndex, lastModified)
  )
  ipcMain.handle('rdp:clip-commit-remote-stage', (_e, batchId: string) =>
    rdpClipboardBridge.commitRemoteStageToClipboard(batchId)
  )
  ipcMain.handle('rdp:clip-abort-remote-stage', (_e, batchId: string) =>
    rdpClipboardBridge.abortRemoteStageBatch(batchId)
  )
  ipcMain.handle(
    'rdp:clip-save-staged-file',
    async (
      _e,
      payload: {
        batchId: string
        fileIndex: number
        fileName: string
        targetDir?: string
        promptDialog?: boolean
        preserveRelPath?: boolean
      }
    ) => {
      const stagedPath = rdpClipboardBridge.getStagedRemoteFilePath(payload.batchId, payload.fileIndex)
      if (!stagedPath) {
        return { saved: false }
      }
      if (payload.promptDialog && mainWindow) {
        const safeFileName = sanitizeSafeSegment(basename(payload.fileName) || 'download.bin')
        const res = await dialog.showSaveDialog(mainWindow, {
          title: 'Save Remote File',
          defaultPath: join(app.getPath('downloads'), safeFileName)
        })
        if (res.canceled || !res.filePath) {
          return { saved: false }
        }
        copyFileSync(stagedPath, res.filePath)
        return { saved: true, filePath: res.filePath }
      }
      const destDir = payload.targetDir || app.getPath('downloads')
      return rdpClipboardBridge.copyStagedRemoteFile(
        payload.batchId,
        payload.fileIndex,
        destDir,
        payload.preserveRelPath !== false
      )
    }
  )
  ipcMain.handle('rdp:pick-save-dir', async () => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Download Folder',
      defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })
  ipcMain.handle(
    'rdp:save-downloaded-file',
    async (
      _e,
      payload: {
        fileName: string
        relativePath?: string
        data: Uint8Array
        targetDir?: string
        promptDialog?: boolean
      }
    ) => {
      const buf = Buffer.from(payload.data)
      const safeFileName = sanitizeSafeSegment(basename(payload.fileName) || 'download.bin')

      if (payload.promptDialog && mainWindow) {
        const res = await dialog.showSaveDialog(mainWindow, {
          title: 'Save Remote File',
          defaultPath: join(app.getPath('downloads'), safeFileName)
        })
        if (res.canceled || !res.filePath) {
          return { saved: false }
        }
        writeFileSync(res.filePath, buf)
        return { saved: true, filePath: res.filePath }
      }

      const baseDir = resolvePath(payload.targetDir || app.getPath('downloads'))
      let destDir = baseDir
      if (payload.relativePath) {
        const relSegments = payload.relativePath
          .split(/[\\/]+/)
          .filter((s) => s && s !== '.' && s !== '..')
          .map(sanitizeSafeSegment)
        if (relSegments.length > 0) {
          const resolvedSub = resolvePath(baseDir, ...relSegments)
          if (resolvedSub === baseDir || resolvedSub.startsWith(baseDir + '\\') || resolvedSub.startsWith(baseDir + '/')) {
            destDir = resolvedSub
          }
        }
      }
      mkdirSync(destDir, { recursive: true })
      const destPath = buildUniqueFilePath(destDir, safeFileName)
      writeFileSync(destPath, buf)
      return { saved: true, filePath: destPath }
    }
  )

  // Standalone Preview Window
  ipcMain.handle('preview:open', (_e, payload: PreviewOpenPayload) => {
    if (appLockManager?.isLocked()) return
    openOrUpdatePreviewWindow(payload)
  })
  ipcMain.handle('preview:get-initial', () => latestPreviewPayload)
  ipcMain.handle('preview:minimize', () => previewWindow?.minimize())
  ipcMain.handle('preview:fullscreen-toggle', () => {
    if (!previewWindow || previewWindow.isDestroyed()) return false
    const next = !previewWindow.isFullScreen()
    previewWindow.setFullScreen(next)
    return next
  })
  ipcMain.handle('preview:pin-toggle', () => {
    if (!previewWindow || previewWindow.isDestroyed()) return false
    const next = !previewWindow.isAlwaysOnTop()
    previewWindow.setAlwaysOnTop(next)
    return next
  })
  ipcMain.handle('preview:close', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.close()
    }
  })

  // App version & In-app updater
  ipcMain.handle('app:get-version', () => app.getVersion())
  ipcMain.handle('updater:check', () => checkForUpdates(app.getVersion()))
  ipcMain.handle(
    'updater:download-and-install',
    async (_e, downloadUrl: string, fileName: string) => {
      const destPath = await downloadInstaller(downloadUrl, fileName, (progress) => {
        sendToRenderer('updater:download-progress', progress)
      })
      const openErr = await shell.openPath(destPath)
      if (openErr) {
        throw new Error(openErr)
      }
      // 允许安装程序顺利更新，延迟片刻退出当前进程释放文件锁
      isQuitting = true
      setTimeout(() => app.quit(), 800)
      return destPath
    }
  )

  // Utilities
  ipcMain.handle('util:open-external', (_e, url: string) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return shell.openExternal(url)
    }
    return Promise.resolve()
  })
  ipcMain.handle('util:show-in-folder', (_e, filePath: string) => {
    shell.showItemInFolder(filePath)
  })
  ipcMain.handle('util:notify', (_e, title: string, body: string) => {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show()
    }
  })
}

function wireDomainEvents(): void {
  sshManager.on('terminal-data', (payload) => sendToRenderer('terminal:data', payload))
  sshManager.on('terminal-state', (info) => sendToRenderer('terminal:state', info))
  sshManager.on('terminal-closed', (payload) => sendToRenderer('terminal:closed', payload))
  sshManager.on('host-key-prompt', (prompt) => sendToRenderer('ssh:host-key-prompt', prompt))
  sshManager.on('password-prompt', (prompt) => sendToRenderer('ssh:password-prompt', prompt))
  sshManager.on('store-updated', () => sendToRenderer('store:updated', store.getSnapshot()))

  sftpManager.on('transfer-update', (task) => sendToRenderer('sftp:transfer-update', task))
  smbManager.on('transfer-update', (task) => sendToRenderer('sftp:transfer-update', task))
  vncManager.on('vnc-state', (info) => sendToRenderer('vnc:state', info))
  vncManager.on('vnc-closed', (payload) => sendToRenderer('vnc:closed', payload))
  rdpManager.on('rdp-state', (info) => sendToRenderer('rdp:state', info))
  rdpManager.on('store-updated', () => sendToRenderer('store:updated', store.getSnapshot()))
  rdpManager.on('rdp-closed', (payload) => {
    rdpClipboardBridge?.setSessionMonitoring(payload.sessionId, false)
    sendToRenderer('rdp:closed', payload)
  })
  rdpManager.on('rdp-external-exit', (payload) => {
    sendToRenderer('rdp:external-exit', payload)
    recoverWindowFocus()
  })
  rdpKeyboardHook.on('key', (ev) => {
    appLockManager?.recordActivity()
    sendToRenderer('rdp:captured-key', ev)
  })
  rdpKeyboardHook.on('escape', () => sendToRenderer('rdp:keyboard-grab-escaped', undefined))
  rdpKeyboardHook.on('release', () => sendToRenderer('rdp:keyboard-grab-release', undefined))
  rdpClipboardBridge.on('local-clipboard-change', (snapshot) =>
    sendToRenderer('rdp:local-clipboard-files', snapshot)
  )

  appLockManager.on('state-changed', (state: AppLockState) => {
    sendToRenderer('app-lock:state-changed', state)
    if (state.locked) {
      rdpKeyboardHook?.setWindowActive(false)
      if (rdpKeyboardHook?.isGrabEnabled()) {
        sendToRenderer('rdp:keyboard-grab-release', undefined)
      }
      if (previewWindow && !previewWindow.isDestroyed() && previewWindow.isVisible()) {
        previewHiddenByLock = true
        previewWindow.hide()
      }
    } else {
      syncKeyboardHookWindowActive()
      if (previewHiddenByLock) {
        previewHiddenByLock = false
        if (previewWindow && !previewWindow.isDestroyed()) {
          previewWindow.show()
        }
      }
    }
  })
}

app.setAppUserModelId(
  app.isPackaged ? 'com.hension.havenx.windows' : 'com.hension.havenx.windows.dev'
)

const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showAndFocusWindow()
  })

  app.whenReady().then(() => {
    store = new HavenStore()
    appLockManager = new AppLockManager({
      getSettings: () => store.getSettings(),
      verifyPassword: (password) => store.verifyAppLockPassword(password),
      authenticateWindows: ({ caption, message }) =>
        verifyWindowsUserIdentity({
          hwndBuffer:
            mainWindow && !mainWindow.isDestroyed() ? mainWindow.getNativeWindowHandle() : null,
          caption,
          message
        })
    })
    sshManager = new SshManager(store)
    sftpManager = new SftpManager(store, sshManager)
    smbManager = new SmbManager(store, sshManager)
    mediaServer = new LocalMediaPreviewServer({
      statFile: (profileId, remotePath) => getFileBackend(profileId).statFile(profileId, remotePath),
      createRangeReadStream: (profileId, remotePath, start, end) =>
        getFileBackend(profileId).createRangeReadStream(profileId, remotePath, start, end)
    })
    vncManager = new VncBridgeManager(store, sshManager)
    rdpManager = new RdpLauncherManager(store, sshManager)
    rdpKeyboardHook = new RdpKeyboardHookManager()
    rdpClipboardBridge = new RdpClipboardBridge()

    registerIpcHandlers()
    wireDomainEvents()
    appLockManager.startTimer()
    powerMonitor.on('lock-screen', () => {
      rdpKeyboardHook?.setWindowActive(false)
      appLockManager.handleSystemLockOrSuspend()
    })
    powerMonitor.on('suspend', () => {
      rdpKeyboardHook?.setWindowActive(false)
      appLockManager.handleSystemLockOrSuspend()
    })
    powerMonitor.on('unlock-screen', () => {
      // 等待系统从安全桌面切回后再刷新挂载状态，避免 SetWindowsHookExW 瞬时失败
      setTimeout(() => {
        syncKeyboardHookWindowActive()
        rdpKeyboardHook?.reinstallHook(true)
      }, 250)
    })
    powerMonitor.on('resume', () => {
      setTimeout(() => {
        syncKeyboardHookWindowActive()
        rdpKeyboardHook?.reinstallHook(true)
      }, 250)
    })
    createTray()
    createWindow()

    app.on('activate', () => {
      showAndFocusWindow()
    })
  })
}

app.on('before-quit', () => {
  isQuitting = true
  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.destroy()
    previewWindow = null
  }
  tray?.destroy()
  tray = null
  appLockManager?.dispose()
  rdpKeyboardHook?.dispose()
  rdpClipboardBridge?.dispose()
  rdpManager?.disposeAll()
  vncManager?.disposeAll()
  mediaServer?.dispose()
  smbManager?.disposeAll()
  sftpManager?.disposeAll()
  sshManager?.disposeAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (!tray || !store?.getSettings().minimizeToTray)) {
    app.quit()
  }
})
