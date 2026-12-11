import type { FileTransferProvider, Session } from '@devolutions/iron-remote-desktop'
import {
  FileContentsFlags,
  fileContentsRequestCallback,
  fileContentsResponseCallback,
  filesAvailableCallback,
  initiateFileCopy,
  lockCallback,
  locksExpiredCallback,
  requestFileContents,
  submitFileContents,
  unlockCallback,
  type FileInfo
} from '@devolutions/iron-remote-desktop-rdp'
import { RDP_AUTO_SYNC_DEFAULT_MB, type RdpClipboardFileDescriptor } from '@shared/types'

export const RDP_AUTO_SYNC_MAX_BYTES = RDP_AUTO_SYNC_DEFAULT_MB * 1024 * 1024 // 50 MB
export const RDP_AUTO_SYNC_MAX_ITEMS = 500

const DOWNLOAD_CHUNK_SIZE = 64 * 1024
const MAX_CONCURRENT_DOWNLOADS = 3
const MAX_DOWNLOAD_FILE_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB

export interface NativeTransferProgress {
  direction: 'upload' | 'download'
  fileName: string
  percentage: number
  bytesTransferred: number
  totalBytes: number
  completedCount?: number
  totalCount?: number
}

export interface RemoteFilesOffer {
  offerId: number
  files: RdpClipboardFileDescriptor[]
  fileCount: number
  totalBytes: number
  autoSyncEligible: boolean
}

export interface NativeRdpFileTransferCallbacks {
  getAutoSyncMaxBytes?: () => number
  onRemoteFilesOffer?: (offer: RemoteFilesOffer) => void
  onRemoteSyncComplete?: (info: { offerId: number; fileCount: number; totalCount: number; paths: string[] }) => void
  onUploadProgress?: (progress: NativeTransferProgress) => void
  onUploadComplete?: (fileName: string) => void
  onDownloadProgress?: (progress: NativeTransferProgress) => void
  onError?: (message: string, isLockExpired?: boolean) => void
}

interface StagedLocalUpload {
  batchId: string
  files: RdpClipboardFileDescriptor[]
  bytesServed: Map<number, number>
  completedFiles: Set<number>
}

interface ActiveDownloadStream {
  streamId: number
  fileIndex: number
  file: RdpClipboardFileDescriptor
  clipDataId?: number
  stageBatchId: string
  expectedSize?: number
  bytesReceived: number
  writeQueue: Promise<void>
  aborted: boolean
  onChunkBytes: (delta: number) => void
  resolve: () => void
  reject: (err: Error) => void
}

interface RemoteClipboardState {
  offerId: number
  files: RdpClipboardFileDescriptor[]
  clipDataId?: number
  fileCount: number
  totalBytes: number
  lockExpired: boolean
  stagedBatchId: string | null
  syncInProgress: boolean
}

function sanitizeFileName(raw: string): string {
  const parts = raw.split(/[/\\]/)
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i].trim()
    if (seg.length > 0 && seg !== '.' && seg !== '..') {
      return seg
    }
  }
  return 'unnamed_file'
}

function sanitizeRelPath(relPath: string | undefined): string | undefined {
  if (!relPath) return undefined
  const parts = relPath.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '.' && s !== '..')
  if (parts.length > 0 && (parts[0] === '?' || parts[0] === '.')) {
    parts.shift()
  }
  if (parts.length > 0 && /^[A-Za-z]:$/.test(parts[0])) {
    parts.shift()
  }
  return parts.length > 0 ? parts.join('\\') : undefined
}

/**
 * 面向 Electron Windows 桌面的原生 RDP CLIPRDR 文件传输提供器：
 * - 上传侧：零内存占用，按需经 IPC 分块直读本地磁盘文件，无 60 秒粘贴超时，支持重复粘贴与完整目录树
 * - 下载侧：流式分块直写本地临时目录（支持空目录与嵌套树），完成后写入 Windows CF_HDROP 剪贴板
 */
export class NativeRdpFileTransferProvider implements FileTransferProvider {
  onUploadStarted?: () => void
  onUploadFinished?: () => void

  private session: Session | null = null
  private disposed = false
  private textMonitorSuppressed = false

  private stagedUpload: StagedLocalUpload | null = null
  private remoteState: RemoteClipboardState | null = null
  private activeDownloads = new Map<number, ActiveDownloadStream>()
  private activeSyncAbort: (() => void) | null = null
  private nextStreamId = 1
  private nextOfferId = 1

