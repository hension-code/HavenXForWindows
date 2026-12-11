import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import {
  Activity,
  ArrowRightLeft,
  ChevronDown,
  ClipboardPaste,
  Columns2,
  Copy,
  Download,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal as TerminalIcon,
  Trash2,
  X
} from 'lucide-react'
import { TERMINAL_COLOR_SCHEMES, TERMINAL_FONT_FAMILIES } from '@shared/themes'
import {
  normalizeTerminalLocalEchoMode,
  type TerminalSessionInfo
} from '@shared/types'
import {
  TerminalLocalEchoEngine,
  type LocalEchoOverlayState
} from '@shared/terminalLocalEcho'
import { useApp } from '../context/AppContext'

interface TerminalInstanceProps {
  session: TerminalSessionInfo
  visible: boolean
  paneRole: 'primary' | 'secondary'
  onContextMenu: (e: React.MouseEvent, sessionId: string) => void
  onFocusPane: (sessionId: string) => void
  onRttChange: (sessionId: string, rttMs: number | null) => void
  onRegisterHelpers: (
    sessionId: string,
    helpers: {
      copySelection: () => void
      pasteText: (text: string) => void
      clear: () => void
      focus: () => void
      findNext: (q: string) => void
      findPrev: (q: string) => void
      dumpBuffer: () => string
    }
  ) => void
}

function getTerminalCellMetrics(
  term: XTerm,
  container: HTMLDivElement
): { cellWidth: number; cellHeight: number; offsetLeft: number; offsetTop: number } | null {
  const screenEl = container.querySelector('.xterm-screen') as HTMLElement | null
  if (!screenEl || term.cols <= 0 || term.rows <= 0) return null

  const coreCell = (
    term as unknown as {
      _core?: {
        _renderService?: {
          dimensions?: { css?: { cell?: { width?: number; height?: number } } }
        }
      }
    }
  )._core?._renderService?.dimensions?.css?.cell

  const cellWidth =
    coreCell?.width && coreCell.width > 0 ? coreCell.width : screenEl.offsetWidth / term.cols
  const cellHeight =
    coreCell?.height && coreCell.height > 0 ? coreCell.height : screenEl.offsetHeight / term.rows

  if (!Number.isFinite(cellWidth) || !Number.isFinite(cellHeight) || cellWidth <= 0 || cellHeight <= 0) {
    return null
  }

  const containerRect = container.getBoundingClientRect()
  const screenRect = screenEl.getBoundingClientRect()
  return {
    cellWidth,
    cellHeight,
    offsetLeft: screenRect.left - containerRect.left,
    offsetTop: screenRect.top - containerRect.top
  }
}

