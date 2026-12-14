import React, { useEffect, useMemo, useState } from 'react'
import {
  Cable,
  Fingerprint,
  Folder,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Monitor,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X
} from 'lucide-react'
import type { NavScreen } from '@shared/types'
import appIconUrl from '../assets/icon.png'
import { useApp } from '../context/AppContext'

export const TitleBar: React.FC = () => {
  const { t, snapshot, isLocked, lockApp } = useApp()
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    void window.havenApi.windowIsMaximized().then(setMaximized)
    return window.havenApi.onWindowMaximizedChange(setMaximized)
  }, [])

  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <img
          src={appIconUrl}
          alt="HavenX"
          style={{ width: 18, height: 18, borderRadius: 4, objectFit: 'contain' }}
        />
        <span>{t.appName}</span>
        <span style={{ color: 'var(--text-faint)', fontSize: 11, fontWeight: 400 }}>
          for Windows
        </span>
      </div>
      <div className="titlebar-controls">
        {snapshot.settings.appLockEnabled && !isLocked && (
          <button
            className="titlebar-btn"
            title={t.appLockNow}
            onClick={lockApp}
          >
            <Lock size={14} />
          </button>
        )}
        <button
          className="titlebar-btn"
          title={t.winMinimize}
          onClick={() => void window.havenApi.windowMinimize()}
        >
          <Minus size={14} />
        </button>
        <button
          className="titlebar-btn"
          title={maximized ? t.winRestore : t.winMaximize}
          onClick={() => void window.havenApi.windowMaximizeToggle().then(setMaximized)}
        >
          {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button
          className="titlebar-btn close"
          title={t.winClose}
          onClick={() => void window.havenApi.windowClose()}
        >
          <X size={15} />
        </button>
      </div>
    </header>
  )
}

export const NavRail: React.FC = () => {
  const {
    t,
    activeScreen,
    setActiveScreen,
    terminalSessions,
    vncSessions,
    rdpSessions,
    activeTransfers,
    updateInfo
  } = useApp()

  const desktopCount = vncSessions.length + rdpSessions.length
  const items: Array<{
    id: NavScreen
    label: string
    icon: React.ReactNode
    badge?: number
  }> = [
    { id: 'connections', label: t.navConnections, icon: <Cable size={20} /> },
    {
      id: 'terminal',
      label: t.navTerminal,
      icon: <Terminal size={20} />,
      badge: terminalSessions.length || undefined
    },
    {
      id: 'desktop',
      label: t.navDesktop,
      icon: <Monitor size={20} />,
      badge: desktopCount || undefined
    },
    {
      id: 'sftp',
      label: t.navSftp,
      icon: <Folder size={20} />,
      badge: activeTransfers.length || undefined
    },
    { id: 'keys', label: t.navKeys, icon: <KeyRound size={20} /> }
  ]

  return (
    <nav className="nav-rail">
      {items.map((item) => (
        <button
          key={item.id}
          className={`nav-item ${activeScreen === item.id ? 'active' : ''}`}
          onClick={() => setActiveScreen(item.id)}
        >
          {item.icon}
          <span>{item.label}</span>
          {item.badge !== undefined && <span className="nav-badge">{item.badge}</span>}
        </button>
      ))}
      <div className="nav-spacer" />
      <button
        className={`nav-item ${activeScreen === 'settings' ? 'active' : ''}`}
        onClick={() => setActiveScreen('settings')}
      >
        <Settings size={20} />
        <span>{t.navSettings}</span>
        {updateInfo?.hasUpdate && (
          <span
            className="nav-badge"
            style={{ width: 9, minWidth: 9, height: 9, padding: 0, top: 6, right: 12 }}
          />
        )}
      </button>
    </nav>
  )
}

