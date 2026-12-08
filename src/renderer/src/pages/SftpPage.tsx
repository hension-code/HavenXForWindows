import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  File as FileIcon,
  FileCode2,
  FileImage,
  FilePlus,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDriveDownload,
  Music,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Star,
  Trash2,
  X
} from 'lucide-react'
import type { SftpEntry, SftpSortMode } from '@shared/types'
import { useApp, type PreviewSiblingItem } from '../context/AppContext'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mkv', '.mov'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a'])
const BINARY_EXTS = new Set([
  '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.so', '.bin', '.pdf', '.iso', '.jar', '.apk', '.dmg'
])

function getExt(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx).toLowerCase() : ''
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function joinRemote(dir: string, name: string): string {
  if (dir === '/' || dir === '') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

export const SftpPage: React.FC = () => {
  const {
    snapshot,
    setSnapshot,
    t,
    pushToast,
    activeSftpProfileId,
    activeTransfers,
    updateSettings,
    openFloatingPreview,
    confirmDialog,
    promptDialog
  } = useApp()

  const fileProfiles = useMemo(
    () => snapshot.profiles.filter((p) => p.connectionType === 'SSH' || p.connectionType === 'SMB'),
    [snapshot.profiles]
  )

  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(activeSftpProfileId)
  const [currentPath, setCurrentPath] = useState<string>('/')
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('/')
  const [fileFilter, setFileFilter] = useState('')
  const [entries, setEntries] = useState<SftpEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [transferDrawerOpen, setTransferDrawerOpen] = useState(false)
  const [draggingOver, setDraggingOver] = useState(false)

  // Text editor modal state (images & audio/video use global non-blocking FloatingMediaViewer)
  const [editorTarget, setEditorTarget] = useState<{ path: string; name: string; content: string } | null>(null)

  useEffect(() => {
    if (activeSftpProfileId) {
      setSelectedProfileId(activeSftpProfileId)
    }
  }, [activeSftpProfileId])

  const loadDir = useCallback(
    async (profileId: string, targetPath?: string) => {
      setLoading(true)
      setErrorMsg(null)
      try {
        const res = await window.havenApi.sftpListDir(profileId, targetPath)
        setCurrentPath(res.path)
        setPathDraft(res.path)
        setEditingPath(false)
        setFileFilter('')
        setEntries(res.entries)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setErrorMsg(msg)
        pushToast(msg, 'error')
      } finally {
        setLoading(false)
      }
    },
    [pushToast]
  )

  useEffect(() => {
    if (!selectedProfileId) return
    const last = snapshot.settings.sftpLastPaths[selectedProfileId]
    void loadDir(selectedProfileId, last)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProfileId])

  const sortMode = snapshot.settings.sftpSortMode
  const showHidden = snapshot.settings.sftpShowHidden
  const favoriteDirs = selectedProfileId
    ? snapshot.settings.sftpFavoriteDirs[selectedProfileId] ?? []
    : []
  const isCurrentFav = favoriteDirs.includes(currentPath)

  const sortedEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase()
    const visible = entries.filter((e) => {
      if (!showHidden && e.name.startsWith('.')) return false
      if (q && !e.name.toLowerCase().includes(q)) return false
      return true
    })
    return [...visible].sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      switch (sortMode) {
        case 'NAME_DESC':
          return b.name.localeCompare(a.name)
        case 'SIZE_ASC':
          return a.size - b.size
        case 'SIZE_DESC':
          return b.size - a.size
        case 'DATE_ASC':
          return a.modifyTime - b.modifyTime
        case 'DATE_DESC':
          return b.modifyTime - a.modifyTime
        default:
          return a.name.localeCompare(b.name)
      }
    })
  }, [entries, showHidden, sortMode])

  const cycleSort = (col: 'NAME' | 'SIZE' | 'DATE'): void => {
    const nextMap: Record<string, SftpSortMode> = {
      NAME: sortMode === 'NAME_ASC' ? 'NAME_DESC' : 'NAME_ASC',
      SIZE: sortMode === 'SIZE_DESC' ? 'SIZE_ASC' : 'SIZE_DESC',
      DATE: sortMode === 'DATE_DESC' ? 'DATE_ASC' : 'DATE_DESC'
    }
    void updateSettings({ sftpSortMode: nextMap[col] })
  }

  const toggleFavorite = async (): Promise<void> => {
    if (!selectedProfileId) return
    const next = isCurrentFav
      ? favoriteDirs.filter((d) => d !== currentPath)
      : [...favoriteDirs, currentPath]
    await updateSettings({
      sftpFavoriteDirs: {
        ...snapshot.settings.sftpFavoriteDirs,
        [selectedProfileId]: next
      }
    })
  }

  const openEntry = async (entry: SftpEntry): Promise<void> => {
    if (!selectedProfileId) return
    if (entry.isDirectory) {
      await loadDir(selectedProfileId, entry.path)
      return
    }
    const ext = getExt(entry.name)
    try {
      const detectKind = (fileName: string): PreviewSiblingItem['kind'] | null => {
        const e = getExt(fileName)
        if (IMAGE_EXTS.has(e)) return 'image'
        if (VIDEO_EXTS.has(e)) return 'video'
        if (AUDIO_EXTS.has(e)) return 'audio'
        return null
      }

      const kind = detectKind(entry.name)
      if (kind) {
        const siblings: PreviewSiblingItem[] = sortedEntries
          .filter((item) => !item.isDirectory)
          .map((item) => {
            const k = detectKind(item.name)
            return k ? { name: item.name, path: item.path, kind: k } : null
          })
          .filter((item): item is PreviewSiblingItem => item !== null)
        await openFloatingPreview(
          selectedProfileId,
          { name: entry.name, path: entry.path, kind },
          siblings
        )
      } else if (!BINARY_EXTS.has(ext)) {
        const text = await window.havenApi.sftpReadText(selectedProfileId, entry.path)
        setEditorTarget({ path: entry.path, name: entry.name, content: text })
      } else {
        await window.havenApi.sftpDownloadWithDialog(selectedProfileId, entry.path)
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleNewFolder = async (): Promise<void> => {
    if (!selectedProfileId) return
    const name = await promptDialog(t.newFolder, { title: t.newFolder })
    if (!name?.trim()) return
    try {
      await window.havenApi.sftpMkdir(selectedProfileId, joinRemote(currentPath, name.trim()))
      await loadDir(selectedProfileId, currentPath)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleNewFile = async (): Promise<void> => {
    if (!selectedProfileId) return
    const name = await promptDialog(t.newFile, { title: t.newFile })
    if (!name?.trim()) return
    const remotePath = joinRemote(currentPath, name.trim())
    try {
      await window.havenApi.sftpWriteText(selectedProfileId, remotePath, '')
      await loadDir(selectedProfileId, currentPath)
      setEditorTarget({ path: remotePath, name: name.trim(), content: '' })
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleRename = async (entry: SftpEntry): Promise<void> => {
    if (!selectedProfileId) return
    const nextName = await promptDialog(t.rename, { title: t.rename, defaultValue: entry.name })
    if (!nextName?.trim() || nextName.trim() === entry.name) return
    try {
      await window.havenApi.sftpRename(
        selectedProfileId,
        entry.path,
        joinRemote(currentPath, nextName.trim())
      )
      await loadDir(selectedProfileId, currentPath)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleDelete = async (entry: SftpEntry): Promise<void> => {
    if (!selectedProfileId) return
    if (!(await confirmDialog(`${t.delete} "${entry.name}" ?`, { title: t.delete, danger: true }))) return
    try {
      await window.havenApi.sftpDelete(selectedProfileId, entry.path, entry.isDirectory)
      await loadDir(selectedProfileId, currentPath)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleUploadPick = async (): Promise<void> => {
    if (!selectedProfileId) return
    setTransferDrawerOpen(true)
    await window.havenApi.sftpPickAndUpload(selectedProfileId, currentPath)
    await loadDir(selectedProfileId, currentPath)
  }

  const handleDropFiles = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    setDraggingOver(false)
    if (!selectedProfileId) return
    const files = Array.from(e.dataTransfer.files)
    const paths = files.map((f) => window.havenApi.getPathForFile(f)).filter(Boolean)
    if (paths.length === 0) return
    setTransferDrawerOpen(true)
    await window.havenApi.sftpUploadLocalPaths(selectedProfileId, paths, currentPath)
    await loadDir(selectedProfileId, currentPath)
  }

  const breadcrumbs = useMemo(() => {
    const parts = currentPath.split('/').filter(Boolean)
    const crumbs = [{ label: '/', path: '/' }]
    let acc = ''
    for (const part of parts) {
      acc += `/${part}`
      crumbs.push({ label: part, path: acc })
    }
    return crumbs
  }, [currentPath])

  const renderEntryIcon = (entry: SftpEntry): React.ReactNode => {
    if (entry.isDirectory) return <Folder size={16} color="var(--primary)" />
    const ext = getExt(entry.name)
    if (IMAGE_EXTS.has(ext)) return <FileImage size={16} color="#64b5f6" />
    if (VIDEO_EXTS.has(ext)) return <Film size={16} color="#ce93d8" />
    if (AUDIO_EXTS.has(ext)) return <Music size={16} color="#ffb74d" />
    if (!BINARY_EXTS.has(ext)) return <FileCode2 size={16} color="var(--text-muted)" />
    return <FileIcon size={16} color="var(--text-faint)" />
  }

  if (!selectedProfileId) {
    return (
      <div className="page-container">
        <div className="page-header">
          <h1 className="page-title">{t.sftpTitle}</h1>
        </div>
        <div className="empty-state">
          <div className="empty-icon">
            <Folder size={28} />
          </div>
          <div className="empty-title">{t.noSftpSessions}</div>
          <div className="empty-desc">{t.noSftpHint}</div>
          {fileProfiles.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 8 }}>
              {fileProfiles.map((p) => (
                <button
                  key={p.id}
                  className="btn btn-secondary"
                  onClick={() => setSelectedProfileId(p.id)}
                >
                  <Folder size={14} />
                  <span>{p.label}</span>
                  <span className={`badge ${p.connectionType === 'SMB' ? 'badge-smb' : 'badge-ssh'}`}>
                    {p.connectionType === 'SMB' ? 'SMB' : 'SFTP'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      className="page-container"
      onDragOver={(e) => {
        e.preventDefault()
        setDraggingOver(true)
      }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={(e) => void handleDropFiles(e)}
    >
      {/* Server Tabs */}
      <div className="tabbar">
        {fileProfiles.map((p) => (
          <div
            key={p.id}
            className={`tab ${p.id === selectedProfileId ? 'active' : ''}`}
            onClick={() => setSelectedProfileId(p.id)}
          >
            <Folder size={13} />
            <span>{p.label}</span>
            <span
              className={`badge ${p.connectionType === 'SMB' ? 'badge-smb' : 'badge-ssh'}`}
              style={{ fontSize: 9.5, padding: '1px 5px' }}
            >
              {p.connectionType === 'SMB' ? 'SMB' : 'SFTP'}
            </span>
          </div>
        ))}
      </div>

      {/* Action Toolbar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 14px',
          background: 'var(--surface)',
          borderBottom: '1px solid var(--outline-subtle)',
          gap: 10,
          flexWrap: 'wrap'
        }}
      >
        {/* Breadcrumbs or Direct Path Input */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flexWrap: 'wrap',
            flex: 1,
            minWidth: 200
          }}
        >
          {editingPath ? (
            <form
              style={{ display: 'flex', gap: 6, flex: 1, maxWidth: 460 }}
              onSubmit={(e) => {
                e.preventDefault()
                setEditingPath(false)
                void loadDir(selectedProfileId, pathDraft.trim() || '/')
              }}
            >
              <input
                className="input mono"
                style={{ padding: '4px 9px', fontSize: 12.5 }}
                autoFocus
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                onBlur={() => setEditingPath(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditingPath(false)
                }}
              />
            </form>
          ) : (
            <>
              {breadcrumbs.map((c, idx) => (
                <React.Fragment key={c.path}>
                  {idx > 0 && <ChevronRight size={13} color="var(--text-faint)" />}
                  <button
                    className="btn btn-ghost btn-sm mono"
                    style={{ padding: '3px 7px' }}
                    onClick={() => void loadDir(selectedProfileId, c.path)}
                  >
                    {c.label}
                  </button>
                </React.Fragment>
              ))}
              <button
                className="btn btn-ghost btn-icon"
                title={t.editPathTitle}
                onClick={() => {
                  setPathDraft(currentPath)
                  setEditingPath(true)
                }}
              >
                <Pencil size={12} />
              </button>
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ position: 'relative', width: 165 }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-faint)'
              }}
            />
            <input
              className="input"
              style={{ padding: '4px 8px 4px 26px', fontSize: 12 }}
              placeholder={t.filterFilesPlaceholder}
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
            />
          </div>
          <button
            className="btn btn-ghost btn-icon"
            title={isCurrentFav ? t.removeFavorite : t.addFavorite}
            onClick={() => void toggleFavorite()}
          >
            <Star
              size={15}
              color={isCurrentFav ? 'var(--warning)' : 'var(--text-muted)'}
              fill={isCurrentFav ? 'var(--warning)' : 'none'}
            />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            title={t.showHidden}
            onClick={() => void updateSettings({ sftpShowHidden: !showHidden })}
          >
            {showHidden ? <Eye size={15} color="var(--primary)" /> : <EyeOff size={15} />}
          </button>
          <button className="btn btn-secondary btn-sm" onClick={() => void handleNewFolder()}>
            <FolderPlus size={14} />
            {t.newFolder}
          </button>
          <button className="btn btn-secondary btn-sm" onClick={() => void handleNewFile()}>
            <FilePlus size={14} />
            {t.newFile}
          </button>
          <button className="btn btn-primary btn-sm" onClick={() => void handleUploadPick()}>
            <ArrowUpFromLine size={14} />
            {t.uploadFiles}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setTransferDrawerOpen((v) => !v)}
          >
            <HardDriveDownload size={14} />
            {t.transfers}
            {activeTransfers.length > 0 && (
              <span className="badge badge-ssh">{activeTransfers.length}</span>
            )}
          </button>
          <button
            className="btn btn-ghost btn-icon"
            title={t.refresh}
            onClick={() => void loadDir(selectedProfileId, currentPath)}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>

      {/* Favorites quick strip */}
      {favoriteDirs.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 14px',
            background: 'var(--bg)',
            borderBottom: '1px solid var(--outline-subtle)',
            overflowX: 'auto'
          }}
        >
          <Star size={12} color="var(--warning)" />
          {favoriteDirs.map((dir) => (
            <button
              key={dir}
              className={`chip mono ${dir === currentPath ? 'active' : ''}`}
              style={{ fontSize: 11.5 }}
              onClick={() => void loadDir(selectedProfileId, dir)}
            >
              {dir}
            </button>
          ))}
        </div>
      )}

      {/* Main file list + optional transfer side panel */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, position: 'relative' }}>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {loading ? (
            <div className="empty-state">{t.loading}</div>
          ) : errorMsg ? (
            <div className="empty-state">
              <div style={{ color: 'var(--error)' }}>{errorMsg}</div>
              <button
                className="btn btn-secondary"
                onClick={() => void loadDir(selectedProfileId, currentPath)}
              >
                {t.reconnect}
              </button>
            </div>
          ) : (
            <table className="file-table">
              <thead>
                <tr>
                  <th onClick={() => cycleSort('NAME')}>{t.colName}</th>
                  <th style={{ width: 110 }} onClick={() => cycleSort('SIZE')}>
                    {t.colSize}
                  </th>
                  <th style={{ width: 165 }} onClick={() => cycleSort('DATE')}>
                    {t.colModified}
                  </th>
                  <th style={{ width: 95 }}>{t.colPerms}</th>
                  <th style={{ width: 150, textAlign: 'right' }}>{t.colActions}</th>
                </tr>
              </thead>
              <tbody>
                {currentPath !== '/' && (
                  <tr
                    onClick={() => {
                      const parent = currentPath.split('/').slice(0, -1).join('/') || '/'
                      void loadDir(selectedProfileId, parent)
                    }}
                  >
                    <td colSpan={5}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <Folder size={16} color="var(--text-muted)" />
                        <span className="mono">..</span>
                      </div>
                    </td>
                  </tr>
                )}
                {sortedEntries.map((entry) => (
                  <tr key={entry.path} onDoubleClick={() => void openEntry(entry)}>
                    <td onClick={() => entry.isDirectory && void openEntry(entry)}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {renderEntryIcon(entry)}
                        <span>{entry.name}</span>
                      </div>
                    </td>
                    <td className="mono" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                      {entry.isDirectory ? '--' : formatBytes(entry.size)}
                    </td>
                    <td className="mono" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                      {new Date(entry.modifyTime).toLocaleString()}
                    </td>
                    <td className="mono" style={{ color: 'var(--text-faint)', fontSize: 12 }}>
                      {entry.permissions}
                    </td>
                    <td style={{ textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                      <div style={{ display: 'inline-flex', gap: 2 }}>
                        {!entry.isDirectory && (
                          <button
                            className="btn btn-ghost btn-icon"
                            title={t.downloadFile}
                            onClick={async () => {
                              setTransferDrawerOpen(true)
                              await window.havenApi.sftpDownloadWithDialog(
                                selectedProfileId,
                                entry.path
                              )
                            }}
                          >
                            <ArrowDownToLine size={14} />
                          </button>
                        )}
                        <button
                          className="btn btn-ghost btn-icon"
                          title={t.copyPath}
                          onClick={() => {
                            void navigator.clipboard.writeText(entry.path)
                            pushToast(t.copied)
                          }}
                        >
                          <Copy size={14} />
                        </button>
                        <button
                          className="btn btn-ghost btn-icon"
                          title={t.rename}
                          onClick={() => void handleRename(entry)}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          className="btn btn-ghost btn-icon"
                          title={t.delete}
                          onClick={() => void handleDelete(entry)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Transfer Drawer */}
        {transferDrawerOpen && (
          <aside
            style={{
              width: 340,
              borderLeft: '1px solid var(--outline-subtle)',
              background: 'var(--surface)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                padding: '10px 14px',
                borderBottom: '1px solid var(--outline-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between'
              }}
            >
              <strong>{t.transfers}</strong>
              <div style={{ display: 'flex', gap: 4 }}>
                {snapshot.transferHistory.length > 0 && (
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={async () => {
                      const snap = await window.havenApi.clearTransferHistory()
                      setSnapshot(snap)
                    }}
                  >
                    {t.clearHistory}
                  </button>
                )}
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => setTransferDrawerOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {activeTransfers.length === 0 && snapshot.transferHistory.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24 }}>
                  {t.noTransfers}
                </div>
              ) : (
                <>
                  {activeTransfers.map((task) => {
                    const pct =
                      task.totalBytes > 0
                        ? Math.min(100, Math.round((task.transferredBytes / task.totalBytes) * 100))
                        : 0
                    return (
                      <div key={task.id} className="card" style={{ padding: 10 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{task.fileName}</span>
                          <button
                            className="btn btn-ghost btn-icon"
                            onClick={() => void window.havenApi.sftpCancelTransfer(task.id)}
                          >
                            <X size={13} />
                          </button>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                          {task.direction === 'upload' ? '↑ Upload' : '↓ Download'} · {pct}% ·{' '}
                          {formatBytes(task.speedBytesPerSec)}/s
                        </div>
                        <div
                          style={{
                            height: 4,
                            background: 'var(--bg)',
                            borderRadius: 2,
                            marginTop: 6,
                            overflow: 'hidden'
                          }}
                        >
                          <div style={{ width: `${pct}%`, height: '100%', background: 'var(--primary)' }} />
                        </div>
                      </div>
                    )
                  })}

                  {snapshot.transferHistory.map((task) => (
                    <div key={task.id} className="card" style={{ padding: 10, opacity: 0.9 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: 12.5, fontWeight: 500 }}>{task.fileName}</span>
                        {task.direction === 'download' && task.status === 'completed' && (
                          <button
                            className="btn btn-ghost btn-icon"
                            title={t.openFolder}
                            onClick={() => void window.havenApi.showItemInFolder(task.localPath)}
                          >
                            <FolderOpen size={13} />
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: task.status === 'failed' ? 'var(--error)' : 'var(--text-muted)', marginTop: 2 }}>
                        {task.direction === 'upload' ? '↑' : '↓'} {formatBytes(task.totalBytes)} ·{' '}
                        {task.status} {task.error ? `(${task.error})` : ''}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          </aside>
        )}

        {/* Drag-and-Drop Overlay */}
        {draggingOver && (
          <div
            style={{
              position: 'absolute',
              inset: 12,
              border: '2px dashed var(--primary)',
              borderRadius: 12,
              background: 'rgba(19, 23, 34, 0.82)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--terminal-green)',
              fontSize: 16,
              fontWeight: 600,
              pointerEvents: 'none',
              zIndex: 50
            }}
          >
            {t.dropToUpload}
          </div>
        )}
      </div>

      {/* Remote Text Editor Modal */}
      {editorTarget && selectedProfileId && (
        <RemoteTextEditorModal
          profileId={selectedProfileId}
          remotePath={editorTarget.path}
          fileName={editorTarget.name}
          initialContent={editorTarget.content}
          onClose={() => setEditorTarget(null)}
          onSaved={() => void loadDir(selectedProfileId, currentPath)}
        />
      )}
    </div>
  )
}

const RemoteTextEditorModal: React.FC<{
  profileId: string
  remotePath: string
  fileName: string
  initialContent: string
  onClose: () => void
  onSaved: () => void
}> = ({ profileId, remotePath, fileName, initialContent, onClose, onSaved }) => {
  const { t, pushToast, confirmDialog, promptDialog } = useApp()
  const [content, setContent] = useState(initialContent)
  const [saving, setSaving] = useState(false)
  const [showLineNumbers, setShowLineNumbers] = useState(true)
  const [fontSize, setFontSize] = useState(14)
  const [searchText, setSearchText] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)

  const dirty = content !== initialContent
  const lines = useMemo(() => content.split('\n'), [content])

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    try {
      await window.havenApi.sftpWriteText(profileId, remotePath, content)
      pushToast(t.editorSaved)
      onSaved()
      onClose()
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleClose = async (): Promise<void> => {
    if (dirty && !(await confirmDialog(t.editorUnsavedConfirm, { danger: true }))) return
    onClose()
  }

  const jumpToSearch = (): void => {
    if (!searchText || !textareaRef.current) return
    const ta = textareaRef.current
    const startIdx = content.toLowerCase().indexOf(searchText.toLowerCase(), ta.selectionEnd)
    const idx =
      startIdx >= 0 ? startIdx : content.toLowerCase().indexOf(searchText.toLowerCase(), 0)
    if (idx >= 0) {
      ta.focus()
      ta.setSelectionRange(idx, idx + searchText.length)
    }
  }

  const goToLine = async (): Promise<void> => {
    const raw = await promptDialog(`${t.editorGoToLine} (1 - ${lines.length}):`, {
      title: t.editorGoToLine
    })
    const lineNo = Number(raw)
    if (!lineNo || lineNo < 1 || lineNo > lines.length || !textareaRef.current) return
    let pos = 0
    for (let i = 0; i < lineNo - 1; i++) pos += lines[i].length + 1
    textareaRef.current.focus()
    textareaRef.current.setSelectionRange(pos, pos)
  }

  return (
    <div className="modal-backdrop">
      <div className="modal modal-lg">
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FileCode2 size={17} color="var(--primary)" />
            <span className="modal-title mono">
              {fileName} {dirty ? '*' : ''}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ position: 'relative', width: 180 }}>
              <Search
                size={13}
                style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-faint)' }}
              />
              <input
                className="input"
                style={{ padding: '4px 8px 4px 26px', fontSize: 12 }}
                placeholder={t.editorSearchPlaceholder}
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && jumpToSearch()}
              />
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => setShowLineNumbers((v) => !v)}>
              {t.editorLineNumbers}
            </button>
            <button className="btn btn-secondary btn-sm" onClick={goToLine}>
              {t.editorGoToLine}
            </button>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setFontSize((s) => Math.max(10, s - 1))}
            >
              A-
            </button>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setFontSize((s) => Math.min(24, s + 1))}
            >
              A+
            </button>
            <button className="btn btn-primary btn-sm" disabled={saving} onClick={() => void handleSave()}>
              <Save size={14} />
              {saving ? t.editorSaving : t.editorSave}
            </button>
            <button className="btn btn-ghost btn-icon" onClick={handleClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div
          style={{
            flex: 1,
            display: 'flex',
            minHeight: 0,
            background: 'var(--editor-bg)',
            overflow: 'hidden'
          }}
        >
          {showLineNumbers && (
            <div
              ref={gutterRef}
              className="mono"
              style={{
                width: 52,
                background: 'var(--editor-gutter)',
                color: 'var(--text-faint)',
                padding: '12px 8px',
                textAlign: 'right',
                fontSize,
                lineHeight: 1.55,
                overflow: 'hidden',
                borderRight: '1px solid var(--outline-subtle)',
                flexShrink: 0
              }}
            >
              {lines.map((_, idx) => (
                <div key={idx}>{idx + 1}</div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="mono"
            spellCheck={false}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onScroll={(e) => {
              if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                void handleSave()
              }
            }}
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              resize: 'none',
              background: 'transparent',
              color: 'var(--text)',
              padding: 12,
              fontSize,
              lineHeight: 1.55,
              whiteSpace: 'pre',
              overflow: 'auto'
            }}
          />
        </div>

        <div
          style={{
            padding: '6px 14px',
            borderTop: '1px solid var(--outline-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 11.5,
            color: 'var(--text-muted)'
          }}
        >
          <span className="mono">{remotePath}</span>
          <span>
            {lines.length} lines · {content.length} chars · UTF-8
          </span>
        </div>
      </div>
    </div>
  )
}
