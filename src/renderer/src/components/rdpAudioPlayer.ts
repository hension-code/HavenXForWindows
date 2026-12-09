/**
 * 轻量级 Web Audio API 远程桌面音频播放器
 * 接收 IronRDP `audioPlayback` 回调推送的 16-bit LE PCM 音频帧并平滑调度播放。
 */

export interface RdpAudioMessage {
  type: 'wave' | 'volume' | 'close'
  sampleRate?: number
  channels?: number
  data?: Uint8Array
  left?: number
  right?: number
}

const MAX_LEAD_SECONDS = 0.28
const INITIAL_BUFFER_SECONDS = 0.04

export class RdpAudioPlayer {
  private ctx: AudioContext | null = null
  private gainNode: GainNode | null = null
  private nextPlayTime = 0
  private muted = false
  private volumeGain = 1

  setMuted(muted: boolean): void {
    this.muted = muted
    this.applyGain()
  }

  isMuted(): boolean {
    return this.muted
  }

  handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const msg = raw as RdpAudioMessage

    if (msg.type === 'close') {
      this.resetSchedule()
      return
    }

    if (msg.type === 'volume') {
      const left = typeof msg.left === 'number' ? msg.left : 1
      const right = typeof msg.right === 'number' ? msg.right : left
      const avg = Math.max(0, Math.min(1, (left + right) / 2))
      // MS-RDPEA 音量为对数刻度，映射到较自然的线性增益
      this.volumeGain = avg <= 0.001 ? 0 : Math.pow(avg, 2)
      this.applyGain()
      return
    }

    if (msg.type === 'wave' && msg.data && msg.sampleRate && msg.channels) {
      this.enqueueWave(msg.data, msg.sampleRate, msg.channels)
    }
  }

  private ensureContext(sampleRate: number): AudioContext | null {
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return null
    if (!this.ctx || this.ctx.state === 'closed') {
      try {
        this.ctx = new AudioContext({ sampleRate })
      } catch {
        this.ctx = new AudioContext()
      }
      this.gainNode = this.ctx.createGain()
      this.gainNode.connect(this.ctx.destination)
      this.applyGain()
      this.nextPlayTime = 0
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {})
    }
    return this.ctx
  }

  private applyGain(): void {
    if (!this.gainNode || !this.ctx) return
    const target = this.muted ? 0 : this.volumeGain
    this.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015)
  }

  private enqueueWave(pcmBytes: Uint8Array, sampleRate: number, channels: number): void {
    if (channels <= 0 || sampleRate <= 0) return
    const bytesPerFrame = channels * 2
    const frameCount = Math.floor(pcmBytes.byteLength / bytesPerFrame)
    if (frameCount <= 0) return

    const ctx = this.ensureContext(sampleRate)
    if (!ctx || !this.gainNode) return

    const audioBuffer = ctx.createBuffer(channels, frameCount, sampleRate)
    const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, frameCount * bytesPerFrame)

    for (let ch = 0; ch < channels; ch++) {
      const channelData = audioBuffer.getChannelData(ch)
      for (let i = 0; i < frameCount; i++) {
        const sample = view.getInt16((i * channels + ch) * 2, true)
        channelData[i] = sample / 32768
      }
    }

    const now = ctx.currentTime
    // 若调度落后或积压超过上限，重置时间轴以防止音画漂移
    if (this.nextPlayTime < now || this.nextPlayTime - now > MAX_LEAD_SECONDS) {
      this.nextPlayTime = now + INITIAL_BUFFER_SECONDS
    }

    const source = ctx.createBufferSource()
    source.buffer = audioBuffer
    source.connect(this.gainNode)
    source.start(this.nextPlayTime)
    this.nextPlayTime += audioBuffer.duration
  }

  private resetSchedule(): void {
    this.nextPlayTime = 0
  }

  dispose(): void {
    this.resetSchedule()
    if (this.ctx) {
      void this.ctx.close().catch(() => {})
      this.ctx = null
      this.gainNode = null
    }
  }
}
