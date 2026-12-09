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
  gfxH264,
  init as initRdpWasm
} from '@devolutions/iron-remote-desktop-rdp'
import {
  AlertCircle,
  Clipboard,
  Command,
  ExternalLink,
  Keyboard,
  Maximize2,
  Minimize2,
  RefreshCw,
  Shield,
  Volume2,
  VolumeX
} from 'lucide-react'
import type { RdpSessionInfo } from '@shared/types'
import { useApp } from '../context/AppContext'
import { RdpAudioPlayer } from './rdpAudioPlayer'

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

const SCREEN_SCALE_FIT = 1
const SCREEN_SCALE_REAL = 3

function clampDesktopDimension(value: number, fallback: number): number {
  const n = Math.round(value)
  if (!Number.isFinite(n) || n < 320) return fallback
  // RDP 宽度建议为偶数以兼容多数服务端与 H.264 编码器
  return Math.min(7680, n - (n % 2))
}

function formatIronError(err: unknown): { message: string; isCredsspOrAuth: boolean } {
  if (err && typeof err === 'object') {
    const iron = err as Partial<IronError>
    const kind = typeof iron.kind === 'function' ? iron.kind() : undefined
    const details = typeof iron.rdcleanpathDetails === 'function' ? iron.rdcleanpathDetails() : undefined
    const backtrace = typeof iron.backtrace === 'function' ? iron.backtrace() : ''

    if (kind === 1) {
      return { message: '用户名或密码错误 (WrongPassword)', isCredsspOrAuth: true }
    }
    if (kind === 2) {
      return { message: '远程桌面登录失败 (LogonFailure)', isCredsspOrAuth: true }
    }
    if (kind === 3) {
      return { message: '访问被拒绝，请检查该账号是否具有远程桌面权限 (AccessDenied)', isCredsspOrAuth: true }
    }
    if (kind === 6) {
      return {
        message: '安全协议协商失败，目标主机可能未启用 NLA 或协议不兼容 (NegotiationFailure)',
        isCredsspOrAuth: true
      }
    }
    if (details?.errorCode === 104) {
      return { message: 'DNS 解析失败，无法解析目标主机名', isCredsspOrAuth: false }
    }
    if (details?.errorCode === 103) {
      return {
        message: `无法连接到目标 RDP 主机${details.wsaErrorCode ? ` (WSA ${details.wsaErrorCode})` : ''}`,
        isCredsspOrAuth: false
      }
    }
    if (details?.errorCode === 105) {
      return { message: '与目标 RDP 主机的 TLS 握手失败', isCredsspOrAuth: false }
    }
    if (backtrace) {
      const firstLine = backtrace.split('\n')[0]?.trim() || backtrace
      return { message: firstLine, isCredsspOrAuth: false }
    }
  }
  if (err instanceof Error) {
    return { message: err.message, isCredsspOrAuth: false }
  }
  return { message: String(err), isCredsspOrAuth: false }
}

