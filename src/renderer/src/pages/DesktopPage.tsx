import React, { useEffect, useMemo, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import {
  Clipboard,
  ExternalLink,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  Power,
  Shield,
  X
} from 'lucide-react'
import type { VncSessionInfo } from '@shared/types'
import { useApp } from '../context/AppContext'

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

export const DesktopPage: React.FC = () => {
  const {
    snapshot,
    t,
    vncSessions,
    activeVncId,
    setActiveVncId,
    openVncForProfile,
    closeVncSession,
    rdpSessions,
    launchRdpForProfile,
    closeRdpSession
  } = useApp()

  const desktopProfiles = useMemo(
    () => snapshot.profiles.filter((p) => p.connectionType === 'VNC' || p.connectionType === 'RDP'),
    [snapshot.profiles]
  )

  const currentVncId = useMemo(() => {
    if (activeVncId && vncSessions.some((s) => s.sessionId === activeVncId)) return activeVncId
    return vncSessions[0]?.sessionId ?? null
  }, [activeVncId, vncSessions])

  const hasAny = vncSessions.length > 0 || rdpSessions.length > 0

  return (
    <div className="page-container">
      <div className="page-header">
        <h1 className="page-title">{t.desktopTitle}</h1>
        {desktopProfiles.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {desktopProfiles.slice(0, 5).map((p) => (
              <button
                key={p.id}
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  p.connectionType === 'VNC'
                    ? void openVncForProfile(p.id)
                    : void launchRdpForProfile(p.id)
                }
              >
                <Monitor size={13} />
                {p.label} ({p.connectionType})
              </button>
            ))}
          </div>
        )}
      </div>

      {!hasAny ? (
        <div className="empty-state">
          <div className="empty-icon">
            <Monitor size={28} />
          </div>
          <div className="empty-title">{t.noDesktopSessions}</div>
          <div className="empty-desc">{t.noDesktopHint}</div>
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {/* Active RDP Tunnel Bar */}
          {rdpSessions.length > 0 && (
            <div
              style={{
                padding: '10px 16px',
                background: 'var(--surface)',
                borderBottom: '1px solid var(--outline-subtle)',
                display: 'flex',
                gap: 10,
                flexWrap: 'wrap'
              }}
            >
              {rdpSessions.map((r) => (
                <div
                  key={r.sessionId}
                  className="card"
                  style={{
                    padding: '10px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 14,
                    background: 'var(--surface-variant)'
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="badge badge-rdp">RDP</span>
                      <strong>{r.label}</strong>
                      <span className="badge badge-ssh">
                        {r.viaSsh ? t.rdpTunnelActive : t.rdpDirect}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                      {r.viaSsh
                        ? `${r.localHost}:${r.localPort} → ${r.targetHost}:${r.targetPort}`
                        : `${r.targetHost}:${r.targetPort}`}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => void window.havenApi.rdpRelaunch(r.sessionId)}
                    >
                      <ExternalLink size={13} />
                      {t.rdpRelaunch}
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={() => void closeRdpSession(r.sessionId)}
                    >
                      <Power size={13} />
                      {t.rdpCloseTunnel}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* VNC Tab Bar & Viewport */}
          {vncSessions.length > 0 && (
            <>
              <div className="tabbar">
                {vncSessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className={`tab ${s.sessionId === currentVncId ? 'active' : ''}`}
                    onClick={() => setActiveVncId(s.sessionId)}
                  >
                    <span className={`status-dot ${s.status}`} />
                    <span>{s.label}</span>
                    <button
                      className="btn btn-ghost btn-icon"
                      style={{ padding: 2 }}
                      onClick={(e) => {
                        e.stopPropagation()
                        void closeVncSession(s.sessionId)
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
                {vncSessions.map((s) => (
                  <VncCanvasView
                    key={s.sessionId}
                    session={s}
                    visible={s.sessionId === currentVncId}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