  constructor(private readonly callbacks: NativeRdpFileTransferCallbacks = {}) {}

  getBuilderExtensions() {
    return [
      filesAvailableCallback((files, clipDataId) => this.handleFilesAvailable(files, clipDataId)),
      fileContentsRequestCallback((req) => this.handleFileContentsRequest(req)),
      fileContentsResponseCallback((res) => this.handleFileContentsResponse(res)),
      lockCallback(() => {}),
      unlockCallback(() => {}),
      locksExpiredCallback((ids) => this.handleLocksExpired(ids))
    ]
  }

  setSession(session: Session): void {
    this.session = session
  }

  private setTextMonitoringSuppressed(suppressed: boolean): void {
    if (this.textMonitorSuppressed === suppressed) return
    this.textMonitorSuppressed = suppressed
    try {
      if (suppressed) {
        this.onUploadStarted?.()
      } else {
        this.onUploadFinished?.()
      }
    } catch {
      // ignore
    }
  }

  // ==================== 本地 → 远程 ====================

  announceLocalBatch(batchId: string, files: RdpClipboardFileDescriptor[]): boolean {
    if (this.disposed || !this.session || files.length === 0) return false
    this.stagedUpload = {
      batchId,
      files,
      bytesServed: new Map(),
      completedFiles: new Set()
    }
    // 暂停 IronRDP 内置的 100ms 文本剪贴板轮询，防止文件附带的纯文本路径覆盖 FileGroupDescriptorW
    this.setTextMonitoringSuppressed(true)
    try {
      this.session.invokeExtension(initiateFileCopy(files))
      return true
    } catch (err) {
      this.stagedUpload = null
      this.setTextMonitoringSuppressed(false)
      this.callbacks.onError?.(err instanceof Error ? err.message : String(err))
      return false
    }
  }

  clearLocalBatch(): void {
    this.stagedUpload = null
    this.setTextMonitoringSuppressed(false)
  }

  hasStagedLocalUpload(): boolean {
    return this.stagedUpload !== null && this.stagedUpload.files.length > 0
  }

  private handleFileContentsRequest(req: {
    streamId: number
    index: number
    flags: number
    position: number
    size: number
    dataId?: number
  }): void {
    if (this.disposed || !this.session) return
    const upload = this.stagedUpload
    if (!upload) {
      this.sendSubmitContents(req.streamId, true, new Uint8Array(0))
      return
    }

    const desc = upload.files[req.index]
    if (!desc) {
      this.sendSubmitContents(req.streamId, true, new Uint8Array(0))
      return
    }

    if ((req.flags & FileContentsFlags.SIZE) !== 0) {
      const sizeBuf = new Uint8Array(8)
      const fileSize = desc.isDirectory ? 0 : Math.max(0, desc.size || 0)
      new DataView(sizeBuf.buffer).setBigUint64(0, BigInt(fileSize), true)
      this.sendSubmitContents(req.streamId, false, sizeBuf)

      // 每次远程发起 SIZE 请求视为新一轮（含重复粘贴）读取该文件，重置该文件计数
      upload.bytesServed.set(req.index, 0)
      upload.completedFiles.delete(req.index)
      if (!desc.isDirectory && fileSize === 0) {
        upload.completedFiles.add(req.index)
        this.callbacks.onUploadComplete?.(desc.name)
      }
      return
    }

    if ((req.flags & FileContentsFlags.RANGE) !== 0) {
      if (desc.isDirectory) {
        this.sendSubmitContents(req.streamId, true, new Uint8Array(0))
        return
      }
      const batchId = upload.batchId
      void window.havenApi
        .rdpClipReadChunk(batchId, req.index, req.position, req.size)
        .then((chunk) => {
          if (this.disposed || !this.session) return
          const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
          this.sendSubmitContents(req.streamId, false, data)

          if (this.stagedUpload?.batchId === batchId) {
            const prev = this.stagedUpload.bytesServed.get(req.index) ?? 0
            const next = Math.min(desc.size || prev + data.byteLength, prev + data.byteLength)
            this.stagedUpload.bytesServed.set(req.index, next)
            const total = desc.size || next
            this.callbacks.onUploadProgress?.({
              direction: 'upload',
              fileName: desc.name,
              bytesTransferred: next,
              totalBytes: total,
              percentage: total > 0 ? Math.min(100, Math.round((next / total) * 100)) : 100
            })
            if (next >= total && !this.stagedUpload.completedFiles.has(req.index)) {
              this.stagedUpload.completedFiles.add(req.index)
              this.callbacks.onUploadComplete?.(desc.name)
            }
          }
        })
        .catch((err) => {
          if (this.disposed || !this.session) return
          this.sendSubmitContents(req.streamId, true, new Uint8Array(0))
          this.callbacks.onError?.(
            `${desc.name}: ${err instanceof Error ? err.message : String(err)}`
          )
        })
    }
  }

