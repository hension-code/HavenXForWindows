import type { TerminalLocalEchoMode } from './types'

export interface LocalEchoInputContext {
  /** 当前光标所在行的纯文本（光标左侧内容即可） */
  lineBeforeCursor: string
  /** 当前是否处于备用缓冲区（如 vim / htop / tmux） */
  isAlternateBuffer: boolean
  /** 当前光标列位置（0-based） */
  cursorX: number
  /** 终端总列数 */
  cols: number
  /** 当前时间戳（ms），默认 Date.now() */
  now?: number
}

export interface LocalEchoOverlayState {
  /** 需要渲染在真实光标处的预测文本 */
  text: string
  /** 相对于当前真实光标列的水平偏移（通常为 0；当队列头部有待确认退格时为负值） */
  offsetCols: number
  /** 当前是否应该显示预测叠层 */
  visible: boolean
}

type PendingOp =
  | { kind: 'char'; ch: string; sentAt: number }
  | { kind: 'bs'; sentAt: number }

const PASSWORD_PROMPT_RE =
  /(?:password|passphrase|passwd|pin|passcode|otp|token|secret|verification\s*code|密码|口令)(?:\s+for\s+[^:：]+)?\s*[:：]\s*$/i

const UNIX_SHELL_PROMPT_RE = /(?:^|[\s\])}\]~\/a-zA-Z0-9._-])[$#%❯➜]\s+$/
const PATH_ANGLE_PROMPT_RE = /(?:^PS\s+|[A-Za-z]:\\[^\n>]*|[@:~\/][^\n>]*)[>]\s+$/

const AUTO_RTT_THRESHOLD_MS = 60
const PREDICTION_STALE_MS = 1200
const MAX_PENDING_OPS = 64

function isPrintableAscii(data: string): boolean {
  if (data.length !== 1) return false
  const code = data.charCodeAt(0)
  return code >= 0x20 && code <= 0x7e
}

function isBackspaceKey(data: string): boolean {
  return data === '\x7f' || data === '\x08'
}

export function isSensitivePromptLine(lineBeforeCursor: string): boolean {
  return PASSWORD_PROMPT_RE.test(lineBeforeCursor)
}

export function isLikelyShellPromptLine(lineBeforeCursor: string): boolean {
  if (!lineBeforeCursor) return false
  if (isSensitivePromptLine(lineBeforeCursor)) return false
  return UNIX_SHELL_PROMPT_RE.test(lineBeforeCursor) || PATH_ANGLE_PROMPT_RE.test(lineBeforeCursor)
}

/**
 * 跳过 ANSI SGR 样式序列（如 zsh 语法高亮的 \x1b[32m），返回跳过后的新索引。
 * 若不是 SGR 序列（例如光标移动 \x1b[A），返回原索引。
 */
function skipSgrAt(chunk: string, idx: number): number {
  let pos = idx
  while (pos < chunk.length && chunk.charCodeAt(pos) === 0x1b && chunk[pos + 1] === '[') {
    let end = pos + 2
    while (end < chunk.length && ((chunk[end] >= '0' && chunk[end] <= '9') || chunk[end] === ';')) {
      end++
    }
    if (end < chunk.length && chunk[end] === 'm') {
      pos = end + 1
    } else {
      break
    }
  }
  return pos
}

/**
 * 尝试在 chunk[idx] 处匹配常见退格回显序列：
 *   \b \b  |  \b\x1b[K  |  \b\x1b[0K  |  \b\x1b[P  |  \b
 * 匹配成功返回消费后的索引，失败返回 -1。
 */
function matchBackspaceEcho(chunk: string, idx: number): number {
  const start = skipSgrAt(chunk, idx)
  if (start >= chunk.length || chunk.charCodeAt(start) !== 0x08) {
    return -1
  }
  let pos = skipSgrAt(chunk, start + 1)
  if (pos + 1 < chunk.length && chunk[pos] === ' ' && chunk.charCodeAt(pos + 1) === 0x08) {
    return pos + 2
  }
  if (chunk.startsWith('\x1b[K', pos)) return pos + 3
  if (chunk.startsWith('\x1b[0K', pos)) return pos + 4
  if (chunk.startsWith('\x1b[P', pos)) return pos + 3
  return start + 1
}

/**
 * 轻量级自适应本地预测回显引擎（Mosh-style Speculative Local Echo）。
 *
 * 设计特点：
 * 1. 不修改 xterm 真实缓冲，仅输出叠加在真实光标处的预测状态；
 * 2. 通过密码提示词检测 + 回显确认门控双重防线，避免密码明文泄露；
 * 3. 在普通命令行提示符下可从首字符即刻预测，在备用缓冲（vim/tmux）下保守确认后才预测；
 * 4. 实时从精确命中的字符回显计算平滑 RTT。
 */
export class TerminalLocalEchoEngine {
  private mode: TerminalLocalEchoMode
  private ops: PendingOp[] = []
  private echoConfirmed = false
  private smoothedRttMs: number | null = null
  private lastInputWasSensitive = false
  private lastConfirmedAt = 0

  constructor(mode: TerminalLocalEchoMode = 'AUTO') {
    this.mode = mode
  }

  setMode(mode: TerminalLocalEchoMode): void {
    this.mode = mode
    if (mode === 'OFF') {
      this.ops = []
    }
  }

  getMode(): TerminalLocalEchoMode {
    return this.mode
  }

  getRttMs(): number | null {
    return this.smoothedRttMs === null ? null : Math.round(this.smoothedRttMs)
  }

  hasPendingPredictions(): boolean {
    return this.ops.length > 0
  }

  reset(): void {
    this.ops = []
    this.echoConfirmed = false
    this.lastInputWasSensitive = false
  }

  clearPredictions(): void {
    this.ops = []
  }

  /**
   * 清理超时未被远端确认的预测项，防止网络异常或无回显输入时残留“幽灵字符”。
   * 返回是否有变化。
   */
  pruneStale(now = Date.now()): boolean {
    if (this.ops.length === 0) return false
    const oldest = this.ops[0]
    if (now - oldest.sentAt >= PREDICTION_STALE_MS) {
      this.ops = []
      this.echoConfirmed = false
      return true
    }
    return false
  }

  /**
   * 处理用户输入，返回最新的预测叠层状态。
   */
  onUserInput(data: string, ctx: LocalEchoInputContext): LocalEchoOverlayState {
    const now = ctx.now ?? Date.now()
    this.pruneStale(now)

    // 密码/口令提示行：绝对禁止预测且清空已有状态
    if (isSensitivePromptLine(ctx.lineBeforeCursor)) {
      this.ops = []
      this.echoConfirmed = false
      this.lastInputWasSensitive = true
      return this.getOverlayState()
    }
    this.lastInputWasSensitive = false

    // 回车或控制字符/粘贴/转义序列：立即清空预测，重置确认状态
    if (!isPrintableAscii(data) && !isBackspaceKey(data)) {
      this.ops = []
      this.echoConfirmed = false
      return this.getOverlayState()
    }

    // 普通缓冲区下识别出标准 Shell 提示符（如 user@host:~$ ），允许首字符即刻预测
    if (
      !this.echoConfirmed &&
      !ctx.isAlternateBuffer &&
      isLikelyShellPromptLine(ctx.lineBeforeCursor)
    ) {
      this.echoConfirmed = true
    }

    if (isBackspaceKey(data)) {
      const currentOverlay = this.computeOverlay()
      // 仅对“当前尚未被远端确认的预测字符”做本地退格预测，避免覆盖真实终端内容
      if (currentOverlay.text.length > 0 && this.ops.length < MAX_PENDING_OPS) {
        this.ops.push({ kind: 'bs', sentAt: now })
      } else {
        this.ops = []
      }
      return this.getOverlayState()
    }

    // 单个可打印 ASCII 字符
    const currentOverlay = this.computeOverlay()
    const projectedEndCol = ctx.cursorX + currentOverlay.offsetCols + currentOverlay.text.length + 1
    // 接近行尾即将自动折行时暂停追加预测，避免折行坐标偏差
    if (projectedEndCol >= ctx.cols - 1 || this.ops.length >= MAX_PENDING_OPS) {
      return this.getOverlayState()
    }

    this.ops.push({ kind: 'char', ch: data, sentAt: now })
    return this.getOverlayState()
  }

  /**
   * 处理远端返回的数据流：按序核销预测队列并更新平滑 RTT。
   */
  onRemoteData(chunk: string, now = Date.now()): {
    overlay: LocalEchoOverlayState
    rttChanged: boolean
  } {
    if (!chunk || this.ops.length === 0) {
      return { overlay: this.getOverlayState(), rttChanged: false }
    }

    this.pruneStale(now)
    if (this.ops.length === 0) {
      return { overlay: this.getOverlayState(), rttChanged: false }
    }

    let idx = 0
    const prevRoundedRtt = this.getRttMs()

    while (idx < chunk.length && this.ops.length > 0) {
      const skipped = skipSgrAt(chunk, idx)
      // 剩余内容全是纯 ANSI SGR 样式重置（如 \x1b[0m），说明本包已正常核销完毕
      if (skipped >= chunk.length) {
        break
      }

      const nextOp = this.ops[0]

      if (nextOp.kind === 'char') {
        if (chunk[skipped] === nextOp.ch) {
          this.ops.shift()
          idx = skipped + 1
          this.echoConfirmed = true
          this.lastConfirmedAt = now
          this.recordRttSample(now - nextOp.sentAt)
          continue
        }
        // 未能匹配预期字符（例如 Tab 补全、快捷键触发输出、vim 光标移动或并发日志）：立即撤销预测
        this.ops = []
        if (now - this.lastConfirmedAt > 1500) {
          this.echoConfirmed = false
        }
        break
      }

      if (nextOp.kind === 'bs') {
        const afterBs = matchBackspaceEcho(chunk, skipped)
        if (afterBs > skipped) {
          this.ops.shift()
          idx = afterBs
          this.recordRttSample(now - nextOp.sentAt)
          continue
        }
        this.ops = []
        break
      }
    }

    const rttChanged = this.getRttMs() !== prevRoundedRtt
    return { overlay: this.getOverlayState(), rttChanged }
  }

  private recordRttSample(sampleMs: number): void {
    if (!Number.isFinite(sampleMs) || sampleMs < 1 || sampleMs > 5000) return
    if (this.smoothedRttMs === null) {
      this.smoothedRttMs = sampleMs
    } else {
      this.smoothedRttMs = this.smoothedRttMs * 0.7 + sampleMs * 0.3
    }
  }

  private shouldDisplayPrediction(): boolean {
    if (this.mode === 'OFF') return false
    if (this.lastInputWasSensitive) return false
    if (!this.echoConfirmed) return false
    if (this.mode === 'ALWAYS') return true
    return this.smoothedRttMs !== null && this.smoothedRttMs >= AUTO_RTT_THRESHOLD_MS
  }

  private computeOverlay(): { text: string; offsetCols: number } {
    const chars: string[] = []
    let offsetCols = 0

    for (const op of this.ops) {
      if (op.kind === 'char') {
        chars.push(op.ch)
      } else if (op.kind === 'bs') {
        if (chars.length > 0) {
          chars.pop()
        } else {
          // 队列头部残留已发出但尚未被远端回显的退格，说明真实光标偏右 1 格
          offsetCols -= 1
        }
      }
    }

    return { text: chars.join(''), offsetCols }
  }

  getOverlayState(): LocalEchoOverlayState {
    if (this.ops.length === 0 || !this.shouldDisplayPrediction()) {
      return { text: '', offsetCols: 0, visible: false }
    }
    const { text, offsetCols } = this.computeOverlay()
    if (!text && offsetCols === 0) {
      return { text: '', offsetCols: 0, visible: false }
    }
    return {
      text,
      offsetCols,
      visible: true
    }
  }
}
