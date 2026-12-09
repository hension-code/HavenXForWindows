import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import {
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
                <span>{tab.label}</span>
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
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexShrink: 0,
              paddingBottom: tabs.length > 0 ? 4 : 0
            }}
          >
            {desktopProfiles.slice(0, 5).map((p) => {
              const isOpen =
                p.connectionType === 'RDP'
                  ? rdpSessions.some((s) => s.profileId === p.id)
                  : vncSessions.some((s) => s.profileId === p.id)
              return (
                <button
                  key={p.id}
                  className={`btn btn-sm ${isOpen ? 'btn-tonal' : 'btn-secondary'}`}
                  onClick={() =>
                    p.connectionType === 'VNC'
                      ? void openVncForProfile(p.id)
                      : void launchRdpForProfile(p.id)
                  }
                >
                  <Monitor size={13} />
                  {p.label} ({p.connectionType})
                </button>
              )
            })}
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
