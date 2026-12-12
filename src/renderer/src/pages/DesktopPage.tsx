import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import {
  ChevronDown,
  Clipboard,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  Shield,
  X
} from 'lucide-react'
import type { VncSessionInfo } from '@shared/types'
import { useApp } from '../context/AppContext'

const RdpCanvasView = lazy(() =>
  import('../components/RdpCanvasView').then((m) => ({ default: m.RdpCanvasView }))
)

const VncCanvasView: React.FC<{
  session: VncSessionInfo
  visible: boolean
}> = ({ session, visible }) => {
  const { t, pushToast, promptDialog } = useApp()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const rfbRef = useRef<RFB | null>(null)
  const [fitWindow, setFitWindow] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const [statusText, setStatusText] = useState<string>(t.statusConnecting)

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return

    const rfb = new RFB(el, session.wsUrl, {
      credentials: session.password ? { password: session.password } : undefined,
      shared: true
    })
    rfb.scaleViewport = true
    rfb.resizeSession = false

    const onConnect = (): void => setStatusText(t.statusConnected)
    const onDisconnect = (ev: CustomEvent): void => {
      const clean = Boolean((ev.detail as { clean?: boolean })?.clean)
      setStatusText(clean ? t.statusDisconnected : t.statusError)
    }
    const onCredReq = (): void => {
      void promptDialog('VNC Password:', { title: 'VNC', password: true }).then((pwd) => {
        if (pwd !== null) {
          ;(rfb as unknown as { sendCredentials: (c: { password: string }) => void }).sendCredentials({
            password: pwd
          })
        }
      })
    }
    const onClip = (ev: CustomEvent): void => {
      const text = (ev.detail as { text?: string })?.text
      if (text) void navigator.clipboard.writeText(text)
    }

    rfb.addEventListener('connect', onConnect)
    rfb.addEventListener('disconnect', onDisconnect)
    rfb.addEventListener('credentialsrequired', onCredReq)
    rfb.addEventListener('clipboard', onClip)

    rfbRef.current = rfb

    return () => {
      rfb.removeEventListener('connect', onConnect)
      rfb.removeEventListener('disconnect', onDisconnect)
      rfb.removeEventListener('credentialsrequired', onCredReq)
      rfb.removeEventListener('clipboard', onClip)
      try {
        rfb.disconnect()
      } catch {
        // ignore
      }
      rfbRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId, session.wsUrl])

  useEffect(() => {
    if (rfbRef.current) {
      rfbRef.current.scaleViewport = fitWindow
    }
  }, [fitWindow])

  const sendClipboardToRemote = async (): Promise<void> => {
    const text = await navigator.clipboard.readText()
    if (text && rfbRef.current) {
      rfbRef.current.clipboardPasteFrom(text)
      pushToast(t.vncClipboard)
    }
  }

  return (
    <div
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        position: fullscreen ? 'fixed' : 'relative',
        inset: fullscreen ? 0 : undefined,
        zIndex: fullscreen ? 1200 : undefined,
        background: '#0b0e16'
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 12px',
          background: 'var(--surface)',
          borderBottom: '1px solid var(--outline-subtle)',
          gap: 8
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
          <span className="badge badge-vnc">VNC</span>
          <span className="mono">
            {session.host}:{session.port}
          </span>
          {session.viaSsh && (
            <span className="badge badge-ssh">
              <Shield size={11} /> SSH Tunnel
            </span>
          )}
          <span style={{ color: 'var(--text-muted)' }}>{statusText}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            className={`btn btn-sm ${fitWindow ? 'btn-tonal' : 'btn-secondary'}`}
            onClick={() => setFitWindow((v) => !v)}
          >
            {fitWindow ? t.vncFitWindow : t.vncActualSize}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => rfbRef.current?.sendCtrlAltDel()}
          >
            <Keyboard size={13} />
            {t.vncSendCtrlAltDel}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void sendClipboardToRemote()}
          >
            <Clipboard size={13} />
            {t.vncClipboard}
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

      <div
        ref={viewportRef}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: fitWindow ? 'hidden' : 'auto',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#0b0e16'
        }}
      />
    </div>
  )
}

interface DesktopTabItem {
  key: string
  protocol: 'VNC' | 'RDP'
  sessionId: string
  label: string
  status: string
}

