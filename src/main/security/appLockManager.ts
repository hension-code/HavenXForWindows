import { EventEmitter } from 'events'
import {
  lockTimeoutToMs,
  normalizeAppLockMode,
  normalizeLockTimeout,
  type AppLockState,
  type AppSettings,
  type WindowsAuthResult
} from '@shared/types'

export interface AppLockManagerDeps {
  getSettings: () => AppSettings
  verifyPassword: (password: string) => boolean
  authenticateWindows: (options: { caption: string; message: string }) => Promise<WindowsAuthResult>
  now?: () => number
}

export class AppLockManager extends EventEmitter {
  private readonly deps: AppLockManagerDeps
  private readonly now: () => number
  private locked: boolean
  private lastActivityAt: number
  private timer: NodeJS.Timeout | null = null
  private pendingAuth: Promise<WindowsAuthResult> | null = null

  constructor(deps: AppLockManagerDeps) {
    super()
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.lastActivityAt = this.now()
    // 启用自动锁定时，应用启动即进入锁定状态
    this.locked = Boolean(deps.getSettings().appLockEnabled)
  }

  isLocked(): boolean {
    return this.locked
  }

  isAuthenticating(): boolean {
    return this.pendingAuth !== null
  }

  getState(): AppLockState {
    const settings = this.deps.getSettings()
    return {
      locked: this.locked,
      enabled: Boolean(settings.appLockEnabled),
      mode: normalizeAppLockMode(settings.appLockMode),
      authenticating: this.pendingAuth !== null
    }
  }

  private emitState(): void {
    this.emit('state-changed', this.getState())
  }

  startTimer(intervalMs = 5000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.checkIdleTimeout()
    }, intervalMs)
    this.timer.unref?.()
  }

  stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  recordActivity(): void {
    if (this.locked) return
    this.lastActivityAt = this.now()
  }

  checkIdleTimeout(): boolean {
    const settings = this.deps.getSettings()
    if (!settings.appLockEnabled || this.locked) return false
    const limitMs = lockTimeoutToMs(normalizeLockTimeout(settings.appLockTimeout))
    if (!Number.isFinite(limitMs)) return false
    if (this.now() - this.lastActivityAt >= limitMs) {
      return this.lock()
    }
    return false
  }

  lock(): boolean {
    const settings = this.deps.getSettings()
    if (!settings.appLockEnabled) return false
    if (this.locked) return false
    this.locked = true
    this.emitState()
    return true
  }

  handleSystemLockOrSuspend(): boolean {
    const settings = this.deps.getSettings()
    if (!settings.appLockEnabled || !settings.appLockOnSystemLock) return false
    return this.lock()
  }

  syncSettings(): void {
    const settings = this.deps.getSettings()
    if (!settings.appLockEnabled && this.locked) {
      this.locked = false
    }
    this.lastActivityAt = this.now()
    this.emitState()
  }

  unlockWithPassword(password: string): boolean {
    if (!this.locked) return true
    const ok = this.deps.verifyPassword(password)
    if (ok) {
      this.locked = false
      this.lastActivityAt = this.now()
      this.emitState()
    }
    return ok
  }

  async verifyWindowsIdentity(caption: string, message: string): Promise<WindowsAuthResult> {
    if (this.pendingAuth) {
      return this.pendingAuth
    }

    const promise = (async (): Promise<WindowsAuthResult> => {
      try {
        return await this.deps.authenticateWindows({ caption, message })
      } finally {
        this.pendingAuth = null
        this.emitState()
      }
    })()

    this.pendingAuth = promise
    this.emitState()
    return promise
  }

  async unlockWithWindows(caption: string, message: string): Promise<WindowsAuthResult> {
    if (!this.locked) {
      return { status: 'verified' }
    }
    const result = await this.verifyWindowsIdentity(caption, message)
    if (result.status === 'verified' && this.locked) {
      this.locked = false
      this.lastActivityAt = this.now()
      this.emitState()
    }
    return result
  }

  forceUnlockAfterVerified(): void {
    if (!this.locked) return
    this.locked = false
    this.lastActivityAt = this.now()
    this.emitState()
  }

  dispose(): void {
    this.stopTimer()
  }
}
