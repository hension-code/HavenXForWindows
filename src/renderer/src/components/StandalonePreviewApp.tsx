import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Film,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Minus,
  Music,
  PictureInPicture2,
  Pin,
  PinOff,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { getTranslations } from '@shared/i18n'
import type { LanguageMode, PreviewOpenPayload, PreviewSiblingItem } from '@shared/types'

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3]

interface LoadedMedia {
  profileId: string
  item: PreviewSiblingItem
  siblings: PreviewSiblingItem[]
  currentIndex: number
  src: string
  token?: string
  loading: boolean
  error?: string
}

export const StandalonePreviewApp: React.FC = () => {
  const [langMode, setLangMode] = useState<LanguageMode>('SYSTEM')
  const [media, setMedia] = useState<LoadedMedia | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [isPinned, setIsPinned] = useState(false)

  // Dropdown menus
  const [playlistOpen, setPlaylistOpen] = useState(false)
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false)

  // Image pan/zoom/rotate
  const [scale, setScale] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const panStartRef = useRef<{ mx: number; my: number; px: number; py: number } | null>(null)

  // Video speed
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [playbackRate, setPlaybackRate] = useState<number>(1)

  const mediaRef = useRef<LoadedMedia | null>(null)
  mediaRef.current = media

  const t = getTranslations(langMode)

  const loadTarget = useCallback(async (payload: PreviewOpenPayload) => {
    const prevToken = mediaRef.current?.token
    if (prevToken) {
      void window.havenApi.sftpRevokeMediaToken(prevToken)
    }
    const list = payload.siblings.length > 0 ? payload.siblings : [payload.target]
    const idx = Math.max(
      0,
      list.findIndex((i) => i.path === payload.target.path)
    )

    document.title = `${payload.target.name} — HavenX`
    setScale(1)
    setRotation(0)
    setPan({ x: 0, y: 0 })
    setPlaylistOpen(false)
    setSpeedMenuOpen(false)

    setMedia({
      profileId: payload.profileId,
      item: payload.target,
      siblings: list,
      currentIndex: idx,
      src: '',
      loading: true
    })

    try {
      if (payload.target.kind === 'image') {
        const dataUrl = await window.havenApi.sftpReadImageDataUrl(
          payload.profileId,
          payload.target.path
        )
        setMedia((cur) =>
          cur && cur.item.path === payload.target.path
            ? { ...cur, src: dataUrl, loading: false }
            : cur
        )
      } else {
        const stream = await window.havenApi.sftpCreateMediaStreamUrl(
          payload.profileId,
          payload.target.path
        )
        setMedia((cur) =>
          cur && cur.item.path === payload.target.path
            ? { ...cur, src: stream.url, token: stream.token, loading: false }
            : cur
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMedia((cur) =>
        cur && cur.item.path === payload.target.path
          ? { ...cur, loading: false, error: msg }
          : cur
      )
    }
  }, [])

  const selectSibling = useCallback(
    async (item: PreviewSiblingItem) => {
      const cur = mediaRef.current
      if (!cur) return
      if (item.path === cur.item.path) {
        setPlaylistOpen(false)
        return
      }
      await loadTarget({
        profileId: cur.profileId,
        target: item,
        siblings: cur.siblings
      })
    },
    [loadTarget]
  )

  const stepSibling = useCallback(
    async (delta: -1 | 1) => {
      const cur = mediaRef.current
      if (!cur || cur.siblings.length <= 1) return
      const nextIdx = (cur.currentIndex + delta + cur.siblings.length) % cur.siblings.length
      await selectSibling(cur.siblings[nextIdx])
    },
    [selectSibling]
  )

  useEffect(() => {
    void window.havenApi.getSnapshot().then((snap) => setLangMode(snap.settings.languageMode))
    void window.havenApi.getPreviewInitialPayload().then((initial) => {
      if (initial) void loadTarget(initial)
    })

    const unsubLoad = window.havenApi.onPreviewLoad((payload) => {
      void loadTarget(payload)
    })
    const unsubFs = window.havenApi.onPreviewFullscreenChange(setIsFullscreen)
    const unsubStore = window.havenApi.onStoreUpdated((snap) => {
      setLangMode(snap.settings.languageMode)
    })

    const onUnload = (): void => {
      if (mediaRef.current?.token) {
        void window.havenApi.sftpRevokeMediaToken(mediaRef.current.token)
      }
    }
    window.addEventListener('beforeunload', onUnload)

    let lastActivityAt = 0
    const onUserActivity = (): void => {
      const now = Date.now()
      if (now - lastActivityAt >= 2000) {
        lastActivityAt = now
        window.havenApi.reportUserActivity()
      }
    }
    const activityOpts: AddEventListenerOptions = { passive: true, capture: true }
    window.addEventListener('mousemove', onUserActivity, activityOpts)
    window.addEventListener('mousedown', onUserActivity, activityOpts)
    window.addEventListener('keydown', onUserActivity, activityOpts)
    window.addEventListener('wheel', onUserActivity, activityOpts)

    return () => {
      unsubLoad()
      unsubFs()
      unsubStore()
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('mousemove', onUserActivity, activityOpts)
      window.removeEventListener('mousedown', onUserActivity, activityOpts)
      window.removeEventListener('keydown', onUserActivity, activityOpts)
      window.removeEventListener('wheel', onUserActivity, activityOpts)
      onUnload()
    }
  }, [loadTarget])

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate
    }
  }, [playbackRate, media?.src])

  // Keyboard shortcuts, outside click dismissal & image panning
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (playlistOpen || speedMenuOpen) {
          setPlaylistOpen(false)
          setSpeedMenuOpen(false)
          return
        }
        if (isFullscreen) {
          void window.havenApi.previewWindowFullscreenToggle().then(setIsFullscreen)
        }
      } else if (e.key === 'ArrowLeft') {
        void stepSibling(-1)
      } else if (e.key === 'ArrowRight') {
        void stepSibling(1)
      }
    }
    const onDocClick = (): void => {
      setPlaylistOpen(false)
      setSpeedMenuOpen(false)
    }
    const onMove = (e: MouseEvent): void => {
      if (!panStartRef.current) return
      setPan({
        x: panStartRef.current.px + (e.clientX - panStartRef.current.mx),
        y: panStartRef.current.py + (e.clientY - panStartRef.current.my)
      })
    }
    const onUp = (): void => {
      if (panStartRef.current) {
        panStartRef.current = null
        setPanning(false)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('click', onDocClick)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('click', onDocClick)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [isFullscreen, playlistOpen, speedMenuOpen, stepSibling])

  const handlePip = async (): Promise<void> => {
    const vid = videoRef.current
    if (!vid) return
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture()
      } else {
        await vid.requestPictureInPicture()
      }
    } catch {
      // ignore
    }
  }

  const renderKindIcon = (kind: PreviewSiblingItem['kind']): React.ReactNode =>
    kind === 'video' ? (
      <Film size={14} color="#4caf50" style={{ flexShrink: 0 }} />
    ) : kind === 'audio' ? (
      <Music size={14} color="#ffb74d" style={{ flexShrink: 0 }} />
    ) : (
      <ImageIcon size={14} color="#64b5f6" style={{ flexShrink: 0 }} />
    )

  const hasSiblings = Boolean(media && media.siblings.length > 1)

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
        background: '#0e121c',
        color: '#edf2f8',
        overflow: 'hidden'
      }}
    >
      {/* Native OS-Draggable Header */}
      <header
        className="floating-media-header"
        style={{ WebkitAppRegion: 'drag', cursor: 'default' } as React.CSSProperties}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button')) return
          void window.havenApi.previewWindowFullscreenToggle().then(setIsFullscreen)
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          {media && renderKindIcon(media.item.kind)}
          <span className="floating-media-title" title={media?.item.name}>
            {media?.item.name ?? t.loading}
          </span>

          {/* Clickable playlist pill (e.g. 3/9 ▾) */}
          {media && media.siblings.length > 0 && (
            <button
              type="button"
              className={`floating-media-counter ${playlistOpen ? 'open' : ''}`}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              onClick={(e) => {
                e.stopPropagation()
                setSpeedMenuOpen(false)
                setPlaylistOpen((v) => !v)
              }}
            >
              <span className="mono">
                {media.currentIndex + 1}/{media.siblings.length}
              </span>
              <ChevronDown size={12} />
            </button>
          )}
        </div>

        <div
          style={
            {
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              WebkitAppRegion: 'no-drag'
            } as React.CSSProperties
          }
        >
          {/* Speed Dropdown Selector */}
          {media?.item.kind === 'video' && (
            <>
              <button
                type="button"
                className="floating-text-btn mono"
                style={{
                  gap: 3,
                  padding: '0 8px',
                  background: speedMenuOpen ? 'rgba(76, 175, 80, 0.22)' : 'rgba(255, 255, 255, 0.06)',
                  border: '1px solid rgba(255, 255, 255, 0.1)'
                }}
                title={t.previewSpeed}
                onClick={(e) => {
                  e.stopPropagation()
                  setPlaylistOpen(false)
                  setSpeedMenuOpen((v) => !v)
                }}
              >
                <span>{playbackRate}x</span>
                <ChevronDown size={12} />
              </button>
              <button
                className="floating-icon-btn"
                title={t.previewPip}
                onClick={() => void handlePip()}
              >
                <PictureInPicture2 size={14} />
              </button>
            </>
          )}
          {media && (
            <button
              className="floating-icon-btn"
              title={t.downloadFile}
              onClick={() =>
                void window.havenApi.sftpDownloadWithDialog(media.profileId, media.item.path)
              }
            >
              <ArrowDownToLine size={14} />
            </button>
          )}
          <button
            className="floating-icon-btn"
            style={
              isPinned
                ? { background: 'rgba(76, 175, 80, 0.25)', color: '#69f0ae' }
                : undefined
            }
            title={isPinned ? t.previewUnpin : t.previewPin}
            onClick={() => void window.havenApi.previewWindowPinToggle().then(setIsPinned)}
          >
            {isPinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
          <button
            className="floating-icon-btn"
            title={t.previewMinimize}
            onClick={() => void window.havenApi.previewWindowMinimize()}
          >
            <Minus size={14} />
          </button>
          <button
            className="floating-icon-btn"
            title={isFullscreen ? t.previewExitFullscreen : t.previewFullscreen}
            onClick={() =>
              void window.havenApi.previewWindowFullscreenToggle().then(setIsFullscreen)
            }
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={13} />}
          </button>
          <button
            className="floating-icon-btn danger"
            title={t.close}
            onClick={() => void window.havenApi.previewWindowClose()}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      {/* Sibling Media Playlist Dropdown */}
      {playlistOpen && media && (
        <div
          className="floating-dropdown"
          style={{
            top: 46,
            left: 14,
            width: Math.min(420, window.innerWidth - 28),
            maxHeight: Math.min(440, window.innerHeight - 72),
            overflowY: 'auto'
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {media.siblings.map((item, idx) => {
            const active = idx === media.currentIndex
            return (
              <button
                key={item.path}
                type="button"
                className={`floating-dropdown-item ${active ? 'active' : ''}`}
                onClick={() => void selectSibling(item)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: active ? '#a5e8ae' : 'rgba(232,237,245,0.45)',
                      width: 22,
                      textAlign: 'right',
                      flexShrink: 0
                    }}
                  >
                    {idx + 1}
                  </span>
                  {renderKindIcon(item.kind)}
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                    title={item.name}
                  >
                    {item.name}
                  </span>
                </div>
                {active && <Check size={14} style={{ flexShrink: 0 }} />}
              </button>
            )
          })}
        </div>
      )}

      {/* Playback Speed Dropdown */}
      {speedMenuOpen && media?.item.kind === 'video' && (
        <div
          className="floating-dropdown"
          style={{
            top: 46,
            right: 148,
            width: 112
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {SPEEDS.map((spd) => {
            const active = spd === playbackRate
            return (
              <button
                key={spd}
                type="button"
                className={`floating-dropdown-item mono ${active ? 'active' : ''}`}
                onClick={() => {
                  setPlaybackRate(spd)
                  setSpeedMenuOpen(false)
                }}
              >
                <span>{spd}x</span>
                {active && <Check size={13} />}
              </button>
            )
          })}
        </div>
      )}

      {/* Media Stage */}
      <main
        className="floating-media-stage"
        onWheel={(e) => {
          if (media?.item.kind !== 'image') return
          e.preventDefault()
          const delta = e.deltaY < 0 ? 0.15 : -0.15
          setScale((s) => Math.max(0.25, Math.min(5, Number((s + delta).toFixed(2)))))
        }}
      >
        {!media || media.loading ? (
          <div style={{ color: 'rgba(232,237,245,0.7)', fontSize: 13 }}>{t.loading}</div>
        ) : media.error ? (
          <div style={{ color: '#ff869a', fontSize: 13, padding: 20 }}>{media.error}</div>
        ) : media.item.kind === 'image' ? (
          <div
            onMouseDown={(e) => {
              if (e.button !== 0) return
              e.preventDefault()
              setPanning(true)
              panStartRef.current = {
                mx: e.clientX,
                my: e.clientY,
                px: pan.x,
                py: pan.y
              }
            }}
            onDoubleClick={() => {
              setScale(1)
              setRotation(0)
              setPan({ x: 0, y: 0 })
            }}
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              cursor: panning ? 'grabbing' : 'grab'
            }}
          >
            <img
              src={media.src}
              alt={media.item.name}
              draggable={false}
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale}) rotate(${rotation}deg)`,
                transition: panning ? 'none' : 'transform 0.14s ease-out',
                userSelect: 'none'
              }}
            />
          </div>
        ) : media.item.kind === 'video' ? (
          <video
            ref={videoRef}
            controls
            autoPlay
            playsInline
            src={media.src}
            onLoadedMetadata={(e) => {
              e.currentTarget.playbackRate = playbackRate
            }}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              background: 'transparent',
              outline: 'none'
            }}
          />
        ) : (
          <div className="floating-audio-card">
            <div className="floating-audio-disc">
              <Music size={30} color="#08210b" />
            </div>
            <div
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: '#eef2f9',
                maxWidth: '90%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {media.item.name}
            </div>
            <audio controls autoPlay src={media.src} style={{ width: '92%', height: 36 }} />
          </div>
        )}

        {hasSiblings && (
          <>
            <button
              className="floating-nav-arrow left"
              title={t.previewPrev}
              onClick={() => void stepSibling(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              className="floating-nav-arrow right"
              title={t.previewNext}
              onClick={() => void stepSibling(1)}
            >
              <ChevronRight size={18} />
            </button>
          </>
        )}

        {media?.item.kind === 'image' && !media.loading && !media.error && (
          <div className="floating-image-toolbar">
            <button
              className="floating-icon-btn"
              title={t.zoomOut}
              onClick={() => setScale((s) => Math.max(0.25, Number((s - 0.25).toFixed(2))))}
            >
              <ZoomOut size={14} />
            </button>
            <button
              className="floating-text-btn mono"
              title={t.zoomReset}
              onClick={() => {
                setScale(1)
                setRotation(0)
                setPan({ x: 0, y: 0 })
              }}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              className="floating-icon-btn"
              title={t.zoomIn}
              onClick={() => setScale((s) => Math.min(5, Number((s + 0.25).toFixed(2))))}
            >
              <ZoomIn size={14} />
            </button>
            <span
              style={{
                width: 1,
                height: 14,
                background: 'rgba(255,255,255,0.16)',
                margin: '0 2px'
              }}
            />
            <button
              className="floating-icon-btn"
              title={t.previewRotate}
              onClick={() => setRotation((r) => (r + 90) % 360)}
            >
              <RotateCw size={14} />
            </button>
          </div>
        )}
      </main>
    </div>
  )
}
