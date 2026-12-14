import React, { useState } from 'react'
import {
  Download,
  ExternalLink,
  Fingerprint,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Upload
} from 'lucide-react'
import { TERMINAL_COLOR_SCHEMES, TERMINAL_FONT_FAMILIES } from '@shared/themes'
import {
  normalizeAppLockMode,
  normalizeLockTimeout,
  normalizeRdpAutoSyncMaxMB,
  normalizeTerminalLocalEchoMode,
  RDP_AUTO_SYNC_PRESETS_MB,
  type AppLockMode,
  type LanguageMode,
  type LockTimeout,
  type SessionManagerType,
  type TerminalColorSchemeId,
  type TerminalFontId,
  type TerminalLocalEchoMode,
  type ThemeMode
} from '@shared/types'
import { useApp } from '../context/AppContext'

export const SettingsPage: React.FC = () => {
  const {
    snapshot,
    setSnapshot,
    t,
    pushToast,
    updateSettings,
    lockApp,
    appVersion,
    updateInfo,
    checkingUpdate,
    updateDownload,
    runUpdateCheck,
    startUpdateDownload
  } = useApp()
  const [tab, setTab] = useState<'general' | 'terminal' | 'security'>('general')

  // Snippet editor
  const [snName, setSnName] = useState('')
  const [snCmd, setSnCmd] = useState('')
  const [snAutoReturn, setSnAutoReturn] = useState(true)

  // Backup password modal
  const [backupMode, setBackupMode] = useState<'export' | 'import' | null>(null)
  const [backupPwd, setBackupPwd] = useState('')
  const [backupBusy, setBackupBusy] = useState(false)

  // App lock state
  const [lockModalOpen, setLockModalOpen] = useState(false)
  const [newLockPwd, setNewLockPwd] = useState('')
  const [disableLockModalOpen, setDisableLockModalOpen] = useState(false)
  const [disableLockPwd, setDisableLockPwd] = useState('')
  const [disableLockError, setDisableLockError] = useState(false)
  const [verifyingWindows, setVerifyingWindows] = useState(false)

  const s = snapshot.settings
  const lockMode: AppLockMode = normalizeAppLockMode(s.appLockMode)
  const lockTimeout: LockTimeout = normalizeLockTimeout(s.appLockTimeout)

  const handleAddSnippet = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!snName.trim() || !snCmd.trim()) return
    const snap = await window.havenApi.saveSnippet({
      id: crypto.randomUUID(),
      name: snName.trim(),
      command: snCmd,
      autoReturn: snAutoReturn,
      sortOrder: snapshot.snippets.length
    })
    setSnapshot(snap)
    setSnName('')
    setSnCmd('')
  }

  const handleBackupSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!backupMode || !backupPwd) return
    setBackupBusy(true)
    try {
      if (backupMode === 'export') {
        const res = await window.havenApi.exportBackup(backupPwd)
        if (res.saved) pushToast(t.backupExportSuccess)
      } else {
        const res = await window.havenApi.importBackup(backupPwd)
        if (!res.cancelled && res.result) {
          pushToast(`${t.backupImportSuccess}${res.result.count}`)
          if (res.result.errors.length > 0) {
            pushToast(res.result.errors.join('; '), 'warning')
          }
        }
      }
      setBackupMode(null)
      setBackupPwd('')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBackupBusy(false)
    }
  }

  const handleSetLock = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!newLockPwd.trim()) return
    const snap = await window.havenApi.setAppLockPassword(newLockPwd)
    setSnapshot(snap)
    setNewLockPwd('')
    setLockModalOpen(false)
    pushToast(t.appLockEnableSuccess)
  }

  const triggerWindowsEnable = async (): Promise<void> => {
    if (verifyingWindows) return
    setVerifyingWindows(true)
    try {
      const { result, snapshot: nextSnap } = await window.havenApi.enableWindowsAppLock()
      setSnapshot(nextSnap)
      if (result.status === 'verified') {
        pushToast(t.appLockEnableSuccess)
      } else if (result.status === 'canceled') {
        pushToast(t.appLockVerifyCanceled, 'warning')
      } else if (result.status === 'unavailable') {
        pushToast(t.appLockVerifyUnavailable, 'error')
      } else {
        pushToast(t.appLockVerifyFailed, 'error')
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setVerifyingWindows(false)
    }
  }

  const triggerWindowsDisable = async (useWindowsOverride = false): Promise<void> => {
    if (verifyingWindows) return
    setVerifyingWindows(true)
    try {
      const { result, snapshot: nextSnap } = await window.havenApi.disableAppLock(
        undefined,
        useWindowsOverride
      )
      setSnapshot(nextSnap)
      if (result.status === 'verified') {
        setDisableLockModalOpen(false)
        setDisableLockPwd('')
        setDisableLockError(false)
        pushToast(t.appLockDisableSuccess)
      } else if (result.status === 'canceled') {
        pushToast(t.appLockVerifyCanceled, 'warning')
      } else if (result.status === 'unavailable') {
        pushToast(t.appLockVerifyUnavailable, 'error')
      } else {
        pushToast(t.appLockVerifyFailed, 'error')
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setVerifyingWindows(false)
    }
  }

  const handleDisableLockByPassword = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!disableLockPwd) return
    const { result, snapshot: nextSnap } = await window.havenApi.disableAppLock(disableLockPwd)
    setSnapshot(nextSnap)
    if (result.status === 'verified') {
      setDisableLockPwd('')
      setDisableLockError(false)
      setDisableLockModalOpen(false)
      pushToast(t.appLockDisableSuccess)
    } else {
      setDisableLockError(true)
    }
  }

  const handleToggleAutoLock = async (enabled: boolean): Promise<void> => {
    if (!enabled) {
      if (lockMode === 'WINDOWS') {
        await triggerWindowsDisable()
      } else {
        setDisableLockPwd('')
        setDisableLockError(false)
        setDisableLockModalOpen(true)
      }
      return
    }
    if (lockMode === 'WINDOWS') {
      await triggerWindowsEnable()
      return
    }
    if (s.appLockHasPassword) {
      await updateSettings({ appLockEnabled: true, appLockMode: 'PASSWORD' })
      pushToast(t.appLockEnableSuccess)
    } else {
      setNewLockPwd('')
      setLockModalOpen(true)
    }
  }

  const handleSelectLockMode = async (mode: AppLockMode): Promise<void> => {
    if (mode === lockMode) return
    if (mode === 'WINDOWS') {
      if (s.appLockEnabled) {
        await triggerWindowsEnable()
      } else {
        await updateSettings({ appLockMode: 'WINDOWS' })
      }
      return
    }
    // mode === 'PASSWORD'
    if (s.appLockHasPassword) {
      await updateSettings({ appLockMode: 'PASSWORD' })
    } else if (s.appLockEnabled) {
      setNewLockPwd('')
      setLockModalOpen(true)
    } else {
      await updateSettings({ appLockMode: 'PASSWORD' })
    }
  }

  return (
    <div className="page-container">
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <h1 className="page-title">{t.settingsTitle}</h1>
          <div className="chip-bar">
            <button
              className={`chip ${tab === 'general' ? 'active' : ''}`}
              onClick={() => setTab('general')}
            >
              {t.tabGeneral}
            </button>
            <button
              className={`chip ${tab === 'terminal' ? 'active' : ''}`}
              onClick={() => setTab('terminal')}
            >
              {t.tabTerminal}
            </button>
            <button
              className={`chip ${tab === 'security' ? 'active' : ''}`}
              onClick={() => setTab('security')}
            >
              {t.tabSecurity}
            </button>
          </div>
        </div>
      </div>

      <div className="page-scroll">
        <div style={{ maxWidth: 820, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tab === 'general' && (
            <>
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="form-row">
                  <div className="form-group">
                    <label className="form-label">{t.theme}</label>
                    <select
                      className="select"
                      value={s.theme}
                      onChange={(e) => void updateSettings({ theme: e.target.value as ThemeMode })}
                    >
                      <option value="SYSTEM">{t.themeSystem}</option>
                      <option value="DARK">{t.themeDark}</option>
                      <option value="LIGHT">{t.themeLight}</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label">{t.language}</label>
                    <select
                      className="select"
                      value={s.languageMode}
                      onChange={(e) =>
                        void updateSettings({ languageMode: e.target.value as LanguageMode })
                      }
                    >
                      <option value="SYSTEM">{t.langSystem}</option>
                      <option value="CHINESE_SIMPLIFIED">简体中文</option>
                      <option value="ENGLISH">English</option>
                    </select>
                  </div>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={s.minimizeToTray}
                    onChange={(e) => void updateSettings({ minimizeToTray: e.target.checked })}
                  />
                  <span>{t.minimizeToTray}</span>
                </label>

                <div
                  style={{
                    borderTop: '1px solid var(--outline-subtle)',
                    paddingTop: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <label className="form-label" style={{ margin: 0 }}>
                      {t.rdpAutoSyncMaxLabel}
                    </label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {RDP_AUTO_SYNC_PRESETS_MB.map((preset) => {
                        const active = normalizeRdpAutoSyncMaxMB(s.rdpAutoSyncMaxMB) === preset
                        return (
                          <button
                            key={preset}
                            type="button"
                            className={`chip ${active ? 'active' : ''}`}
                            style={{ padding: '2px 8px', fontSize: 11.5 }}
                            onClick={() => void updateSettings({ rdpAutoSyncMaxMB: preset })}
                          >
                            {preset === 0 ? t.rdpAutoSyncOff : `${preset} MB`}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    {t.rdpAutoSyncMaxHint}
                  </div>
                </div>
              </div>

              {/* Software Updates Card */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span>{t.updatesTitle}</span>
                      <span className="badge badge-muted mono">v{appVersion}</span>
                      {updateInfo?.hasUpdate && (
                        <span className="badge badge-ssh">
                          {t.newVersionAvailable}: v{updateInfo.latestVersion}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 3 }}>
                      {updateInfo
                        ? updateInfo.hasUpdate
                          ? `${t.currentVersion}: v${appVersion} → v${updateInfo.latestVersion}`
                          : t.upToDate
                        : `${t.currentVersion}: v${appVersion}`}
                    </div>
                  </div>
                  <button
                    className="btn btn-secondary btn-sm"
                    disabled={checkingUpdate || updateDownload?.status === 'downloading'}
                    onClick={() => void runUpdateCheck(false)}
                  >
                    <RefreshCw size={13} />
                    <span>{checkingUpdate ? t.checkingUpdates : t.checkUpdates}</span>
                  </button>
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={s.autoCheckUpdates}
                    onChange={(e) => void updateSettings({ autoCheckUpdates: e.target.checked })}
                  />
                  <span>{t.autoCheckUpdates}</span>
                </label>

                {updateInfo?.hasUpdate && (
                  <div
                    style={{
                      background: 'var(--bg)',
                      border: '1px solid var(--outline-subtle)',
                      borderRadius: 10,
                      padding: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10
                    }}
                  >
                    {updateInfo.releaseNotes && (
                      <pre
                        className="selectable"
                        style={{
                          fontFamily: 'inherit',
                          fontSize: 12.5,
                          color: 'var(--text-muted)',
                          whiteSpace: 'pre-wrap',
                          maxHeight: 160,
                          overflowY: 'auto'
                        }}
                      >
                        {updateInfo.releaseNotes}
                      </pre>
                    )}

                    {updateDownload?.status === 'downloading' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {t.downloadingUpdate} {updateDownload.percent}%
                        </div>
                        <div
                          style={{
                            height: 6,
                            borderRadius: 3,
                            background: 'var(--surface-variant)',
                            overflow: 'hidden'
                          }}
                        >
                          <div
                            style={{
                              width: `${updateDownload.percent}%`,
                              height: '100%',
                              background: 'var(--primary)',
                              transition: 'width 0.15s'
                            }}
                          />
                        </div>
                      </div>
                    )}

                    <div style={{ display: 'flex', gap: 8 }}>
                      {updateInfo.assetDownloadUrl && (
                        <button
                          className="btn btn-primary btn-sm"
                          disabled={updateDownload?.status === 'downloading'}
                          onClick={() => void startUpdateDownload()}
                        >
                          <Download size={14} />
                          <span>{t.downloadAndInstall}</span>
                        </button>
                      )}
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => void window.havenApi.openExternalUrl(updateInfo.releaseUrl)}
                      >
                        <ExternalLink size={14} />
                        <span>{t.openReleasePage}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="card" style={{ display: 'flex', alignItems: 'center', gap: 12, color: 'var(--text-muted)' }}>
                <Shield size={18} color="var(--primary)" />
                <span>{t.privacyNote}</span>
              </div>
            </>
          )}

          {tab === 'terminal' && (
            <>
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="form-row-3">
                  <div className="form-group">
                    <label className="form-label">{t.terminalFont}</label>
                    <select
                      className="select"
                      value={s.terminalFont}
                      onChange={(e) =>
                        void updateSettings({ terminalFont: e.target.value as TerminalFontId })
                      }
                    >
                      {Object.entries(TERMINAL_FONT_FAMILIES).map(([id, meta]) => (
                        <option key={id} value={id}>
                          {meta.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label">
                      {t.terminalFontSize} ({s.terminalFontSize}px)
                    </label>
                    <input
                      type="range"
                      min={10}
                      max={28}
                      value={s.terminalFontSize}
                      onChange={(e) =>
                        void updateSettings({ terminalFontSize: Number(e.target.value) })
                      }
                      style={{ accentColor: 'var(--primary)', marginTop: 8 }}
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">{t.defaultSessionManager}</label>
                    <select
                      className="select"
                      value={s.sessionManager}
                      onChange={(e) =>
                        void updateSettings({
                          sessionManager: e.target.value as SessionManagerType
                        })
                      }
                    >
                      <option value="NONE">{t.none}</option>
                      <option value="TMUX">tmux</option>
                      <option value="ZELLIJ">zellij</option>
                      <option value="SCREEN">screen</option>
                      <option value="BYOBU">byobu</option>
                    </select>
                  </div>
                </div>

                {/* 6 Terminal Color Schemes */}
                <div className="form-group">
                  <label className="form-label">{t.terminalScheme}</label>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
                    {Object.values(TERMINAL_COLOR_SCHEMES).map((scheme) => {
                      const active = s.terminalColorScheme === scheme.id
                      return (
                        <button
                          key={scheme.id}
                          type="button"
                          onClick={() =>
                            void updateSettings({
                              terminalColorScheme: scheme.id as TerminalColorSchemeId
                            })
                          }
                          style={{
                            background: scheme.background,
                            color: scheme.foreground,
                            border: active
                              ? '2px solid var(--primary)'
                              : '1px solid var(--outline)',
                            borderRadius: 10,
                            padding: '10px 12px',
                            textAlign: 'left',
                            cursor: 'pointer'
                          }}
                        >
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{scheme.label}</div>
                          <div className="mono" style={{ fontSize: 11, opacity: 0.85, marginTop: 4 }}>
                            user@haven:~$ ls -la
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div
                  style={{
                    borderTop: '1px solid var(--outline-subtle)',
                    paddingTop: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <label className="form-label" style={{ margin: 0 }}>
                      {t.terminalLocalEcho}
                    </label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {(
                        [
                          { id: 'AUTO', label: t.localEchoAuto },
                          { id: 'ALWAYS', label: t.localEchoAlways },
                          { id: 'OFF', label: t.localEchoOff }
                        ] as { id: TerminalLocalEchoMode; label: string }[]
                      ).map((opt) => {
                        const active = normalizeTerminalLocalEchoMode(s.terminalLocalEcho) === opt.id
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            className={`chip ${active ? 'active' : ''}`}
                            style={{ padding: '2px 8px', fontSize: 11.5 }}
                            onClick={() => void updateSettings({ terminalLocalEcho: opt.id })}
                          >
                            {opt.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    {t.terminalLocalEchoHint}
                  </div>
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={s.autoReconnect}
                    onChange={(e) => void updateSettings({ autoReconnect: e.target.checked })}
                  />
                  <span>{t.autoReconnect}</span>
                </label>
              </div>

              {/* Snippets Manager */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <strong>{t.manageSnippets}</strong>
                <form onSubmit={(e) => void handleAddSnippet(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="form-row">
                    <input
                      className="input"
                      placeholder={t.snippetName}
                      value={snName}
                      onChange={(e) => setSnName(e.target.value)}
                    />
                    <input
                      className="input mono"
                      placeholder={t.snippetCommand}
                      value={snCmd}
                      onChange={(e) => setSnCmd(e.target.value)}
                    />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={snAutoReturn}
                        onChange={(e) => setSnAutoReturn(e.target.checked)}
                      />
                      <span>{t.snippetAutoReturn}</span>
                    </label>
                    <button type="submit" className="btn btn-primary btn-sm">
                      <Plus size={14} />
                      {t.addSnippet}
                    </button>
                  </div>
                </form>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {snapshot.snippets.map((sn) => (
                    <div
                      key={sn.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--bg)'
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{sn.name}</div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {sn.command}
                        </div>
                      </div>
                      <button
                        className="btn btn-ghost btn-icon"
                        onClick={async () => {
                          const snap = await window.havenApi.deleteSnippet(sn.id)
                          setSnapshot(snap)
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {tab === 'security' && (
            <>
              {/* App Lock */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Lock size={16} color="var(--primary)" />
                      <span>{t.appLockTitle}</span>
                      <span className={`badge ${s.appLockEnabled ? 'badge-ssh' : 'badge-muted'}`}>
                        {s.appLockEnabled ? t.enabled : t.disabled}
                      </span>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 3, lineHeight: 1.5 }}>
                      {t.appLockDesc}
                    </div>
                  </div>
                  {s.appLockEnabled && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ flexShrink: 0 }}
                      onClick={lockApp}
                    >
                      <Lock size={13} />
                      <span>{t.appLockNow}</span>
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={s.appLockEnabled}
                      disabled={verifyingWindows}
                      onChange={(e) => void handleToggleAutoLock(e.target.checked)}
                    />
                    <span style={{ fontWeight: 500 }}>
                      {verifyingWindows ? t.appLockVerifying : t.appLockEnableToggle}
                    </span>
                  </label>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', paddingLeft: 24, lineHeight: 1.45 }}>
                    {t.appLockEnableHint}
                  </div>
                </div>

                {/* Unlock Method Selector */}
                <div
                  style={{
                    borderTop: '1px solid var(--outline-subtle)',
                    paddingTop: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <label className="form-label" style={{ margin: 0 }}>
                      {t.appLockMethodLabel}
                    </label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`chip ${lockMode === 'WINDOWS' ? 'active' : ''}`}
                        disabled={verifyingWindows}
                        onClick={() => void handleSelectLockMode('WINDOWS')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        <Fingerprint size={13} />
                        <span>{t.appLockMethodWindows}</span>
                      </button>
                      <button
                        type="button"
                        className={`chip ${lockMode === 'PASSWORD' ? 'active' : ''}`}
                        disabled={verifyingWindows}
                        onClick={() => void handleSelectLockMode('PASSWORD')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        <KeyRound size={13} />
                        <span>{t.appLockMethodPassword}</span>
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    {lockMode === 'WINDOWS'
                      ? t.appLockMethodWindowsHint
                      : t.appLockMethodPasswordHint}
                  </div>
                  {lockMode === 'PASSWORD' && (
                    <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setNewLockPwd('')
                          setLockModalOpen(true)
                        }}
                      >
                        {s.appLockHasPassword ? t.appLockChangePassword : t.appLockSetPassword}
                      </button>
                    </div>
                  )}
                </div>

                {s.appLockEnabled && (
                  <div
                    style={{
                      borderTop: '1px solid var(--outline-subtle)',
                      paddingTop: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12
                    }}
                  >
                    <div className="form-group" style={{ maxWidth: 300 }}>
                      <label className="form-label">{t.appLockTimeout}</label>
                      <select
                        className="select"
                        value={lockTimeout}
                        onChange={(e) =>
                          void updateSettings({ appLockTimeout: e.target.value as LockTimeout })
                        }
                      >
                        <option value="ONE_MINUTE">{t.timeout1m}</option>
                        <option value="THREE_MINUTES">{t.timeout3m}</option>
                        <option value="FIVE_MINUTES">{t.timeout5m}</option>
                        <option value="TEN_MINUTES">{t.timeout10m}</option>
                        <option value="FIFTEEN_MINUTES">{t.timeout15m}</option>
                        <option value="THIRTY_MINUTES">{t.timeout30m}</option>
                        <option value="ONE_HOUR">{t.timeout1h}</option>
                        <option value="NEVER">{t.timeoutNever}</option>
                      </select>
                    </div>

                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={s.appLockOnSystemLock}
                        onChange={(e) =>
                          void updateSettings({ appLockOnSystemLock: e.target.checked })
                        }
                      />
                      <span>{t.appLockOnSystemLock}</span>
                    </label>
                  </div>
                )}
              </div>

              {/* Encrypted Backup (Android Compatible) */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontWeight: 600 }}>{t.backupTitle}</div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{t.backupDesc}</div>
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button
                    className="btn btn-primary"
                    onClick={() => {
                      setBackupPwd('')
                      setBackupMode('export')
                    }}
                  >
                    <Download size={15} />
                    {t.exportBackup}
                  </button>
                  <button
                    className="btn btn-secondary"
                    onClick={() => {
                      setBackupPwd('')
                      setBackupMode('import')
                    }}
                  >
                    <Upload size={15} />
                    {t.importBackup}
                  </button>
                </div>
              </div>

              {/* Known Hosts */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <strong>
                  {t.knownHostsTitle} ({snapshot.knownHosts.length})
                </strong>
                {snapshot.knownHosts.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>{t.noKnownHosts}</div>
                ) : (
                  snapshot.knownHosts.map((h) => (
                    <div
                      key={`${h.hostname}:${h.port}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--bg)'
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {h.hostname}:{h.port}{' '}
                          <span className="badge badge-muted">{h.keyType}</span>
                        </div>
                        <div
                          className="mono"
                          style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                        >
                          {h.fingerprint}
                        </div>
                      </div>
                      <button
                        className="btn btn-ghost btn-icon"
                        onClick={async () => {
                          const snap = await window.havenApi.deleteKnownHost(h.hostname, h.port)
                          setSnapshot(snap)
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>

              {/* Connection Audit Logs */}
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>
                    {t.connectionLogsTitle} ({snapshot.connectionLogs.length})
                  </strong>
                  {snapshot.connectionLogs.length > 0 && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={async () => {
                        const snap = await window.havenApi.clearConnectionLogs()
                        setSnapshot(snap)
                      }}
                    >
                      {t.clearLogs}
                    </button>
                  )}
                </div>
                {snapshot.connectionLogs.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>
                    {t.noConnectionLogs}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                    {snapshot.connectionLogs.slice(0, 30).map((log) => (
                      <div
                        key={log.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '7px 10px',
                          borderRadius: 8,
                          background: 'var(--bg)',
                          fontSize: 12
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              className={`status-dot ${log.status === 'connected' ? 'connected' : 'error'}`}
                            />
                            <strong>{log.label}</strong>
                            <span className="badge badge-muted">{log.protocol}</span>
                            <span className="mono" style={{ color: 'var(--text-muted)' }}>
                              {log.host}
                            </span>
                          </div>
                          {log.message && (
                            <div style={{ color: 'var(--error)', fontSize: 11, marginTop: 2 }}>
                              {log.message}
                            </div>
                          )}
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-faint)', flexShrink: 0 }}>
                          {new Date(log.timestamp).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Backup Password Modal */}
      {backupMode && (
        <div className="modal-backdrop">
          <form className="modal" style={{ maxWidth: 420 }} onSubmit={(e) => void handleBackupSubmit(e)}>
            <div className="modal-header">
              <span className="modal-title">
                {backupMode === 'export' ? t.exportBackup : t.importBackup}
              </span>
            </div>
            <div className="modal-body">
              <label className="form-label">{t.backupPasswordPrompt}</label>
              <input
                className="input"
                type="password"
                required
                autoFocus
                value={backupPwd}
                onChange={(e) => setBackupPwd(e.target.value)}
              />
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setBackupMode(null)}
              >
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary" disabled={backupBusy}>
                {backupBusy ? t.loading : t.confirm}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Disable Lock Password Verification Modal */}
      {disableLockModalOpen && (
        <div className="modal-backdrop">
          <form
            className="modal"
            style={{ maxWidth: 400 }}
            onSubmit={(e) => void handleDisableLockByPassword(e)}
          >
            <div className="modal-header">
              <span className="modal-title">{t.appLockDisablePasswordTitle}</span>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                {t.appLockDisablePasswordDesc}
              </p>
              <input
                className="input"
                type="password"
                required
                autoFocus
                placeholder={t.unlockPlaceholder}
                value={disableLockPwd}
                onChange={(e) => {
                  setDisableLockPwd(e.target.value)
                  setDisableLockError(false)
                }}
              />
              {disableLockError && (
                <div style={{ color: 'var(--error)', fontSize: 12 }}>
                  {t.unlockWrongPassword}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ paddingLeft: 0 }}
                  disabled={verifyingWindows}
                  onClick={() => void triggerWindowsDisable(true)}
                >
                  <Fingerprint size={13} />
                  <span>{verifyingWindows ? t.appLockVerifying : t.appLockDisableUseWindows}</span>
                </button>
              </div>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setDisableLockModalOpen(false)
                  setDisableLockPwd('')
                  setDisableLockError(false)
                }}
              >
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary">
                {t.confirm}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Set Lock Password Modal */}
      {lockModalOpen && (
        <div className="modal-backdrop">
          <form className="modal" style={{ maxWidth: 400 }} onSubmit={(e) => void handleSetLock(e)}>
            <div className="modal-header">
              <span className="modal-title">{t.appLockSetPassword}</span>
            </div>
            <div className="modal-body">
              <input
                className="input"
                type="password"
                required
                autoFocus
                placeholder={t.password}
                value={newLockPwd}
                onChange={(e) => setNewLockPwd(e.target.value)}
              />
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setLockModalOpen(false)}
              >
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary">
                {t.save}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
