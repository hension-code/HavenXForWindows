import React, { useCallback, useEffect, useRef, useState } from 'react'
import '@devolutions/iron-remote-desktop'
import type { IronError, UserInteraction } from '@devolutions/iron-remote-desktop'
import {
  audioPlayback,
  Backend,
  clientName,
  colorDepth,
  credentialsCallback,
  displayControl,
  displayUpdates,
  enableCredssp,
  enableStandardRdpSecurity,
  gfxH264,
  init as initRdpWasm
} from '@devolutions/iron-remote-desktop-rdp'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clipboard,
  Command,
  Download,
  ExternalLink,
  FileUp,
  FolderOpen,
  KeyRound,
  Keyboard,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  Shield,
  Unlock,
  Upload,
  Volume2,
  VolumeX,
  X
} from 'lucide-react'
import {
  normalizeRdpAutoSyncMaxMB,
  RDP_AUTO_SYNC_MAX_MB,
  type RdpClipboardFileDescriptor,
  type RdpLocalClipboardFilesSnapshot,
  type RdpSessionInfo
} from '@shared/types'
import { useApp } from '../context/AppContext'
import {
  NativeRdpFileTransferProvider,
  type NativeTransferProgress,
  type RemoteFilesOffer
} from './nativeRdpFileTransfer'
import { RdpAudioPlayer } from './rdpAudioPlayer'
import { createCursorFixedRdpBackend, type CursorFixController } from './rdpCursorFix'

// 全局仅初始化一次 IronRDP WASM 运行时
let rdpWasmInitPromise: Promise<void> | null = null
function ensureRdpWasmInitialized(): Promise<void> {
  if (!rdpWasmInitPromise) {
    rdpWasmInitPromise = initRdpWasm('INFO').catch((err) => {
      rdpWasmInitPromise = null
      throw err
    })
  }
  return rdpWasmInitPromise
}

interface IronRemoteDesktopElement extends HTMLElement {
  module: unknown
  scale: string
  verbose: string
  flexcenter: string
}

type RdpSecurityMode = 'nla' | 'tls' | 'rdp'

interface RemoteFileItem {
  info: RdpClipboardFileDescriptor
  index: number
}

type ClipBannerState =
  | { kind: 'ready'; count: number }
  | { kind: 'large-offer'; offer: RemoteFilesOffer }

const SCREEN_SCALE_FIT = 1
const SCREEN_SCALE_REAL = 3
const RESIZE_TOLERANCE_PX = 4
const RESIZE_DEBOUNCE_MS = 280
const RESIZE_VERIFY_MS = 950
const RESIZE_MAX_RETRIES = 1

