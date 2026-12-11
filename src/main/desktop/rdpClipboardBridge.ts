import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { open as fsOpen, type FileHandle } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, dirname, extname, join, resolve as resolvePath } from 'path'
import type { RdpClipboardFileDescriptor, RdpLocalClipboardFilesSnapshot } from '@shared/types'

const CF_HDROP = 15
const GMEM_MOVEABLE = 0x0002
const GMEM_ZEROINIT = 0x0040
const GMEM_GHND = GMEM_MOVEABLE | GMEM_ZEROINIT
const DROPEFFECT_COPY = 1
const POLL_INTERVAL_MS = 250
const MAX_SCAN_DEPTH = 32
const MAX_SCAN_ENTRIES = 2000
const MAX_RETAINED_LOCAL_BATCHES = 6
const MAX_RETAINED_REMOTE_BATCHES = 3
const MAX_CACHED_READ_HANDLES = 4
const READ_HANDLE_IDLE_MS = 4000
const DEFAULT_REMOTE_STAGE_TTL_MS = 60 * 1000
const RETRY_DELETE_DELAY_MS = 15 * 1000
const STALE_STAGE_DIR_MS = 60 * 1000

const INVALID_WIN_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/g

// ----- 纯函数工具（导出以便单元测试） -----

export function sanitizeClipboardFileName(rawName: string): string {
  const parts = rawName.split(/[/\\]/)
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i].trim()
    if (seg.length > 0 && seg !== '.' && seg !== '..') {
      const cleaned = seg.replace(INVALID_WIN_FILENAME_RE, '_').replace(/^\.+$/, '_')
      if (cleaned.length > 0) return cleaned
    }
  }
  return 'unnamed_file'
}

