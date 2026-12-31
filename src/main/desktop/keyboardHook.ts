import { EventEmitter } from 'events'
import { Worker } from 'worker_threads'
import {
  shouldCaptureRdpShortcut,
  winVkToDomKey,
  type RdpCapturedKeyEvent
} from '@shared/rdpKeyboard'

interface WorkerKeyMsg {
  kind: 'key'
  type: 'keydown' | 'keyup'
  vkCode: number
  isExtended: boolean
  metaKey: boolean
  altKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
}

interface WorkerControlMsg {
  kind: 'ready' | 'escape' | 'release' | 'hook-error' | 'error'
  threadId?: number
  message?: string
}

type WorkerOutMsg = WorkerKeyMsg | WorkerControlMsg

/**
 * 在独立 Worker 线程内运行的 Win32 WH_KEYBOARD_LL 低级键盘钩子脚本。
 * 独立消息循环不阻塞 Electron 主线程，且通过 SharedArrayBuffer 实现零延迟开关与前台窗口校验。
 */
const KEYBOARD_HOOK_WORKER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('worker_threads');
const koffi = require(workerData.koffiPath);

const activeView = new Int32Array(workerData.sharedBuf, 0, 1);
const hookSeqView = new Int32Array(workerData.sharedBuf, 4, 1);
const hwndView = new BigUint64Array(workerData.sharedBuf, 8, 1);
const installedView = new Int32Array(workerData.sharedBuf, 16, 1);

const WH_KEYBOARD_LL = 13;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const WM_APP_INSTALL_HOOK = 0x8001;
const WM_APP_UNINSTALL_HOOK = 0x8002;
const LLKHF_EXTENDED = 0x01;
const LLKHF_INJECTED = 0x10;

const VK_TAB = 0x09;
const VK_PAUSE = 0x13;
const VK_ESCAPE = 0x1b;
const VK_SPACE = 0x20;
const VK_HOME = 0x24;
const VK_SNAPSHOT = 0x2c;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;
const VK_F4 = 0x73;
const VK_LSHIFT = 0xa0;
const VK_RSHIFT = 0xa1;
const VK_LCONTROL = 0xa2;
const VK_RCONTROL = 0xa3;
const VK_LMENU = 0xa4;
const VK_RMENU = 0xa5;

const shouldCaptureRdpShortcut = ${shouldCaptureRdpShortcut.toString()};

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');

const KBDLLHOOKSTRUCT = koffi.struct('KBDLLHOOKSTRUCT', {
  vkCode: 'uint32_t',
  scanCode: 'uint32_t',
  flags: 'uint32_t',
  time: 'uint32_t',
  dwExtraInfo: 'uintptr_t'
});

const POINT = koffi.struct('POINT', {
  x: 'int32_t',
  y: 'int32_t'
});

const MSG = koffi.struct('MSG', {
  hwnd: 'uintptr_t',
  message: 'uint32_t',
  wParam: 'uintptr_t',
  lParam: 'intptr_t',
  time: 'uint32_t',
  pt: POINT
});

const LowLevelKeyboardProc = koffi.proto(
  'intptr_t __stdcall LowLevelKeyboardProc(int nCode, uintptr_t wParam, void* lParam)'
);

const SetWindowsHookExW = user32.func(
  'uintptr_t __stdcall SetWindowsHookExW(int idHook, LowLevelKeyboardProc* lpfn, uintptr_t hMod, uint32_t dwThreadId)'
);
const UnhookWindowsHookEx = user32.func('int __stdcall UnhookWindowsHookEx(uintptr_t hhk)');
const CallNextHookEx = user32.func(
  'intptr_t __stdcall CallNextHookEx(uintptr_t hhk, int nCode, uintptr_t wParam, void* lParam)'
);
const GetForegroundWindow = user32.func('uintptr_t __stdcall GetForegroundWindow()');
const GetMessageW = user32.func(
  'int __stdcall GetMessageW(_Out_ MSG* lpMsg, uintptr_t hWnd, uint32_t wMsgFilterMin, uint32_t wMsgFilterMax)'
);
const PeekMessageW = user32.func(
  'int __stdcall PeekMessageW(_Out_ MSG* lpMsg, uintptr_t hWnd, uint32_t wMsgFilterMin, uint32_t wMsgFilterMax, uint32_t wRemoveMsg)'
);
const GetCurrentThreadId = kernel32.func('uint32_t __stdcall GetCurrentThreadId()');
const GetModuleHandleW = kernel32.func('uintptr_t __stdcall GetModuleHandleW(const char16_t* lpModuleName)');
const GetAsyncKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)');

