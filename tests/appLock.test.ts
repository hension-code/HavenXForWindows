import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_APP_SETTINGS,
  lockTimeoutToMs,
  normalizeAppLockMode,
  normalizeLockTimeout,
  type AppSettings,
  type WindowsAuthResult
} from '../src/shared/types'
import { AppLockManager } from '../src/main/security/appLockManager'
import {
  mapUserConsentVerificationResult,
  nativeHandleToBigInt
} from '../src/main/security/windowsAuth'
import { HavenStore, type SecretCipher } from '../src/main/storage/store'

const tempDirs: string[] = []

const noopCipher: SecretCipher = {
  encrypt: (v) => v,
  decrypt: (v) => v
}

function makeTempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'havenx-applock-'))
  tempDirs.push(dir)
  return join(dir, 'data.json')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Auto-Lock Settings & Legacy Compatibility', () => {
  it('defaults to disabled with Windows mode, 5-minute timeout, and system-lock sync enabled', () => {
    const store = new HavenStore(makeTempFile(), noopCipher)
    const snap = store.getSnapshot()
    expect(snap.settings.appLockEnabled).toBe(false)
    expect(snap.settings.appLockMode).toBe('WINDOWS')
    expect(snap.settings.appLockTimeout).toBe('FIVE_MINUTES')
    expect(snap.settings.appLockOnSystemLock).toBe(true)
    expect(snap.settings.appLockHasPassword).toBe(false)
    expect(snap.settings.appLockHash).toBeUndefined()
    expect(snap.settings.appLockSalt).toBeUndefined()
  })

  it('migrates legacy password-only config and old timeout values cleanly', () => {
    const filePath = makeTempFile()
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        profiles: [],
        keys: [],
        knownHosts: [],
        portForwards: [],
        snippets: [],
        settings: {
          appLockEnabled: true,
          appLockTimeout: 'THIRTY_SECONDS',
          appLockHash: 'deadbeef',
          appLockSalt: 'cafebabe'
        },
        transferHistory: [],
        connectionLogs: []
      }),
      'utf-8'
    )

    const store = new HavenStore(filePath, noopCipher)
    const snap = store.getSnapshot()
    expect(snap.settings.appLockEnabled).toBe(true)
    expect(snap.settings.appLockMode).toBe('PASSWORD')
    expect(snap.settings.appLockTimeout).toBe('ONE_MINUTE')
    expect(snap.settings.appLockOnSystemLock).toBe(true)
    expect(snap.settings.appLockHasPassword).toBe(true)
    expect(snap.settings.appLockHash).toBeUndefined()
  })

  it('prevents enabling PASSWORD mode without a stored password', () => {
    const store = new HavenStore(makeTempFile(), noopCipher)
    const updated = store.updateSettings({ appLockMode: 'PASSWORD', appLockEnabled: true })
    expect(updated.appLockMode).toBe('PASSWORD')
    expect(updated.appLockEnabled).toBe(false)

    // WINDOWS mode can be enabled without a local master password
    const winEnabled = store.updateSettings({ appLockMode: 'WINDOWS', appLockEnabled: true })
    expect(winEnabled.appLockMode).toBe('WINDOWS')
    expect(winEnabled.appLockEnabled).toBe(true)
  })

  it('normalizes timeout & mode helpers', () => {
    expect(normalizeLockTimeout('IMMEDIATE')).toBe('ONE_MINUTE')
    expect(normalizeLockTimeout('THIRTY_SECONDS')).toBe('ONE_MINUTE')
    expect(normalizeLockTimeout('FIFTEEN_MINUTES')).toBe('FIFTEEN_MINUTES')
    expect(normalizeLockTimeout('UNKNOWN')).toBe('FIVE_MINUTES')
    expect(lockTimeoutToMs('ONE_MINUTE')).toBe(60_000)
    expect(lockTimeoutToMs('ONE_HOUR')).toBe(3_600_000)
    expect(lockTimeoutToMs('NEVER')).toBe(Number.POSITIVE_INFINITY)
    expect(normalizeAppLockMode('PASSWORD')).toBe('PASSWORD')
    expect(normalizeAppLockMode('INVALID')).toBe('WINDOWS')
  })
})

