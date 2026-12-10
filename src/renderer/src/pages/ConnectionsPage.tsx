import React, { useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Cable,
  FileDown,
  Folder,
  GitBranch,
  KeyRound,
  LayoutGrid,
  Monitor,
  Pencil,
  Plus,
  Radar,
  Search,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import { PROFILE_COLOR_TAGS } from '@shared/themes'
import type {
  AuthType,
  ConnectionProfile,
  ConnectionType,
  DiscoveredHost,
  PortForwardRule,
  SessionManagerType
} from '@shared/types'
import { useApp } from '../context/AppContext'

function createBlankProfile(count: number, overrides?: Partial<ConnectionProfile>): ConnectionProfile {
  return {
    id: crypto.randomUUID(),
    label: '',
    host: '',
    port: 22,
    username: 'root',
    sshPassword: '',
    authType: 'PASSWORD',
    keyId: null,
    colorTag: 0,
    lastConnected: null,
    sortOrder: count,
    connectionType: 'SSH',
    jumpProfileId: null,
    sshOptions: null,
    vncPort: 5900,
    vncPassword: '',
    vncSshForward: true,
    sessionManager: null,
    useMosh: false,
    useEternalTerminal: false,
    etPort: 2022,
    rdpPort: 3389,
    rdpUsername: '',
    rdpDomain: '',
    rdpPassword: '',
    rdpSshForward: false,
    rdpSshProfileId: null,
    smbPort: 445,
    smbShare: '',
    smbDomain: 'WORKGROUP',
    smbPassword: '',
    smbSshForward: false,
    smbSshProfileId: null,
    smbRequireEncryption: false,
    ...overrides
  }
}

export const ConnectionsPage: React.FC = () => {
  const {
    snapshot,
    setSnapshot,
    t,
    pushToast,
    openTerminalForProfile,
    openSftpForProfile,
    openVncForProfile,
    launchRdpForProfile,
    connectProfileDefault,
    confirmDialog
  } = useApp()

  const [filterType, setFilterType] = useState<'ALL' | ConnectionType>('ALL')
  const [viewMode, setViewMode] = useState<'cards' | 'tree'>('cards')
  const [searchText, setSearchText] = useState('')
  const [editingProfile, setEditingProfile] = useState<ConnectionProfile | null>(null)
  const [forwardProfile, setForwardProfile] = useState<ConnectionProfile | null>(null)
  const [deployProfile, setDeployProfile] = useState<ConnectionProfile | null>(null)
  const [discoveryOpen, setDiscoveryOpen] = useState(false)

  const sshProfiles = useMemo(
    () => snapshot.profiles.filter((p) => p.connectionType === 'SSH'),
    [snapshot.profiles]
  )

  const profileMap = useMemo(() => {
    const map = new Map<string, ConnectionProfile>()
    for (const p of snapshot.profiles) map.set(p.id, p)
    return map
  }, [snapshot.profiles])

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return snapshot.profiles.filter((p) => {
      if (filterType !== 'ALL' && p.connectionType !== filterType) return false
      if (!q) return true
      return (
        p.label.toLowerCase().includes(q) ||
        p.host.toLowerCase().includes(q) ||
        p.username.toLowerCase().includes(q) ||
        (p.smbShare ?? '').toLowerCase().includes(q)
      )
    })
  }, [snapshot.profiles, filterType, searchText])

  // 构造跳板树（按 jumpProfileId 归组）
  const treeItems = useMemo(() => {
    const childrenMap = new Map<string, ConnectionProfile[]>()
    const roots: ConnectionProfile[] = []
    const visibleIds = new Set(filtered.map((p) => p.id))

    for (const p of filtered) {
      if (p.jumpProfileId && visibleIds.has(p.jumpProfileId)) {
        const list = childrenMap.get(p.jumpProfileId) ?? []
        list.push(p)
        childrenMap.set(p.jumpProfileId, list)
      } else {
        roots.push(p)
      }
    }

    const flattened: Array<{ profile: ConnectionProfile; depth: number }> = []
    const visited = new Set<string>()
    const visit = (node: ConnectionProfile, depth: number): void => {
      if (visited.has(node.id)) return
      visited.add(node.id)
      flattened.push({ profile: node, depth })
      const kids = childrenMap.get(node.id) ?? []
      for (const k of kids) visit(k, depth + 1)
    }
    for (const r of roots) visit(r, 0)
    return flattened
  }, [filtered])

  const handleSaveProfile = async (profile: ConnectionProfile): Promise<void> => {
    const cleaned: ConnectionProfile = {
      ...profile,
      label: profile.label.trim() || profile.host.trim() || 'Untitled',
      host: profile.host.trim(),
      username: profile.username.trim()
    }
    const snap = await window.havenApi.saveProfile(cleaned)
    setSnapshot(snap)
    setEditingProfile(null)
  }

  const handleDeleteProfile = async (profile: ConnectionProfile): Promise<void> => {
    if (!(await confirmDialog(t.deleteConnectionConfirm, { title: t.delete, danger: true }))) return
    const snap = await window.havenApi.deleteProfile(profile.id)
    setSnapshot(snap)
  }

  const handleReorder = async (id: string, dir: 'up' | 'down'): Promise<void> => {
    const snap = await window.havenApi.reorderProfile(id, dir)
    setSnapshot(snap)
  }

  const renderProfileCard = (p: ConnectionProfile, depth = 0): React.ReactNode => {
    const color = PROFILE_COLOR_TAGS[p.colorTag % PROFILE_COLOR_TAGS.length]
    const jumpHost = p.jumpProfileId ? profileMap.get(p.jumpProfileId) : undefined
    const forwardCount = snapshot.portForwards.filter(
      (r) => r.profileId === p.id && r.enabled
    ).length
    const displayPort =
      p.connectionType === 'VNC'
        ? p.vncPort || 5900
        : p.connectionType === 'RDP'
          ? p.rdpPort || 3389
          : p.connectionType === 'SMB'
            ? p.smbPort || 445
            : p.useEternalTerminal
              ? p.etPort || 2022
              : p.port || 22

    return (
      <div
        key={p.id}
        className="card card-hover"
        style={{
          borderLeft: `3px solid ${color}`,
          marginLeft: depth > 0 ? depth * 28 : 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          cursor: 'pointer'
        }}
        onDoubleClick={() => void connectProfileDefault(p)}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 8
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span
                style={{
                  fontWeight: 600,
                  fontSize: 14.5,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
              >
                {p.label}
              </span>
              <span className={`badge badge-${p.connectionType.toLowerCase()}`}>
                {p.connectionType}
              </span>
              {p.connectionType === 'SSH' && p.useMosh && (
                <span className="badge badge-mosh">MOSH</span>
              )}
              {p.connectionType === 'SSH' && p.useEternalTerminal && (
                <span className="badge badge-et">ET</span>
              )}
            </div>
            <div
              className="mono"
              style={{
                fontSize: 12,
                color: 'var(--text-muted)',
                marginTop: 3,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {p.connectionType === 'SMB'
                ? `\\\\${p.host}:${displayPort}\\${p.smbShare || '?'}`
                : p.connectionType === 'RDP'
                  ? `${p.rdpUsername ? `${p.rdpDomain ? `${p.rdpDomain}\\` : ''}${p.rdpUsername}@` : ''}${p.host}:${displayPort}`
                  : `${p.username ? `${p.username}@` : ''}${p.host}:${displayPort}`}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 2 }} onClick={(e) => e.stopPropagation()}>
            <button
              className="btn btn-ghost btn-icon"
              title={t.moveUp}
              onClick={() => void handleReorder(p.id, 'up')}
            >
              <ArrowUp size={13} />
            </button>
            <button
              className="btn btn-ghost btn-icon"
              title={t.moveDown}
              onClick={() => void handleReorder(p.id, 'down')}
            >
              <ArrowDown size={13} />
            </button>
            <button
              className="btn btn-ghost btn-icon"
              title={t.edit}
              onClick={() => setEditingProfile({ ...p })}
            >
              <Pencil size={14} />
            </button>
            <button
              className="btn btn-ghost btn-icon"
              title={t.delete}
              onClick={() => void handleDeleteProfile(p)}
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>

        {/* Metadata tags */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minHeight: 20 }}>
          {jumpHost && (
            <span className="badge badge-muted">
              <GitBranch size={11} />
              {t.viaJump}: {jumpHost.label}
            </span>
          )}
          {((p.connectionType === 'VNC' && p.vncSshForward) ||
            (p.connectionType === 'RDP' && p.rdpSshForward) ||
            (p.connectionType === 'SMB' && p.smbSshForward)) && (
            <span className="badge badge-muted">SSH Tunnel</span>
          )}
          {forwardCount > 0 && (
            <span className="badge badge-muted">
              <ArrowRightLeft size={11} />
              {forwardCount}
            </span>
          )}
          {p.sessionManager && p.sessionManager !== 'NONE' && (
            <span className="badge badge-muted">{p.sessionManager.toLowerCase()}</span>
          )}
        </div>

        {/* Action bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            paddingTop: 6,
            borderTop: '1px solid var(--outline-subtle)'
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {p.connectionType === 'SSH' && (
            <>
              <button
                className="btn btn-tonal btn-sm"
                onClick={() => void openTerminalForProfile(p.id)}
              >
                <Terminal size={13} />
                {t.openTerminal}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => openSftpForProfile(p.id)}
              >
                <Folder size={13} />
                {t.openSftp}
              </button>
              <button
                className="btn btn-ghost btn-sm"
                title={t.portForwards}
                onClick={() => setForwardProfile(p)}
              >
                <ArrowRightLeft size={13} />
              </button>
              <button
                className="btn btn-ghost btn-sm"
                title={t.deployKey}
                onClick={() => setDeployProfile(p)}
              >
                <KeyRound size={13} />
              </button>
            </>
          )}
          {p.connectionType === 'SMB' && (
            <button
              className="btn btn-tonal btn-sm"
              onClick={() => openSftpForProfile(p.id)}
            >
              <Folder size={13} />
              {t.openSftp} (SMB)
            </button>
          )}
          {p.connectionType === 'VNC' && (
            <button
              className="btn btn-tonal btn-sm"
              onClick={() => void openVncForProfile(p.id)}
            >
              <Monitor size={13} />
              {t.openDesktop}
            </button>
          )}
          {p.connectionType === 'RDP' && (
            <button
              className="btn btn-tonal btn-sm"
              onClick={() => void launchRdpForProfile(p.id)}
            >
              <Monitor size={13} />
              {t.openDesktop} (mstsc)
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="page-container">
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h1 className="page-title">{t.connectionsTitle}</h1>
          <div className="chip-bar">
            {(['ALL', 'SSH', 'SMB', 'VNC', 'RDP'] as const).map((type) => (
              <button
                key={type}
                className={`chip ${filterType === type ? 'active' : ''}`}
                onClick={() => setFilterType(type)}
              >
                {type === 'ALL' ? t.all : type}
              </button>
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ position: 'relative', width: 210 }}>
            <Search
              size={14}
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-faint)'
              }}
            />
            <input
              className="input"
              style={{ paddingLeft: 30, paddingTop: 6, paddingBottom: 6 }}
              placeholder={t.searchConnections}
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
          <button
            className={`btn btn-secondary btn-icon`}
            title={viewMode === 'cards' ? t.viewTree : t.viewCards}
            onClick={() => setViewMode((v) => (v === 'cards' ? 'tree' : 'cards'))}
          >
            {viewMode === 'cards' ? <GitBranch size={15} /> : <LayoutGrid size={15} />}
          </button>
          <button
            className="btn btn-secondary"
            title="~/.ssh/config"
            onClick={async () => {
              try {
                const res = await window.havenApi.importSshConfig(true)
                if (!res.cancelled) {
                  if (res.importedCount > 0) {
                    pushToast(`${t.importSshConfigSuccess}${res.importedCount}`)
                  } else {
                    pushToast(t.importSshConfigEmpty, 'warning')
                  }
                }
              } catch (err) {
                pushToast(err instanceof Error ? err.message : String(err), 'error')
              }
            }}
          >
            <FileDown size={15} />
            <span>{t.importSshConfig}</span>
          </button>
          <button
            className="btn btn-secondary"
            onClick={() => setDiscoveryOpen(true)}
          >
            <Radar size={15} />
            <span>{t.discoverLan}</span>
          </button>
          <button
            className="btn btn-primary"
            onClick={() => setEditingProfile(createBlankProfile(snapshot.profiles.length))}
          >
            <Plus size={15} />
            <span>{t.newConnection}</span>
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <Cable size={28} />
          </div>
          <div className="empty-title">{t.noConnections}</div>
          <div className="empty-desc">{t.noConnectionsHint}</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setDiscoveryOpen(true)}>
              <Radar size={15} />
              <span>{t.discoverLan}</span>
            </button>
            <button
              className="btn btn-primary"
              onClick={() => setEditingProfile(createBlankProfile(snapshot.profiles.length))}
            >
              <Plus size={15} />
              <span>{t.newConnection}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="page-scroll">
          {viewMode === 'cards' ? (
            <div className="card-grid">{filtered.map((p) => renderProfileCard(p, 0))}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 880 }}>
              {treeItems.map(({ profile, depth }) => renderProfileCard(profile, depth))}
            </div>
          )}
        </div>
      )}

      {editingProfile && (
        <ConnectionEditModal
          initial={editingProfile}
          sshProfiles={sshProfiles.filter((s) => s.id !== editingProfile.id)}
          keys={snapshot.keys}
          onClose={() => setEditingProfile(null)}
          onSave={(prof) => void handleSaveProfile(prof)}
        />
      )}

      {forwardProfile && (
        <PortForwardsModal
          profile={forwardProfile}
          rules={snapshot.portForwards.filter((r) => r.profileId === forwardProfile.id)}
          onClose={() => setForwardProfile(null)}
        />
      )}

      {deployProfile && (
        <DeployKeyModal
          profile={deployProfile}
          onClose={() => setDeployProfile(null)}
          onSuccess={() => {
            pushToast(t.deploySuccess)
            setDeployProfile(null)
          }}
        />
      )}

      {discoveryOpen && (
        <LanDiscoveryModal
          onClose={() => setDiscoveryOpen(false)}
          onQuickAdd={(host) => {
            setDiscoveryOpen(false)
            const overrides: Partial<ConnectionProfile> = {
              label: host.hostname || `${host.protocol} ${host.address}`,
              host: host.address,
              connectionType: host.protocol
            }
            if (host.protocol === 'SSH') overrides.port = host.port
            if (host.protocol === 'SMB') overrides.smbPort = host.port
            if (host.protocol === 'VNC') {
              overrides.vncPort = host.port
              overrides.vncSshForward = false
            }
            if (host.protocol === 'RDP') overrides.rdpPort = host.port
            setEditingProfile(createBlankProfile(snapshot.profiles.length, overrides))
          }}
        />
      )}
    </div>
  )
}

const LanDiscoveryModal: React.FC<{
  onClose: () => void
  onQuickAdd: (host: DiscoveredHost) => void
}> = ({ onClose, onQuickAdd }) => {
  const { t, pushToast } = useApp()
  const [scanning, setScanning] = useState(false)
  const [hosts, setHosts] = useState<DiscoveredHost[]>([])
  const [scannedOnce, setScannedOnce] = useState(false)

  const startScan = async (): Promise<void> => {
    setScanning(true)
    try {
      const res = await window.havenApi.discoverLanHosts()
      setHosts(res)
      setScannedOnce(true)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setScanning(false)
    }
  }

  React.useEffect(() => {
    void startScan()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Radar size={18} color="var(--primary)" />
            <span className="modal-title">{t.discoverLan}</span>
          </div>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          {scanning ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)' }}>
              {t.scanningLan}
            </div>
          ) : hosts.length === 0 && scannedOnce ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
              {t.noDiscoveredHosts}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {hosts.map((h) => (
                <div
                  key={`${h.address}:${h.port}`}
                  className="card"
                  style={{
                    padding: '10px 12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between'
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className={`badge badge-${h.protocol.toLowerCase()}`}>
                        {h.protocol}
                      </span>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {h.address}:{h.port}
                      </span>
                    </div>
                    {h.hostname && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        {h.hostname}
                      </div>
                    )}
                  </div>
                  <button className="btn btn-tonal btn-sm" onClick={() => onQuickAdd(h)}>
                    <Plus size={13} />
                    {t.quickAdd}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn btn-secondary" disabled={scanning} onClick={() => void startScan()}>
            {t.refresh}
          </button>
          <button className="btn btn-primary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  )
}

const ConnectionEditModal: React.FC<{
  initial: ConnectionProfile
  sshProfiles: ConnectionProfile[]
  keys: { id: string; label: string; keyType: string }[]
  onClose: () => void
  onSave: (profile: ConnectionProfile) => void
}> = ({ initial, sshProfiles, keys, onClose, onSave }) => {
  const { t } = useApp()
  const [form, setForm] = useState<ConnectionProfile>(initial)

  const set = <K extends keyof ConnectionProfile>(key: K, value: ConnectionProfile[K]): void => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const isExisting = Boolean(initial.host)
  const transportValue = form.useMosh ? 'MOSH' : form.useEternalTerminal ? 'ET' : 'SSH'

  return (
    <div className="modal-backdrop">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault()
          onSave(form)
        }}
      >
        <div className="modal-header">
          <span className="modal-title">{isExisting ? t.editConnection : t.newConnection}</span>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">{t.label}</label>
              <input
                className="input"
                required
                placeholder="Production Web"
                value={form.label}
                onChange={(e) => set('label', e.target.value)}
              />
            </div>
            <div className="form-group">
              <label className="form-label">{t.protocol}</label>
              <select
                className="select"
                value={form.connectionType}
                onChange={(e) => set('connectionType', e.target.value as ConnectionType)}
              >
                <option value="SSH">SSH / Mosh / ET / SFTP</option>
                <option value="SMB">SMB (Shared Folder)</option>
                <option value="VNC">VNC (Remote Desktop)</option>
                <option value="RDP">RDP (Windows / xrdp)</option>
              </select>
            </div>
          </div>

          <div className="form-row-3">
            <div className="form-group">
              <label className="form-label">{t.host}</label>
              <input
                className="input"
                required
                placeholder="192.168.1.100"
                value={form.host}
                onChange={(e) => set('host', e.target.value)}
              />
            </div>
            <div className="form-group">
              <label className="form-label">
                {form.connectionType === 'VNC'
                  ? t.vncPort
                  : form.connectionType === 'RDP'
                    ? t.rdpPort
                    : form.connectionType === 'SMB'
                      ? t.smbPort
                      : t.port}
              </label>
              <input
                className="input"
                type="number"
                value={
                  form.connectionType === 'VNC'
                    ? form.vncPort ?? 5900
                    : form.connectionType === 'RDP'
                      ? form.rdpPort
                      : form.connectionType === 'SMB'
                        ? form.smbPort ?? 445
                        : form.port
                }
                onChange={(e) => {
                  const num = Number(e.target.value) || 22
                  if (form.connectionType === 'VNC') set('vncPort', num)
                  else if (form.connectionType === 'RDP') set('rdpPort', num)
                  else if (form.connectionType === 'SMB') set('smbPort', num)
                  else set('port', num)
                }}
              />
            </div>
            <div className="form-group">
              <label className="form-label">{t.colorTag}</label>
              <div style={{ display: 'flex', gap: 5, alignItems: 'center', height: 34 }}>
                {PROFILE_COLOR_TAGS.map((c, idx) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => set('colorTag', idx)}
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: '50%',
                      background: c,
                      border: form.colorTag === idx ? '2px solid var(--text)' : 'none',
                      cursor: 'pointer'
                    }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* SSH auth section */}
          {(form.connectionType === 'SSH' ||
            (form.connectionType === 'VNC' && form.vncSshForward)) && (
            <>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">SSH {t.username}</label>
                  <input
                    className="input"
                    required
                    value={form.username}
                    onChange={(e) => set('username', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t.authMethod}</label>
                  <select
                    className="select"
                    value={form.authType}
                    onChange={(e) => set('authType', e.target.value as AuthType)}
                  >
                    <option value="PASSWORD">{t.authPassword}</option>
                    <option value="KEY">{t.authKey}</option>
                  </select>
                </div>
              </div>

              {form.authType === 'PASSWORD' ? (
                <div className="form-group">
                  <label className="form-label">SSH {t.password}</label>
                  <input
                    className="input"
                    type="password"
                    placeholder={t.passwordPromptHint}
                    value={form.sshPassword ?? ''}
                    onChange={(e) => set('sshPassword', e.target.value)}
                  />
                </div>
              ) : (
                <div className="form-group">
                  <label className="form-label">{t.selectKey}</label>
                  <select
                    className="select"
                    value={form.keyId ?? ''}
                    onChange={(e) => set('keyId', e.target.value || null)}
                  >
                    <option value="">-- {t.selectKey} --</option>
                    {keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.label} ({k.keyType})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {form.connectionType === 'SSH' && (
                <>
                  <div className="form-row">
                    <div className="form-group">
                      <label className="form-label">{t.transportMode}</label>
                      <select
                        className="select"
                        value={transportValue}
                        onChange={(e) => {
                          const v = e.target.value
                          setForm((prev) => ({
                            ...prev,
                            useMosh: v === 'MOSH',
                            useEternalTerminal: v === 'ET'
                          }))
                        }}
                      >
                        <option value="SSH">{t.transportSsh}</option>
                        <option value="MOSH">{t.transportMosh}</option>
                        <option value="ET">{t.transportEt}</option>
                      </select>
                    </div>
                    {transportValue === 'ET' ? (
                      <div className="form-group">
                        <label className="form-label">{t.etPort}</label>
                        <input
                          className="input"
                          type="number"
                          value={form.etPort ?? 2022}
                          onChange={(e) => set('etPort', Number(e.target.value) || 2022)}
                        />
                      </div>
                    ) : (
                      <div className="form-group">
                        <label className="form-label">{t.sessionManager}</label>
                        <select
                          className="select"
                          value={form.sessionManager ?? ''}
                          onChange={(e) =>
                            set(
                              'sessionManager',
                              (e.target.value || null) as SessionManagerType | null
                            )
                          }
                        >
                          <option value="">{t.followGlobalSetting}</option>
                          <option value="NONE">{t.none}</option>
                          <option value="TMUX">tmux</option>
                          <option value="ZELLIJ">zellij</option>
                          <option value="SCREEN">screen</option>
                          <option value="BYOBU">byobu</option>
                        </select>
                      </div>
                    )}
                  </div>

                  <div className="form-group">
                    <label className="form-label">{t.jumpHost}</label>
                    <select
                      className="select"
                      value={form.jumpProfileId ?? ''}
                      onChange={(e) => set('jumpProfileId', e.target.value || null)}
                    >
                      <option value="">{t.none}</option>
                      {sshProfiles.map((sp) => (
                        <option key={sp.id} value={sp.id}>
                          {sp.label} ({sp.host})
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
            </>
          )}

          {/* SMB Specific */}
          {form.connectionType === 'SMB' && (
            <>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">{t.smbShare}</label>
                  <input
                    className="input"
                    required
                    placeholder="Public"
                    value={form.smbShare ?? ''}
                    onChange={(e) => set('smbShare', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t.smbDomain}</label>
                  <input
                    className="input"
                    placeholder="WORKGROUP"
                    value={form.smbDomain ?? ''}
                    onChange={(e) => set('smbDomain', e.target.value)}
                  />
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">SMB {t.username}</label>
                  <input
                    className="input"
                    value={form.username}
                    onChange={(e) => set('username', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t.smbPassword}</label>
                  <input
                    className="input"
                    type="password"
                    value={form.smbPassword ?? ''}
                    onChange={(e) => set('smbPassword', e.target.value)}
                  />
                </div>
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={Boolean(form.smbSshForward)}
                  onChange={(e) => set('smbSshForward', e.target.checked)}
                />
                <span>{t.sshTunnel}</span>
              </label>
              {form.smbSshForward && (
                <div className="form-group">
                  <label className="form-label">{t.sshProfile}</label>
                  <select
                    className="select"
                    value={form.smbSshProfileId ?? ''}
                    onChange={(e) => set('smbSshProfileId', e.target.value || null)}
                  >
                    <option value="">-- {t.sshProfile} --</option>
                    {sshProfiles.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        {sp.label} ({sp.username}@{sp.host})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}

          {/* VNC Specific */}
          {form.connectionType === 'VNC' && (
            <>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={form.vncSshForward}
                  onChange={(e) => set('vncSshForward', e.target.checked)}
                />
                <span>
                  {t.sshTunnel} (SSH Port: {form.port})
                </span>
              </label>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">{t.vncPassword}</label>
                  <input
                    className="input"
                    type="password"
                    value={form.vncPassword ?? ''}
                    onChange={(e) => set('vncPassword', e.target.value)}
                  />
                </div>
                {form.vncSshForward && (
                  <div className="form-group">
                    <label className="form-label">SSH {t.port}</label>
                    <input
                      className="input"
                      type="number"
                      value={form.port}
                      onChange={(e) => set('port', Number(e.target.value) || 22)}
                    />
                  </div>
                )}
              </div>
            </>
          )}

          {/* RDP Specific */}
          {form.connectionType === 'RDP' && (
            <>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">RDP {t.username}</label>
                  <input
                    className="input"
                    placeholder="Administrator / .\user / DOMAIN\user"
                    value={form.rdpUsername ?? ''}
                    onChange={(e) => set('rdpUsername', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t.rdpDomain}</label>
                  <input
                    className="input"
                    placeholder="留空表示本地账号"
                    value={form.rdpDomain ?? ''}
                    onChange={(e) => set('rdpDomain', e.target.value)}
                  />
                </div>
              </div>
              <div className="form-group">
                <label className="form-label">RDP {t.password}</label>
                <input
                  className="input"
                  type="password"
                  value={form.rdpPassword ?? ''}
                  onChange={(e) => set('rdpPassword', e.target.value)}
                />
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={form.rdpSshForward}
                  onChange={(e) => set('rdpSshForward', e.target.checked)}
                />
                <span>{t.sshTunnel}</span>
              </label>
              {form.rdpSshForward && (
                <div className="form-group">
                  <label className="form-label">{t.sshProfile}</label>
                  <select
                    className="select"
                    value={form.rdpSshProfileId ?? ''}
                    onChange={(e) => set('rdpSshProfileId', e.target.value || null)}
                  >
                    <option value="">-- {t.sshProfile} --</option>
                    {sshProfiles.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        {sp.label} ({sp.username}@{sp.host})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary">
            {t.save}
          </button>
        </div>
      </form>
    </div>
  )
}

const PortForwardsModal: React.FC<{
  profile: ConnectionProfile
  rules: PortForwardRule[]
  onClose: () => void
}> = ({ profile, rules, onClose }) => {
  const { t, setSnapshot } = useApp()
  const [type, setType] = useState<'LOCAL' | 'REMOTE'>('LOCAL')
  const [bindAddress, setBindAddress] = useState('127.0.0.1')
  const [bindPort, setBindPort] = useState('8080')
  const [targetHost, setTargetHost] = useState('127.0.0.1')
  const [targetPort, setTargetPort] = useState('80')

  const handleAdd = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const snap = await window.havenApi.savePortForward({
      id: crypto.randomUUID(),
      profileId: profile.id,
      type,
      bindAddress: bindAddress.trim() || '127.0.0.1',
      bindPort: Number(bindPort) || 8080,
      targetHost: targetHost.trim() || '127.0.0.1',
      targetPort: Number(targetPort) || 80,
      enabled: true
    })
    setSnapshot(snap)
  }

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-header">
          <span className="modal-title">
            {t.portForwardTitle} — {profile.label}
          </span>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <form
            onSubmit={(e) => void handleAdd(e)}
            className="card"
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">{t.protocol}</label>
                <select
                  className="select"
                  value={type}
                  onChange={(e) => setType(e.target.value as 'LOCAL' | 'REMOTE')}
                >
                  <option value="LOCAL">{t.forwardLocal}</option>
                  <option value="REMOTE">{t.forwardRemote}</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">{t.bindAddress}</label>
                <input
                  className="input"
                  value={bindAddress}
                  onChange={(e) => setBindAddress(e.target.value)}
                />
              </div>
            </div>
            <div className="form-row-3">
              <div className="form-group">
                <label className="form-label">{t.bindPort}</label>
                <input
                  className="input"
                  type="number"
                  value={bindPort}
                  onChange={(e) => setBindPort(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t.targetHost}</label>
                <input
                  className="input"
                  value={targetHost}
                  onChange={(e) => setTargetHost(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t.targetPort}</label>
                <input
                  className="input"
                  type="number"
                  value={targetPort}
                  onChange={(e) => setTargetPort(e.target.value)}
                />
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              style={{ alignSelf: 'flex-end' }}
            >
              <Plus size={14} />
              {t.addForward}
            </button>
          </form>

          {rules.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16 }}>
              {t.noForwards}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {rules.map((r) => (
                <div
                  key={r.id}
                  className="card"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px'
                  }}
                >
                  <div>
                    <span className="badge badge-ssh" style={{ marginRight: 8 }}>
                      {r.type === 'LOCAL' ? '-L' : '-R'}
                    </span>
                    <span className="mono" style={{ fontSize: 12.5 }}>
                      {r.bindAddress}:{r.bindPort} → {r.targetHost}:{r.targetPort}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={r.enabled}
                      onChange={async (e) => {
                        const snap = await window.havenApi.savePortForward({
                          ...r,
                          enabled: e.target.checked
                        })
                        setSnapshot(snap)
                      }}
                    />
                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={async () => {
                        const snap = await window.havenApi.deletePortForward(r.id)
                        setSnapshot(snap)
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  )
}

const DeployKeyModal: React.FC<{
  profile: ConnectionProfile
  onClose: () => void
  onSuccess: () => void
}> = ({ profile, onClose, onSuccess }) => {
  const { t, snapshot, pushToast } = useApp()
  const [keyId, setKeyId] = useState(snapshot.keys[0]?.id ?? '')
  const [busy, setBusy] = useState(false)

  const handleDeploy = async (): Promise<void> => {
    if (!keyId) return
    setBusy(true)
    try {
      await window.havenApi.deployPublicKey(profile.id, keyId)
      onSuccess()
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ maxWidth: 440 }}>
        <div className="modal-header">
          <span className="modal-title">
            {t.deployKey} → {profile.label}
          </span>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <div className="form-group">
            <label className="form-label">{t.selectKey}</label>
            <select
              className="select"
              value={keyId}
              onChange={(e) => setKeyId(e.target.value)}
            >
              {snapshot.keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label} ({k.keyType})
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            className="btn btn-primary"
            disabled={!keyId || busy}
            onClick={() => void handleDeploy()}
          >
            {busy ? t.loading : t.deployKey}
          </button>
        </div>
      </div>
    </div>
  )
}