export function sanitizeClipboardRelPath(relPath: string | undefined): string | undefined {
  if (!relPath) return undefined
  const parts = relPath
    .split(/[/\\]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
  if (parts.length > 0 && (parts[0] === '?' || parts[0] === '.')) {
    parts.shift()
  }
  if (parts.length > 0 && /^[A-Za-z]:$/.test(parts[0])) {
    parts.shift()
  }
  const cleaned = parts
    .map((seg) => seg.replace(INVALID_WIN_FILENAME_RE, '_').replace(/^\.+$/, '_'))
    .filter((seg) => seg.length > 0)
  return cleaned.length > 0 ? cleaned.join('\\') : undefined
}

/**
 * 构造 Win32 DROPFILES (CF_HDROP) 内存块（UTF-16LE，双空终止）
 * 结构布局（20 字节固定头）：pFiles(u32=20), pt.x(i32=0), pt.y(i32=0), fNC(u32=0), fWide(u32=1)
 */
export function buildDropFilesBuffer(filePaths: string[]): Buffer {
  const header = Buffer.alloc(20)
  header.writeUInt32LE(20, 0)
  header.writeInt32LE(0, 4)
  header.writeInt32LE(0, 8)
  header.writeUInt32LE(0, 12)
  header.writeUInt32LE(1, 16)

  const normalized = filePaths
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => p.replace(/\//g, '\\'))

  const chunks: Buffer[] = [header]
  for (const p of normalized) {
    chunks.push(Buffer.from(`${p}\0`, 'utf16le'))
  }
  // 额外结尾双空终止符
  chunks.push(Buffer.from([0x00, 0x00]))
  return Buffer.concat(chunks)
}

/**
 * 解析 Win32 DROPFILES 内存块，返回文件路径数组（支持 UTF-16LE 与 ANSI）
 */
export function parseDropFilesBuffer(buf: Buffer): string[] {
  if (buf.length < 22) return []
  const pFiles = buf.readUInt32LE(0)
  const fWide = buf.readUInt32LE(16) !== 0
  if (pFiles < 20 || pFiles >= buf.length) return []

  const payload = buf.subarray(pFiles)
  const raw = fWide ? payload.toString('utf16le') : payload.toString('latin1')
  const out: string[] = []
  for (const part of raw.split('\0')) {
    if (part.length === 0) break
    out.push(part)
  }
  return out
}

export interface ScannedLocalFiles {
  descriptors: RdpClipboardFileDescriptor[]
  localPaths: Array<string | null>
}

/**
 * 扫描本地文件/目录绝对路径列表，生成符合 MS-RDPECLIP 规范的 FileInfo 列表与一一对应的磁盘路径
 */
export function scanLocalPathsForRdp(
  inputPaths: string[],
  options?: { maxDepth?: number; maxEntries?: number }
): ScannedLocalFiles {
  const maxDepth = options?.maxDepth ?? MAX_SCAN_DEPTH
  const maxEntries = options?.maxEntries ?? MAX_SCAN_ENTRIES
  const descriptors: RdpClipboardFileDescriptor[] = []
  const localPaths: Array<string | null> = []
  const seenRoots = new Set<string>()

  const pushEntry = (
    absPath: string,
    relDir: string | undefined,
    depth: number,
    isRoot: boolean
  ): void => {
    if (descriptors.length >= maxEntries) return
    let stat
    try {
      stat = isRoot ? statSync(absPath) : lstatSync(absPath)
    } catch {
      return
    }
    if (!isRoot && stat.isSymbolicLink()) {
      return
    }

    const name = basename(absPath)
    if (!name) return

    if (stat.isDirectory()) {
      descriptors.push({
        name,
        path: relDir,
        size: 0,
        lastModified: Math.round(stat.mtimeMs || 0),
        isDirectory: true
      })
      localPaths.push(null)

      if (depth >= maxDepth) return
      let children: string[]
      try {
        children = readdirSync(absPath)
      } catch {
        return
      }
      const nextRelDir = relDir ? `${relDir}\\${name}` : name
      for (const child of children) {
        if (descriptors.length >= maxEntries) break
        pushEntry(join(absPath, child), nextRelDir, depth + 1, false)
      }
      return
    }

    if (stat.isFile()) {
      descriptors.push({
        name,
        path: relDir,
        size: stat.size,
        lastModified: Math.round(stat.mtimeMs || 0),
        isDirectory: false
      })
      localPaths.push(absPath)
    }
  }

  for (const raw of inputPaths) {
    if (descriptors.length >= maxEntries) break
    const abs = resolvePath(raw)
    const key = abs.toLowerCase()
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    if (!existsSync(abs)) continue
    pushEntry(abs, undefined, 0, true)
  }

  return { descriptors, localPaths }
}

/**
 * 从远程复制的 FileInfo 列表计算应当写入本机 CF_HDROP 的顶层路径列表，
 * 避免既放文件夹又放子文件导致资源管理器重复粘贴。
 */
export function resolveTopLevelStagePaths(
  batchDir: string,
  descriptors: RdpClipboardFileDescriptor[]
): string[] {
  const topNames: string[] = []
  const seen = new Set<string>()
  const baseResolved = resolvePath(batchDir)

  for (const item of descriptors) {
    const safePath = sanitizeClipboardRelPath(item.path)
    const safeName = sanitizeClipboardFileName(item.name)
    const topName = safePath ? safePath.split('\\')[0] : safeName
    if (!topName) continue
    const key = topName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const candidate = resolvePath(baseResolved, topName)
    if (
      candidate !== baseResolved &&
      (candidate.startsWith(baseResolved + '\\') || candidate.startsWith(baseResolved + '/')) &&
      existsSync(candidate)
    ) {
      topNames.push(candidate)
    }
  }

  return topNames
}

function resolveSafePathInsideDir(
  baseDir: string,
  relPath: string | undefined,
  fileName: string
): string {
  const baseResolved = resolvePath(baseDir)
  const safePath = sanitizeClipboardRelPath(relPath)
  const safeName = sanitizeClipboardFileName(fileName)
  const segments = safePath ? [...safePath.split('\\'), safeName] : [safeName]
  const resolved = resolvePath(baseResolved, ...segments)
  if (
    resolved === baseResolved ||
    (!resolved.startsWith(baseResolved + '\\') && !resolved.startsWith(baseResolved + '/'))
  ) {
    return join(baseResolved, safeName)
  }
  return resolved
}

function buildUniqueFilePath(dir: string, fileName: string): string {
  const safeName = sanitizeClipboardFileName(fileName)
  let candidate = join(dir, safeName)
  if (!existsSync(candidate)) return candidate
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  for (let i = 1; i < 10_000; i++) {
    candidate = join(dir, `${stem} (${i})${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  return join(dir, `${stem}-${Date.now()}${ext}`)
}

// ----- Win32 原生剪贴板 API 绑定 -----

interface Win32ClipboardBindings {
  GetClipboardSequenceNumber: () => number
  IsClipboardFormatAvailable: (format: number) => number
  OpenClipboard: (hwnd: number | bigint) => number
  CloseClipboard: () => number
  EmptyClipboard: () => number
  GetClipboardData: (format: number) => number | bigint
  SetClipboardData: (format: number, hMem: number | bigint) => number | bigint
  RegisterClipboardFormatW: (name: string) => number
  DragQueryFileW: (hDrop: number | bigint, iFile: number, buf: Buffer | null, cch: number) => number
  GlobalAlloc: (flags: number, bytes: number) => number | bigint
  GlobalLock: (hMem: number | bigint) => number | bigint
  GlobalUnlock: (hMem: number | bigint) => number
  GlobalFree: (hMem: number | bigint) => number | bigint
  RtlMoveMemory: (dest: number | bigint, src: Buffer, len: number) => void
  preferredDropEffectFormat: number
}

function loadWin32ClipboardBindings(): Win32ClipboardBindings | null {
  if (process.platform !== 'win32') return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi') as typeof import('koffi')
    const user32 = koffi.load('user32.dll')
    const shell32 = koffi.load('shell32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const ntdll = koffi.load('ntdll.dll')

    const RegisterClipboardFormatW = user32.func(
      'uint32_t __stdcall RegisterClipboardFormatW(const char16_t* lpszFormat)'
    ) as (name: string) => number

    return {
      GetClipboardSequenceNumber: user32.func(
        'uint32_t __stdcall GetClipboardSequenceNumber()'
      ) as () => number,
      IsClipboardFormatAvailable: user32.func(
        'int __stdcall IsClipboardFormatAvailable(uint32_t format)'
      ) as (format: number) => number,
      OpenClipboard: user32.func(
        'int __stdcall OpenClipboard(uintptr_t hWndNewOwner)'
      ) as (hwnd: number | bigint) => number,
      CloseClipboard: user32.func('int __stdcall CloseClipboard()') as () => number,
      EmptyClipboard: user32.func('int __stdcall EmptyClipboard()') as () => number,
      GetClipboardData: user32.func(
        'uintptr_t __stdcall GetClipboardData(uint32_t uFormat)'
      ) as (format: number) => number | bigint,
      SetClipboardData: user32.func(
        'uintptr_t __stdcall SetClipboardData(uint32_t uFormat, uintptr_t hMem)'
      ) as (format: number, hMem: number | bigint) => number | bigint,
      RegisterClipboardFormatW,
      DragQueryFileW: shell32.func(
        'uint32_t __stdcall DragQueryFileW(uintptr_t hDrop, uint32_t iFile, void* lpszFile, uint32_t cch)'
      ) as (hDrop: number | bigint, iFile: number, buf: Buffer | null, cch: number) => number,
      GlobalAlloc: kernel32.func(
        'uintptr_t __stdcall GlobalAlloc(uint32_t uFlags, size_t dwBytes)'
      ) as (flags: number, bytes: number) => number | bigint,
      GlobalLock: kernel32.func(
        'uintptr_t __stdcall GlobalLock(uintptr_t hMem)'
      ) as (hMem: number | bigint) => number | bigint,
      GlobalUnlock: kernel32.func('int __stdcall GlobalUnlock(uintptr_t hMem)') as (
        hMem: number | bigint
      ) => number,
      GlobalFree: kernel32.func('uintptr_t __stdcall GlobalFree(uintptr_t hMem)') as (
        hMem: number | bigint
      ) => number | bigint,
      RtlMoveMemory: ntdll.func(
        'void __stdcall RtlMoveMemory(uintptr_t Destination, const void* Source, size_t Length)'
      ) as (dest: number | bigint, src: Buffer, len: number) => void,
      preferredDropEffectFormat: RegisterClipboardFormatW('Preferred DropEffect')
    }
  } catch {
    return null
  }
}

function isNonZeroHandle(h: number | bigint): boolean {
  return typeof h === 'bigint' ? h !== 0n : h !== 0
}

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(arr, 0, 0, ms)
}

interface LocalUploadBatch {
  batchId: string
  descriptors: RdpClipboardFileDescriptor[]
  localPaths: Array<string | null>
  createdAt: number
}

interface CachedReadHandle {
  handle: FileHandle
  timer: ReturnType<typeof setTimeout>
}

interface RemoteStageBatch {
  batchId: string
  sessionId: string
  batchDir: string
  descriptors: RdpClipboardFileDescriptor[]
  fileTargetPaths: Array<string | null>
  writeHandles: Map<number, FileHandle>
  completedFiles: Set<number>
  createdAt: number
  committed: boolean
  clipboardSeq?: number
  expireTimer?: ReturnType<typeof setTimeout>
}

export interface RdpClipboardBridgeOptions {
  stageRootDir?: string
  disableNativeWin32?: boolean
  /** 远程同步到本地临时目录后的有效时长（毫秒），超时自动删除临时文件，默认 60 秒 */
  remoteStageTtlMs?: number
}

/**
 * Windows 原生文件剪贴板 (CF_HDROP) 与 RDP CLIPRDR 双向桥接管理器
 */
export class RdpClipboardBridge extends EventEmitter {
  private readonly win32: Win32ClipboardBindings | null
  private readonly stageRootDir: string
  private readonly remoteStageTtlMs: number
  private ownerHwnd: bigint = 0n

  private readonly activeSessions = new Set<string>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private lastObservedSeq = -1
  private lastClipboardHadFiles = false
  private lastSelfWrittenSeq = -1
  private lastSelfWrittenSessionId: string | undefined
  private latestSnapshot: RdpLocalClipboardFilesSnapshot = { seq: 0, hasFiles: false }

  private readonly localBatches = new Map<string, LocalUploadBatch>()
  private readonly readHandleCache = new Map<string, CachedReadHandle>()
  private readonly remoteBatches = new Map<string, RemoteStageBatch>()
  private readonly remoteBatchOrder: string[] = []
  private readonly pendingCleanupTimers = new Set<ReturnType<typeof setTimeout>>()

  constructor(options?: RdpClipboardBridgeOptions) {
    super()
    this.win32 = options?.disableNativeWin32 ? null : loadWin32ClipboardBindings()
    this.stageRootDir = options?.stageRootDir ?? join(tmpdir(), 'havenx-rdp-clipboard')
    this.remoteStageTtlMs = Math.max(0, options?.remoteStageTtlMs ?? DEFAULT_REMOTE_STAGE_TTL_MS)
    this.cleanupStaleStageDirs()
  }

  isNativeSupported(): boolean {
    return this.win32 !== null
  }

  setOwnerWindowHandle(nativeHandle: Buffer | null): void {
    if (!nativeHandle || nativeHandle.length < 4) {
      this.ownerHwnd = 0n
      return
    }
    this.ownerHwnd =
      nativeHandle.length >= 8
        ? nativeHandle.readBigUInt64LE(0)
        : BigInt(nativeHandle.readUInt32LE(0))
  }

  setSessionMonitoring(sessionId: string, active: boolean): void {
    if (active) {
      this.activeSessions.add(sessionId)
      this.ensurePolling()
    } else {
      this.activeSessions.delete(sessionId)
      if (this.activeSessions.size === 0) {
        this.stopPolling()
      }
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer || !this.win32) return
    this.pollClipboardNow(false)
    this.pollTimer = setInterval(() => {
      this.pollClipboardNow(false)
    }, POLL_INTERVAL_MS)
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /**
   * 检查本机 Windows 剪贴板序列号是否变化；若变化则同步更新文件快照并广播事件
   */
  pollClipboardNow(forceEmit = false): RdpLocalClipboardFilesSnapshot {
    if (!this.win32) {
      return this.latestSnapshot
    }

    const seq = this.win32.GetClipboardSequenceNumber()
    if (!forceEmit && seq === this.lastObservedSeq) {
      return this.latestSnapshot
    }
    this.lastObservedSeq = seq

    const hasFilesFormat = this.win32.IsClipboardFormatAvailable(CF_HDROP) !== 0
    if (!hasFilesFormat) {
      const hadFilesBefore = this.lastClipboardHadFiles
      this.lastClipboardHadFiles = false
      this.latestSnapshot = { seq, hasFiles: false }
      if (hadFilesBefore || forceEmit) {
        this.emit('local-clipboard-change', this.latestSnapshot)
      }
      return this.latestSnapshot
    }

    const paths = this.readClipboardFilePaths()
    if (paths.length === 0) {
      const hadFilesBefore = this.lastClipboardHadFiles
      this.lastClipboardHadFiles = false
      this.latestSnapshot = { seq, hasFiles: false }
      if (hadFilesBefore || forceEmit) {
        this.emit('local-clipboard-change', this.latestSnapshot)
      }
      return this.latestSnapshot
    }

    const staged = this.stageLocalPaths(paths)
    if (staged.files.length === 0) {
      const hadFilesBefore = this.lastClipboardHadFiles
      this.lastClipboardHadFiles = false
      this.latestSnapshot = { seq, hasFiles: false }
      if (hadFilesBefore || forceEmit) {
        this.emit('local-clipboard-change', this.latestSnapshot)
      }
      return this.latestSnapshot
    }

    const sourceSessionId =
      seq === this.lastSelfWrittenSeq ? this.lastSelfWrittenSessionId : undefined

    this.lastClipboardHadFiles = true
    this.latestSnapshot = {
      seq,
      hasFiles: true,
      batchId: staged.batchId,
      files: staged.files,
      sourceSessionId
    }
    this.emit('local-clipboard-change', this.latestSnapshot)
    return this.latestSnapshot
  }

  getLocalClipboardSnapshot(): RdpLocalClipboardFilesSnapshot {
    if (this.win32) {
      this.pollClipboardNow(false)
    }
    return this.latestSnapshot
  }

  private openClipboardWithRetry(): boolean {
    if (!this.win32) return false
    const hwnd = this.ownerHwnd
    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.win32.OpenClipboard(hwnd) !== 0) {
        return true
      }
      if (attempt < 3) {
        sleepSync(15)
      }
    }
    // 部分情况下传入 0 句柄可作为回退打开剪贴板读取
    return hwnd !== 0n ? this.win32.OpenClipboard(0n) !== 0 : false
  }

  private readClipboardFilePaths(): string[] {
    if (!this.win32) return []
    if (!this.openClipboardWithRetry()) return []
    try {
      const hDrop = this.win32.GetClipboardData(CF_HDROP)
      if (!isNonZeroHandle(hDrop)) return []

      const count = this.win32.DragQueryFileW(hDrop, 0xffffffff, null, 0)
      if (!count || count > MAX_SCAN_ENTRIES) return []

      const paths: string[] = []
      for (let i = 0; i < count; i++) {
        const charLen = this.win32.DragQueryFileW(hDrop, i, null, 0)
        if (!charLen) continue
        const buf = Buffer.alloc((charLen + 1) * 2)
        const copied = this.win32.DragQueryFileW(hDrop, i, buf, charLen + 1)
        if (copied > 0) {
          paths.push(buf.subarray(0, copied * 2).toString('utf16le'))
        }
      }
      return paths
    } finally {
      this.win32.CloseClipboard()
    }
  }

  private allocGlobalBuffer(data: Buffer): number | bigint {
    if (!this.win32) return 0
    const hMem = this.win32.GlobalAlloc(GMEM_GHND, data.length)
    if (!isNonZeroHandle(hMem)) return 0
    const ptr = this.win32.GlobalLock(hMem)
    if (!isNonZeroHandle(ptr)) {
      this.win32.GlobalFree(hMem)
      return 0
    }
    try {
      this.win32.RtlMoveMemory(ptr, data, data.length)
    } finally {
      this.win32.GlobalUnlock(hMem)
    }
    return hMem
  }

  /**
   * 将本地文件路径列表写入 Windows 系统剪贴板 (CF_HDROP + Preferred DropEffect=COPY)
   */
  writeClipboardFilePaths(filePaths: string[], sourceSessionId?: string): { ok: boolean; seq: number } {
    if (!this.win32 || filePaths.length === 0) {
      return { ok: false, seq: this.lastObservedSeq }
    }

    const dropBuf = buildDropFilesBuffer(filePaths)
    const hDrop = this.allocGlobalBuffer(dropBuf)
    if (!isNonZeroHandle(hDrop)) {
      return { ok: false, seq: this.lastObservedSeq }
    }

    let hDropOwnedByOs = false
    let hEffect: number | bigint = 0
    let hEffectOwnedByOs = false

    if (this.win32.preferredDropEffectFormat > 0) {
      const effectBuf = Buffer.alloc(4)
      effectBuf.writeUInt32LE(DROPEFFECT_COPY, 0)
      hEffect = this.allocGlobalBuffer(effectBuf)
    }

    if (!this.openClipboardWithRetry()) {
      this.win32.GlobalFree(hDrop)
      if (isNonZeroHandle(hEffect)) this.win32.GlobalFree(hEffect)
      return { ok: false, seq: this.lastObservedSeq }
    }

    try {
      if (this.win32.EmptyClipboard() === 0) {
        return { ok: false, seq: this.lastObservedSeq }
      }
      const setRes = this.win32.SetClipboardData(CF_HDROP, hDrop)
      if (!isNonZeroHandle(setRes)) {
        return { ok: false, seq: this.lastObservedSeq }
      }
      hDropOwnedByOs = true

      if (this.win32.preferredDropEffectFormat > 0 && isNonZeroHandle(hEffect)) {
        const effRes = this.win32.SetClipboardData(this.win32.preferredDropEffectFormat, hEffect)
        if (isNonZeroHandle(effRes)) {
          hEffectOwnedByOs = true
        }
      }
    } finally {
      this.win32.CloseClipboard()
      if (!hDropOwnedByOs) {
        this.win32.GlobalFree(hDrop)
      }
      if (isNonZeroHandle(hEffect) && !hEffectOwnedByOs) {
        this.win32.GlobalFree(hEffect)
      }
    }

    const seq = this.win32.GetClipboardSequenceNumber()
    this.lastSelfWrittenSeq = seq
    this.lastSelfWrittenSessionId = sourceSessionId
    this.lastObservedSeq = seq
    this.lastClipboardHadFiles = true

    // 同时建立本地批次，便于跨 RDP 会话（服务器 A → 服务器 B）切换标签页时无缝粘贴
    const staged = this.stageLocalPaths(filePaths)
    this.latestSnapshot = {
      seq,
      hasFiles: true,
      batchId: staged.batchId,
      files: staged.files,
      sourceSessionId
    }

    return { ok: true, seq }
  }

  // ----- 本地 → 远程：本地文件扫描与按需分块读取 -----

  stageLocalPaths(inputPaths: string[]): { batchId: string; files: RdpClipboardFileDescriptor[] } {
    const { descriptors, localPaths } = scanLocalPathsForRdp(inputPaths)
    const batchId = `up-${Date.now()}-${randomUUID().slice(0, 8)}`
    this.localBatches.set(batchId, {
      batchId,
      descriptors,
      localPaths,
      createdAt: Date.now()
    })

    // 限制保留的上传批次数量，防止内存无限增长
    if (this.localBatches.size > MAX_RETAINED_LOCAL_BATCHES) {
      const oldestKey = this.localBatches.keys().next().value
      if (oldestKey && oldestKey !== batchId) {
        this.localBatches.delete(oldestKey)
      }
    }

    return { batchId, files: descriptors }
  }

  private async acquireReadHandle(filePath: string): Promise<FileHandle> {
    const existing = this.readHandleCache.get(filePath)
    if (existing) {
      clearTimeout(existing.timer)
      existing.timer = setTimeout(() => {
        void this.releaseReadHandle(filePath)
      }, READ_HANDLE_IDLE_MS)
      // 刷新 LRU 顺序
      this.readHandleCache.delete(filePath)
      this.readHandleCache.set(filePath, existing)
      return existing.handle
    }

    if (this.readHandleCache.size >= MAX_CACHED_READ_HANDLES) {
      const oldestPath = this.readHandleCache.keys().next().value
      if (oldestPath) {
        await this.releaseReadHandle(oldestPath)
      }
    }

    const handle = await fsOpen(filePath, 'r')
    const timer = setTimeout(() => {
      void this.releaseReadHandle(filePath)
    }, READ_HANDLE_IDLE_MS)
    this.readHandleCache.set(filePath, { handle, timer })
    return handle
  }

  private async releaseReadHandle(filePath: string): Promise<void> {
    const entry = this.readHandleCache.get(filePath)
    if (!entry) return
    this.readHandleCache.delete(filePath)
    clearTimeout(entry.timer)
    try {
      await entry.handle.close()
    } catch {
      // ignore
    }
  }

  async readStagedFileChunk(
    batchId: string,
    fileIndex: number,
    position: number,
    length: number
  ): Promise<Uint8Array> {
    const batch = this.localBatches.get(batchId)
    if (!batch) {
      throw new Error(`Upload batch not found: ${batchId}`)
    }
    const filePath = batch.localPaths[fileIndex]
    if (!filePath) {
      throw new Error(`No local file for index ${fileIndex}`)
    }
    if (length <= 0) {
      return new Uint8Array(0)
    }

    const handle = await this.acquireReadHandle(filePath)
    const buf = Buffer.allocUnsafe(length)
    try {
      const { bytesRead } = await handle.read(buf, 0, length, position)
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
    } catch (err) {
      await this.releaseReadHandle(filePath)
      throw err
    }
  }

  // ----- 远程 → 本地：流式分块落盘并提交至 Windows 剪贴板 -----

  beginRemoteStageBatch(
    sessionId: string,
    descriptors: RdpClipboardFileDescriptor[]
  ): { batchId: string; batchDir: string } {
    mkdirSync(this.stageRootDir, { recursive: true })
    const batchId = `dn-${Date.now()}-${randomUUID().slice(0, 8)}`
    const batchDir = join(this.stageRootDir, batchId)
    mkdirSync(batchDir, { recursive: true })

    const fileTargetPaths: Array<string | null> = []

    for (const item of descriptors) {
      const targetPath = resolveSafePathInsideDir(batchDir, item.path, item.name)
      if (item.isDirectory) {
        mkdirSync(targetPath, { recursive: true })
        fileTargetPaths.push(null)
      } else {
        mkdirSync(dirname(targetPath), { recursive: true })
        fileTargetPaths.push(targetPath)
      }
    }

    const batch: RemoteStageBatch = {
      batchId,
      sessionId,
      batchDir,
      descriptors,
      fileTargetPaths,
      writeHandles: new Map(),
      completedFiles: new Set(),
      createdAt: Date.now(),
      committed: false
    }

    this.remoteBatches.set(batchId, batch)
    this.remoteBatchOrder.push(batchId)
    return { batchId, batchDir }
  }

  async writeRemoteStageChunk(
    batchId: string,
    fileIndex: number,
    offset: number,
    chunk: Uint8Array
  ): Promise<void> {
    const batch = this.remoteBatches.get(batchId)
    if (!batch) {
      throw new Error(`Remote stage batch not found: ${batchId}`)
    }
    const targetPath = batch.fileTargetPaths[fileIndex]
    if (!targetPath) {
      throw new Error(`Invalid file index for remote stage: ${fileIndex}`)
    }

    let handle = batch.writeHandles.get(fileIndex)
    if (!handle) {
      mkdirSync(dirname(targetPath), { recursive: true })
      handle = await fsOpen(targetPath, 'w')
      batch.writeHandles.set(fileIndex, handle)
    }
    if (chunk.byteLength > 0) {
      await handle.write(chunk, 0, chunk.byteLength, offset)
    }
  }

  async finishRemoteStageFile(
    batchId: string,
    fileIndex: number,
    lastModified?: number
  ): Promise<string | null> {
    const batch = this.remoteBatches.get(batchId)
    if (!batch) return null
    const targetPath = batch.fileTargetPaths[fileIndex]
    if (!targetPath) return null

    const handle = batch.writeHandles.get(fileIndex)
    if (handle) {
      batch.writeHandles.delete(fileIndex)
      try {
        await handle.close()
      } catch {
        // ignore
      }
    } else if (!existsSync(targetPath)) {
      // 0 字节空文件不会触发 RANGE 写入，直接创建空文件
      mkdirSync(dirname(targetPath), { recursive: true })
      writeFileSync(targetPath, Buffer.alloc(0))
    }

    if (lastModified && lastModified > 0 && Number.isFinite(lastModified)) {
      try {
        const dt = new Date(lastModified)
        utimesSync(targetPath, dt, dt)
      } catch {
        // ignore timestamp restore errors
      }
    }

    batch.completedFiles.add(fileIndex)
    return targetPath
  }

  async commitRemoteStageToClipboard(
    batchId: string
  ): Promise<{ ok: boolean; paths: string[]; seq: number }> {
    const batch = this.remoteBatches.get(batchId)
    if (!batch) {
      return { ok: false, paths: [], seq: this.lastObservedSeq }
    }

    await this.closeBatchWriteHandles(batch)
    batch.committed = true

    const topLevelPaths = resolveTopLevelStagePaths(batch.batchDir, batch.descriptors)
    if (topLevelPaths.length === 0) {
      return { ok: false, paths: [], seq: this.lastObservedSeq }
    }

    const res = this.writeClipboardFilePaths(topLevelPaths, batch.sessionId)
    batch.clipboardSeq = res.ok ? res.seq : undefined
    this.scheduleRemoteBatchExpiry(batch)
    this.pruneOldRemoteBatches(batchId)
    return { ok: res.ok, paths: topLevelPaths, seq: res.seq }
  }

  async abortRemoteStageBatch(batchId: string): Promise<void> {
    const batch = this.remoteBatches.get(batchId)
    if (!batch) return
    if (batch.expireTimer) {
      clearTimeout(batch.expireTimer)
      batch.expireTimer = undefined
    }
    this.remoteBatches.delete(batchId)
    const idx = this.remoteBatchOrder.indexOf(batchId)
    if (idx >= 0) this.remoteBatchOrder.splice(idx, 1)

    await this.closeBatchWriteHandles(batch)
    this.removeStageDirWithRetry(batch.batchDir)
  }

  private scheduleRemoteBatchExpiry(batch: RemoteStageBatch): void {
    if (batch.expireTimer) {
      clearTimeout(batch.expireTimer)
      batch.expireTimer = undefined
    }
    if (this.remoteStageTtlMs <= 0) return
    batch.expireTimer = setTimeout(() => {
      batch.expireTimer = undefined
      void this.expireRemoteStageBatch(batch.batchId)
    }, this.remoteStageTtlMs)
  }

  private async expireRemoteStageBatch(batchId: string): Promise<void> {
    const batch = this.remoteBatches.get(batchId)
    if (!batch) return
    if (batch.expireTimer) {
      clearTimeout(batch.expireTimer)
      batch.expireTimer = undefined
    }
    this.remoteBatches.delete(batchId)
    const idx = this.remoteBatchOrder.indexOf(batchId)
    if (idx >= 0) this.remoteBatchOrder.splice(idx, 1)

    // 仅当系统剪贴板仍指向本批次写入的临时文件时才清空剪贴板，绝不影响用户之后复制的新内容
    if (
      this.win32 &&
      batch.clipboardSeq !== undefined &&
      this.win32.GetClipboardSequenceNumber() === batch.clipboardSeq
    ) {
      if (this.openClipboardWithRetry()) {
        try {
          this.win32.EmptyClipboard()
        } finally {
          this.win32.CloseClipboard()
        }
        const newSeq = this.win32.GetClipboardSequenceNumber()
        this.lastObservedSeq = newSeq
        this.lastClipboardHadFiles = false
        this.latestSnapshot = { seq: newSeq, hasFiles: false }
      }
    }

    await this.closeBatchWriteHandles(batch)
    this.removeStageDirWithRetry(batch.batchDir)
  }

  private removeStageDirWithRetry(dirPath: string, retriesLeft = 4): void {
    try {
      if (existsSync(dirPath)) {
        rmSync(dirPath, { recursive: true, force: true })
      }
    } catch {
      // 文件可能正被资源管理器粘贴占用，稍后延迟重试删除，不中断正在进行的粘贴
      if (retriesLeft > 0) {
        const timer = setTimeout(() => {
          this.pendingCleanupTimers.delete(timer)
          this.removeStageDirWithRetry(dirPath, retriesLeft - 1)
        }, RETRY_DELETE_DELAY_MS)
        this.pendingCleanupTimers.add(timer)
      }
    }
  }

  getStagedRemoteFilePath(batchId: string, fileIndex: number): string | null {
    const batch = this.remoteBatches.get(batchId)
    if (!batch || !batch.completedFiles.has(fileIndex)) return null
    const p = batch.fileTargetPaths[fileIndex]
    return p && existsSync(p) ? p : null
  }

  copyStagedRemoteFile(
    batchId: string,
    fileIndex: number,
    destDir: string,
    preserveRelPath: boolean
  ): { saved: boolean; filePath?: string } {
    const batch = this.remoteBatches.get(batchId)
    if (!batch || !batch.completedFiles.has(fileIndex)) {
      return { saved: false }
    }
    const srcPath = batch.fileTargetPaths[fileIndex]
    const desc = batch.descriptors[fileIndex]
    if (!srcPath || !desc || !existsSync(srcPath)) {
      return { saved: false }
    }

    const baseDir = resolvePath(destDir)
    let targetDir = baseDir
    if (preserveRelPath && desc.path) {
      const safeRel = sanitizeClipboardRelPath(desc.path)
      if (safeRel) {
        const sub = resolvePath(baseDir, ...safeRel.split('\\'))
        if (sub === baseDir || sub.startsWith(baseDir + '\\') || sub.startsWith(baseDir + '/')) {
          targetDir = sub
        }
      }
    }
    mkdirSync(targetDir, { recursive: true })
    const destPath = buildUniqueFilePath(targetDir, desc.name)
    copyFileSync(srcPath, destPath)
    return { saved: true, filePath: destPath }
  }

  private async closeBatchWriteHandles(batch: RemoteStageBatch): Promise<void> {
    const handles = Array.from(batch.writeHandles.values())
    batch.writeHandles.clear()
    await Promise.all(
      handles.map(async (h) => {
        try {
          await h.close()
        } catch {
          // ignore
        }
      })
    )
  }

  private pruneOldRemoteBatches(keepBatchId: string): void {
    while (this.remoteBatchOrder.length > MAX_RETAINED_REMOTE_BATCHES) {
      const oldestId = this.remoteBatchOrder[0]
      if (!oldestId || oldestId === keepBatchId) break
      this.remoteBatchOrder.shift()
      const oldBatch = this.remoteBatches.get(oldestId)
      if (!oldBatch) continue
      if (oldBatch.expireTimer) {
        clearTimeout(oldBatch.expireTimer)
        oldBatch.expireTimer = undefined
      }
      this.remoteBatches.delete(oldestId)
      void this.closeBatchWriteHandles(oldBatch).finally(() => {
        this.removeStageDirWithRetry(oldBatch.batchDir)
      })
    }
  }

  private cleanupStaleStageDirs(): void {
    try {
      if (!existsSync(this.stageRootDir)) return
      const now = Date.now()
      for (const entry of readdirSync(this.stageRootDir)) {
        const full = join(this.stageRootDir, entry)
        try {
          const st = statSync(full)
          if (now - st.mtimeMs > STALE_STAGE_DIR_MS) {
            rmSync(full, { recursive: true, force: true })
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.stopPolling()
    this.activeSessions.clear()

    for (const [filePath, entry] of this.readHandleCache.entries()) {
      clearTimeout(entry.timer)
      void entry.handle.close().catch(() => {})
      this.readHandleCache.delete(filePath)
    }

    for (const timer of this.pendingCleanupTimers) {
      clearTimeout(timer)
    }
    this.pendingCleanupTimers.clear()

    for (const batch of this.remoteBatches.values()) {
      if (batch.expireTimer) {
        clearTimeout(batch.expireTimer)
        batch.expireTimer = undefined
      }
      void this.closeBatchWriteHandles(batch).finally(() => {
        try {
          if (existsSync(batch.batchDir)) {
            rmSync(batch.batchDir, { recursive: true, force: true })
          }
        } catch {
          // ignore
        }
      })
    }
    this.localBatches.clear()
    this.remoteBatches.clear()
    this.remoteBatchOrder.length = 0
  }
}