describe('AppLockManager State Machine', () => {
  function createHarness(initialOverrides: Partial<AppSettings> = {}) {
    let settings: AppSettings = { ...DEFAULT_APP_SETTINGS, ...initialOverrides }
    let nowMs = 1_000_000
    const authMock = vi.fn<() => Promise<WindowsAuthResult>>(async () => ({
      status: 'verified',
      method: 'windows_hello'
    }))
    const verifyPwdMock = vi.fn<(p: string) => boolean>((p) => p === 'secret')

    const manager = new AppLockManager({
      getSettings: () => settings,
      verifyPassword: verifyPwdMock,
      authenticateWindows: authMock,
      now: () => nowMs
    })

    return {
      manager,
      authMock,
      verifyPwdMock,
      setSettings: (patch: Partial<AppSettings>) => {
        settings = { ...settings, ...patch }
        manager.syncSettings()
      },
      advanceMs: (ms: number) => {
        nowMs += ms
      }
    }
  }

  it('locks immediately on startup when enabled, and stays unlocked when disabled', () => {
    const disabled = createHarness({ appLockEnabled: false })
    expect(disabled.manager.isLocked()).toBe(false)
    expect(disabled.manager.lock()).toBe(false)

    const enabled = createHarness({ appLockEnabled: true })
    expect(enabled.manager.isLocked()).toBe(true)
  })

  it('handles inactivity timeout, activity reset, manual lock, and system lock/suspend', () => {
    const h = createHarness({
      appLockEnabled: false,
      appLockTimeout: 'THREE_MINUTES',
      appLockOnSystemLock: true
    })

    // Enable after startup (like toggling in Settings)
    h.setSettings({ appLockEnabled: true })
    expect(h.manager.isLocked()).toBe(false)

    // Activity at 2 minutes resets timer
    h.advanceMs(2 * 60_000)
    expect(h.manager.checkIdleTimeout()).toBe(false)
    h.manager.recordActivity()

    // Another 2 minutes (total 4m since start, 2m since activity) -> still unlocked
    h.advanceMs(2 * 60_000)
    expect(h.manager.checkIdleTimeout()).toBe(false)
    expect(h.manager.isLocked()).toBe(false)

    // Another 1 minute (3m since activity) -> locks automatically
    h.advanceMs(60_000)
    expect(h.manager.checkIdleTimeout()).toBe(true)
    expect(h.manager.isLocked()).toBe(true)

    // Unlock via password
    expect(h.manager.unlockWithPassword('wrong')).toBe(false)
    expect(h.manager.isLocked()).toBe(true)
    expect(h.manager.unlockWithPassword('secret')).toBe(true)
    expect(h.manager.isLocked()).toBe(false)

    // Manual lock
    expect(h.manager.lock()).toBe(true)
    expect(h.manager.isLocked()).toBe(true)
    expect(h.manager.unlockWithPassword('secret')).toBe(true)

    // System lock / suspend
    expect(h.manager.handleSystemLockOrSuspend()).toBe(true)
    expect(h.manager.isLocked()).toBe(true)
    expect(h.manager.unlockWithPassword('secret')).toBe(true)

    // Disable system-lock sync
    h.setSettings({ appLockOnSystemLock: false })
    expect(h.manager.handleSystemLockOrSuspend()).toBe(false)
    expect(h.manager.isLocked()).toBe(false)
  })

  it('deduplicates concurrent Windows unlock prompts (single-flight)', async () => {
    let resolveAuth!: (res: WindowsAuthResult) => void
    const h = createHarness({ appLockEnabled: true, appLockMode: 'WINDOWS' })
    h.authMock.mockImplementationOnce(
      () =>
        new Promise<WindowsAuthResult>((resolve) => {
          resolveAuth = resolve
        })
    )

    const p1 = h.manager.unlockWithWindows('HavenX', 'Unlock')
    const p2 = h.manager.unlockWithWindows('HavenX', 'Unlock')
    expect(h.manager.isAuthenticating()).toBe(true)
    expect(h.authMock).toHaveBeenCalledTimes(1)

    resolveAuth({ status: 'verified', method: 'windows_hello' })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe('verified')
    expect(r2.status).toBe('verified')
    expect(h.manager.isLocked()).toBe(false)
    expect(h.manager.isAuthenticating()).toBe(false)
  })

  it('keeps app locked when Windows verification is canceled or fails', async () => {
    const h = createHarness({ appLockEnabled: true, appLockMode: 'WINDOWS' })
    h.authMock.mockResolvedValueOnce({ status: 'canceled', method: 'windows_hello' })

    const res = await h.manager.unlockWithWindows('HavenX', 'Unlock')
    expect(res.status).toBe('canceled')
    expect(h.manager.isLocked()).toBe(true)
  })

  it('supports Windows identity verification while unlocked (for enabling/disabling auto-lock)', async () => {
    const h = createHarness({ appLockEnabled: false, appLockMode: 'WINDOWS' })
    h.setSettings({ appLockEnabled: true })
    expect(h.manager.isLocked()).toBe(false)

    // Canceled verification does not disable auto-lock
    h.authMock.mockResolvedValueOnce({ status: 'canceled', method: 'windows_hello' })
    const canceled = await h.manager.verifyWindowsIdentity('HavenX', 'Disable')
    expect(canceled.status).toBe('canceled')
    expect(h.manager.getState().enabled).toBe(true)

    // Verified allows disabling
    h.authMock.mockResolvedValueOnce({ status: 'verified', method: 'windows_hello' })
    const verified = await h.manager.verifyWindowsIdentity('HavenX', 'Disable')
    expect(verified.status).toBe('verified')
    h.setSettings({ appLockEnabled: false })
    expect(h.manager.getState().enabled).toBe(false)
  })

  it('unlocks via forceUnlockAfterVerified when recovering forgotten master password with Windows', async () => {
    const h = createHarness({ appLockEnabled: true, appLockMode: 'PASSWORD' })
    expect(h.manager.isLocked()).toBe(true)

    h.authMock.mockResolvedValueOnce({ status: 'verified', method: 'credui' })
    const res = await h.manager.verifyWindowsIdentity('HavenX', 'Reset password')
    expect(res.status).toBe('verified')
    // Still locked until caller commits reset & explicitly unlocks
    expect(h.manager.isLocked()).toBe(true)

    h.manager.forceUnlockAfterVerified()
    expect(h.manager.isLocked()).toBe(false)
  })
})