let lwinDown = false;
let rwinDown = false;
let laltDown = false;
let raltDown = false;
let lctrlDown = false;
let rctrlDown = false;
let lshiftDown = false;
let rshiftDown = false;
const swallowedVks = new Set();

function resetModifiers(notifyRelease) {
  const hadAny =
    lwinDown || rwinDown || laltDown || raltDown || lctrlDown || rctrlDown || lshiftDown || rshiftDown || swallowedVks.size > 0;
  lwinDown = false;
  rwinDown = false;
  laltDown = false;
  raltDown = false;
  lctrlDown = false;
  rctrlDown = false;
  lshiftDown = false;
  rshiftDown = false;
  swallowedVks.clear();
  if (notifyRelease && hadAny) {
    parentPort.postMessage({ kind: 'release' });
  }
}

function updateModState(vk, isDown) {
  switch (vk) {
    case VK_LWIN: lwinDown = isDown; break;
    case VK_RWIN: rwinDown = isDown; break;
    case VK_LMENU: laltDown = isDown; break;
    case VK_RMENU: raltDown = isDown; break;
    case VK_LCONTROL: lctrlDown = isDown; break;
    case VK_RCONTROL: rctrlDown = isDown; break;
    case VK_LSHIFT: lshiftDown = isDown; break;
    case VK_RSHIFT: rshiftDown = isDown; break;
    default: break;
  }
}

// 低级键盘钩子可能因系统静默摘除后被重新安装；此时安装前按下的修饰键不会被钩子看到。
// 通过 GetAsyncKeyState 同步真实修饰键状态，保证 Ctrl+Shift+Esc 等组合键不会漏判。
// 注意：当前正在处理的按键在回调内尚未写入异步状态，必须直接采用事件自身的按下/抬起状态。
function refreshModifiersFromAsync(currentVk, currentIsDown) {
  const isDown = (vk) => vk === currentVk ? currentIsDown : (GetAsyncKeyState(vk) & 0x8000) !== 0;
  lwinDown = isDown(VK_LWIN);
  rwinDown = isDown(VK_RWIN);
  laltDown = isDown(VK_LMENU);
  raltDown = isDown(VK_RMENU);
  lctrlDown = isDown(VK_LCONTROL);
  rctrlDown = isDown(VK_RCONTROL);
  lshiftDown = isDown(VK_LSHIFT);
  rshiftDown = isDown(VK_RSHIFT);
}