const TerminalInstance: React.FC<TerminalInstanceProps> = ({
  session,
  visible,
  paneRole,
  onContextMenu,
  onFocusPane,
  onRttChange,
  onRegisterHelpers
}) => {
  const { snapshot, pushToast } = useApp()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const overlayTextRef = useRef<HTMLSpanElement | null>(null)
  const overlayCursorRef = useRef<HTMLSpanElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const echoEngineRef = useRef<TerminalLocalEchoEngine | null>(null)
  const syncOverlayRef = useRef<((state: LocalEchoOverlayState) => void) | null>(null)
  const sessionStatusRef = useRef(session.status)
  sessionStatusRef.current = session.status
  const onRttChangeRef = useRef(onRttChange)
  onRttChangeRef.current = onRttChange

  const localEchoMode = normalizeTerminalLocalEchoMode(snapshot.settings.terminalLocalEcho)
  const palette =
    TERMINAL_COLOR_SCHEMES[snapshot.settings.terminalColorScheme] ?? TERMINAL_COLOR_SCHEMES.HAVEN
  const fontMeta =
    TERMINAL_FONT_FAMILIES[snapshot.settings.terminalFont] ?? TERMINAL_FONT_FAMILIES.JETBRAINS_MONO

  // 初始化 xterm.js 实例（每个 sessionId 只挂载一次，切换标签或页面时保持终端缓冲不丢失）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new XTerm({
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      fontFamily: fontMeta.css,
      fontSize: snapshot.settings.terminalFontSize,
      theme: {
        background: palette.background,
        foreground: palette.foreground,
        cursor: palette.cursor,
        selectionBackground: palette.selectionBackground,
        black: palette.black,
        red: palette.red,
        green: palette.green,
        yellow: palette.yellow,
        blue: palette.blue,
        magenta: palette.magenta,
        cyan: palette.cyan,
        white: palette.white,
        brightBlack: palette.brightBlack,
        brightRed: palette.brightRed,
        brightGreen: palette.brightGreen,
        brightYellow: palette.brightYellow,
        brightBlue: palette.brightBlue,
        brightMagenta: palette.brightMagenta,
        brightCyan: palette.brightCyan,
        brightWhite: palette.brightWhite
      }
    })

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon()
    const linksAddon = new WebLinksAddon((_event, uri) => {
      void window.havenApi.openExternalUrl(uri)
    })

    term.loadAddon(fitAddon)
    term.loadAddon(searchAddon)
    term.loadAddon(linksAddon)
    term.open(container)

    // 优先启用 WebGL GPU 加速渲染，遇到显卡上下文丢失或环境不支持时自动降级为默认渲染器
    let webglAddon: WebglAddon | null = null
    try {
      webglAddon = new WebglAddon()
      webglAddon.onContextLoss(() => {
        webglAddon?.dispose()
        webglAddon = null
      })
      term.loadAddon(webglAddon)
    } catch {
      webglAddon = null
    }

    const echoEngine = new TerminalLocalEchoEngine(localEchoMode)
    echoEngineRef.current = echoEngine
    let staleTimer: number | null = null

    const clearStaleTimer = (): void => {
      if (staleTimer !== null) {
        window.clearTimeout(staleTimer)
        staleTimer = null
      }
    }

    const syncOverlay = (state: LocalEchoOverlayState): void => {
      const overlayEl = overlayRef.current
      const textEl = overlayTextRef.current
      const cursorEl = overlayCursorRef.current
      if (!overlayEl || !textEl || !cursorEl) return

      if (!state.visible || sessionStatusRef.current !== 'connected') {
        overlayEl.style.display = 'none'
        clearStaleTimer()
        return
      }

      const buf = term.buffer.active
      // 用户正在上翻查看历史滚动内容时，不显示光标预测叠层
      if (buf.viewportY !== buf.baseY) {
        overlayEl.style.display = 'none'
        return
      }

      const metrics = getTerminalCellMetrics(term, container)
      if (!metrics) {
        overlayEl.style.display = 'none'
        return
      }

      const col = buf.cursorX + state.offsetCols
      const row = buf.cursorY
      if (col < 0 || row < 0 || row >= term.rows) {
        overlayEl.style.display = 'none'
        return
      }

      const left = metrics.offsetLeft + col * metrics.cellWidth
      const top = metrics.offsetTop + row * metrics.cellHeight
      const coverCols = Math.max(state.text.length, Math.max(0, -state.offsetCols))

      textEl.textContent = state.text
      overlayEl.style.display = 'inline-flex'
      overlayEl.style.transform = `translate3d(${left}px, ${top}px, 0)`
      overlayEl.style.height = `${metrics.cellHeight}px`
      overlayEl.style.lineHeight = `${metrics.cellHeight}px`
      overlayEl.style.minWidth = `${(coverCols + 1) * metrics.cellWidth}px`
      cursorEl.style.width = `${Math.max(2, Math.round(metrics.cellWidth))}px`
      cursorEl.style.height = `${metrics.cellHeight}px`
    }
    syncOverlayRef.current = syncOverlay

    const scheduleStalePrune = (): void => {
      clearStaleTimer()
      if (!echoEngine.hasPendingPredictions()) return
      staleTimer = window.setTimeout(() => {
        staleTimer = null
        if (echoEngine.pruneStale()) {
          syncOverlay(echoEngine.getOverlayState())
        }
      }, 1250)
    }

    // OSC 52 剪贴板写入
    term.parser.registerOscHandler(52, (data) => {
      const idx = data.indexOf(';')
      if (idx >= 0) {
        const b64 = data.slice(idx + 1)
        if (b64 && b64 !== '?') {
          try {
            const decoded = new TextDecoder().decode(
              Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
            )
            void navigator.clipboard.writeText(decoded)
          } catch {
            // ignore invalid base64
          }
        }
      }
      return true
    })

    // OSC 9 & OSC 777 系统/应用通知
    term.parser.registerOscHandler(9, (data) => {
      if (data.trim()) {
        pushToast(`[${session.label}] ${data}`)
        void window.havenApi.showNotification(session.label, data)
      }
      return true
    })
    term.parser.registerOscHandler(777, (data) => {
      const parts = data.split(';')
      if (parts[0] === 'notify' && parts.length >= 3) {
        const title = parts[1] || session.label
        const body = parts.slice(2).join(';')
        pushToast(`${title}: ${body}`)
        void window.havenApi.showNotification(title, body)
      }
      return true
    })

    // Ctrl+Shift+C / Ctrl+Shift+V 快捷复制粘贴
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC') {
        const sel = term.getSelection()
        if (sel) void navigator.clipboard.writeText(sel)
        return false
      }
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && ev.code === 'KeyV') {
        void navigator.clipboard.readText().then((txt) => {
          if (txt) window.havenApi.writeTerminal(session.sessionId, txt)
        })
        return false
      }
      return true
    })

    const onDataDisposable = term.onData((data) => {
      window.havenApi.writeTerminal(session.sessionId, data)
      if (sessionStatusRef.current === 'connected') {
        const buf = term.buffer.active
        const activeLine = buf.getLine(buf.baseY + buf.cursorY)
        const lineBeforeCursor = activeLine
          ? activeLine.translateToString(false, 0, buf.cursorX)
          : ''
        const nextOverlay = echoEngine.onUserInput(data, {
          lineBeforeCursor,
          isAlternateBuffer: buf.type === 'alternate',
          cursorX: buf.cursorX,
          cols: term.cols
        })
        syncOverlay(nextOverlay)
        scheduleStalePrune()
      }
    })

    const onResizeDisposable = term.onResize(({ cols, rows }) => {
      window.havenApi.resizeTerminal(session.sessionId, cols, rows)
      echoEngine.clearPredictions()
      syncOverlay(echoEngine.getOverlayState())
    })

    const onScrollDisposable = term.onScroll(() => {
      syncOverlay(echoEngine.getOverlayState())
    })

    const unsubData = window.havenApi.onTerminalData(({ sessionId, data }) => {
      if (sessionId === session.sessionId) {
        const receivedAt = Date.now()
        term.write(data, () => {
          const { overlay, rttChanged } = echoEngine.onRemoteData(data, receivedAt)
          syncOverlay(overlay)
          if (echoEngine.hasPendingPredictions()) {
            scheduleStalePrune()
          } else {
            clearStaleTimer()
          }
          if (rttChanged) {
            onRttChangeRef.current(session.sessionId, echoEngine.getRttMs())
          }
        })
      }
    })

    const ro = new ResizeObserver(() => {
      if (container.clientWidth > 0 && container.clientHeight > 0) {
        try {
          fitAddon.fit()
        } catch {
          // ignore
        }
      }
    })
    ro.observe(container)

    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon

    onRegisterHelpers(session.sessionId, {
      copySelection: () => {
        const sel = term.getSelection()
        if (sel) void navigator.clipboard.writeText(sel)
      },
      pasteText: (text: string) => {
        window.havenApi.writeTerminal(session.sessionId, text)
        term.focus()
      },
      clear: () => term.clear(),
      focus: () => term.focus(),
      findNext: (q: string) => {
        if (q) searchAddon.findNext(q)
      },
      findPrev: (q: string) => {
        if (q) searchAddon.findPrevious(q)
      },
      dumpBuffer: () => {
        const buf = term.buffer.active
        const lines: string[] = []
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i)
          if (line) lines.push(line.translateToString(true))
        }
        return lines.join('\n').trimEnd()
      }
    })

    requestAnimationFrame(() => {
      try {
        fitAddon.fit()
        term.focus()
      } catch {
        // ignore
      }
    })

    return () => {
      clearStaleTimer()
      ro.disconnect()
      unsubData()
      onDataDisposable.dispose()
      onResizeDisposable.dispose()
      onScrollDisposable.dispose()
      webglAddon?.dispose()
      webglAddon = null
      echoEngineRef.current = null
      syncOverlayRef.current = null
      term.dispose()
      termRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.sessionId])

  // 同步本地预测回显模式设置
  useEffect(() => {
    const engine = echoEngineRef.current
    if (!engine) return
    engine.setMode(localEchoMode)
    syncOverlayRef.current?.(engine.getOverlayState())
  }, [localEchoMode])

  // 连接状态非 connected 时重置预测与延迟显示
  useEffect(() => {
    if (session.status !== 'connected') {
      const engine = echoEngineRef.current
      if (engine) {
        engine.reset()
        syncOverlayRef.current?.(engine.getOverlayState())
      }
      onRttChangeRef.current(session.sessionId, null)
    }
  }, [session.status, session.sessionId])

  // 动态更新字体、字号和配色方案
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontSize = snapshot.settings.terminalFontSize
    term.options.fontFamily = fontMeta.css
    term.options.theme = {
      background: palette.background,
      foreground: palette.foreground,
      cursor: palette.cursor,
      selectionBackground: palette.selectionBackground,
      black: palette.black,
      red: palette.red,
      green: palette.green,
      yellow: palette.yellow,
      blue: palette.blue,
      magenta: palette.magenta,
      cyan: palette.cyan,
      white: palette.white,
      brightBlack: palette.brightBlack,
      brightRed: palette.brightRed,
      brightGreen: palette.brightGreen,
      brightYellow: palette.brightYellow,
      brightBlue: palette.brightBlue,
      brightMagenta: palette.brightMagenta,
      brightCyan: palette.brightCyan,
      brightWhite: palette.brightWhite
    }
    if (visible) {
      requestAnimationFrame(() => {
        try {
          fitRef.current?.fit()
        } catch {
          // ignore
        }
      })
    }
  }, [snapshot.settings.terminalFontSize, fontMeta.css, palette, visible])

  useEffect(() => {
    if (visible) {
      requestAnimationFrame(() => {
        try {
          fitRef.current?.fit()
          termRef.current?.focus()
        } catch {
          // ignore
        }
      })
    }
  }, [visible])

  return (
    <div
      onMouseDown={() => onFocusPane(session.sessionId)}
      onContextMenu={(e) => onContextMenu(e, session.sessionId)}
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        background: palette.background,
        borderLeft: paneRole === 'secondary' ? '2px solid var(--outline)' : undefined
      }}
    >
      {paneRole === 'secondary' && (
        <div
          style={{
            padding: '3px 10px',
            background: 'var(--surface)',
            borderBottom: '1px solid var(--outline-subtle)',
            fontSize: 11.5,
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            gap: 8
          }}
        >
          <span className={`status-dot ${session.status}`} />
          <strong>{session.label}</strong>
          <span className="mono">
            {session.username}@{session.host}
          </span>
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, padding: '6px 8px' }}>
        <div style={{ position: 'relative', width: '100%', height: '100%' }}>
          <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
          {/* 智能本地预测回显叠层：零侵入 xterm 缓冲，仅锚定在当前光标位置 */}
          <div
            ref={overlayRef}
            aria-hidden="true"
            style={{
              display: 'none',
              position: 'absolute',
              top: 0,
              left: 0,
              zIndex: 5,
              pointerEvents: 'none',
              alignItems: 'center',
              background: palette.background,
              color: palette.foreground,
              fontFamily: fontMeta.css,
              fontSize: snapshot.settings.terminalFontSize,
              whiteSpace: 'pre',
              willChange: 'transform'
            }}
          >
            <span
              ref={overlayTextRef}
              style={{
                borderBottom: `1px dotted ${palette.cursor}`,
                opacity: 0.92
              }}
            />
            <span
              ref={overlayCursorRef}
              style={{
                display: 'inline-block',
                background: palette.cursor,
                opacity: 0.75,
                flexShrink: 0
              }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export const TerminalPage: React.FC = () => {
  const {
    snapshot,
    t,
    activeScreen,
    terminalSessions,
    activeTerminalId,
    setActiveTerminalId,
    openTerminalForProfile,
    closeTerminalSession,
    reconnectTerminalSession,
    cancelTerminalReconnect,
    pushToast
  } = useApp()

  const [snippetMenuOpen, setSnippetMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [newTabMenuOpen, setNewTabMenuOpen] = useState(false)
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null)
  const [splitMenuOpen, setSplitMenuOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    sessionId: string
  } | null>(null)
  const [rttMap, setRttMap] = useState<Record<string, number | null>>({})

  const handleRttChange = useCallback((sessionId: string, rttMs: number | null) => {
    setRttMap((prev) => (prev[sessionId] === rttMs ? prev : { ...prev, [sessionId]: rttMs }))
  }, [])

  const helpersMapRef = useRef<
    Map<
      string,
      {
        copySelection: () => void
        pasteText: (text: string) => void
        clear: () => void
        focus: () => void
        findNext: (q: string) => void
        findPrev: (q: string) => void
        dumpBuffer: () => string
      }
    >
  >(new Map())

  const sshProfiles = useMemo(
    () => snapshot.profiles.filter((p) => p.connectionType === 'SSH'),
    [snapshot.profiles]
  )

  const currentId = useMemo(() => {
    if (activeTerminalId && terminalSessions.some((s) => s.sessionId === activeTerminalId)) {
      return activeTerminalId
    }
    return terminalSessions[0]?.sessionId ?? null
  }, [activeTerminalId, terminalSessions])

  const currentSession = terminalSessions.find((s) => s.sessionId === currentId) ?? null
  const currentRtt = currentId ? (rttMap[currentId] ?? null) : null

  const activeSplitId = useMemo(() => {
    if (!splitSessionId || splitSessionId === currentId) return null
    return terminalSessions.some((s) => s.sessionId === splitSessionId) ? splitSessionId : null
  }, [splitSessionId, currentId, terminalSessions])

  // 终端常用快捷键：Ctrl+Shift+F 搜索、Ctrl+Tab 切标签、Ctrl+W 关标签
  useEffect(() => {
    if (activeScreen !== 'terminal' || terminalSessions.length === 0) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
        e.preventDefault()
        setSearchOpen(true)
      } else if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        if (terminalSessions.length > 1 && currentId) {
          const idx = terminalSessions.findIndex((s) => s.sessionId === currentId)
          const nextIdx = (idx + 1) % terminalSessions.length
          setActiveTerminalId(terminalSessions[nextIdx].sessionId)
        }
      } else if (e.ctrlKey && !e.shiftKey && e.code === 'KeyW') {
        if (currentId) {
          e.preventDefault()
          void closeTerminalSession(currentId)
        }
      }
    }
    const closeMenu = (): void => setContextMenu(null)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('click', closeMenu)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('click', closeMenu)
    }
  }, [activeScreen, terminalSessions, currentId, setActiveTerminalId, closeTerminalSession])

  const registerHelpers = (
    sessionId: string,
    helpers: {
      copySelection: () => void
      pasteText: (text: string) => void
      clear: () => void
      focus: () => void
      findNext: (q: string) => void
      findPrev: (q: string) => void
      dumpBuffer: () => string
    }
  ): void => {
    helpersMapRef.current.set(sessionId, helpers)
  }

  const sendSnippet = (command: string, autoReturn: boolean): void => {
    if (!currentId) return
    const payload = autoReturn ? `${command}\n` : command
    window.havenApi.writeTerminal(currentId, payload)
    setSnippetMenuOpen(false)
    helpersMapRef.current.get(currentId)?.focus()
  }

  const handleExportLog = async (): Promise<void> => {
    if (!currentId || !currentSession) return
    const content = helpersMapRef.current.get(currentId)?.dumpBuffer() ?? ''
    const safeLabel = currentSession.label.replace(/[^a-zA-Z0-9_-]/g, '_') || 'session'
    const res = await window.havenApi.exportTerminalLog(
      `${safeLabel}-${new Date().toISOString().slice(0, 10)}.log`,
      content
    )
    if (res.saved) pushToast(t.logExported)
  }

  if (terminalSessions.length === 0) {
    return (
      <div className="page-container">
        <div className="page-header">
          <h1 className="page-title">{t.terminalTitle}</h1>
        </div>
        <div className="empty-state">
          <div className="empty-icon">
            <TerminalIcon size={28} />
          </div>
          <div className="empty-title">{t.noTerminalSessions}</div>
          <div className="empty-desc">{t.noTerminalHint}</div>
          {sshProfiles.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 8 }}>
              {sshProfiles.slice(0, 6).map((p) => (
                <button
                  key={p.id}
                  className="btn btn-secondary"
                  onClick={() => void openTerminalForProfile(p.id)}
                >
                  <TerminalIcon size={14} />
                  {p.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="page-container">
      {/* Multi-Tab Bar */}
      <div className="tabbar">
        {terminalSessions.map((s) => (
          <div
            key={s.sessionId}
            className={`tab ${s.sessionId === currentId ? 'active' : ''}`}
            onClick={() => setActiveTerminalId(s.sessionId)}
          >
            <span className={`status-dot ${s.status}`} />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {s.label}
            </span>
            <button
              className="btn btn-ghost btn-icon"
              style={{ padding: 2, marginLeft: 2 }}
              onClick={(e) => {
                e.stopPropagation()
                void closeTerminalSession(s.sessionId)
              }}
            >
              <X size={12} />
            </button>
          </div>
        ))}

        {/* Quick New Tab dropdown */}
        <div style={{ position: 'relative', marginLeft: 4 }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setNewTabMenuOpen((v) => !v)}
            title={t.newTab}
          >
            <Plus size={14} />
          </button>
          {newTabMenuOpen && (
            <div
              className="card"
              style={{
                position: 'fixed',
                top: 76,
                marginLeft: 0,
                zIndex: 400,
                minWidth: 210,
                padding: 6,
                boxShadow: 'var(--shadow-lg)'
              }}
            >
              {sshProfiles.map((p) => (
                <button
                  key={p.id}
                  className="btn btn-ghost btn-sm"
                  style={{ width: '100%', justifyContent: 'flex-start' }}
                  onClick={() => {
                    setNewTabMenuOpen(false)
                    void openTerminalForProfile(p.id)
                  }}
                >
                  <TerminalIcon size={13} />
                  <span>{p.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Session Toolbar */}
      {currentSession && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '6px 12px',
            background: 'var(--surface)',
            borderBottom: '1px solid var(--outline-subtle)',
            gap: 8,
            flexShrink: 0
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--text-muted)' }}>
            {currentSession.transport !== 'SSH' && (
              <span className={`badge badge-${currentSession.transport.toLowerCase()}`}>
                {currentSession.transport}
              </span>
            )}
            <span className="mono">
              {currentSession.username}@{currentSession.host}:{currentSession.port}
            </span>
            {currentSession.status === 'connected' && currentRtt !== null && (
              <span
                className="badge badge-muted mono"
                title={t.terminalLatencyTitle}
                style={{
                  gap: 4,
                  color:
                    currentRtt < 80
                      ? 'var(--success, #22c55e)'
                      : currentRtt < 180
                        ? 'var(--warning, #eab308)'
                        : '#f97316'
                }}
              >
                <Activity size={11} />
                {currentRtt}ms
              </span>
            )}
            {currentSession.activeForwards.filter((f) => f.active).length > 0 && (
              <span className="badge badge-ssh">
                <ArrowRightLeft size={11} />
                {currentSession.activeForwards.filter((f) => f.active).length}
              </span>
            )}
            {currentSession.status === 'reconnecting' && (
              <span style={{ color: 'var(--warning)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {t.reconnectingIn} (#{currentSession.reconnectAttempt ?? 1}
                {currentSession.reconnectCountdownSec ? ` · ${currentSession.reconnectCountdownSec}s` : ''})
                <button
                  className="btn btn-secondary btn-sm"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={() => void reconnectTerminalSession(currentSession.sessionId)}
                >
                  {t.reconnect}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={() => void cancelTerminalReconnect(currentSession.sessionId)}
                >
                  {t.cancelReconnect}
                </button>
              </span>
            )}
            {currentSession.status === 'error' && currentSession.errorMessage && (
              <span style={{ color: 'var(--error)' }}>{currentSession.errorMessage}</span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, position: 'relative' }}>
            {/* Snippets Dropdown */}
            <div style={{ position: 'relative' }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setSnippetMenuOpen((v) => !v)}
              >
                <Sparkles size={13} />
                <span>{t.snippets}</span>
                <ChevronDown size={13} />
              </button>
              {snippetMenuOpen && (
                <div
                  className="card"
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 4px)',
                    zIndex: 400,
                    minWidth: 260,
                    maxHeight: 320,
                    overflowY: 'auto',
                    padding: 6,
                    boxShadow: 'var(--shadow-lg)'
                  }}
                >
                  {snapshot.snippets.length === 0 ? (
                    <div style={{ padding: 10, color: 'var(--text-muted)', fontSize: 12 }}>
                      {t.none}
                    </div>
                  ) : (
                    snapshot.snippets.map((sn) => (
                      <button
                        key={sn.id}
                        className="btn btn-ghost btn-sm"
                        style={{
                          width: '100%',
                          justifyContent: 'space-between',
                          textAlign: 'left',
                          padding: '6px 8px'
                        }}
                        onClick={() => sendSnippet(sn.command, sn.autoReturn)}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, color: 'var(--text)' }}>{sn.name}</div>
                          <div
                            className="mono"
                            style={{
                              fontSize: 11,
                              color: 'var(--text-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              maxWidth: 210
                            }}
                          >
                            {sn.command}
                          </div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Split Pane Button */}
            <div style={{ position: 'relative' }}>
              {activeSplitId ? (
                <button
                  className="btn btn-tonal btn-sm"
                  onClick={() => setSplitSessionId(null)}
                >
                  <Columns2 size={13} />
                  <span>{t.closeSplit}</span>
                </button>
              ) : (
                <button
                  className="btn btn-ghost btn-sm"
                  title={t.splitPane}
                  disabled={terminalSessions.length < 2}
                  onClick={() => setSplitMenuOpen((v) => !v)}
                >
                  <Columns2 size={13} />
                </button>
              )}
              {splitMenuOpen && (
                <div
                  className="card"
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 4px)',
                    zIndex: 420,
                    minWidth: 210,
                    padding: 6,
                    boxShadow: 'var(--shadow-lg)'
                  }}
                >
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '4px 8px' }}>
                    {t.splitPickTarget}
                  </div>
                  {terminalSessions
                    .filter((s) => s.sessionId !== currentId)
                    .map((s) => (
                      <button
                        key={s.sessionId}
                        className="btn btn-ghost btn-sm"
                        style={{ width: '100%', justifyContent: 'flex-start' }}
                        onClick={() => {
                          setSplitSessionId(s.sessionId)
                          setSplitMenuOpen(false)
                        }}
                      >
                        <span className={`status-dot ${s.status}`} />
                        <span>{s.label}</span>
                      </button>
                    ))}
                </div>
              )}
            </div>

            <button
              className="btn btn-ghost btn-sm"
              title={t.exportLog}
              onClick={() => void handleExportLog()}
            >
              <Download size={13} />
            </button>
            <button
              className="btn btn-ghost btn-sm"
              title={t.copySelection}
              onClick={() => {
                if (currentId) {
                  helpersMapRef.current.get(currentId)?.copySelection()
                  pushToast(t.copied)
                }
              }}
            >
              <Copy size={13} />
            </button>
            <button
              className="btn btn-ghost btn-sm"
              title={t.pasteClipboard}
              onClick={async () => {
                if (!currentId) return
                const text = await navigator.clipboard.readText()
                if (text) helpersMapRef.current.get(currentId)?.pasteText(text)
              }}
            >
              <ClipboardPaste size={13} />
            </button>
            <button
              className="btn btn-ghost btn-sm"
              title={t.search}
              onClick={() => setSearchOpen((v) => !v)}
            >
              <Search size={13} />
            </button>
            <button
              className="btn btn-ghost btn-sm"
              title={t.clearTerminal}
              onClick={() => currentId && helpersMapRef.current.get(currentId)?.clear()}
            >
              <Trash2 size={13} />
            </button>
            {(currentSession.status === 'disconnected' || currentSession.status === 'error') && (
              <button
                className="btn btn-tonal btn-sm"
                onClick={() => void reconnectTerminalSession(currentSession.sessionId)}
              >
                <RefreshCw size={13} />
                {t.reconnect}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Search Bar */}
      {searchOpen && currentId && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 12px',
            background: 'var(--surface-variant)',
            borderBottom: '1px solid var(--outline-subtle)'
          }}
        >
          <input
            className="input"
            style={{ maxWidth: 280, padding: '4px 10px' }}
            autoFocus
            placeholder={t.searchTerminal}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              helpersMapRef.current.get(currentId)?.findNext(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (e.shiftKey) helpersMapRef.current.get(currentId)?.findPrev(searchQuery)
                else helpersMapRef.current.get(currentId)?.findNext(searchQuery)
              } else if (e.key === 'Escape') {
                setSearchOpen(false)
              }
            }}
          />
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => helpersMapRef.current.get(currentId)?.findPrev(searchQuery)}
          >
            ↑
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => helpersMapRef.current.get(currentId)?.findNext(searchQuery)}
          >
            ↓
          </button>
          <button className="btn btn-ghost btn-icon" onClick={() => setSearchOpen(false)}>
            <X size={14} />
          </button>
        </div>
      )}

      {/* Terminal Viewports (supports side-by-side Split Pane) */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, position: 'relative' }}>
        {terminalSessions.map((s) => {
          const isPrimary = s.sessionId === currentId
          const isSecondary = s.sessionId === activeSplitId
          return (
            <TerminalInstance
              key={s.sessionId}
              session={s}
              visible={isPrimary || isSecondary}
              paneRole={isSecondary ? 'secondary' : 'primary'}
              onFocusPane={(sid) => {
                if (sid !== currentId && sid !== activeSplitId) setActiveTerminalId(sid)
              }}
              onContextMenu={(e, sid) => {
                e.preventDefault()
                setContextMenu({ x: e.clientX, y: e.clientY, sessionId: sid })
              }}
              onRttChange={handleRttChange}
              onRegisterHelpers={registerHelpers}
            />
          )
        })}
      </div>

      {/* Terminal Right-Click Context Menu */}
      {contextMenu && (
        <div
          className="card"
          style={{
            position: 'fixed',
            left: Math.min(contextMenu.x, window.innerWidth - 190),
            top: Math.min(contextMenu.y, window.innerHeight - 210),
            zIndex: 1300,
            width: 180,
            padding: 6,
            boxShadow: 'var(--shadow-lg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="btn btn-ghost btn-sm"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => {
              helpersMapRef.current.get(contextMenu.sessionId)?.copySelection()
              pushToast(t.copied)
              setContextMenu(null)
            }}
          >
            <Copy size={13} /> {t.copySelection}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            style={{ justifyContent: 'flex-start' }}
            onClick={async () => {
              const txt = await navigator.clipboard.readText()
              if (txt) helpersMapRef.current.get(contextMenu.sessionId)?.pasteText(txt)
              setContextMenu(null)
            }}
          >
            <ClipboardPaste size={13} /> {t.pasteClipboard}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => {
              setSearchOpen(true)
              setContextMenu(null)
            }}
          >
            <Search size={13} /> {t.search}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => {
              helpersMapRef.current.get(contextMenu.sessionId)?.clear()
              setContextMenu(null)
            }}
          >
            <Trash2 size={13} /> {t.clearTerminal}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => {
              setContextMenu(null)
              void handleExportLog()
            }}
          >
            <Download size={13} /> {t.exportLog}
          </button>
        </div>
      )}
    </div>
  )
}