  private sendSubmitContents(streamId: number, isError: boolean, data: Uint8Array): void {
    try {
      this.session?.invokeExtension(
        submitFileContents({
          stream_id: streamId,
          is_error: isError,
          data
        })
      )
    } catch {
      // ignore if session already shutting down
    }
  }

  // ==================== 远程 → 本地 ====================

  private handleFilesAvailable(rawFiles: FileInfo[], clipDataId?: number): void {
    if (this.disposed) return

    // 若上一次远程同步还在进行中，立即取消并清理
    this.cancelActiveRemoteSync()

    // 远程端已接管剪贴板，解除本地文本轮询抑制
    if (this.stagedUpload) {
      this.stagedUpload = null
      this.setTextMonitoringSuppressed(false)
    }

    const sanitized: RdpClipboardFileDescriptor[] = rawFiles.map((f) => ({
      name: sanitizeFileName(f.name),
      path: sanitizeRelPath(f.path),
      size: Math.max(0, Number(f.size) || 0),
      lastModified: Number(f.lastModified) || 0,
      isDirectory: Boolean(f.isDirectory)
    }))

    let fileCount = 0
    let totalBytes = 0
    for (const f of sanitized) {
      if (!f.isDirectory) {
        fileCount++
        totalBytes += f.size
      }
    }

    const offerId = this.nextOfferId++
    this.remoteState = {
      offerId,
      files: sanitized,
      clipDataId,
      fileCount,
      totalBytes,
      lockExpired: false,
      stagedBatchId: null,
      syncInProgress: false
    }

    const maxAutoBytes = Math.max(
      0,
      this.callbacks.getAutoSyncMaxBytes?.() ?? RDP_AUTO_SYNC_MAX_BYTES
    )
    const autoSyncEligible =
      maxAutoBytes > 0 &&
      sanitized.length > 0 &&
      sanitized.length <= RDP_AUTO_SYNC_MAX_ITEMS &&
      totalBytes <= maxAutoBytes

    this.callbacks.onRemoteFilesOffer?.({
      offerId,
      files: sanitized,
      fileCount,
      totalBytes,
      autoSyncEligible
    })
  }

  cancelActiveRemoteSync(): void {
    const abortFn = this.activeSyncAbort
    this.activeSyncAbort = null
    if (abortFn) {
      abortFn()
    }
  }

