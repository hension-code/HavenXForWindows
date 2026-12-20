import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { getTranslations, type TranslationDict } from '@shared/i18n'
import {
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type ConnectionProfile,
  type HavenStoreSnapshot,
  type HostKeyPrompt,
  type NavScreen,
  type PasswordPrompt,
  type PreviewSiblingItem,
  type RdpSessionInfo,
  type TerminalSessionInfo,
  type TransferTask,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type VncSessionInfo,
  type WindowsAuthResult
} from '@shared/types'

export interface ToastItem {
  id: string
  message: string
  kind: 'info' | 'error' | 'warning'
}

export type AppDialogState =
  | {
      kind: 'confirm'
      message: string
      title?: string
      danger?: boolean
    }
  | {
      kind: 'prompt'
      message: string
      title?: string
      defaultValue?: string
      placeholder?: string
      password?: boolean
    }

export type { PreviewSiblingItem }

interface AppContextValue {
  snapshot: HavenStoreSnapshot
  t: TranslationDict
  resolvedTheme: 'dark' | 'light'
  activeScreen: NavScreen
  setActiveScreen: (screen: NavScreen) => void
  toasts: ToastItem[]
  pushToast: (message: string, kind?: ToastItem['kind']) => void

  // Sessions
  terminalSessions: TerminalSessionInfo[]
  activeTerminalId: string | null
  setActiveTerminalId: (id: string | null) => void
  openTerminalForProfile: (profileId: string) => Promise<void>
  closeTerminalSession: (sessionId: string) => Promise<void>
  reconnectTerminalSession: (sessionId: string) => Promise<void>
  cancelTerminalReconnect: (sessionId: string) => Promise<void>

  // SFTP target
  activeSftpProfileId: string | null
  openSftpForProfile: (profileId: string) => void
  activeTransfers: TransferTask[]

  // Desktop (VNC / RDP)
  vncSessions: VncSessionInfo[]
  activeVncId: string | null
  setActiveVncId: (id: string | null) => void
  openVncForProfile: (profileId: string) => Promise<void>
  closeVncSession: (sessionId: string) => Promise<void>

  rdpSessions: RdpSessionInfo[]
  activeDesktopKey: string | null
  setActiveDesktopKey: (key: string | null) => void
  launchRdpForProfile: (profileId: string) => Promise<void>
  closeRdpSession: (sessionId: string) => Promise<void>

  // Prompts & Lock
  hostKeyPrompt: HostKeyPrompt | null
  passwordPrompt: PasswordPrompt | null
  respondHostKey: (accepted: boolean) => Promise<void>
  respondPassword: (password: string | null) => Promise<void>
  appDialog: AppDialogState | null
  confirmDialog: (message: string, options?: { title?: string; danger?: boolean }) => Promise<boolean>
  promptDialog: (
    message: string,
    options?: { title?: string; defaultValue?: string; placeholder?: string; password?: boolean }
  ) => Promise<string | null>
  resolveAppDialog: (result: boolean | string | null) => void
  isLocked: boolean
  isAuthenticatingLock: boolean
  lockApp: () => void
  unlockApp: (password: string) => Promise<boolean>
  unlockAppWithWindows: () => Promise<WindowsAuthResult>
  commandPaletteOpen: boolean
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>

  // Standalone desktop preview window (detached from main app window)
  openFloatingPreview: (
    profileId: string,
    target: PreviewSiblingItem,
    siblings: PreviewSiblingItem[]
  ) => Promise<void>

  // App version & Updater
  appVersion: string
  updateInfo: UpdateCheckResult | null
  checkingUpdate: boolean
  updateDownload: UpdateDownloadProgress | null
  runUpdateCheck: (silent?: boolean) => Promise<void>
  startUpdateDownload: () => Promise<void>

  // Store mutation helper
  setSnapshot: React.Dispatch<React.SetStateAction<HavenStoreSnapshot>>
  refreshSnapshot: () => Promise<void>
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>
  connectProfileDefault: (profile: ConnectionProfile) => Promise<void>
}

const EMPTY_SNAPSHOT: HavenStoreSnapshot = {
  profiles: [],
  keys: [],
  knownHosts: [],
  portForwards: [],
  snippets: [],
  settings: DEFAULT_APP_SETTINGS,
  transferHistory: [],
  connectionLogs: []
}