function clampDesktopDimension(value: number, fallback: number): number {
  const n = Math.round(value)
  if (!Number.isFinite(n) || n < 320) return fallback
  // RDP 动态分辨率要求宽度为偶数，4 像素对齐同时更好兼容 H.264/AVC420 编码与部分虚拟显卡驱动
  return Math.min(7680, n - (n % 4))
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

function parseUserDomainInput(
  rawInput: string,
  fallbackDomain: string
): { username: string; domain: string } {
  let domain = fallbackDomain.trim()
  if (domain === '.') domain = ''
  const raw = rawInput.trim()
  const sepIdx = raw.search(/[\\/]/)
  if (sepIdx >= 0) {
    const prefix = raw.slice(0, sepIdx).trim()
    const userPart = raw.slice(sepIdx + 1).trim()
    if (userPart) {
      if (prefix === '.') {
        return { username: userPart, domain: '' }
      }
      return { username: userPart, domain: prefix }
    }
  }
  return { username: raw, domain }
}

function formatIronError(err: unknown): {
  message: string
  detail?: string
  suggestNoNla: boolean
  suggestStandardRdp: boolean
  suggestChangeCreds: boolean
} {
  if (err && typeof err === 'object') {
    const iron = err as Partial<IronError>
    const kind = typeof iron.kind === 'function' ? iron.kind() : undefined
    const details = typeof iron.rdcleanpathDetails === 'function' ? iron.rdcleanpathDetails() : undefined
    const backtrace = typeof iron.backtrace === 'function' ? iron.backtrace() : ''
    const firstTrace = backtrace ? backtrace.split('\n')[0]?.trim() : undefined

    if (kind === 1) {
      return {
        message: '用户名或密码错误 (WrongPassword)',
        detail: firstTrace,
        suggestNoNla: true,
        suggestStandardRdp: false,
        suggestChangeCreds: true
      }
    }
    if (kind === 2) {
      return {
        message: '远程桌面登录失败 (LogonFailure)',
        detail: firstTrace,
        suggestNoNla: true,
        suggestStandardRdp: false,
        suggestChangeCreds: true
      }
    }
    if (kind === 3) {
      return {
        message: '访问被拒绝，请检查该账号是否具有远程桌面权限 (AccessDenied)',
        detail: firstTrace,
        suggestNoNla: true,
        suggestStandardRdp: false,
        suggestChangeCreds: true
      }
    }
    if (kind === 6) {
      return {
        message: '安全协议协商失败，目标主机可能未启用 NLA 或协议不兼容 (NegotiationFailure)',
        detail: firstTrace,
        suggestNoNla: true,
        suggestStandardRdp: true,
        suggestChangeCreds: false
      }
    }
    if (details?.errorCode === 104) {
      return {
        message: 'DNS 解析失败，无法解析目标主机名',
        detail: firstTrace,
        suggestNoNla: false,
        suggestStandardRdp: false,
        suggestChangeCreds: false
      }
    }
    if (details?.errorCode === 103) {
      return {
        message: `无法连接到目标 RDP 主机${details.wsaErrorCode ? ` (WSA ${details.wsaErrorCode})` : ''}`,
        detail: firstTrace,
        suggestNoNla: false,
        suggestStandardRdp: false,
        suggestChangeCreds: false
      }
    }
    if (details?.errorCode === 105) {
      return {
        message: `与目标 RDP 主机的 TLS 握手失败${details.tlsAlertCode ? ` (TLS Alert ${details.tlsAlertCode})` : ''}`,
        detail: firstTrace,
        suggestNoNla: true,
        suggestStandardRdp: true,
        suggestChangeCreds: false
      }
    }
    if (firstTrace) {
      const lower = firstTrace.toLowerCase()
      const isTlsOrCred =
        lower.includes('tls') ||
        lower.includes('ssl') ||
        lower.includes('credssp') ||
        lower.includes('ntlm') ||
        lower.includes('sspi')
      return {
        message: firstTrace,
        suggestNoNla: isTlsOrCred,
        suggestStandardRdp: lower.includes('tls') || lower.includes('ssl'),
        suggestChangeCreds: isTlsOrCred
      }
    }
  }
  if (err instanceof Error) {
    return {
      message: err.message,
      suggestNoNla: false,
      suggestStandardRdp: false,
      suggestChangeCreds: false
    }
  }
  return {
    message: String(err),
    suggestNoNla: false,
    suggestStandardRdp: false,
    suggestChangeCreds: false
  }
}

const SHORTCUT_PRESETS: Array<{
  label: string
  keys: Array<{ code: string; key: string }>
}> = [
  { label: 'Win', keys: [{ code: 'MetaLeft', key: 'Meta' }] },
  { label: 'Win + E (资源管理器)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'KeyE', key: 'e' }] },
  { label: 'Win + R (运行)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'KeyR', key: 'r' }] },
  { label: 'Win + D (显示桌面)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'KeyD', key: 'd' }] },
  { label: 'Win + L (锁定远程)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'KeyL', key: 'l' }] },
  { label: 'Win + X (系统菜单)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'KeyX', key: 'x' }] },
  { label: 'Win + Tab (任务视图)', keys: [{ code: 'MetaLeft', key: 'Meta' }, { code: 'Tab', key: 'Tab' }] },
  { label: 'Alt + Tab (切换窗口)', keys: [{ code: 'AltLeft', key: 'Alt' }, { code: 'Tab', key: 'Tab' }] },
  {
    label: 'Ctrl + Shift + Esc (任务管理器)',
    keys: [
      { code: 'ControlLeft', key: 'Control' },
      { code: 'ShiftLeft', key: 'Shift' },
      { code: 'Escape', key: 'Escape' }
    ]
  },
  { label: 'Alt + F4 (关闭窗口)', keys: [{ code: 'AltLeft', key: 'Alt' }, { code: 'F4', key: 'F4' }] }
]

export const RdpCanvasView: React.FC<{
  session: RdpSessionInfo
  visible: boolean
}> = ({ session, visible }) => {
  const { snapshot, t, pushToast, promptDialog, isLocked, appDialog, commandPaletteOpen } = useApp()
  const rdpAutoSyncMaxMBRef = useRef(normalizeRdpAutoSyncMaxMB(snapshot.settings.rdpAutoSyncMaxMB))
  rdpAutoSyncMaxMBRef.current = normalizeRdpAutoSyncMaxMB(snapshot.settings.rdpAutoSyncMaxMB)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const mountedElRef = useRef<IronRemoteDesktopElement | null>(null)
  const uiRef = useRef<UserInteraction | null>(null)
  const audioRef = useRef<RdpAudioPlayer | null>(null)
  const fileTransferRef = useRef<NativeRdpFileTransferProvider | null>(null)
  const resizeTimerRef = useRef<number | null>(null)
  const fitWindowRef = useRef(true)
  const connectedRef = useRef(false)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const lastSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 })
  const dynamicResizeFailedRef = useRef(false)
  const forcePromptCredsRef = useRef(false)
  const proxyErrorRef = useRef<string | undefined>(session.error)
  proxyErrorRef.current = session.error
  const nativeClipSupportedRef = useRef(false)
  const lastSyncedLocalSeqRef = useRef(-1)
  const readyBannerTimerRef = useRef<number | null>(null)
  const uploadClearTimerRef = useRef<number | null>(null)
  const dragDepthRef = useRef(0)

  const [fitWindow, setFitWindow] = useState(true)
  fitWindowRef.current = fitWindow
  const [fullscreen, setFullscreen] = useState(false)
  const [resizeUnsupportedPrompt, setResizeUnsupportedPrompt] = useState(false)
  const [muted, setMuted] = useState(false)
  const [securityMode, setSecurityMode] = useState<RdpSecurityMode>('nla')
  const [reconnectSeq, setReconnectSeq] = useState(0)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected' | 'error'>('connecting')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [errorDiagDetail, setErrorDiagDetail] = useState<string | null>(null)
  const [suggestNoNla, setSuggestNoNla] = useState(false)
  const [suggestStandardRdp, setSuggestStandardRdp] = useState(false)
  const [suggestChangeCreds, setSuggestChangeCreds] = useState(false)

  // 独占键盘钩子状态
  const [keyboardGrabSupported, setKeyboardGrabSupported] = useState(false)
  const [keyboardGrab, setKeyboardGrab] = useState(true)
  const [promptingCreds, setPromptingCreds] = useState(false)
  const [shortcutsMenuOpen, setShortcutsMenuOpen] = useState(false)

  // 文件传输与原生剪贴板同步状态
  const [dragOver, setDragOver] = useState(false)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
  const [remoteFiles, setRemoteFiles] = useState<RemoteFileItem[]>([])
  const [activeTransfer, setActiveTransfer] = useState<NativeTransferProgress | null>(null)
  const [clipBanner, setClipBanner] = useState<ClipBannerState | null>(null)
  const [lastSavedPath, setLastSavedPath] = useState<string | null>(null)
  const [hasStagedUpload, setHasStagedUpload] = useState(false)

  const focusRemoteCanvas = useCallback(() => {
    const el = mountedElRef.current
    const canvas = el?.shadowRoot?.querySelector('canvas') as HTMLCanvasElement | null
    if (canvas) {
      canvas.focus({ preventScroll: true })
    }
  }, [])

  const sendKeyCombo = useCallback(
    (keys: Array<{ code: string; key: string }>) => {
      if (!connectedRef.current) return
      focusRemoteCanvas()
      let metaKey = false
      let altKey = false
      let ctrlKey = false
      let shiftKey = false

      for (const k of keys) {
        if (k.code === 'MetaLeft' || k.code === 'MetaRight') metaKey = true
        if (k.code === 'AltLeft' || k.code === 'AltRight') altKey = true
        if (k.code === 'ControlLeft' || k.code === 'ControlRight') ctrlKey = true
        if (k.code === 'ShiftLeft' || k.code === 'ShiftRight') shiftKey = true
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            code: k.code,
            key: k.key,
            metaKey,
            altKey,
            ctrlKey,
            shiftKey,
            bubbles: true,
            cancelable: true
          })
        )
      }
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]
        if (k.code === 'MetaLeft' || k.code === 'MetaRight') metaKey = false
        if (k.code === 'AltLeft' || k.code === 'AltRight') altKey = false
        if (k.code === 'ControlLeft' || k.code === 'ControlRight') ctrlKey = false
        if (k.code === 'ShiftLeft' || k.code === 'ShiftRight') shiftKey = false
        window.dispatchEvent(
          new KeyboardEvent('keyup', {
            code: k.code,
            key: k.key,
            metaKey,
            altKey,
            ctrlKey,
            shiftKey,
            bubbles: true,
            cancelable: true
          })
        )
      }
    },
    [focusRemoteCanvas]
  )

  // 查询当前平台是否支持原生独占键盘钩子与 Windows 原生文件剪贴板
  useEffect(() => {
    let mounted = true
    void window.havenApi.rdpIsKeyboardGrabSupported().then((supported) => {
      if (mounted) setKeyboardGrabSupported(supported)
    })
    void window.havenApi.rdpClipIsSupported().then((supported) => {
      if (mounted) nativeClipSupportedRef.current = supported
    })
    return () => {
      mounted = false
    }
  }, [])

  const applyLocalClipboardSnapshot = useCallback(
    (snapshot: RdpLocalClipboardFilesSnapshot) => {
      const provider = fileTransferRef.current
      if (!provider || !visibleRef.current || !connectedRef.current) return

      if (snapshot.hasFiles && snapshot.batchId && snapshot.files && snapshot.files.length > 0) {
        // 本会话刚写入本机剪贴板的远程文件，忽略以防回环（允许切到其他 RDP 标签页时跨会话粘贴）
        if (snapshot.sourceSessionId === session.sessionId) {
          return
        }
        if (snapshot.seq === lastSyncedLocalSeqRef.current) {
          return
        }
        lastSyncedLocalSeqRef.current = snapshot.seq
        const ok = provider.announceLocalBatch(snapshot.batchId, snapshot.files)
        if (ok) {
          setHasStagedUpload(true)
        }
        return
      }

      if (provider.hasStagedLocalUpload()) {
        provider.clearLocalBatch()
        setHasStagedUpload(false)
        lastSyncedLocalSeqRef.current = snapshot.seq
        // 本机剪贴板从文件切回文字/图片时，温和触发一次同步避免相同文本被去重缓存忽略
        if (document.hasFocus()) {
          void uiRef.current?.sendClipboardData().catch(() => {})
        }
      }
    },
    [session.sessionId]
  )

  // 已连接时开启主进程本机剪贴板监听，并订阅变化事件
  useEffect(() => {
    if (connState !== 'connected') {
      void window.havenApi.rdpClipSetMonitoring(session.sessionId, false)
      return
    }
    void window.havenApi.rdpClipSetMonitoring(session.sessionId, true)
    const unsub = window.havenApi.onRdpLocalClipboardFiles((snapshot) => {
      applyLocalClipboardSnapshot(snapshot)
    })
    return () => {
      unsub()
      void window.havenApi.rdpClipSetMonitoring(session.sessionId, false)
    }
  }, [applyLocalClipboardSnapshot, connState, session.sessionId])

  // 当本会话变为可见或刚完成连接时，立即拉取一次本机剪贴板快照（支持先复制后连、或跨 RDP 会话粘贴）
  useEffect(() => {
    if (!visible || connState !== 'connected') return
    void window.havenApi.rdpClipGetLocalSnapshot().then((snapshot) => {
      applyLocalClipboardSnapshot(snapshot)
    })
  }, [applyLocalClipboardSnapshot, connState, visible])

  // 根据当前视图可见性、连接状态、锁屏和弹窗状态同步 Windows 独占键盘钩子
  const shouldGrabNow =
    keyboardGrabSupported &&
    keyboardGrab &&
    visible &&
    connState === 'connected' &&
    !isLocked &&
    !appDialog &&
    !commandPaletteOpen &&
    !promptingCreds &&
    !shortcutsMenuOpen

  useEffect(() => {
    if (!keyboardGrabSupported) return
    if (!shouldGrabNow) {
      if (visible) {
        void window.havenApi.rdpSetKeyboardGrab(false)
      }
      return
    }
    void window.havenApi.rdpSetKeyboardGrab(true)
    return () => {
      void window.havenApi.rdpSetKeyboardGrab(false)
    }
  }, [keyboardGrabSupported, shouldGrabNow, visible])

  // 订阅底层钩子捕获到的系统快捷键并转发给当前激活的 IronRDP 画布
  useEffect(() => {
    const unsubKey = window.havenApi.onRdpCapturedKey((ev) => {
      if (!visibleRef.current || !connectedRef.current) return
      const activeTag = document.activeElement?.tagName
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return
      focusRemoteCanvas()
      window.dispatchEvent(
        new KeyboardEvent(ev.type, {
          code: ev.code,
          key: ev.key,
          metaKey: ev.metaKey,
          altKey: ev.altKey,
          ctrlKey: ev.ctrlKey,
          shiftKey: ev.shiftKey,
          bubbles: true,
          cancelable: true
        })
      )
    })

    const unsubEscape = window.havenApi.onRdpKeyboardGrabEscaped(() => {
      if (!visibleRef.current) return
      setKeyboardGrab(false)
      pushToast(t.rdpKeyboardGrabEscaped)
    })

    const unsubRelease = window.havenApi.onRdpKeyboardGrabRelease(() => {
      if (!visibleRef.current || !connectedRef.current) return
      // 通知 IronRDP 释放可能按住的远端修饰键，防止切窗后卡键
      window.dispatchEvent(new FocusEvent('blur'))
    })

    return () => {
      unsubKey()
      unsubEscape()
      unsubRelease()
    }
  }, [focusRemoteCanvas, pushToast, t.rdpKeyboardGrabEscaped])

  // 点击空白处关闭快捷组合键菜单
  useEffect(() => {
    if (!shortcutsMenuOpen) return
    const onDocClick = (): void => setShortcutsMenuOpen(false)
    window.addEventListener('click', onDocClick)
    return () => window.removeEventListener('click', onDocClick)
  }, [shortcutsMenuOpen])

  // 外部 mstsc 窗口关闭后，自动延迟片刻重连回应用内嵌画布，形成无缝闭环
  useEffect(() => {
    let timer: number | null = null
    const unsub = window.havenApi.onRdpExternalExit(({ sessionId }) => {
      if (sessionId !== session.sessionId) return
      if (connectedRef.current) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        if (!connectedRef.current) {
          setReconnectSeq((n) => n + 1)
        }
      }, 350)
    })
    return () => {
      unsub()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [session.sessionId])

  // 将音频静音状态同步到播放器
  useEffect(() => {
    audioRef.current?.setMuted(muted)
  }, [muted])

  // 同步缩放模式
  useEffect(() => {
    const ui = uiRef.current
    if (!ui) return
    ui.setScale(fitWindow ? (SCREEN_SCALE_FIT as never) : (SCREEN_SCALE_REAL as never))
  }, [fitWindow])

  // 标签页切换/隐藏时暂停远端画面更新以节省带宽，切回时触发重绘
  useEffect(() => {
    const ui = uiRef.current
    if (!ui || !connectedRef.current) return
    try {
      ui.invokeExtension(displayUpdates(visible))
    } catch {
      // 服务端不支持 Suppress Output 时忽略
    }
  }, [visible])

  // 容器尺寸变化时防抖通知远端动态调整分辨率（MS-RDPEDISP），并以真实 canvas 尺寸校验重试
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    let retryTimer: number | null = null
    let cancelled = false

    const clearPendingTimers = (): void => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer)
        retryTimer = null
      }
    }

    const applyScale = (): void => {
      if (!uiRef.current) return
      try {
        uiRef.current.setScale(
          (fitWindowRef.current ? SCREEN_SCALE_FIT : SCREEN_SCALE_REAL) as never
        )
      } catch {
        // ignore
      }
    }

    const readTargetSize = (): { width: number; height: number } | null => {
      const rect = viewport.getBoundingClientRect()
      if (rect.width < 320 || rect.height < 240) return null
      return {
        width: clampDesktopDimension(rect.width, 1280),
        height: clampDesktopDimension(rect.height, 720)
      }
    }

    const isCanvasSynced = (target: { width: number; height: number }): boolean => {
      const canvas = mountedElRef.current?.shadowRoot?.querySelector(
        'canvas'
      ) as HTMLCanvasElement | null
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
        return (
          Math.abs(lastSizeRef.current.width - target.width) <= RESIZE_TOLERANCE_PX &&
          Math.abs(lastSizeRef.current.height - target.height) <= RESIZE_TOLERANCE_PX
        )
      }
      return (
        Math.abs(canvas.width - target.width) <= RESIZE_TOLERANCE_PX &&
        Math.abs(canvas.height - target.height) <= RESIZE_TOLERANCE_PX
      )
    }

    const sendAndVerifyResize = (attempt: number): void => {
      if (cancelled || !visible || !connectedRef.current || !uiRef.current) return
      const target = readTargetSize()
      if (!target) return

      if (isCanvasSynced(target)) {
        lastSizeRef.current = target
        dynamicResizeFailedRef.current = false
        setResizeUnsupportedPrompt(false)
        applyScale()
        return
      }

      lastSizeRef.current = target
      try {
        uiRef.current.resize(target.width, target.height)
        // 立刻恢复当前 canvas 真实比例适配，避免 iron-remote-desktop 同步拉伸旧画布造成 1~2 秒视觉闪烁
        applyScale()
      } catch {
        return
      }

      const maxRetries = dynamicResizeFailedRef.current ? 0 : RESIZE_MAX_RETRIES
      retryTimer = window.setTimeout(() => {
        retryTimer = null
        if (cancelled || !visible || !connectedRef.current || !uiRef.current) return
        const latest = readTargetSize()
        if (!latest) return
        if (isCanvasSynced(latest)) {
          lastSizeRef.current = latest
          dynamicResizeFailedRef.current = false
          setResizeUnsupportedPrompt(false)
          applyScale()
          return
        }
        if (attempt < maxRetries) {
          sendAndVerifyResize(attempt + 1)
        } else {
          // 远端不支持动态改分辨率（如 Server 2008 R2 / Win7 等），提示一键按当前尺寸重连
          dynamicResizeFailedRef.current = true
          applyScale()
          setResizeUnsupportedPrompt(true)
        }
      }, RESIZE_VERIFY_MS)
    }

    const scheduleResize = (): void => {
      if (!visible || connState !== 'connected' || !connectedRef.current || !uiRef.current) return
      const target = readTargetSize()
      if (!target) {
        clearPendingTimers()
        return
      }

      // 尺寸变化瞬间先平滑更新缩放，再防抖请求远端重建分辨率
      applyScale()

      if (isCanvasSynced(target)) {
        clearPendingTimers()
        lastSizeRef.current = target
        setResizeUnsupportedPrompt(false)
        return
      }

      clearPendingTimers()
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        sendAndVerifyResize(0)
      }, RESIZE_DEBOUNCE_MS)
    }

    const observer = new ResizeObserver(scheduleResize)
    observer.observe(viewport)
    scheduleResize()

    return () => {
      cancelled = true
      observer.disconnect()
      clearPendingTimers()
    }
  }, [visible, fullscreen, connState])

  // 主生命周期：初始化 WASM、挂载 <iron-remote-desktop>、注册文件传输并发起 RDP 会话
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    let disposed = false
    let mountedEl: IronRemoteDesktopElement | null = null
    let ftProvider: NativeRdpFileTransferProvider | null = null
    let cursorFix: CursorFixController | null = null
    const audioPlayer = new RdpAudioPlayer()
    audioPlayer.setMuted(muted)
    audioRef.current = audioPlayer

    connectedRef.current = false
    dynamicResizeFailedRef.current = false
    lastSyncedLocalSeqRef.current = -1
    setResizeUnsupportedPrompt(false)
    setConnState('connecting')
    setErrorMessage(null)
    setErrorDiagDetail(null)
    setSuggestNoNla(false)
    setSuggestStandardRdp(false)
    setSuggestChangeCreds(false)
    setRemoteFiles([])
    setActiveTransfer(null)
    setClipBanner(null)
    setHasStagedUpload(false)

    void (async () => {
      try {
        await ensureRdpWasmInitialized()
        if (disposed) return

        const el = document.createElement('iron-remote-desktop') as IronRemoteDesktopElement
        cursorFix = createCursorFixedRdpBackend(Backend, () => uiRef.current)
        el.module = cursorFix.module
        el.scale = fitWindow ? 'fit' : 'real'
        el.flexcenter = 'true'
        el.verbose = 'false'
        el.style.width = '100%'
        el.style.height = '100%'
        el.style.display = 'flex'
        el.style.flexDirection = 'column'

        const onReady = (ev: Event): void => {
          const detail = (ev as CustomEvent<{ irgUserInteraction?: UserInteraction }>).detail
          const ui = detail?.irgUserInteraction
          if (!ui || disposed) return
          uiRef.current = ui

          void (async () => {
            try {
              const rect = (viewportRef.current ?? host).getBoundingClientRect()
              const initWidth = clampDesktopDimension(rect.width || 1280, 1280)
              const initHeight = clampDesktopDimension(rect.height || 720, 720)
              lastSizeRef.current = { width: initWidth, height: initHeight }

              ui.setEnableClipboard(true)
              ui.setEnableAutoClipboard(true)
              // 使用硬件扫描码模式而非 Unicode 模式，确保按键正常进入远端 IME（否则远端中文输入法会被绕过、只能打出英文）
              ui.setKeyboardUnicodeMode(false)
              ui.setScale(fitWindowRef.current ? (SCREEN_SCALE_FIT as never) : (SCREEN_SCALE_REAL as never))

              // 启用原生桌面 RDP 剪贴板文件传输（支持本地 ↔ 远程直接 Ctrl+C / Ctrl+V）
              const provider = new NativeRdpFileTransferProvider({
                getAutoSyncMaxBytes: () => {
                  const mb = normalizeRdpAutoSyncMaxMB(rdpAutoSyncMaxMBRef.current)
                  if (mb <= 0) return 0
                  return Math.min(RDP_AUTO_SYNC_MAX_MB, mb) * 1024 * 1024
                },
                onRemoteFilesOffer: (offer) => {
                  if (disposed) return
                  const downloadable: RemoteFileItem[] = []
                  offer.files.forEach((info, index) => {
                    if (!info.isDirectory) {
                      downloadable.push({ info, index })
                    }
                  })
                  setRemoteFiles(downloadable)
                  setHasStagedUpload(false)
                  if (readyBannerTimerRef.current !== null) {
                    window.clearTimeout(readyBannerTimerRef.current)
                    readyBannerTimerRef.current = null
                  }

                  if (offer.files.length === 0) {
                    setClipBanner(null)
                    return
                  }

                  // 仅由当前可见会话接管本机剪贴板；日常大小以内静默后台同步并写入 CF_HDROP
                  if (visibleRef.current && nativeClipSupportedRef.current) {
                    if (offer.autoSyncEligible) {
                      setClipBanner(null)
                      void provider.syncRemoteFilesToLocalClipboard(session.sessionId)
                    } else {
                      setClipBanner({ kind: 'large-offer', offer })
                    }
                  }
                },
                onRemoteSyncComplete: ({ fileCount, totalCount }) => {
                  if (disposed) return
                  setActiveTransfer(null)
                  const count = fileCount > 0 ? fileCount : totalCount
                  setClipBanner({ kind: 'ready', count })
                  if (readyBannerTimerRef.current !== null) {
                    window.clearTimeout(readyBannerTimerRef.current)
                  }
                  readyBannerTimerRef.current = window.setTimeout(() => {
                    readyBannerTimerRef.current = null
                    if (!disposed) {
                      setClipBanner((cur) => (cur?.kind === 'ready' ? null : cur))
                    }
                  }, 2600)
                },
                onDownloadProgress: (p) => {
                  if (disposed) return
                  setActiveTransfer(p)
                },
                onUploadProgress: (p) => {
                  if (disposed) return
                  if (uploadClearTimerRef.current !== null) {
                    window.clearTimeout(uploadClearTimerRef.current)
                    uploadClearTimerRef.current = null
                  }
                  setActiveTransfer(p)
                },
                onUploadComplete: () => {
                  if (disposed) return
                  if (uploadClearTimerRef.current !== null) {
                    window.clearTimeout(uploadClearTimerRef.current)
                  }
                  uploadClearTimerRef.current = window.setTimeout(() => {
                    uploadClearTimerRef.current = null
                    if (!disposed) {
                      setActiveTransfer((cur) => (cur?.direction === 'upload' ? null : cur))
                    }
                  }, 450)
                },
                onError: (msg, isLockExpired) => {
                  if (disposed) return
                  setActiveTransfer(null)
                  pushToast(isLockExpired ? t.rdpClipLockExpired : msg, 'error')
                }
              })
              ui.enableFileTransfer(provider)
              ftProvider = provider
              fileTransferRef.current = provider

              const savedCreds = await window.havenApi.rdpGetCredentials(session.sessionId)
              if (disposed) return

              let promptedCreds: { username: string; password: string; domain?: string } | null = null
              const forcePrompt = forcePromptCredsRef.current
              forcePromptCredsRef.current = false

              const useCredssp = securityMode === 'nla'
              const useStandardRdp = securityMode === 'rdp'

              let builder = ui
                .configBuilder()
                .withDestination(session.destination)
                .withProxyAddress(session.wsUrl)
                .withAuthToken(session.authToken)
                .withDesktopSize({ width: initWidth, height: initHeight })
                .withExtension(clientName('HavenX'))
                .withExtension(colorDepth(32))
                .withExtension(displayControl(true))
                .withExtension(gfxH264(true))
                .withExtension(enableCredssp(useCredssp))
                .withExtension(
                  audioPlayback((msg) => {
                    if (!disposed) {
                      audioPlayer.handleMessage(msg)
                    }
                  })
                )

              if (useStandardRdp) {
                builder = builder.withExtension(enableStandardRdpSecurity(true))
              }

              const needInteractiveCreds = useCredssp || forcePrompt || Boolean(savedCreds?.username)
              if (needInteractiveCreds) {
                builder = builder.withExtension(
                  credentialsCallback(async () => {
                    let username = forcePrompt ? '' : savedCreds?.username?.trim() || ''
                    let domain = forcePrompt ? '' : savedCreds?.domain?.trim() || ''
                    let password = forcePrompt ? '' : savedCreds?.password || ''

                    let changed = forcePrompt
                    setPromptingCreds(true)
                    try {
                      if (!username) {
                        const existingDisplay = savedCreds?.username
                          ? savedCreds.domain
                            ? `${savedCreds.domain}\\${savedCreds.username}`
                            : savedCreds.username
                          : ''
                        const inputUser = await promptDialog(`${session.label} (${session.targetHost})`, {
                          title: t.rdpPromptUsername,
                          defaultValue: existingDisplay,
                          placeholder: '本地账号填 kf 或 .\\kf；域账号填 DOMAIN\\kf'
                        })
                        if (!inputUser || !inputUser.trim()) {
                          throw new Error(t.rdpAuthCancelled)
                        }
                        const parsed = parseUserDomainInput(inputUser, domain)
                        username = parsed.username
                        domain = parsed.domain
                        changed = true
                      }

                      if (!password) {
                        const displayAcct = domain ? `${domain}\\${username}` : username
                        const inputPwd = await promptDialog(`${displayAcct} @ ${session.targetHost}`, {
                          title: t.rdpPromptPassword,
                          password: true
                        })
                        if (inputPwd === null || inputPwd === '') {
                          throw new Error(t.rdpAuthCancelled)
                        }
                        password = inputPwd
                        changed = true
                      }
                    } finally {
                      setPromptingCreds(false)
                    }

                    const result = {
                      username,
                      password,
                      domain: domain || undefined
                    }
                    if (changed) {
                      promptedCreds = result
                    }
                    return result
                  })
                )
              }

              const config = builder.build()
              const newSession = await ui.connect(config)
              if (disposed) {
                try {
                  ui.shutdown()
                } catch {
                  // ignore
                }
                return
              }

              connectedRef.current = true
              setConnState('connected')
              setErrorMessage(null)
              setErrorDiagDetail(null)
              ui.setVisibility(true)
              // 认证成功后自动加密保存新凭据
              if (promptedCreds) {
                void window.havenApi.rdpSaveCredentials(session.sessionId, promptedCreds)
              }
              window.setTimeout(() => {
                if (disposed || !connectedRef.current || !uiRef.current) return
                uiRef.current.setScale(
                  (fitWindowRef.current ? SCREEN_SCALE_FIT : SCREEN_SCALE_REAL) as never
                )
                focusRemoteCanvas()
              }, 220)

              const termInfo = await newSession.run()
              if (disposed) return

              connectedRef.current = false
              const reason = typeof termInfo?.reason === 'function' ? termInfo.reason() : ''
              setConnState('disconnected')
              if (reason) {
                setErrorMessage(reason)
              }
            } catch (err) {
              if (disposed) return
              connectedRef.current = false
              const formatted = formatIronError(err)
              setConnState('error')
              setErrorMessage(formatted.message)
              // 结合主进程 RDCleanPath 代理捕获的真实底层错误，便于排查 TLS/协议问题
              const diag = proxyErrorRef.current || formatted.detail || null
              setErrorDiagDetail(diag && diag !== formatted.message ? diag : null)
              setSuggestNoNla(securityMode === 'nla' && formatted.suggestNoNla)
              setSuggestStandardRdp(securityMode !== 'rdp' && formatted.suggestStandardRdp)
              setSuggestChangeCreds(formatted.suggestChangeCreds)
            }
          })()
        }

        el.addEventListener('ready', onReady, { once: true })
        host.innerHTML = ''
        host.appendChild(el)
        mountedEl = el
        mountedElRef.current = el
      } catch (err) {
        if (disposed) return
        setConnState('error')
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      disposed = true
      connectedRef.current = false
      if (readyBannerTimerRef.current !== null) {
        window.clearTimeout(readyBannerTimerRef.current)
        readyBannerTimerRef.current = null
      }
      if (uploadClearTimerRef.current !== null) {
        window.clearTimeout(uploadClearTimerRef.current)
        uploadClearTimerRef.current = null
      }
      if (ftProvider) {
        try {
          ftProvider.dispose()
        } catch {
          // ignore
        }
        if (fileTransferRef.current === ftProvider) {
          fileTransferRef.current = null
        }
      }
      if (cursorFix) {
        cursorFix.dispose()
        cursorFix = null
      }
      if (uiRef.current) {
        try {
          uiRef.current.shutdown()
        } catch {
          // ignore
        }
        uiRef.current = null
      }
      if (mountedEl && mountedEl.parentElement === host) {
        host.removeChild(mountedEl)
      }
      if (mountedElRef.current === mountedEl) {
        mountedElRef.current = null
      }
      audioPlayer.dispose()
      if (audioRef.current === audioPlayer) {
        audioRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId, session.wsUrl, reconnectSeq, securityMode])

  // 当主进程稍晚推来代理侧错误详情时同步更新诊断区
  useEffect(() => {
    if (connState === 'error' && session.error && session.error !== errorMessage) {
      setErrorDiagDetail(session.error)
    }
  }, [connState, session.error, errorMessage])

  const handleSendClipboard = useCallback(async () => {
    const ui = uiRef.current
    if (!ui || !connectedRef.current) return
    try {
      await ui.sendClipboardData()
      pushToast(t.vncClipboard)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [pushToast, t.vncClipboard])

  const handlePickAndUploadFiles = useCallback(async () => {
    const provider = fileTransferRef.current
    if (!provider || !connectedRef.current) return
    try {
      const staged = await window.havenApi.rdpClipPickUploadFiles()
      if (!staged || staged.files.length === 0) return
      const ok = provider.announceLocalBatch(staged.batchId, staged.files)
      if (ok) {
        setHasStagedUpload(true)
        pushToast(t.rdpUploadReadyToast)
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [pushToast, t.rdpUploadReadyToast])

  const handleViewportDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!connectedRef.current || !fileTransferRef.current) return
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setDragOver(true)
  }, [])

  const handleViewportDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!connectedRef.current || !fileTransferRef.current) return
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
  }, [])

  const handleViewportDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setDragOver(false)
    }
  }, [])

  const handleViewportDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0
      setDragOver(false)
      const provider = fileTransferRef.current
      if (!provider || !connectedRef.current) return
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      try {
        const localPaths: string[] = []
        for (const f of Array.from(e.dataTransfer.files || [])) {
          const p = window.havenApi.getPathForFile(f)
          if (p) localPaths.push(p)
        }
        if (localPaths.length === 0) return
        const staged = await window.havenApi.rdpClipStageLocalPaths(localPaths)
        if (staged.files.length === 0) return
        const ok = provider.announceLocalBatch(staged.batchId, staged.files)
        if (ok) {
          setHasStagedUpload(true)
          // 拖拽落点在远程画布上时自动触发粘贴
          window.setTimeout(() => {
            if (connectedRef.current) {
              focusRemoteCanvas()
              uiRef.current?.ctrlV()
            }
          }, 150)
          pushToast(t.rdpUploadReadyToast)
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [focusRemoteCanvas, pushToast, t.rdpUploadReadyToast]
  )

  const handleSyncRemoteToClipboard = useCallback(async () => {
    const provider = fileTransferRef.current
    if (!provider || !connectedRef.current) return
    setClipBanner(null)
    await provider.syncRemoteFilesToLocalClipboard(session.sessionId)
  }, [session.sessionId])

  const handleDownloadSingle = useCallback(
    async (item: RemoteFileItem, promptDialogSave: boolean) => {
      const provider = fileTransferRef.current
      if (!provider || !connectedRef.current) return
      try {
        const res = await provider.saveRemoteFileToDisk(session.sessionId, item.index, {
          promptDialog: promptDialogSave,
          preserveRelPath: !promptDialogSave
        })
        setActiveTransfer(null)
        if (res.saved && res.filePath) {
          setLastSavedPath(res.filePath)
          pushToast(`${t.downloadFile}: ${item.info.name}`)
        }
      } catch (err) {
        setActiveTransfer(null)
        const msg = err instanceof Error ? err.message : String(err)
        pushToast(msg === 'CLIPBOARD_LOCK_EXPIRED' ? t.rdpClipLockExpired : msg, 'error')
      }
    },
    [pushToast, session.sessionId, t.downloadFile, t.rdpClipLockExpired]
  )

  const handleDownloadAll = useCallback(async () => {
    const provider = fileTransferRef.current
    if (!provider || !connectedRef.current || remoteFiles.length === 0) return
    try {
      const targetDir = await window.havenApi.rdpPickSaveDir()
      if (!targetDir) return
      let savedCount = 0
      let lastPath: string | null = null
      for (const item of remoteFiles) {
        const res = await provider.saveRemoteFileToDisk(session.sessionId, item.index, {
          targetDir,
          preserveRelPath: true
        })
        if (res.saved && res.filePath) {
          savedCount++
          lastPath = res.filePath
        }
      }
      setActiveTransfer(null)
      if (lastPath) setLastSavedPath(lastPath)
      if (savedCount > 0) {
        pushToast(`${t.rdpDownloadAll} (${savedCount})`)
      }
    } catch (err) {
      setActiveTransfer(null)
      const msg = err instanceof Error ? err.message : String(err)
      pushToast(msg === 'CLIPBOARD_LOCK_EXPIRED' ? t.rdpClipLockExpired : msg, 'error')
    }
  }, [pushToast, remoteFiles, session.sessionId, t.rdpClipLockExpired, t.rdpDownloadAll])

  const handleOpenExternalMstsc = useCallback(async () => {
    try {
      await window.havenApi.rdpOpenExternal(session.sessionId)
      pushToast(t.rdpExternalLaunched)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [pushToast, session.sessionId, t.rdpExternalLaunched])

  const statusText =
    connState === 'connected'
      ? t.statusConnected
      : connState === 'connecting'
        ? t.statusConnecting
        : connState === 'error'
          ? t.statusError
          : t.statusDisconnected

  return (
    <div
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden',
        position: fullscreen ? 'fixed' : 'relative',
        inset: fullscreen ? 0 : undefined,
        zIndex: fullscreen ? 1200 : undefined,
        background: '#0b0e16'
      }}
    >
      {/* RDP 工具栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 12px',
          background: 'var(--surface)',
          borderBottom: '1px solid var(--outline-subtle)',
          gap: 8,
          flexWrap: 'wrap'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
          <span className="badge badge-rdp">RDP</span>
          <span className="mono">
            {session.targetHost}:{session.targetPort}
          </span>
          {session.viaSsh && (
            <span className="badge badge-ssh">
              <Shield size={11} /> SSH Tunnel
            </span>
          )}
          <span style={{ color: 'var(--text-muted)' }}>{statusText}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {keyboardGrabSupported && (
            <button
              className={`btn btn-sm ${keyboardGrab ? 'btn-tonal' : 'btn-secondary'}`}
              onClick={() => setKeyboardGrab((v) => !v)}
              title={t.rdpKeyboardGrabHint}
            >
              {keyboardGrab ? <Lock size={13} /> : <Unlock size={13} />}
              {keyboardGrab ? t.rdpKeyboardGrabOn : t.rdpKeyboardGrabOff}
            </button>
          )}
          <button
            className={`btn btn-sm ${fileDrawerOpen || remoteFiles.length > 0 ? 'btn-tonal' : 'btn-secondary'}`}
            onClick={() => setFileDrawerOpen((v) => !v)}
            disabled={connState !== 'connected'}
            title={t.rdpFileTransferHint}
          >
            <FileUp size={13} />
            {t.rdpFileTransfer}
            {remoteFiles.length > 0 ? ` (${remoteFiles.length})` : ''}
          </button>
          <button
            className={`btn btn-sm ${fitWindow ? 'btn-tonal' : 'btn-secondary'}`}
            onClick={() => setFitWindow((v) => !v)}
          >
            {fitWindow ? t.vncFitWindow : t.vncActualSize}
          </button>
          <button
            className={`btn btn-sm ${muted ? 'btn-secondary' : 'btn-tonal'}`}
            onClick={() => setMuted((v) => !v)}
            title={muted ? t.rdpAudioUnmute : t.rdpAudioMute}
          >
            {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
            {muted ? t.rdpAudioMuted : t.rdpAudioOn}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => uiRef.current?.ctrlAltDel()}
            disabled={connState !== 'connected'}
          >
            <Keyboard size={13} />
            {t.vncSendCtrlAltDel}
          </button>
          {/* 快捷组合键菜单 */}
          <div style={{ position: 'relative' }} onClick={(e) => e.stopPropagation()}>
            <button
              className={`btn btn-sm ${shortcutsMenuOpen ? 'btn-tonal' : 'btn-secondary'}`}
              onClick={() => setShortcutsMenuOpen((v) => !v)}
              disabled={connState !== 'connected'}
              title={t.rdpSendWinKey}
            >
              <Command size={13} />
              {t.rdpShortcuts}
              <ChevronDown size={12} />
            </button>
            {shortcutsMenuOpen && (
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 4px)',
                  right: 0,
                  minWidth: 190,
                  background: 'var(--surface-elevated, var(--surface))',
                  border: '1px solid var(--outline)',
                  borderRadius: 8,
                  padding: 4,
                  boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
                  zIndex: 60,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2
                }}
              >
                {SHORTCUT_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    className="btn btn-ghost btn-sm"
                    style={{ justifyContent: 'flex-start', width: '100%', textAlign: 'left' }}
                    onClick={() => {
                      setShortcutsMenuOpen(false)
                      sendKeyCombo(preset.keys)
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void handleSendClipboard()}
            disabled={connState !== 'connected'}
          >
            <Clipboard size={13} />
            {t.vncClipboard}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setReconnectSeq((n) => n + 1)}
            title={t.reconnect}
          >
            <RefreshCw size={13} />
            {t.reconnect}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void handleOpenExternalMstsc()}
            title={t.rdpOpenExternalHint}
          >
            <ExternalLink size={13} />
            {t.rdpOpenExternal}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setFullscreen((v) => !v)}
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            {t.vncFullscreen}
          </button>
        </div>
      </div>

      {/* RDP 渲染视口 + 拖拽上传遮罩 + 文件传输抽屉 + 状态覆盖层 */}
      <div
        ref={viewportRef}
        onDragEnter={handleViewportDragEnter}
        onDragOver={handleViewportDragOver}
        onDragLeave={handleViewportDragLeave}
        onDrop={(e) => void handleViewportDrop(e)}
        style={{
          position: 'relative',
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          overflow: fitWindow ? 'hidden' : 'auto',
          background: '#0b0e16'
        }}
      >
        <div
          ref={hostRef}
          style={{
            position: 'absolute',
            inset: 0,
            overflow: fitWindow ? 'hidden' : 'auto',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        />

        {/* 拖拽文件上传高亮遮罩 */}
        {dragOver && connState === 'connected' && (
          <div
            style={{
              position: 'absolute',
              inset: 10,
              border: '2px dashed var(--primary)',
              borderRadius: 12,
              background: 'rgba(15, 23, 42, 0.72)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              pointerEvents: 'none',
              zIndex: 30
            }}
          >
            <Upload size={32} style={{ color: 'var(--primary)' }} />
            <div style={{ fontSize: 15, fontWeight: 600 }}>{t.rdpDropToUpload}</div>
          </div>
        )}

        {/* 远端不支持动态分辨率时的底部轻量提示胶囊 */}
        {connState === 'connected' && resizeUnsupportedPrompt && (
          <div
            style={{
              position: 'absolute',
              left: '50%',
              bottom: 14,
              transform: 'translateX(-50%)',
              maxWidth: 'calc(100% - 28px)',
              background: 'var(--surface)',
              border: '1px solid var(--outline)',
              borderRadius: 999,
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
              padding: '6px 8px 6px 14px',
              zIndex: 23,
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              gap: 10
            }}
          >
            <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
              {t.rdpResizeUnsupportedHint}
            </span>
            <button
              className="btn btn-tonal btn-sm"
              style={{ borderRadius: 999, padding: '3px 10px' }}
              onClick={() => {
                setResizeUnsupportedPrompt(false)
                dynamicResizeFailedRef.current = false
                setReconnectSeq((n) => n + 1)
              }}
            >
              <RefreshCw size={12} />
              {t.rdpReconnectToFit}
            </button>
            <button
              className="btn btn-ghost btn-icon"
              style={{ padding: 2, borderRadius: 999 }}
              onClick={() => setResizeUnsupportedPrompt(false)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* 右下角非打扰式轻量剪贴板文件同步胶囊（抽屉未展开时展示） */}
        {!fileDrawerOpen && connState === 'connected' && (activeTransfer || clipBanner) && (
          <div
            style={{
              position: 'absolute',
              right: 12,
              bottom: 12,
              maxWidth: 380,
              background: 'var(--surface)',
              border: '1px solid var(--outline)',
              borderRadius: 10,
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
              padding: '8px 12px',
              zIndex: 24,
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 6
            }}
          >
            {activeTransfer ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: 250,
                      fontWeight: 500
                    }}
                    title={activeTransfer.fileName}
                  >
                    {activeTransfer.direction === 'upload' ? '↑ ' : '↓ '}
                    {activeTransfer.direction === 'upload'
                      ? t.rdpClipSyncingLocal
                      : t.rdpClipSyncingRemote}
                    : {activeTransfer.fileName}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <span className="mono">{activeTransfer.percentage}%</span>
                    {activeTransfer.direction === 'download' && (
                      <button
                        className="btn btn-ghost btn-icon"
                        style={{ padding: 2 }}
                        onClick={() => {
                          fileTransferRef.current?.cancelActiveRemoteSync()
                          setActiveTransfer(null)
                        }}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                </div>
                <div
                  style={{
                    height: 4,
                    borderRadius: 2,
                    background: 'var(--outline-subtle)',
                    overflow: 'hidden'
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, Math.max(0, activeTransfer.percentage))}%`,
                      height: '100%',
                      background: 'var(--primary)',
                      transition: 'width 120ms ease'
                    }}
                  />
                </div>
              </>
            ) : clipBanner?.kind === 'ready' ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <CheckCircle2 size={15} style={{ color: 'var(--success, #22c55e)', flexShrink: 0 }} />
                <span>
                  {t.rdpClipReadyToPaste} ({clipBanner.count})
                </span>
                <button
                  className="btn btn-ghost btn-icon"
                  style={{ padding: 2, marginLeft: 'auto' }}
                  onClick={() => setClipBanner(null)}
                >
                  <X size={13} />
                </button>
              </div>
            ) : clipBanner?.kind === 'large-offer' ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {t.rdpClipLargeFilesPrompt} ({clipBanner.offer.fileCount})
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {formatByteSize(clipBanner.offer.totalBytes)}
                    </div>
                  </div>
                  <button
                    className="btn btn-ghost btn-icon"
                    style={{ padding: 2 }}
                    onClick={() => setClipBanner(null)}
                  >
                    <X size={13} />
                  </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleSyncRemoteToClipboard()}
                  >
                    <Clipboard size={12} />
                    {t.rdpClipSyncToLocal}
                  </button>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setClipBanner(null)
                      setFileDrawerOpen(true)
                    }}
                  >
                    <Download size={12} />
                    {t.rdpSaveAs}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )}

        {/* 底部紧凑文件传输抽屉 */}
        {fileDrawerOpen && connState === 'connected' && (
          <div
            style={{
              position: 'absolute',
              right: 12,
              bottom: 12,
              width: 390,
              maxWidth: 'calc(100% - 24px)',
              maxHeight: 280,
              background: 'var(--surface)',
              border: '1px solid var(--outline)',
              borderRadius: 10,
              boxShadow: '0 10px 30px rgba(0, 0, 0, 0.45)',
              display: 'flex',
              flexDirection: 'column',
              zIndex: 25,
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 12px',
                borderBottom: '1px solid var(--outline-subtle)',
                gap: 8
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                <FileUp size={14} style={{ color: 'var(--primary)' }} />
                <span>{t.rdpFileTransfer}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  className="btn btn-tonal btn-sm"
                  onClick={() => void handlePickAndUploadFiles()}
                >
                  <Upload size={12} />
                  {t.rdpUploadFiles}
                </button>
                {hasStagedUpload && (
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      focusRemoteCanvas()
                      uiRef.current?.ctrlV()
                    }}
                  >
                    {t.rdpSendPaste}
                  </button>
                )}
                <button
                  className="btn btn-ghost btn-icon"
                  style={{ padding: 2 }}
                  onClick={() => setFileDrawerOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            {activeTransfer && (
              <div
                style={{
                  padding: '8px 12px',
                  borderBottom: '1px solid var(--outline-subtle)',
                  fontSize: 12
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: 250
                    }}
                  >
                    {activeTransfer.direction === 'upload' ? '↑ ' : '↓ '}
                    {activeTransfer.fileName}
                  </span>
                  <span className="mono">{activeTransfer.percentage}%</span>
                </div>
                <div
                  style={{
                    height: 4,
                    borderRadius: 2,
                    background: 'var(--outline-subtle)',
                    overflow: 'hidden'
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, Math.max(0, activeTransfer.percentage))}%`,
                      height: '100%',
                      background: 'var(--primary)',
                      transition: 'width 120ms ease'
                    }}
                  />
                </div>
              </div>
            )}

            <div style={{ padding: '8px 12px', overflowY: 'auto', flex: 1 }}>
              {remoteFiles.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                  {t.rdpNoRemoteFiles}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: 11.5,
                      color: 'var(--text-muted)'
                    }}
                  >
                    <span>
                      {t.rdpRemoteFilesAvailable} ({remoteFiles.length})
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {nativeClipSupportedRef.current && (
                        <button
                          className="btn btn-secondary btn-sm"
                          style={{ padding: '2px 8px', fontSize: 11.5 }}
                          onClick={() => void handleSyncRemoteToClipboard()}
                        >
                          <Clipboard size={11} />
                          {t.rdpClipSyncToLocal}
                        </button>
                      )}
                      {remoteFiles.length > 1 && (
                        <button
                          className="btn btn-tonal btn-sm"
                          style={{ padding: '2px 8px', fontSize: 11.5 }}
                          onClick={() => void handleDownloadAll()}
                        >
                          <Download size={12} />
                          {t.rdpDownloadAll}
                        </button>
                      )}
                    </div>
                  </div>
                  {remoteFiles.map((item) => (
                    <div
                      key={`${item.index}-${item.info.path ?? ''}-${item.info.name}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: 'var(--surface-variant, rgba(255,255,255,0.04))',
                        fontSize: 12
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontWeight: 500
                          }}
                          title={item.info.path ? `${item.info.path}\\${item.info.name}` : item.info.name}
                        >
                          {item.info.name}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {formatByteSize(item.info.size)}
                          {item.info.path ? ` · ${item.info.path}` : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                        <button
                          className="btn btn-tonal btn-sm"
                          style={{ padding: '2px 7px', fontSize: 11.5 }}
                          onClick={() => void handleDownloadSingle(item, false)}
                        >
                          <Download size={11} />
                          {t.rdpSaveDirect}
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          style={{ padding: '2px 7px', fontSize: 11.5 }}
                          onClick={() => void handleDownloadSingle(item, true)}
                        >
                          {t.rdpSaveAs}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {lastSavedPath && (
                <div
                  style={{
                    marginTop: 8,
                    paddingTop: 6,
                    borderTop: '1px solid var(--outline-subtle)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 11.5,
                    color: 'var(--text-muted)'
                  }}
                >
                  <span
                    className="mono"
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={lastSavedPath}
                  >
                    {lastSavedPath}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 6px', fontSize: 11.5, flexShrink: 0 }}
                    onClick={() => void window.havenApi.showItemInFolder(lastSavedPath)}
                  >
                    <FolderOpen size={12} />
                    {t.rdpOpenFolder}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 连接中 / 错误 / 已断开 覆盖层 */}
        {connState !== 'connected' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              background: 'rgba(11, 14, 22, 0.86)',
              padding: 24,
              textAlign: 'center',
              zIndex: 10
            }}
          >
            {connState === 'connecting' ? (
              <>
                <RefreshCw size={26} className="spin" style={{ color: 'var(--primary)' }} />
                <div style={{ fontSize: 14, fontWeight: 500 }}>{t.rdpConnectingHint}</div>
                <div className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {session.targetHost}:{session.targetPort}
                  {session.viaSsh ? ` (${t.rdpTunnelActive})` : ''}
                </div>
              </>
            ) : (
              <>
                <AlertCircle
                  size={28}
                  style={{ color: connState === 'error' ? 'var(--error)' : 'var(--text-muted)' }}
                />
                <div style={{ fontSize: 14, fontWeight: 600 }}>
                  {connState === 'error' ? t.rdpConnectFailed : t.statusDisconnected}
                </div>
                {errorMessage && (
                  <div
                    style={{
                      maxWidth: 560,
                      fontSize: 12.5,
                      color: 'var(--text-muted)',
                      wordBreak: 'break-word'
                    }}
                  >
                    {errorMessage}
                  </div>
                )}
                {errorDiagDetail && (
                  <div
                    className="mono"
                    style={{
                      maxWidth: 620,
                      fontSize: 11,
                      color: 'var(--text-faint)',
                      background: 'rgba(255, 255, 255, 0.04)',
                      border: '1px solid var(--outline-subtle)',
                      borderRadius: 6,
                      padding: '6px 10px',
                      wordBreak: 'break-all',
                      userSelect: 'text'
                    }}
                  >
                    {t.rdpProxyDiagDetail}: {errorDiagDetail}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => setReconnectSeq((n) => n + 1)}
                  >
                    <RefreshCw size={13} />
                    {t.reconnect}
                  </button>
                  {(suggestChangeCreds || connState === 'error') && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        forcePromptCredsRef.current = true
                        setReconnectSeq((n) => n + 1)
                      }}
                    >
                      <KeyRound size={13} />
                      {t.rdpChangeCredentials}
                    </button>
                  )}
                  {suggestNoNla && securityMode === 'nla' && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setSecurityMode('tls')
                        setReconnectSeq((n) => n + 1)
                      }}
                    >
                      {t.rdpRetryWithoutNla}
                    </button>
                  )}
                  {suggestStandardRdp && securityMode !== 'rdp' && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setSecurityMode('rdp')
                        setReconnectSeq((n) => n + 1)
                      }}
                    >
                      {t.rdpRetryStandardSecurity}
                    </button>
                  )}
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleOpenExternalMstsc()}
                  >
                    <ExternalLink size={13} />
                    {t.rdpOpenExternal}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