  /**
   * 将当前远程剪贴板中的全部文件与目录流式拉取到本地临时目录，并写入 Windows CF_HDROP 剪贴板
   */
  async syncRemoteFilesToLocalClipboard(sessionId: string): Promise<boolean> {
    const state = this.remoteState
    if (this.disposed || !this.session || !state || state.files.length === 0) {
      return false
    }

    // 如果已经同步落盘且尚未超过 60 秒有效期，直接重新提交至 Windows 剪贴板即可
    if (state.stagedBatchId && !state.syncInProgress) {
      const res = await window.havenApi.rdpClipCommitRemoteStage(state.stagedBatchId)
      if (res.ok) {
        this.callbacks.onRemoteSyncComplete?.({
          offerId: state.offerId,
          fileCount: state.fileCount,
          totalCount: state.files.length,
          paths: res.paths
        })
        return true
      }
      // 缓存已超时自动清理，清空句柄并尝试重新拉取
      state.stagedBatchId = null
    }

    if (state.syncInProgress) {
      return false
    }

    if (state.lockExpired) {
      this.callbacks.onError?.('CLIPBOARD_LOCK_EXPIRED', true)
      return false
    }

    state.syncInProgress = true
    const offerId = state.offerId
    let cancelled = false
    let stageBatchId: string | null = null
    const runningStreams = new Set<number>()

    this.activeSyncAbort = () => {
      cancelled = true
      for (const sid of runningStreams) {
        const st = this.activeDownloads.get(sid)
        if (st) {
          st.aborted = true
          this.activeDownloads.delete(sid)
          st.reject(new Error('CANCELLED'))
        }
      }
      runningStreams.clear()
      if (stageBatchId) {
        const bid = stageBatchId
        stageBatchId = null
        void window.havenApi.rdpClipAbortRemoteStage(bid)
      }
    }

    try {
      const { batchId } = await window.havenApi.rdpClipBeginRemoteStage(sessionId, state.files)
      if (cancelled || this.disposed || this.remoteState?.offerId !== offerId) {
        await window.havenApi.rdpClipAbortRemoteStage(batchId)
        return false
      }
      stageBatchId = batchId

      const fileEntries: Array<{ file: RdpClipboardFileDescriptor; index: number }> = []
      state.files.forEach((file, index) => {
        if (!file.isDirectory) {
          fileEntries.push({ file, index })
        }
      })

      let transferredTotal = 0
      let completedCount = 0
      const knownTotalBytes = Math.max(
        state.totalBytes,
        fileEntries.reduce((acc, item) => acc + item.file.size, 0)
      )

      const reportProgress = (currentFileName: string): void => {
        const pct =
          knownTotalBytes > 0
            ? Math.min(100, Math.round((transferredTotal / knownTotalBytes) * 100))
            : fileEntries.length > 0
              ? Math.round((completedCount / fileEntries.length) * 100)
              : 100
        this.callbacks.onDownloadProgress?.({
          direction: 'download',
          fileName: currentFileName,
          bytesTransferred: transferredTotal,
          totalBytes: knownTotalBytes,
          percentage: pct,
          completedCount,
          totalCount: fileEntries.length
        })
      }

      // 并发池：最多同时拉取 MAX_CONCURRENT_DOWNLOADS 个文件
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (!cancelled && !this.disposed) {
          const pos = cursor++
          if (pos >= fileEntries.length) return
          const { file, index } = fileEntries[pos]
          reportProgress(file.name)
          await this.streamSingleRemoteFile(
            batchId,
            file,
            index,
            state.clipDataId,
            runningStreams,
            (delta) => {
              transferredTotal += delta
              reportProgress(file.name)
            }
          )
          completedCount++
          reportProgress(file.name)
        }
      }

      const concurrency = Math.min(MAX_CONCURRENT_DOWNLOADS, Math.max(1, fileEntries.length))
      await Promise.all(Array.from({ length: concurrency }, () => worker()))

      if (cancelled || this.disposed || this.remoteState?.offerId !== offerId) {
        if (stageBatchId) {
          const bid = stageBatchId
          stageBatchId = null
          await window.havenApi.rdpClipAbortRemoteStage(bid)
        }
        return false
      }

      const commitRes = await window.havenApi.rdpClipCommitRemoteStage(batchId)
      state.stagedBatchId = batchId
      stageBatchId = null

      if (commitRes.ok) {
        this.callbacks.onRemoteSyncComplete?.({
          offerId,
          fileCount: state.fileCount,
          totalCount: state.files.length,
          paths: commitRes.paths
        })
      }
      return commitRes.ok
    } catch (err) {
      if (stageBatchId) {
        const bid = stageBatchId
        stageBatchId = null
        void window.havenApi.rdpClipAbortRemoteStage(bid)
      }
      if (!cancelled && !this.disposed) {
        const msg = err instanceof Error ? err.message : String(err)
        const isExpired = msg === 'CLIPBOARD_LOCK_EXPIRED' || msg.toLowerCase().includes('lock expired')
        this.callbacks.onError?.(msg, isExpired)
      }
      return false
    } finally {
      state.syncInProgress = false
      if (this.activeSyncAbort) {
        this.activeSyncAbort = null
      }
    }
  }

  /**
   * 抽屉手动保存单个远程文件（如果已自动缓存到本地暂存目录，直接本地拷贝秒完成，无需重走网络）
   */
  async saveRemoteFileToDisk(
    sessionId: string,
    fileIndex: number,
    options: { targetDir?: string; promptDialog?: boolean; preserveRelPath?: boolean }
  ): Promise<{ saved: boolean; filePath?: string }> {
    const state = this.remoteState
    if (this.disposed || !this.session || !state) {
      return { saved: false }
    }
    const file = state.files[fileIndex]
    if (!file || file.isDirectory) {
      return { saved: false }
    }

    // 优先命中本地已同步缓存
    if (state.stagedBatchId) {
      const cached = await window.havenApi.rdpClipSaveStagedFile({
        batchId: state.stagedBatchId,
        fileIndex,
        fileName: file.name,
        targetDir: options.targetDir,
        promptDialog: options.promptDialog,
        preserveRelPath: options.preserveRelPath
      })
      if (cached.saved) {
        return cached
      }
    }

    if (state.lockExpired) {
      throw new Error('CLIPBOARD_LOCK_EXPIRED')
    }

    // 未缓存时，按需流式拉取该单文件到临时目录后复制保存
    const { batchId } = await window.havenApi.rdpClipBeginRemoteStage(sessionId, [file])
    const runningStreams = new Set<number>()
    let received = 0
    try {
      await this.streamSingleRemoteFile(
        batchId,
        file,
        0,
        state.clipDataId,
        runningStreams,
        (delta) => {
          received += delta
          const total = file.size || received
          this.callbacks.onDownloadProgress?.({
            direction: 'download',
            fileName: file.name,
            bytesTransferred: received,
            totalBytes: total,
            percentage: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 100
          })
        },
        fileIndex
      )

      return await window.havenApi.rdpClipSaveStagedFile({
        batchId,
        fileIndex: 0,
        fileName: file.name,
        targetDir: options.targetDir,
        promptDialog: options.promptDialog,
        preserveRelPath: options.preserveRelPath
      })
    } finally {
      void window.havenApi.rdpClipAbortRemoteStage(batchId)
    }
  }

  private streamSingleRemoteFile(
    stageBatchId: string,
    file: RdpClipboardFileDescriptor,
    stageFileIndex: number,
    clipDataId: number | undefined,
    runningStreams: Set<number>,
    onChunkBytes: (delta: number) => void,
    protocolFileIndex?: number
  ): Promise<void> {
    const remoteIndex = protocolFileIndex ?? stageFileIndex
    const streamId = this.generateStreamId()
    runningStreams.add(streamId)

    return new Promise<void>((resolve, reject) => {
      const stream: ActiveDownloadStream = {
        streamId,
        fileIndex: stageFileIndex,
        file,
        clipDataId,
        stageBatchId,
        bytesReceived: 0,
        writeQueue: Promise.resolve(),
        aborted: false,
        onChunkBytes,
        resolve: () => {
          runningStreams.delete(streamId)
          resolve()
        },
        reject: (err) => {
          runningStreams.delete(streamId)
          reject(err)
        }
      }
      this.activeDownloads.set(streamId, stream)

      try {
        this.session!.invokeExtension(
          requestFileContents({
            stream_id: streamId,
            file_index: remoteIndex,
            flags: FileContentsFlags.SIZE,
            position: 0,
            size: 8,
            clip_data_id: clipDataId
          })
        )
        // 记录远程协议里的实际索引，供后续 RANGE 请求使用
        ;(stream as ActiveDownloadStream & { remoteIndex: number }).remoteIndex = remoteIndex
      } catch (err) {
        this.activeDownloads.delete(streamId)
        stream.reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private handleFileContentsResponse(res: {
    streamId: number
    isError: boolean
    data: Uint8Array
  }): void {
    const stream = this.activeDownloads.get(res.streamId)
    if (!stream || stream.aborted) return

    if (res.isError) {
      this.activeDownloads.delete(res.streamId)
      stream.aborted = true
      stream.reject(new Error(`Remote failed to provide "${stream.file.name}"`))
      return
    }

    if (stream.expectedSize === undefined) {
      if (res.data.byteLength < 8) {
        this.activeDownloads.delete(res.streamId)
        stream.aborted = true
        stream.reject(new Error(`Invalid SIZE response for "${stream.file.name}"`))
        return
      }
      const view = new DataView(res.data.buffer, res.data.byteOffset, res.data.byteLength)
      const expected = Number(view.getBigUint64(0, true))
      if (expected > MAX_DOWNLOAD_FILE_BYTES) {
        this.activeDownloads.delete(res.streamId)
        stream.aborted = true
        stream.reject(new Error(`File "${stream.file.name}" exceeds 2 GB transfer limit`))
        return
      }
      stream.expectedSize = expected

      if (expected === 0) {
        this.activeDownloads.delete(res.streamId)
        void window.havenApi
          .rdpClipFinishRemoteFile(stream.stageBatchId, stream.fileIndex, stream.file.lastModified)
          .then(() => stream.resolve())
          .catch((err) => stream.reject(err instanceof Error ? err : new Error(String(err))))
        return
      }

      this.requestNextChunk(stream)
      return
    }

    // RANGE 数据块：串行追加写入主进程临时文件
    const offset = stream.bytesReceived
    const chunkCopy = new Uint8Array(res.data)
    if (chunkCopy.byteLength === 0 && stream.bytesReceived < stream.expectedSize) {
      this.activeDownloads.delete(res.streamId)
      stream.aborted = true
      stream.reject(new Error(`Unexpected EOF while reading "${stream.file.name}"`))
      return
    }
    stream.bytesReceived += chunkCopy.byteLength
    stream.onChunkBytes(chunkCopy.byteLength)

    const isDone = stream.expectedSize !== undefined && stream.bytesReceived >= stream.expectedSize

    stream.writeQueue = stream.writeQueue
      .then(async () => {
        if (stream.aborted || this.disposed) return
        await window.havenApi.rdpClipWriteRemoteChunk(
          stream.stageBatchId,
          stream.fileIndex,
          offset,
          chunkCopy
        )
        if (isDone) {
          this.activeDownloads.delete(stream.streamId)
          await window.havenApi.rdpClipFinishRemoteFile(
            stream.stageBatchId,
            stream.fileIndex,
            stream.file.lastModified
          )
          stream.resolve()
        } else {
          this.requestNextChunk(stream)
        }
      })
      .catch((err) => {
        if (stream.aborted) return
        stream.aborted = true
        this.activeDownloads.delete(stream.streamId)
        stream.reject(err instanceof Error ? err : new Error(String(err)))
      })
  }

  private requestNextChunk(stream: ActiveDownloadStream): void {
    if (stream.aborted || this.disposed || !this.session || stream.expectedSize === undefined) return
    const remaining = stream.expectedSize - stream.bytesReceived
    if (remaining <= 0) return
    const len = Math.min(DOWNLOAD_CHUNK_SIZE, remaining)
    const remoteIndex =
      (stream as ActiveDownloadStream & { remoteIndex?: number }).remoteIndex ?? stream.fileIndex
    try {
      this.session.invokeExtension(
        requestFileContents({
          stream_id: stream.streamId,
          file_index: remoteIndex,
          flags: FileContentsFlags.RANGE,
          position: stream.bytesReceived,
          size: len,
          clip_data_id: stream.clipDataId
        })
      )
    } catch (err) {
      stream.aborted = true
      this.activeDownloads.delete(stream.streamId)
      stream.reject(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private handleLocksExpired(expiredIds: Uint32Array): void {
    const expired = new Set<number>()
    for (let i = 0; i < expiredIds.length; i++) {
      expired.add(expiredIds[i])
    }
    if (this.remoteState?.clipDataId !== undefined && expired.has(this.remoteState.clipDataId)) {
      this.remoteState.lockExpired = true
    }
    for (const [sid, stream] of this.activeDownloads.entries()) {
      if (stream.clipDataId !== undefined && expired.has(stream.clipDataId)) {
        stream.aborted = true
        this.activeDownloads.delete(sid)
        stream.reject(new Error('CLIPBOARD_LOCK_EXPIRED'))
      }
    }
  }

  private generateStreamId(): number {
    for (let i = 0; i < this.activeDownloads.size + 4; i++) {
      const id = this.nextStreamId
      this.nextStreamId = (this.nextStreamId + 1) % 0xffffffff
      if (this.nextStreamId === 0) this.nextStreamId = 1
      if (!this.activeDownloads.has(id)) return id
    }
    return Date.now() & 0x7fffffff
  }

  dispose(): void {
    this.disposed = true
    this.cancelActiveRemoteSync()
    for (const stream of this.activeDownloads.values()) {
      stream.aborted = true
      stream.reject(new Error('Provider disposed'))
    }
    this.activeDownloads.clear()
    this.stagedUpload = null
    this.remoteState = null
    this.session = null
    this.setTextMonitoringSuppressed(false)
  }
}
