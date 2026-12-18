import { describe, expect, it } from 'vitest'
import {
  RdpKeyboardHookManager,
  WM_APP_INSTALL_HOOK,
  WM_APP_UNINSTALL_HOOK,
  type KeyboardHookBackend
} from '../src/main/desktop/keyboardHook'

function createMockHookHarness() {
  let nowMs = 10_000
  let workerRunning = false
  const postedMessages: number[] = []
  let manager!: RdpKeyboardHookManager

  const backend: KeyboardHookBackend = {
    isPlatformSupported: () => true,
    ensureWorker: () => {
      workerRunning = true
      return true
    },
    getWorkerThreadId: () => (workerRunning ? 42 : 0),
    postThreadMessage: (_tid, msg) => {
      postedMessages.push(msg)
      if (msg === WM_APP_INSTALL_HOOK) {
        manager.simulateHookStateForTest({ installed: true })
      } else if (msg === WM_APP_UNINSTALL_HOOK) {
        manager.simulateHookStateForTest({ installed: false })
      }
    },
    disposeWorker: () => {
      workerRunning = false
    }
  }

  manager = new RdpKeyboardHookManager({
    backend,
    now: () => nowMs
  })

  return {
    manager,
    postedMessages,
    advanceTime: (ms: number) => {
      nowMs += ms
    }
  }
}

describe('RdpKeyboardHookManager on-demand hook & self-healing', () => {
  it('uninstalls hook on window blur/lock and reinstalls cleanly on focus/unlock', () => {
    const { manager, postedMessages } = createMockHookHarness()

    expect(manager.setGrabEnabled(true)).toBe(true)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK])
    expect(manager.getHookDiagnostics()).toMatchObject({
      grabRequested: true,
      windowActive: true,
      activeFlag: 1,
      installedFlag: 1
    })

    // 切走窗口或触发应用锁/系统锁屏 -> 立即卸载低级钩子，避免后台长时间空闲被系统摘除
    manager.setWindowActive(false)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK, WM_APP_UNINSTALL_HOOK])
    expect(manager.getHookDiagnostics()).toMatchObject({
      grabRequested: true,
      windowActive: false,
      activeFlag: 0,
      installedFlag: 0
    })

    // 切回窗口或应用解锁 -> 自动重装干净钩子，恢复独占键盘
    manager.setWindowActive(true)
    expect(postedMessages).toEqual([
      WM_APP_INSTALL_HOOK,
      WM_APP_UNINSTALL_HOOK,
      WM_APP_INSTALL_HOOK
    ])
    expect(manager.getHookDiagnostics()).toMatchObject({
      grabRequested: true,
      windowActive: true,
      activeFlag: 1,
      installedFlag: 1
    })

    // 关闭独占 -> 卸载钩子
    expect(manager.setGrabEnabled(false)).toBe(false)
    expect(postedMessages.at(-1)).toBe(WM_APP_UNINSTALL_HOOK)
    expect(manager.getHookDiagnostics().installedFlag).toBe(0)
  })

  it('detects silently dropped WH_KEYBOARD_LL hook on real key input and self-heals', () => {
    const { manager, postedMessages, advanceTime } = createMockHookHarness()

    manager.setGrabEnabled(true)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK])

    // 超过安装宽限期
    advanceTime(2000)

    // 场景 1：钩子健康，OS 按键进入前 hookSeq 正常递增 -> 不触发重装
    manager.simulateHookStateForTest({ bumpSeq: 1 })
    expect(manager.notifyRendererKeyInput()).toBe(false)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK])

    // 场景 2：长时间挂机后钩子被 Windows 静默摘除，渲染进程收到按键但 hookSeq 纹丝不动 -> 立刻重装自愈
    advanceTime(5000)
    expect(manager.notifyRendererKeyInput()).toBe(true)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK, WM_APP_INSTALL_HOOK])

    // 冷却期内重复触发不会抖动重装
    advanceTime(500)
    expect(manager.notifyRendererKeyInput()).toBe(false)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK, WM_APP_INSTALL_HOOK])
  })

  it('supports forced reinstall after system resume/unlock while active', () => {
    const { manager, postedMessages } = createMockHookHarness()

    manager.setGrabEnabled(true)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK])

    // 系统休眠/锁屏恢复时支持无视冷却强制刷新钩子句柄
    expect(manager.reinstallHook(true)).toBe(true)
    expect(postedMessages).toEqual([WM_APP_INSTALL_HOOK, WM_APP_INSTALL_HOOK])
  })
})