export const RdpCanvasView: React.FC<{
  session: RdpSessionInfo
  visible: boolean
}> = ({ session, visible }) => {
  const { t, pushToast, promptDialog } = useApp()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const uiRef = useRef<UserInteraction | null>(null)
  const audioRef = useRef<RdpAudioPlayer | null>(null)
  const resizeTimerRef = useRef<number | null>(null)
  const fitWindowRef = useRef(true)
  const connectedRef = useRef(false)
  const lastSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 })

  const [fitWindow, setFitWindow] = useState(true)
  fitWindowRef.current = fitWindow
  const [fullscreen, setFullscreen] = useState(false)
  const [muted, setMuted] = useState(false)
  const [useCredssp, setUseCredssp] = useState(true)
  const [reconnectSeq, setReconnectSeq] = useState(0)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected' | 'error'>('connecting')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [suggestNoNla, setSuggestNoNla] = useState(false)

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

  // 容器尺寸变化时防抖通知远端动态调整分辨率（MS-RDPEDISP）
  // 监听绝对定位之外的 viewportRef，避免内部 Shadow DOM 的 min-width 反向撑大监听目标
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const scheduleResize = (): void => {
      if (!visible || !connectedRef.current || !uiRef.current) return
      const rect = viewport.getBoundingClientRect()
      if (rect.width < 320 || rect.height < 240) return
      // iron-remote-desktop 内部 dynamicResize 直接以 CSS 像素设置画布尺寸，
      // 因此必须传 CSS 逻辑像素，避免高 DPI 下把画布撑出视口并裁切
      const width = clampDesktopDimension(rect.width, 1280)
      const height = clampDesktopDimension(rect.height, 720)
      if (width === lastSizeRef.current.width && height === lastSizeRef.current.height) {
        uiRef.current.setScale(fitWindowRef.current ? (SCREEN_SCALE_FIT as never) : (SCREEN_SCALE_REAL as never))
        return
      }

      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        if (!connectedRef.current || !uiRef.current) return
        lastSizeRef.current = { width, height }
        try {
          uiRef.current.resize(width, height)
          const targetScale = fitWindowRef.current ? SCREEN_SCALE_FIT : SCREEN_SCALE_REAL
          uiRef.current.setScale(targetScale as never)
          window.setTimeout(() => {
            if (connectedRef.current && uiRef.current) {
              uiRef.current.setScale(
                (fitWindowRef.current ? SCREEN_SCALE_FIT : SCREEN_SCALE_REAL) as never
              )
            }
          }, 180)
        } catch {
          // ignore
        }
      }, 280)
    }

    const observer = new ResizeObserver(scheduleResize)
    observer.observe(viewport)
    // 当窗口从隐藏切回可见或进出全屏时立即校准一次尺寸
    scheduleResize()

    return () => {
      observer.disconnect()
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
    }
  }, [visible, fullscreen])

  // 主生命周期：初始化 WASM、挂载 <iron-remote-desktop> 并发起 RDP 会话
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    let disposed = false
    let mountedEl: IronRemoteDesktopElement | null = null
    const audioPlayer = new RdpAudioPlayer()
    audioPlayer.setMuted(muted)
    audioRef.current = audioPlayer

    connectedRef.current = false
    setConnState('connecting')
    setErrorMessage(null)
    setSuggestNoNla(false)

    void (async () => {
      try {
        await ensureRdpWasmInitialized()
        if (disposed) return

        const el = document.createElement('iron-remote-desktop') as IronRemoteDesktopElement
        el.module = Backend
        el.scale = fitWindow ? 'fit' : 'real'
        el.flexcenter = 'true'
        el.verbose = 'false'
        el.style.width = '100%'
        el.style.height = '100%'
        el.style.display = 'block'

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
              ui.setKeyboardUnicodeMode(true)
              ui.setScale(fitWindowRef.current ? (SCREEN_SCALE_FIT as never) : (SCREEN_SCALE_REAL as never))

              const savedCreds = await window.havenApi.rdpGetCredentials(session.sessionId)
              if (disposed) return

              let promptedCreds: { username: string; password: string; domain?: string } | null = null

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

              const needInteractiveCreds = useCredssp || Boolean(savedCreds?.username)
              if (needInteractiveCreds) {
                builder = builder.withExtension(
                  credentialsCallback(async () => {
                    let username = savedCreds?.username?.trim() || ''
                    let domain = savedCreds?.domain?.trim() || ''
                    let password = savedCreds?.password || ''

                    let changed = false
                    if (!username) {
                      const inputUser = await promptDialog(`${session.label} (${session.targetHost})`, {
                        title: t.rdpPromptUsername,
                        placeholder: 'Administrator 或 DOMAIN\\user'
                      })
                      if (!inputUser || !inputUser.trim()) {
                        throw new Error(t.rdpAuthCancelled)
                      }
                      const raw = inputUser.trim()
                      if (!domain && raw.includes('\\')) {
                        const idx = raw.indexOf('\\')
                        domain = raw.slice(0, idx)
                        username = raw.slice(idx + 1)
                      } else {
                        username = raw
                      }
                      changed = true
                    }

                    if (!password) {
                      const inputPwd = await promptDialog(`${username} @ ${session.targetHost}`, {
                        title: t.rdpPromptPassword,
                        password: true
                      })
                      if (inputPwd === null || inputPwd === '') {
                        throw new Error(t.rdpAuthCancelled)
                      }
                      password = inputPwd
                      changed = true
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
              ui.setVisibility(true)
              // 若本次是通过弹窗新输入的凭据且已成功认证，自动加密保存以供重连/外部 mstsc/下次打开免密使用
              if (promptedCreds) {
                void window.havenApi.rdpSaveCredentials(session.sessionId, promptedCreds)
              }
              // 若连接期间窗口尺寸已变化（例如刚点连接就最大化了），立即同步到当前视口尺寸
              window.setTimeout(() => {
                if (disposed || !connectedRef.current || !uiRef.current || !viewportRef.current) return
                const curRect = viewportRef.current.getBoundingClientRect()
                const curW = clampDesktopDimension(curRect.width, initWidth)
                const curH = clampDesktopDimension(curRect.height, initHeight)
                if (curW !== lastSizeRef.current.width || curH !== lastSizeRef.current.height) {
                  lastSizeRef.current = { width: curW, height: curH }
                  try {
                    uiRef.current.resize(curW, curH)
                  } catch {
                    // ignore
                  }
                }
                uiRef.current.setScale(
                  (fitWindowRef.current ? SCREEN_SCALE_FIT : SCREEN_SCALE_REAL) as never
                )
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
              if (useCredssp && formatted.isCredsspOrAuth) {
                setSuggestNoNla(true)
              }
            }
          })()
        }

        el.addEventListener('ready', onReady, { once: true })
        host.innerHTML = ''
        host.appendChild(el)
        mountedEl = el
      } catch (err) {
        if (disposed) return
        setConnState('error')
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    })()

    return () => {
      disposed = true
      connectedRef.current = false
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
      audioPlayer.dispose()
      if (audioRef.current === audioPlayer) {
        audioRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId, session.wsUrl, reconnectSeq, useCredssp])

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
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => uiRef.current?.metaKey()}
            disabled={connState !== 'connected'}
            title={t.rdpSendWinKey}
          >
            <Command size={13} />
            Win
          </button>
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

      {/* RDP 渲染视口 + 状态覆盖层 */}
      <div
        ref={viewportRef}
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
                <AlertCircle size={28} style={{ color: connState === 'error' ? 'var(--error)' : 'var(--text-muted)' }} />
                <div style={{ fontSize: 14, fontWeight: 600 }}>
                  {connState === 'error' ? t.rdpConnectFailed : t.statusDisconnected}
                </div>
                {errorMessage && (
                  <div
                    style={{
                      maxWidth: 520,
                      fontSize: 12.5,
                      color: 'var(--text-muted)',
                      wordBreak: 'break-word'
                    }}
                  >
                    {errorMessage}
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
                  {suggestNoNla && useCredssp && (
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setUseCredssp(false)
                        setReconnectSeq((n) => n + 1)
                      }}
                    >
                      {t.rdpRetryWithoutNla}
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