describe('Windows Auth Pure Helpers', () => {
  it('converts native window handle buffers safely', () => {
    expect(nativeHandleToBigInt(null)).toBe(0n)
    expect(nativeHandleToBigInt(Buffer.alloc(2))).toBe(0n)

    const buf32 = Buffer.alloc(4)
    buf32.writeUInt32LE(0x12345678, 0)
    expect(nativeHandleToBigInt(buf32)).toBe(0x12345678n)

    const buf64 = Buffer.alloc(8)
    buf64.writeBigUInt64LE(0x00007ff012345678n, 0)
    expect(nativeHandleToBigInt(buf64)).toBe(0x00007ff012345678n)
  })

  it('maps WinRT UserConsentVerificationResult codes accurately', () => {
    expect(mapUserConsentVerificationResult(0)).toEqual({
      status: 'verified',
      method: 'windows_hello'
    })
    expect(mapUserConsentVerificationResult(6)).toEqual({
      status: 'canceled',
      method: 'windows_hello'
    })
    expect(mapUserConsentVerificationResult(4)).toMatchObject({ status: 'failed' })
    expect(mapUserConsentVerificationResult(5)).toMatchObject({ status: 'failed' })
    expect(mapUserConsentVerificationResult(1)).toBe('fallback')
    expect(mapUserConsentVerificationResult(2)).toBe('fallback')
    expect(mapUserConsentVerificationResult(3)).toBe('fallback')
  })
})