export const GlobalModalsAndToasts: React.FC = () => {
  const {
    t,
    snapshot,
    terminalSessions,
    setActiveScreen,
    setActiveTerminalId,
    connectProfileDefault,
    hostKeyPrompt,
    passwordPrompt,
    respondHostKey,
    respondPassword,
    appDialog,
    resolveAppDialog,
    isLocked,
    isAuthenticatingLock,
    unlockApp,
    unlockAppWithWindows,
    setSnapshot,
    pushToast,
    commandPaletteOpen,
    setCommandPaletteOpen,
    toasts
  } = useApp()

  const [pwdInput, setPwdInput] = useState('')
  const [dialogInput, setDialogInput] = useState('')
  const [unlockInput, setUnlockInput] = useState('')
  const [unlockError, setUnlockError] = useState(false)
  const [windowsUnlockFeedback, setWindowsUnlockFeedback] = useState<string | null>(null)
  const [fallbackPasswordMode, setFallbackPasswordMode] = useState(false)
  const [resetPasswordMode, setResetPasswordMode] = useState(false)
  const [resetNewPwd, setResetNewPwd] = useState('')
  const [resetConfirmPwd, setResetConfirmPwd] = useState('')
  const [resetFeedback, setResetFeedback] = useState<string | null>(null)
  const [paletteQuery, setPaletteQuery] = useState('')
  const [paletteIndex, setPaletteIndex] = useState(0)

  useEffect(() => {
    if (commandPaletteOpen) {
      setPaletteQuery('')
      setPaletteIndex(0)
    }
  }, [commandPaletteOpen])

  const paletteItems = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase()
    const list: Array<{
      id: string
      badge: string
      badgeClass: string
      title: string
      subtitle: string
      run: () => void
    }> = []

    for (const s of terminalSessions) {
      list.push({
        id: `term-${s.sessionId}`,
        badge: s.transport,
        badgeClass: s.transport === 'SSH' ? 'badge-ssh' : `badge-${s.transport.toLowerCase()}`,
        title: `${s.label} (${t.navTerminal})`,
        subtitle: `${s.username}@${s.host}:${s.port}`,
        run: () => {
          setActiveTerminalId(s.sessionId)
          setActiveScreen('terminal')
        }
      })
    }

    for (const p of snapshot.profiles) {
      list.push({
        id: `prof-${p.id}`,
        badge: p.connectionType,
        badgeClass: `badge-${p.connectionType.toLowerCase()}`,
        title: p.label,
        subtitle: p.connectionType === 'SMB' ? `\\\\${p.host}\\${p.smbShare || ''}` : `${p.username ? `${p.username}@` : ''}${p.host}`,
        run: () => void connectProfileDefault(p)
      })
    }

    const navEntries: Array<{ screen: NavScreen; label: string }> = [
      { screen: 'connections', label: t.navConnections },
      { screen: 'terminal', label: t.navTerminal },
      { screen: 'desktop', label: t.navDesktop },
      { screen: 'sftp', label: t.navSftp },
      { screen: 'keys', label: t.navKeys },
      { screen: 'settings', label: t.navSettings }
    ]
    for (const nav of navEntries) {
      list.push({
        id: `nav-${nav.screen}`,
        badge: t.pageBadge,
        badgeClass: 'badge-muted',
        title: nav.label,
        subtitle: nav.screen,
        run: () => setActiveScreen(nav.screen)
      })
    }

    if (!q) return list.slice(0, 12)
    return list
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          item.badge.toLowerCase().includes(q)
      )
      .slice(0, 12)
  }, [
    paletteQuery,
    terminalSessions,
    snapshot.profiles,
    t,
    setActiveTerminalId,
    setActiveScreen,
    connectProfileDefault
  ])

  useEffect(() => {
    if (passwordPrompt) setPwdInput('')
  }, [passwordPrompt])

  useEffect(() => {
    if (appDialog?.kind === 'prompt') {
      setDialogInput(appDialog.defaultValue ?? '')
    }
  }, [appDialog])

  useEffect(() => {
    if (!appDialog) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        resolveAppDialog(appDialog.kind === 'confirm' ? false : null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [appDialog, resolveAppDialog])

  const isWindowsLockMode =
    snapshot.settings.appLockMode === 'WINDOWS' && !fallbackPasswordMode

  useEffect(() => {
    if (!isLocked) {
      setUnlockInput('')
      setUnlockError(false)
      setWindowsUnlockFeedback(null)
      setFallbackPasswordMode(false)
      setResetPasswordMode(false)
      setResetNewPwd('')
      setResetConfirmPwd('')
      setResetFeedback(null)
    }
  }, [isLocked])

  const handleWindowsUnlock = async (): Promise<void> => {
    if (isAuthenticatingLock) return
    setWindowsUnlockFeedback(null)
    const result = await unlockAppWithWindows()
    if (result.status === 'verified') {
      setWindowsUnlockFeedback(null)
    } else if (result.status === 'canceled') {
      setWindowsUnlockFeedback(t.appLockVerifyCanceled)
    } else if (result.status === 'unavailable') {
      setWindowsUnlockFeedback(t.appLockVerifyUnavailable)
    } else {
      setWindowsUnlockFeedback(t.appLockVerifyFailed)
    }
  }

  useEffect(() => {
    if (!isLocked || !isWindowsLockMode) return
    const onKey = (e: KeyboardEvent): void => {
      if ((e.key === 'Enter' || e.key === ' ') && !isAuthenticatingLock) {
        e.preventDefault()
        void handleWindowsUnlock()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isLocked, isWindowsLockMode, isAuthenticatingLock])

  const handleResetPasswordWithWindows = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (isAuthenticatingLock) return
    const nextPwd = resetNewPwd.trim()
    if (!nextPwd) return
    if (nextPwd !== resetConfirmPwd.trim()) {
      setResetFeedback(t.unlockResetMismatch)
      return
    }
    setResetFeedback(null)
    const { result, snapshot: nextSnap } =
      await window.havenApi.resetAppLockPasswordWithWindows(nextPwd)
    setSnapshot(nextSnap)
    if (result.status === 'verified') {
      pushToast(t.appLockResetSuccess)
    } else if (result.status === 'canceled') {
      setResetFeedback(t.appLockVerifyCanceled)
    } else if (result.status === 'unavailable') {
      setResetFeedback(t.appLockVerifyUnavailable)
    } else {
      setResetFeedback(t.appLockVerifyFailed)
    }
  }

  const handleSwitchToWindowsFromReset = async (): Promise<void> => {
    if (isAuthenticatingLock) return
    setResetFeedback(null)
    const { result, snapshot: nextSnap } =
      await window.havenApi.resetAppLockPasswordWithWindows(null)
    setSnapshot(nextSnap)
    if (result.status === 'verified') {
      pushToast(t.appLockSwitchedToWindowsSuccess)
    } else if (result.status === 'canceled') {
      setResetFeedback(t.appLockVerifyCanceled)
    } else if (result.status === 'unavailable') {
      setResetFeedback(t.appLockVerifyUnavailable)
    } else {
      setResetFeedback(t.appLockVerifyFailed)
    }
  }

  const handleUnlock = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const ok = await unlockApp(unlockInput)
    if (ok) {
      setUnlockInput('')
      setUnlockError(false)
    } else {
      setUnlockError(true)
    }
  }

  return (
    <>
      {/* Host Key TOFU Verification Modal */}
      {hostKeyPrompt && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {hostKeyPrompt.isChanged ? (
                  <ShieldAlert size={20} color="var(--error)" />
                ) : (
                  <ShieldCheck size={20} color="var(--primary)" />
                )}
                <span
                  className="modal-title"
                  style={{ color: hostKeyPrompt.isChanged ? 'var(--error)' : 'var(--text)' }}
                >
                  {hostKeyPrompt.isChanged ? t.hostKeyChangedTitle : t.hostKeyNewTitle}
                </span>
              </div>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-muted)' }}>
                {hostKeyPrompt.isChanged ? t.hostKeyChangedDesc : t.hostKeyNewDesc}
              </p>
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span style={{ color: 'var(--text-muted)' }}>{t.host}</span>
                  <span className="mono">
                    {hostKeyPrompt.hostname}:{hostKeyPrompt.port}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span style={{ color: 'var(--text-muted)' }}>{t.keyType}</span>
                  <span className="mono">{hostKeyPrompt.keyType}</span>
                </div>
                {hostKeyPrompt.previousFingerprint && (
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--error)', marginBottom: 2 }}>
                      {t.hostKeyPrevious}
                    </div>
                    <div
                      className="mono selectable"
                      style={{
                        fontSize: 12,
                        wordBreak: 'break-all',
                        background: 'var(--error-bg)',
                        padding: '6px 8px',
                        borderRadius: 6
                      }}
                    >
                      {hostKeyPrompt.previousFingerprint}
                    </div>
                  </div>
                )}
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 2 }}>
                    {t.hostKeyCurrent}
                  </div>
                  <div
                    className="mono selectable"
                    style={{
                      fontSize: 12,
                      wordBreak: 'break-all',
                      background: 'var(--bg)',
                      padding: '6px 8px',
                      borderRadius: 6
                    }}
                  >
                    {hostKeyPrompt.fingerprint}
                  </div>
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => void respondHostKey(false)}>
                {t.hostKeyReject}
              </button>
              <button
                className={`btn ${hostKeyPrompt.isChanged ? 'btn-danger' : 'btn-primary'}`}
                onClick={() => void respondHostKey(true)}
              >
                {t.hostKeyAccept}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Password Prompt Modal */}
      {passwordPrompt && (
        <div className="modal-backdrop">
          <form
            className="modal"
            style={{ maxWidth: 420 }}
            onSubmit={(e) => {
              e.preventDefault()
              void respondPassword(pwdInput)
            }}
          >
            <div className="modal-header">
              <span className="modal-title">{t.passwordPromptTitle}</span>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                {passwordPrompt.reason ||
                  `${t.passwordPromptDesc} ${passwordPrompt.username}@${passwordPrompt.host}`}
              </p>
              <input
                className="input"
                type="password"
                autoFocus
                placeholder={t.password}
                value={pwdInput}
                onChange={(e) => setPwdInput(e.target.value)}
              />
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void respondPassword(null)}
              >
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary">
                {t.connect}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* App Lock Overlay */}
      {isLocked && (
        <div className="lock-overlay">
          {isWindowsLockMode ? (
            <div className="lock-card">
              <div className="empty-icon">
                <Fingerprint size={28} />
              </div>
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>{t.unlockTitle}</h2>
              <p
                style={{
                  color: 'var(--text-muted)',
                  fontSize: 12.5,
                  textAlign: 'center',
                  lineHeight: 1.5
                }}
              >
                {t.unlockWindowsDesc}
              </p>
              {windowsUnlockFeedback && (
                <div
                  style={{
                    color: 'var(--warning)',
                    fontSize: 12,
                    width: '100%',
                    textAlign: 'center',
                    lineHeight: 1.45
                  }}
                >
                  {windowsUnlockFeedback}
                </div>
              )}
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={isAuthenticatingLock}
                onClick={() => void handleWindowsUnlock()}
              >
                <ShieldCheck size={16} />
                <span>{isAuthenticatingLock ? t.appLockVerifying : t.unlockWindowsButton}</span>
              </button>
              {snapshot.settings.appLockHasPassword && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setFallbackPasswordMode(true)
                    setUnlockError(false)
                  }}
                >
                  {t.appLockMethodPassword}
                </button>
              )}
            </div>
          ) : resetPasswordMode ? (
            <form
              className="lock-card"
              onSubmit={(e) => void handleResetPasswordWithWindows(e)}
            >
              <div className="empty-icon">
                <Fingerprint size={28} />
              </div>
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>{t.unlockResetTitle}</h2>
              <p
                style={{
                  color: 'var(--text-muted)',
                  fontSize: 12.5,
                  textAlign: 'center',
                  lineHeight: 1.5
                }}
              >
                {t.unlockResetDesc}
              </p>
              <input
                className="input"
                type="password"
                required
                autoFocus
                disabled={isAuthenticatingLock}
                placeholder={t.unlockResetNewPlaceholder}
                value={resetNewPwd}
                onChange={(e) => {
                  setResetNewPwd(e.target.value)
                  setResetFeedback(null)
                }}
              />
              <input
                className="input"
                type="password"
                required
                disabled={isAuthenticatingLock}
                placeholder={t.unlockResetConfirmPlaceholder}
                value={resetConfirmPwd}
                onChange={(e) => {
                  setResetConfirmPwd(e.target.value)
                  setResetFeedback(null)
                }}
              />
              {resetFeedback && (
                <div
                  style={{
                    color: 'var(--warning)',
                    fontSize: 12,
                    width: '100%',
                    textAlign: 'center',
                    lineHeight: 1.45
                  }}
                >
                  {resetFeedback}
                </div>
              )}
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={isAuthenticatingLock}
              >
                <ShieldCheck size={16} />
                <span>{isAuthenticatingLock ? t.appLockVerifying : t.unlockResetSubmit}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ width: '100%' }}
                disabled={isAuthenticatingLock}
                onClick={() => void handleSwitchToWindowsFromReset()}
              >
                {t.unlockResetSwitchWindows}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={isAuthenticatingLock}
                onClick={() => {
                  setResetPasswordMode(false)
                  setResetFeedback(null)
                }}
              >
                {t.unlockBackToPassword}
              </button>
            </form>
          ) : (
            <form className="lock-card" onSubmit={(e) => void handleUnlock(e)}>
              <div className="empty-icon">
                <Lock size={28} />
              </div>
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>{t.unlockTitle}</h2>
              <input
                className="input"
                type="password"
                autoFocus
                placeholder={t.unlockPlaceholder}
                value={unlockInput}
                onChange={(e) => {
                  setUnlockInput(e.target.value)
                  setUnlockError(false)
                }}
              />
              {unlockError && (
                <div style={{ color: 'var(--error)', fontSize: 12, width: '100%' }}>
                  {t.unlockWrongPassword}
                </div>
              )}
              <button type="submit" className="btn btn-primary" style={{ width: '100%' }}>
                {t.unlockButton}
              </button>
              {snapshot.settings.appLockMode === 'WINDOWS' && fallbackPasswordMode ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setFallbackPasswordMode(false)}
                >
                  {t.unlockWindowsButton}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setResetPasswordMode(true)
                    setResetNewPwd('')
                    setResetConfirmPwd('')
                    setResetFeedback(null)
                  }}
                >
                  {t.unlockForgotPassword}
                </button>
              )}
            </form>
          )}
        </div>
      )}

      {/* Global Ctrl+K Command Palette */}
      {commandPaletteOpen && !isLocked && (
        <div
          className="modal-backdrop"
          style={{ alignItems: 'flex-start', paddingTop: '11vh' }}
          onClick={() => setCommandPaletteOpen(false)}
        >
          <div
            className="modal"
            style={{ maxWidth: 540 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--outline-subtle)', display: 'flex', alignItems: 'center', gap: 10 }}>
              <Search size={16} color="var(--primary)" />
              <input
                autoFocus
                className="input"
                style={{ border: 'none', background: 'transparent', padding: 0, fontSize: 14 }}
                placeholder={t.quickConnectHint}
                value={paletteQuery}
                onChange={(e) => {
                  setPaletteQuery(e.target.value)
                  setPaletteIndex(0)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setCommandPaletteOpen(false)
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setPaletteIndex((i) => Math.min(paletteItems.length - 1, i + 1))
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setPaletteIndex((i) => Math.max(0, i - 1))
                  } else if (e.key === 'Enter' && paletteItems[paletteIndex]) {
                    e.preventDefault()
                    const chosen = paletteItems[paletteIndex]
                    setCommandPaletteOpen(false)
                    chosen.run()
                  }
                }}
              />
            </div>
            <div style={{ maxHeight: 360, overflowY: 'auto', padding: 6 }}>
              {paletteItems.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)' }}>
                  {t.quickConnectEmpty}
                </div>
              ) : (
                paletteItems.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setPaletteIndex(idx)}
                    onClick={() => {
                      setCommandPaletteOpen(false)
                      item.run()
                    }}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                      background:
                        idx === paletteIndex ? 'var(--primary-container)' : 'transparent',
                      color:
                        idx === paletteIndex ? 'var(--on-primary-container)' : 'var(--text)'
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{item.title}</div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          opacity: 0.78,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis'
                        }}
                      >
                        {item.subtitle}
                      </div>
                    </div>
                    <span className={`badge ${item.badgeClass}`}>{item.badge}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* In-app Confirm / Prompt Modal (avoids Electron Windows native dialog focus bug) */}
      {appDialog && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1300 }}
          onClick={() => resolveAppDialog(appDialog.kind === 'confirm' ? false : null)}
        >
          <form
            className="modal"
            style={{ maxWidth: 420 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault()
              if (appDialog.kind === 'confirm') {
                resolveAppDialog(true)
              } else {
                resolveAppDialog(dialogInput)
              }
            }}
          >
            <div className="modal-header">
              <span className="modal-title">{appDialog.title || t.confirm}</span>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.55 }}>
                {appDialog.message}
              </p>
              {appDialog.kind === 'prompt' && (
                <input
                  className="input"
                  type={appDialog.password ? 'password' : 'text'}
                  autoFocus
                  placeholder={appDialog.placeholder}
                  value={dialogInput}
                  onChange={(e) => setDialogInput(e.target.value)}
                />
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => resolveAppDialog(appDialog.kind === 'confirm' ? false : null)}
              >
                {t.cancel}
              </button>
              <button
                type="submit"
                autoFocus={appDialog.kind === 'confirm'}
                className={`btn ${appDialog.kind === 'confirm' && appDialog.danger ? 'btn-danger' : 'btn-primary'}`}
              >
                {t.confirm}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Toast Stack */}
      <div className="toast-stack">
        {toasts.map((item) => (
          <div key={item.id} className={`toast ${item.kind}`}>
            {item.message}
          </div>
        ))}
      </div>
    </>
  )
}