const AppContext = createContext<AppContextValue | null>(null)

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [snapshot, setSnapshot] = useState<HavenStoreSnapshot>(EMPTY_SNAPSHOT)
  const [activeScreen, setActiveScreen] = useState<NavScreen>('connections')
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true
  )

  const [terminalSessions, setTerminalSessions] = useState<TerminalSessionInfo[]>([])
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null)

  const [activeSftpProfileId, setActiveSftpProfileId] = useState<string | null>(null)
  const [activeTransfers, setActiveTransfers] = useState<TransferTask[]>([])

  const [vncSessions, setVncSessions] = useState<VncSessionInfo[]>([])
  const [activeVncId, setActiveVncId] = useState<string | null>(null)
  const [rdpSessions, setRdpSessions] = useState<RdpSessionInfo[]>([])
  const [activeDesktopKey, setActiveDesktopKey] = useState<string | null>(null)
  const vncSessionsRef = useRef<VncSessionInfo[]>([])
  vncSessionsRef.current = vncSessions
  const rdpSessionsRef = useRef<RdpSessionInfo[]>([])
  rdpSessionsRef.current = rdpSessions
  const closedVncIdsRef = useRef<Set<string>>(new Set())
  const closedRdpIdsRef = useRef<Set<string>>(new Set())

  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null)
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPrompt | null>(null)
  const [appDialog, setAppDialog] = useState<AppDialogState | null>(null)
  const dialogResolverRef = useRef<((result: boolean | string | null) => void) | null>(null)
  const [isLocked, setIsLocked] = useState<boolean>(false)
  const [isAuthenticatingLock, setIsAuthenticatingLock] = useState<boolean>(false)
  const isLockedRef = useRef<boolean>(false)
  isLockedRef.current = isLocked
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false)
  const [appVersion, setAppVersion] = useState<string>('1.5.5')
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState<boolean>(false)
  const [updateDownload, setUpdateDownload] = useState<UpdateDownloadProgress | null>(null)
  const snapshotRef = useRef<HavenStoreSnapshot>(EMPTY_SNAPSHOT)
  snapshotRef.current = snapshot

  const pushToast = useCallback((message: string, kind: ToastItem['kind'] = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setToasts((prev) => [...prev.slice(-4), { id, message, kind }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, 3800)
  }, [])

  const refreshSnapshot = useCallback(async () => {
    const data = await window.havenApi.getSnapshot()
    setSnapshot(data)
    return
  }, [])

  // Initial load & IPC event subscriptions
  useEffect(() => {
    let mounted = true
    void (async () => {
      const [snap, lockState, terms, vncs, rdps, transfers, ver] = await Promise.all([
        window.havenApi.getSnapshot(),
        window.havenApi.getAppLockState(),
        window.havenApi.listTerminals(),
        window.havenApi.vncList(),
        window.havenApi.rdpList(),
        window.havenApi.sftpGetActiveTransfers(),
        window.havenApi.getAppVersion()
      ])
      if (!mounted) return
      setAppVersion(ver)
      setSnapshot(snap)
      setIsLocked(lockState.locked)
      setIsAuthenticatingLock(lockState.authenticating)
      setTerminalSessions(terms)
      setVncSessions(vncs)
      setRdpSessions(rdps)
      setActiveTransfers(transfers)
      if (snap.settings.autoCheckUpdates) {
        window.setTimeout(() => {
          void window.havenApi
            .checkForUpdates()
            .then((res) => {
              if (mounted) setUpdateInfo(res)
            })
            .catch(() => {
              // 静默检查失败不打扰用户
            })
        }, 3500)
      }
    })()

    const unsubs = [
      window.havenApi.onStoreUpdated((snap) => setSnapshot(snap)),
      window.havenApi.onTerminalState((info) => {
        setTerminalSessions((prev) => {
          const idx = prev.findIndex((s) => s.sessionId === info.sessionId)
          if (idx >= 0) {
            const copy = [...prev]
            copy[idx] = info
            return copy
          }
          return [...prev, info]
        })
      }),
      window.havenApi.onTerminalClosed(({ sessionId }) => {
        setTerminalSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
        setActiveTerminalId((cur) => (cur === sessionId ? null : cur))
      }),
      window.havenApi.onHostKeyPrompt((prompt) => setHostKeyPrompt(prompt)),
      window.havenApi.onPasswordPrompt((prompt) => setPasswordPrompt(prompt)),
      window.havenApi.onTransferUpdate((task) => {
        setActiveTransfers((prev) => {
          if (task.status === 'running' || task.status === 'queued') {
            const idx = prev.findIndex((t) => t.id === task.id)
            if (idx >= 0) {
              const copy = [...prev]
              copy[idx] = task
              return copy
            }
            return [task, ...prev]
          }
          return prev.filter((t) => t.id !== task.id)
        })
      }),
      window.havenApi.onVncState((info) => {
        if (closedVncIdsRef.current.has(info.sessionId)) return
        setVncSessions((prev) => {
          const idx = prev.findIndex((s) => s.sessionId === info.sessionId)
          if (idx >= 0) {
            const copy = [...prev]
            copy[idx] = info
            return copy
          }
          return [...prev, info]
        })
      }),
      window.havenApi.onVncClosed(({ sessionId }) => {
        closedVncIdsRef.current.add(sessionId)
        setVncSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
        setActiveVncId((cur) => (cur === sessionId ? null : cur))
        setActiveDesktopKey((cur) => (cur === `vnc:${sessionId}` ? null : cur))
      }),
      window.havenApi.onRdpState((info) => {
        if (closedRdpIdsRef.current.has(info.sessionId)) return
        setRdpSessions((prev) => {
          const idx = prev.findIndex((s) => s.sessionId === info.sessionId)
          if (idx >= 0) {
            const copy = [...prev]
            copy[idx] = info
            return copy
          }
          return [...prev, info]
        })
      }),
      window.havenApi.onRdpClosed(({ sessionId }) => {
        closedRdpIdsRef.current.add(sessionId)
        setRdpSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
        setActiveDesktopKey((cur) => (cur === `rdp:${sessionId}` ? null : cur))
      }),
      window.havenApi.onAppLockStateChange((state) => {
        setIsLocked(state.locked)
        setIsAuthenticatingLock(state.authenticating)
        if (state.locked) {
          setCommandPaletteOpen(false)
        }
      }),
      window.havenApi.onTrayLock(() => {
        if (snapshotRef.current.settings.appLockEnabled) {
          void window.havenApi.lockAppNow()
        }
      }),
      window.havenApi.onUpdateDownloadProgress((progress) => {
        setUpdateDownload(progress)
      })
    ]

    const onGlobalKey = (e: KeyboardEvent): void => {
      if (isLockedRef.current) return
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyK') {
        e.preventDefault()
        setCommandPaletteOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onGlobalKey)

    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onMqChange = (e: MediaQueryListEvent): void => setSystemDark(e.matches)
    mq.addEventListener('change', onMqChange)

    return () => {
      mounted = false
      window.removeEventListener('keydown', onGlobalKey)
      mq.removeEventListener('change', onMqChange)
      for (const fn of unsubs) fn()
    }
  }, [])

  // Theme application
  const resolvedTheme: 'dark' | 'light' = useMemo(() => {
    if (snapshot.settings.theme === 'DARK') return 'dark'
    if (snapshot.settings.theme === 'LIGHT') return 'light'
    return systemDark ? 'dark' : 'light'
  }, [snapshot.settings.theme, systemDark])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme)
  }, [resolvedTheme])

  // Report user activity (throttled) to main-process idle auto-lock manager
  useEffect(() => {
    if (!snapshot.settings.appLockEnabled || isLocked) return
    let lastReportedAt = 0
    const markActive = (): void => {
      const now = Date.now()
      if (now - lastReportedAt >= 2000) {
        lastReportedAt = now
        window.havenApi.reportUserActivity()
      }
    }
    const opts: AddEventListenerOptions = { passive: true, capture: true }
    window.addEventListener('mousemove', markActive, opts)
    window.addEventListener('keydown', markActive, opts)
    window.addEventListener('mousedown', markActive, opts)
    window.addEventListener('wheel', markActive, opts)
    window.addEventListener('touchstart', markActive, opts)

    return () => {
      window.removeEventListener('mousemove', markActive, opts)
      window.removeEventListener('keydown', markActive, opts)
      window.removeEventListener('mousedown', markActive, opts)
      window.removeEventListener('wheel', markActive, opts)
      window.removeEventListener('touchstart', markActive, opts)
    }
  }, [snapshot.settings.appLockEnabled, isLocked])

  const t = useMemo(() => getTranslations(snapshot.settings.languageMode), [snapshot.settings.languageMode])

  const updateSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const snap = await window.havenApi.updateSettings(patch)
    setSnapshot(snap)
  }, [])

  const openTerminalForProfile = useCallback(
    async (profileId: string) => {
      setActiveScreen('terminal')
      try {
        const info = await window.havenApi.openTerminal(profileId, 110, 32)
        setActiveTerminalId(info.sessionId)
        if (info.status === 'error' && info.errorMessage) {
          pushToast(info.errorMessage, 'error')
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [pushToast]
  )

  const closeTerminalSession = useCallback(async (sessionId: string) => {
    await window.havenApi.closeTerminal(sessionId)
  }, [])

  const reconnectTerminalSession = useCallback(
    async (sessionId: string) => {
      try {
        const info = await window.havenApi.reconnectTerminal(sessionId)
        setActiveTerminalId(info.sessionId)
        if (info.status === 'error' && info.errorMessage) {
          pushToast(info.errorMessage, 'error')
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [pushToast]
  )

  const cancelTerminalReconnect = useCallback(async (sessionId: string) => {
    await window.havenApi.cancelTerminalReconnect(sessionId)
  }, [])

  const openSftpForProfile = useCallback((profileId: string) => {
    setActiveSftpProfileId(profileId)
    setActiveScreen('sftp')
  }, [])

  const openVncForProfile = useCallback(
    async (profileId: string) => {
      setActiveScreen('desktop')
      const existing = vncSessionsRef.current.find((s) => s.profileId === profileId)
      if (existing) {
        setActiveVncId(existing.sessionId)
        setActiveDesktopKey(`vnc:${existing.sessionId}`)
        return
      }
      try {
        const info = await window.havenApi.vncOpen(profileId)
        setActiveVncId(info.sessionId)
        setActiveDesktopKey(`vnc:${info.sessionId}`)
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [pushToast]
  )

  const closeVncSession = useCallback(async (sessionId: string) => {
    closedVncIdsRef.current.add(sessionId)
    setVncSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
    setActiveVncId((cur) => (cur === sessionId ? null : cur))
    setActiveDesktopKey((cur) => (cur === `vnc:${sessionId}` ? null : cur))
    try {
      await window.havenApi.vncClose(sessionId)
    } catch {
      // ignore
    }
  }, [])

  const launchRdpForProfile = useCallback(
    async (profileId: string) => {
      setActiveScreen('desktop')
      const existing = rdpSessionsRef.current.find((s) => s.profileId === profileId)
      if (existing) {
        setActiveDesktopKey(`rdp:${existing.sessionId}`)
        return
      }
      try {
        const info = await window.havenApi.rdpLaunch(profileId)
        setActiveDesktopKey(`rdp:${info.sessionId}`)
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [pushToast]
  )

  const closeRdpSession = useCallback(async (sessionId: string) => {
    closedRdpIdsRef.current.add(sessionId)
    setRdpSessions((prev) => prev.filter((s) => s.sessionId !== sessionId))
    setActiveDesktopKey((cur) => (cur === `rdp:${sessionId}` ? null : cur))
    try {
      await window.havenApi.rdpClose(sessionId)
    } catch {
      // ignore
    }
  }, [])

  const connectProfileDefault = useCallback(
    async (profile: ConnectionProfile) => {
      if (profile.connectionType === 'SSH') {
        await openTerminalForProfile(profile.id)
      } else if (profile.connectionType === 'SMB') {
        openSftpForProfile(profile.id)
      } else if (profile.connectionType === 'VNC') {
        await openVncForProfile(profile.id)
      } else if (profile.connectionType === 'RDP') {
        await launchRdpForProfile(profile.id)
      }
    },
    [openTerminalForProfile, openSftpForProfile, openVncForProfile, launchRdpForProfile]
  )

  useEffect(() => {
    return window.havenApi.onTrayQuickConnect((profileId) => {
      const target = snapshotRef.current.profiles.find((p) => p.id === profileId)
      if (target) void connectProfileDefault(target)
    })
  }, [connectProfileDefault])

  const respondHostKey = useCallback(
    async (accepted: boolean) => {
      if (!hostKeyPrompt) return
      const reqId = hostKeyPrompt.requestId
      setHostKeyPrompt(null)
      await window.havenApi.respondHostKey(reqId, accepted)
    },
    [hostKeyPrompt]
  )

  const respondPassword = useCallback(
    async (password: string | null) => {
      if (!passwordPrompt) return
      const reqId = passwordPrompt.requestId
      setPasswordPrompt(null)
      await window.havenApi.respondPassword(reqId, password)
    },
    [passwordPrompt]
  )

  const resolveAppDialog = useCallback((result: boolean | string | null) => {
    const resolver = dialogResolverRef.current
    dialogResolverRef.current = null
    setAppDialog(null)
    resolver?.(result)
  }, [])

  const confirmDialog = useCallback(
    (message: string, options?: { title?: string; danger?: boolean }): Promise<boolean> => {
      if (dialogResolverRef.current) {
        dialogResolverRef.current(false)
        dialogResolverRef.current = null
      }
      return new Promise<boolean>((resolve) => {
        dialogResolverRef.current = (val) => resolve(Boolean(val))
        setAppDialog({
          kind: 'confirm',
          message,
          title: options?.title,
          danger: options?.danger
        })
      })
    },
    []
  )

  const promptDialog = useCallback(
    (
      message: string,
      options?: { title?: string; defaultValue?: string; placeholder?: string; password?: boolean }
    ): Promise<string | null> => {
      if (dialogResolverRef.current) {
        dialogResolverRef.current(null)
        dialogResolverRef.current = null
      }
      return new Promise<string | null>((resolve) => {
        dialogResolverRef.current = (val) => resolve(typeof val === 'string' ? val : null)
        setAppDialog({
          kind: 'prompt',
          message,
          title: options?.title,
          defaultValue: options?.defaultValue,
          placeholder: options?.placeholder,
          password: options?.password
        })
      })
    },
    []
  )

  const lockApp = useCallback(() => {
    if (snapshot.settings.appLockEnabled) {
      void window.havenApi.lockAppNow()
    }
  }, [snapshot.settings.appLockEnabled])

  const unlockApp = useCallback(async (password: string) => {
    return window.havenApi.verifyAppLockPassword(password)
  }, [])

  const unlockAppWithWindows = useCallback(async () => {
    return window.havenApi.unlockAppWithWindows()
  }, [])

  const openFloatingPreview = useCallback(
    async (
      profileId: string,
      target: PreviewSiblingItem,
      siblings: PreviewSiblingItem[]
    ) => {
      await window.havenApi.openPreviewWindow({
        profileId,
        target,
        siblings: siblings.length > 0 ? siblings : [target]
      })
    },
    []
  )

  const runUpdateCheck = useCallback(
    async (silent = false) => {
      setCheckingUpdate(true)
      try {
        const res = await window.havenApi.checkForUpdates()
        setUpdateInfo(res)
        if (!silent) {
          pushToast(res.hasUpdate ? `${t.newVersionAvailable}: v${res.latestVersion}` : t.upToDate)
        }
      } catch (err) {
        if (!silent) {
          pushToast(`${t.updateCheckFailed}${err instanceof Error ? err.message : String(err)}`, 'error')
        }
      } finally {
        setCheckingUpdate(false)
      }
    },
    [pushToast, t.newVersionAvailable, t.upToDate, t.updateCheckFailed]
  )

  const startUpdateDownload = useCallback(async () => {
    if (!updateInfo?.assetDownloadUrl || !updateInfo.assetName) {
      if (updateInfo?.releaseUrl) {
        await window.havenApi.openExternalUrl(updateInfo.releaseUrl)
      }
      return
    }
    setUpdateDownload({ status: 'downloading', downloadedBytes: 0, totalBytes: updateInfo.assetSize ?? 0, percent: 0 })
    try {
      await window.havenApi.downloadAndInstallUpdate(
        updateInfo.assetDownloadUrl,
        updateInfo.assetName
      )
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [updateInfo, pushToast])

  const value: AppContextValue = {
    snapshot,
    t,
    resolvedTheme,
    activeScreen,
    setActiveScreen,
    toasts,
    pushToast,
    terminalSessions,
    activeTerminalId,
    setActiveTerminalId,
    openTerminalForProfile,
    closeTerminalSession,
    reconnectTerminalSession,
    cancelTerminalReconnect,
    activeSftpProfileId,
    openSftpForProfile,
    activeTransfers,
    vncSessions,
    activeVncId,
    setActiveVncId,
    openVncForProfile,
    closeVncSession,
    rdpSessions,
    activeDesktopKey,
    setActiveDesktopKey,
    launchRdpForProfile,
    closeRdpSession,
    hostKeyPrompt,
    passwordPrompt,
    respondHostKey,
    respondPassword,
    appDialog,
    confirmDialog,
    promptDialog,
    resolveAppDialog,
    isLocked,
    isAuthenticatingLock,
    lockApp,
    unlockApp,
    unlockAppWithWindows,
    commandPaletteOpen,
    setCommandPaletteOpen,
    openFloatingPreview,
    appVersion,
    updateInfo,
    checkingUpdate,
    updateDownload,
    runUpdateCheck,
    startUpdateDownload,
    setSnapshot,
    refreshSnapshot,
    updateSettings,
    connectProfileDefault
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}