export const DesktopPage: React.FC = () => {
  const {
    snapshot,
    t,
    activeScreen,
    vncSessions,
    openVncForProfile,
    closeVncSession,
    rdpSessions,
    activeDesktopKey,
    setActiveDesktopKey,
    launchRdpForProfile,
    closeRdpSession
  } = useApp()

  const desktopProfiles = useMemo(
    () => snapshot.profiles.filter((p) => p.connectionType === 'VNC' || p.connectionType === 'RDP'),
    [snapshot.profiles]
  )

  const tabs = useMemo<DesktopTabItem[]>(() => {
    const rdpTabs: DesktopTabItem[] = rdpSessions.map((s) => ({
      key: `rdp:${s.sessionId}`,
      protocol: 'RDP',
      sessionId: s.sessionId,
      label: s.label,
      status: s.status
    }))
    const vncTabs: DesktopTabItem[] = vncSessions.map((s) => ({
      key: `vnc:${s.sessionId}`,
      protocol: 'VNC',
      sessionId: s.sessionId,
      label: s.label,
      status: s.status
    }))
    return [...rdpTabs, ...vncTabs]
  }, [rdpSessions, vncSessions])

  const currentKey = useMemo(() => {
    if (activeDesktopKey && tabs.some((tab) => tab.key === activeDesktopKey)) {
      return activeDesktopKey
    }
    return tabs[0]?.key ?? null
  }, [activeDesktopKey, tabs])

  const isDesktopScreenVisible = activeScreen === 'desktop'
  const [quickMenuOpen, setQuickMenuOpen] = useState(false)
  const quickMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!quickMenuOpen) return
    const onMouseDown = (e: MouseEvent): void => {
      if (quickMenuRef.current && !quickMenuRef.current.contains(e.target as Node)) {
        setQuickMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setQuickMenuOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [quickMenuOpen])

  useEffect(() => {
    if (!isDesktopScreenVisible) {
      setQuickMenuOpen(false)
    }
  }, [isDesktopScreenVisible])

  return (
    <div className="page-container">
      {/* 紧凑单行顶栏：有活动会话时将标签栏与右侧快捷连接按钮合为一行，最大化远程桌面可视面积 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: tabs.length > 0 ? '4px 10px 0' : '12px 18px',
          background: 'var(--surface)',
          borderBottom: '1px solid var(--outline-subtle)',
          flexShrink: 0,
          minHeight: 40
        }}
      >
        {tabs.length > 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              overflowX: 'auto',
              flex: 1,
              minWidth: 0
            }}
          >
            {tabs.map((tab) => (
              <div
                key={tab.key}
                className={`tab ${tab.key === currentKey ? 'active' : ''}`}
                style={{ padding: '6px 10px', flexShrink: 0 }}
                onClick={() => setActiveDesktopKey(tab.key)}
              >
                <span className={`status-dot ${tab.status}`} />
                <span
                  className={`badge ${tab.protocol === 'RDP' ? 'badge-rdp' : 'badge-vnc'}`}
                  style={{ fontSize: 10, padding: '1px 5px' }}
                >
                  {tab.protocol}
                </span>
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                  title={tab.label}
                >
                  {tab.label}
                </span>
                <button
                  className="btn btn-ghost btn-icon"
                  style={{ padding: 2 }}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (tab.protocol === 'RDP') {
                      void closeRdpSession(tab.sessionId)
                    } else {
                      void closeVncSession(tab.sessionId)
                    }
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <h1 className="page-title">{t.desktopTitle}</h1>
        )}

        {desktopProfiles.length > 0 && (
          <div
            ref={quickMenuRef}
            style={{
              position: 'relative',
              flexShrink: 0,
              paddingBottom: tabs.length > 0 ? 4 : 0
            }}
          >
            <button
              className={`btn btn-sm ${quickMenuOpen ? 'btn-tonal' : 'btn-secondary'}`}
              onClick={() => setQuickMenuOpen((v) => !v)}
              aria-expanded={quickMenuOpen}
              aria-haspopup="menu"
            >
              <Monitor size={13} />
              <span>{t.trayQuickConnect}</span>
              <ChevronDown size={13} />
            </button>
            {quickMenuOpen && (
              <div
                className="card"
                role="menu"
                style={{
                  position: 'absolute',
                  right: 0,
                  top: 'calc(100% + 4px)',
                  zIndex: 400,
                  minWidth: 220,
                  maxWidth: 320,
                  maxHeight: 320,
                  overflowY: 'auto',
                  padding: 6,
                  boxShadow: 'var(--shadow-lg)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2
                }}
              >
                {desktopProfiles.map((p) => {
                  const activeSession =
                    p.connectionType === 'RDP'
                      ? rdpSessions.find((s) => s.profileId === p.id)
                      : vncSessions.find((s) => s.profileId === p.id)
                  const isOpen = Boolean(activeSession)
                  return (
                    <button
                      key={p.id}
                      role="menuitem"
                      className={`btn btn-sm ${isOpen ? 'btn-tonal' : 'btn-ghost'}`}
                      style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        textAlign: 'left',
                        padding: '6px 8px'
                      }}
                      title={`${p.label} (${p.host})`}
                      onClick={() => {
                        setQuickMenuOpen(false)
                        if (p.connectionType === 'VNC') {
                          void openVncForProfile(p.id)
                        } else {
                          void launchRdpForProfile(p.id)
                        }
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 8,
                          minWidth: 0,
                          flex: 1
                        }}
                      >
                        <span
                          className={`badge ${p.connectionType === 'RDP' ? 'badge-rdp' : 'badge-vnc'}`}
                          style={{ fontSize: 10, padding: '1px 5px', flexShrink: 0 }}
                        >
                          {p.connectionType}
                        </span>
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {p.label}
                        </span>
                      </span>
                      {activeSession && <span className={`status-dot ${activeSession.status}`} />}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {tabs.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <Monitor size={28} />
          </div>
          <div className="empty-title">{t.noDesktopSessions}</div>
          <div className="empty-desc">{t.noDesktopHint}</div>
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
          {/* 统一视口容器：切换标签或切换页面时保持所有会话连接不中断 */}
          <div style={{ flex: 1, display: 'flex', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
            {rdpSessions.length > 0 && (
              <Suspense
                fallback={
                  <div
                    style={{
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: '#0b0e16',
                      color: 'var(--text-muted)',
                      fontSize: 13
                    }}
                  >
                    {t.rdpConnectingHint}
                  </div>
                }
              >
                {rdpSessions.map((s) => (
                  <RdpCanvasView
                    key={s.sessionId}
                    session={s}
                    visible={isDesktopScreenVisible && currentKey === `rdp:${s.sessionId}`}
                  />
                ))}
              </Suspense>
            )}
            {vncSessions.map((s) => (
              <VncCanvasView
                key={s.sessionId}
                session={s}
                visible={isDesktopScreenVisible && currentKey === `vnc:${s.sessionId}`}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