const hookCb = koffi.register((nCode, wParam, lParam) => {
  // 每次系统调用低级键盘钩子时原子自增，用于主进程检测钩子是否被 Windows 静默摘除
  Atomics.add(hookSeqView, 0, 1);

  if (nCode < 0) {
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const enabled = Atomics.load(activeView, 0) === 1;
  if (!enabled) {
    if (swallowedVks.size > 0 || lwinDown || rwinDown) {
      resetModifiers(false);
    }
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const targetHwnd = Atomics.load(hwndView, 0);
  if (targetHwnd === 0n) {
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const fgHwnd = BigInt(GetForegroundWindow());
  if (fgHwnd !== targetHwnd) {
    resetModifiers(true);
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const isDown = wParam === WM_KEYDOWN || wParam === WM_SYSKEYDOWN;
  const isUp = wParam === WM_KEYUP || wParam === WM_SYSKEYUP;
  if (!isDown && !isUp) {
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const info = koffi.decode(lParam, KBDLLHOOKSTRUCT);
  if ((info.flags & LLKHF_INJECTED) !== 0) {
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  const vk = info.vkCode;
  const isExtended = (info.flags & LLKHF_EXTENDED) !== 0;

  refreshModifiersFromAsync(vk, isDown);
  const prevWinDown = lwinDown || rwinDown;
  const altDown = laltDown || raltDown;
  const ctrlDown = lctrlDown || rctrlDown;
  const shiftDown = lshiftDown || rshiftDown;

  // 紧急释放热键：Ctrl + Alt + Pause 或 Ctrl + Alt + Home 退出独占
  if (isDown && ctrlDown && altDown && (vk === VK_PAUSE || vk === VK_HOME)) {
    Atomics.store(activeView, 0, 0);
    resetModifiers(false);
    parentPort.postMessage({ kind: 'escape' });
    return 1;
  }

  updateModState(vk, isDown);
  const winDown = lwinDown || rwinDown;

  const shouldSwallow = shouldCaptureRdpShortcut(vk, isDown, {
    winDown: prevWinDown,
    altDown,
    ctrlDown,
    shiftDown,
    wasSwallowed: swallowedVks.has(vk)
  });

  if (!shouldSwallow) {
    return CallNextHookEx(0, nCode, wParam, lParam);
  }

  if (isDown) {
    swallowedVks.add(vk);
  } else {
    swallowedVks.delete(vk);
  }

  parentPort.postMessage({
    kind: 'key',
    type: isDown ? 'keydown' : 'keyup',
    vkCode: vk,
    isExtended,
    metaKey: winDown,
    altKey: laltDown || raltDown,
    ctrlKey: lctrlDown || rctrlDown,
    shiftKey: lshiftDown || rshiftDown
  });

  return 1;
}, koffi.pointer(LowLevelKeyboardProc));

const hMod = GetModuleHandleW(null);
let hhook = 0;

function uninstallHook() {
  if (hhook) {
    try {
      UnhookWindowsHookEx(hhook);
    } catch {
      // ignore
    }
    hhook = 0;
  }
  Atomics.store(installedView, 0, 0);
}

function installHook() {
  uninstallHook();
  const next = SetWindowsHookExW(WH_KEYBOARD_LL, hookCb, hMod, 0);
  if (!next) {
    Atomics.store(installedView, 0, 0);
    parentPort.postMessage({ kind: 'hook-error', message: 'SetWindowsHookExW(WH_KEYBOARD_LL) failed' });
    return false;
  }
  hhook = next;
  Atomics.store(installedView, 0, 1);
  refreshModifiersFromAsync();
  return true;
}

const msgOut = {};
// 强制初始化线程消息队列，确保主线程 PostThreadMessageW 立即生效
PeekMessageW(msgOut, 0, 0, 0, 0);

if (Atomics.load(activeView, 0) === 1) {
  installHook();
}

const threadId = GetCurrentThreadId();
parentPort.postMessage({ kind: 'ready', threadId });

while (GetMessageW(msgOut, 0, 0, 0) > 0) {
  if (msgOut.message === WM_APP_INSTALL_HOOK) {
    if (Atomics.load(activeView, 0) === 1) {
      resetModifiers(false);
      installHook();
    } else {
      uninstallHook();
      resetModifiers(false);
    }
  } else if (msgOut.message === WM_APP_UNINSTALL_HOOK) {
    uninstallHook();
    resetModifiers(false);
  }
}

uninstallHook();
koffi.unregister(hookCb);
`;

const WM_QUIT = 0x0012
export const WM_APP_INSTALL_HOOK = 0x8001
export const WM_APP_UNINSTALL_HOOK = 0x8002
const REINSTALL_COOLDOWN_MS = 1500
const INSTALL_GRACE_MS = 400

export interface KeyboardHookBackend {
  isPlatformSupported: () => boolean
  ensureWorker: () => boolean
  getWorkerThreadId: () => number
  postThreadMessage: (threadId: number, msg: number) => void
  disposeWorker: () => void
}

export class RdpKeyboardHookManager extends EventEmitter {
  private readonly sharedBuf = new SharedArrayBuffer(24)
  private readonly activeView = new Int32Array(this.sharedBuf, 0, 1)
  private readonly hookSeqView = new Int32Array(this.sharedBuf, 4, 1)
  private readonly hwndView = new BigUint64Array(this.sharedBuf, 8, 1)
  private readonly installedView = new Int32Array(this.sharedBuf, 16, 1)
  private worker: Worker | null = null
  private workerThreadId = 0
  private grabRequested = false
  private windowActive = true
  private available: boolean
  private postThreadMessageFn: ((tid: number, msg: number, w: number, l: number) => number) | null = null
  private lastObservedHookSeq = 0
  private lastInstallSentAt = 0
  private readonly customBackend?: KeyboardHookBackend
  private readonly now: () => number

  constructor(options?: { backend?: KeyboardHookBackend; now?: () => number }) {
    super()
    this.customBackend = options?.backend
    this.now = options?.now ?? (() => Date.now())
    this.available = options?.backend
      ? options.backend.isPlatformSupported()
      : process.platform === 'win32'
  }

  private ensurePostThreadMessage(): void {
    if (this.customBackend) return
    if (this.postThreadMessageFn || process.platform !== 'win32') return
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const koffi = require('koffi') as typeof import('koffi')
      const user32 = koffi.load('user32.dll')
      this.postThreadMessageFn = user32.func(
        'int __stdcall PostThreadMessageW(uint32_t idThread, uint32_t Msg, uintptr_t wParam, intptr_t lParam)'
      )
    } catch {
      this.available = false
    }
  }

  private postControlMessage(msg: number): boolean {
    if (this.customBackend) {
      const tid = this.customBackend.getWorkerThreadId()
      if (tid <= 0) return false
      this.customBackend.postThreadMessage(tid, msg)
      return true
    }
    if (this.workerThreadId <= 0 || !this.postThreadMessageFn) return false
    try {
      this.postThreadMessageFn(this.workerThreadId, msg, 0, 0)
      return true
    } catch {
      return false
    }
  }

  private ensureWorker(): boolean {
    if (!this.available) return false
    if (this.customBackend) {
      return this.customBackend.ensureWorker()
    }
    if (this.worker) return true
    if (process.platform !== 'win32') return false

    try {
      this.ensurePostThreadMessage()
      if (!this.available) return false
      const koffiPath = require.resolve('koffi')
      const worker = new Worker(KEYBOARD_HOOK_WORKER_SOURCE, {
        eval: true,
        workerData: {
          koffiPath,
          sharedBuf: this.sharedBuf
        }
      })

      worker.on('message', (msg: WorkerOutMsg) => {
        if (msg.kind === 'ready' && typeof msg.threadId === 'number') {
          this.workerThreadId = msg.threadId
          // 同步启动期间可能发生的状态变化
          this.syncHookState(false)
          return
        }
        if (msg.kind === 'escape') {
          this.grabRequested = false
          this.syncHookState(false)
          this.emit('escape')
          return
        }
        if (msg.kind === 'release') {
          this.emit('release')
          return
        }
        if (msg.kind === 'hook-error') {
          Atomics.store(this.installedView, 0, 0)
          return
        }
        if (msg.kind === 'error') {
          this.grabRequested = false
          this.available = false
          Atomics.store(this.activeView, 0, 0)
          Atomics.store(this.installedView, 0, 0)
          return
        }
        if (msg.kind === 'key') {
          const mapped = winVkToDomKey(msg.vkCode, msg.isExtended)
          if (!mapped) return
          const ev: RdpCapturedKeyEvent = {
            type: msg.type,
            code: mapped.code,
            key: mapped.key,
            metaKey: msg.metaKey,
            altKey: msg.altKey,
            ctrlKey: msg.ctrlKey,
            shiftKey: msg.shiftKey
          }
          this.emit('key', ev)
        }
      })

      worker.on('error', () => {
        Atomics.store(this.activeView, 0, 0)
        Atomics.store(this.installedView, 0, 0)
        this.worker = null
        this.workerThreadId = 0
      })

      worker.on('exit', () => {
        Atomics.store(this.installedView, 0, 0)
        this.worker = null
        this.workerThreadId = 0
      })

      this.worker = worker
      return true
    } catch {
      this.available = false
      return false
    }
  }

  private shouldHookBeActive(): boolean {
    return this.available && this.grabRequested && this.windowActive
  }

  private syncHookState(forceReinstall: boolean): void {
    if (!this.shouldHookBeActive()) {
      Atomics.store(this.activeView, 0, 0)
      this.postControlMessage(WM_APP_UNINSTALL_HOOK)
      return
    }

    Atomics.store(this.activeView, 0, 1)
    if (!this.ensureWorker()) {
      Atomics.store(this.activeView, 0, 0)
      return
    }

    const isInstalled = Atomics.load(this.installedView, 0) === 1
    if (forceReinstall || !isInstalled) {
      this.lastObservedHookSeq = Atomics.load(this.hookSeqView, 0)
      this.lastInstallSentAt = this.now()
      this.postControlMessage(WM_APP_INSTALL_HOOK)
    }
  }

  setTargetWindowHandle(nativeHandle: Buffer | null): void {
    if (!nativeHandle || nativeHandle.length < 4) {
      Atomics.store(this.hwndView, 0, 0n)
      return
    }
    const hwnd =
      nativeHandle.length >= 8
        ? nativeHandle.readBigUInt64LE(0)
        : BigInt(nativeHandle.readUInt32LE(0))
    Atomics.store(this.hwndView, 0, hwnd)
  }

  /**
   * 同步主窗口是否处于可拦截状态（前台聚焦、可见、未锁定/未锁屏）。
   * 失焦或锁屏时主动卸载系统低级钩子，聚焦或解锁时重新安装，从源头避免长时间空闲后被 Windows 静默摘除。
   */
  setWindowActive(active: boolean): void {
    const next = Boolean(active)
    const changed = this.windowActive !== next
    this.windowActive = next
    if (!this.available) return

    if (!next) {
      Atomics.store(this.activeView, 0, 0)
      this.postControlMessage(WM_APP_UNINSTALL_HOOK)
      return
    }

    if (this.grabRequested) {
      // 每次切回前台或解锁都强制重新安装一个干净的钩子
      this.syncHookState(changed || Atomics.load(this.installedView, 0) === 0)
    }
  }

  setGrabEnabled(enable: boolean): boolean {
    if (!this.available) {
      this.grabRequested = false
      Atomics.store(this.activeView, 0, 0)
      return false
    }
    if (enable) {
      this.grabRequested = true
      if (!this.windowActive) {
        Atomics.store(this.activeView, 0, 0)
        return true
      }
      if (!this.ensureWorker()) {
        this.grabRequested = false
        Atomics.store(this.activeView, 0, 0)
        return false
      }
      // 显式开启时始终刷新挂载，确保手动开关按钮也可恢复异常钩子
      this.syncHookState(true)
      return true
    }
    this.grabRequested = false
    this.syncHookState(false)
    return false
  }

  /**
   * 强制重新挂载钩子（用于系统休眠唤醒、锁屏解锁或自检发现钩子被系统静默摘除时自愈）。
   */
  reinstallHook(bypassCooldown = false): boolean {
    if (!this.shouldHookBeActive()) return false
    const now = this.now()
    if (!bypassCooldown && now - this.lastInstallSentAt < REINSTALL_COOLDOWN_MS) {
      return false
    }
    this.syncHookState(true)
    return true
  }

  /**
   * 当主窗口渲染进程收到真实按键时调用：
   * 若独占已开启但钩子计数未随按键增长，说明 WH_KEYBOARD_LL 已被 Windows 静默摘除，立即触发自愈重装。
   */
  notifyRendererKeyInput(): boolean {
    if (!this.shouldHookBeActive()) return false
    const now = this.now()
    if (now - this.lastInstallSentAt < INSTALL_GRACE_MS) {
      this.lastObservedHookSeq = Atomics.load(this.hookSeqView, 0)
      return false
    }
    const currentSeq = Atomics.load(this.hookSeqView, 0)
    const isInstalled = Atomics.load(this.installedView, 0) === 1
    if (!isInstalled || currentSeq === this.lastObservedHookSeq) {
      return this.reinstallHook(false)
    }
    this.lastObservedHookSeq = currentSeq
    return false
  }

  /** 测试辅助：读取或模拟共享内存中的钩子状态 */
  getHookDiagnostics(): {
    grabRequested: boolean
    windowActive: boolean
    activeFlag: number
    installedFlag: number
    hookSeq: number
  } {
    return {
      grabRequested: this.grabRequested,
      windowActive: this.windowActive,
      activeFlag: Atomics.load(this.activeView, 0),
      installedFlag: Atomics.load(this.installedView, 0),
      hookSeq: Atomics.load(this.hookSeqView, 0)
    }
  }

  /** 测试辅助：模拟底层钩子状态与按键回调计数 */
  simulateHookStateForTest(patch: { installed?: boolean; bumpSeq?: number }): void {
    if (patch.installed !== undefined) {
      Atomics.store(this.installedView, 0, patch.installed ? 1 : 0)
    }
    if (patch.bumpSeq) {
      Atomics.add(this.hookSeqView, 0, patch.bumpSeq)
    }
  }

  isGrabEnabled(): boolean {
    return this.grabRequested
  }

  isSupported(): boolean {
    return this.available
  }

  dispose(): void {
    this.grabRequested = false
    this.windowActive = false
    Atomics.store(this.activeView, 0, 0)
    Atomics.store(this.hwndView, 0, 0n)
    Atomics.store(this.installedView, 0, 0)

    if (this.customBackend) {
      this.customBackend.disposeWorker()
      return
    }

    const worker = this.worker
    const tid = this.workerThreadId
    this.worker = null
    this.workerThreadId = 0

    if (tid > 0 && this.postThreadMessageFn) {
      try {
        // 发送 WM_QUIT 优雅退出 GetMessageW 循环并卸载系统钩子
        this.postThreadMessageFn(tid, WM_QUIT, 0, 0)
      } catch {
        // ignore
      }
    }
    if (worker) {
      setTimeout(() => {
        void worker.terminate()
      }, 200)
    }
  }
}
