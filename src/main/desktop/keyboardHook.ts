import { EventEmitter } from 'events'
import { Worker } from 'worker_threads'
import { winVkToDomKey, type RdpCapturedKeyEvent } from '@shared/rdpKeyboard'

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
  kind: 'ready' | 'escape' | 'release' | 'error'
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
const hwndView = new BigUint64Array(workerData.sharedBuf, 8, 1);

const WH_KEYBOARD_LL = 13;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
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

const hookCb = koffi.register((nCode, wParam, lParam) => {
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

  let shouldSwallow = false;

  if (vk === VK_LWIN || vk === VK_RWIN) {
    // 吞掉本机 Win 键，防止弹出本机开始菜单或触发本机 Win+* 热键
    shouldSwallow = true;
  } else if (isDown && prevWinDown) {
    // Win 键按住期间的所有按键（如 Win+E / Win+R / Win+D / Win+Tab / Win+方向键）一律按序转发
    shouldSwallow = true;
  } else if (isDown && altDown && (vk === VK_TAB || vk === VK_ESCAPE || vk === VK_F4 || vk === VK_SPACE)) {
    // Alt+Tab / Alt+Esc / Alt+F4 / Alt+Space 交给远程处理
    shouldSwallow = true;
  } else if (isDown && ctrlDown && vk === VK_ESCAPE) {
    // Ctrl+Esc 交给远程处理
    shouldSwallow = true;
  } else if (isDown && vk === VK_SNAPSHOT) {
    // PrintScreen 交给远程处理
    shouldSwallow = true;
  } else if (isUp && swallowedVks.has(vk)) {
    // 凡是按下时被吞掉的键，抬起时必须也吞掉并配对释放，杜绝卡键
    shouldSwallow = true;
  }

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
const hhook = SetWindowsHookExW(WH_KEYBOARD_LL, hookCb, hMod, 0);
if (!hhook) {
  koffi.unregister(hookCb);
  parentPort.postMessage({ kind: 'error', message: 'SetWindowsHookExW(WH_KEYBOARD_LL) failed' });
  process.exit(1);
}

const msgOut = {};
// 强制初始化线程消息队列，确保主线程 PostThreadMessageW(WM_QUIT) 立即生效
PeekMessageW(msgOut, 0, 0, 0, 0);

const threadId = GetCurrentThreadId();
parentPort.postMessage({ kind: 'ready', threadId });

while (GetMessageW(msgOut, 0, 0, 0) > 0) {
  // 维持低级钩子所需的 Win32 消息泵
}

UnhookWindowsHookEx(hhook);
koffi.unregister(hookCb);
`;

export class RdpKeyboardHookManager extends EventEmitter {
  private readonly sharedBuf = new SharedArrayBuffer(16)
  private readonly activeView = new Int32Array(this.sharedBuf, 0, 1)
  private readonly hwndView = new BigUint64Array(this.sharedBuf, 8, 1)
  private worker: Worker | null = null
  private workerThreadId = 0
  private enabled = false
  private available = process.platform === 'win32'
  private postThreadMessageFn: ((tid: number, msg: number, w: number, l: number) => number) | null = null

  private ensurePostThreadMessage(): void {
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

  private ensureWorker(): void {
    if (this.worker || !this.available || process.platform !== 'win32') return

    try {
      this.ensurePostThreadMessage()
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
          return
        }
        if (msg.kind === 'escape') {
          this.enabled = false
          Atomics.store(this.activeView, 0, 0)
          this.emit('escape')
          return
        }
        if (msg.kind === 'release') {
          this.emit('release')
          return
        }
        if (msg.kind === 'error') {
          this.enabled = false
          this.available = false
          Atomics.store(this.activeView, 0, 0)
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
        this.enabled = false
        Atomics.store(this.activeView, 0, 0)
        this.worker = null
        this.workerThreadId = 0
      })

      worker.on('exit', () => {
        this.worker = null
        this.workerThreadId = 0
      })

      this.worker = worker
    } catch {
      this.available = false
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

  setGrabEnabled(enable: boolean): boolean {
    if (!this.available || process.platform !== 'win32') {
      this.enabled = false
      Atomics.store(this.activeView, 0, 0)
      return false
    }
    if (enable) {
      this.ensureWorker()
      if (!this.worker) {
        this.enabled = false
        Atomics.store(this.activeView, 0, 0)
        return false
      }
      this.enabled = true
      Atomics.store(this.activeView, 0, 1)
      return true
    }
    this.enabled = false
    Atomics.store(this.activeView, 0, 0)
    return false
  }

  isGrabEnabled(): boolean {
    return this.enabled
  }

  isSupported(): boolean {
    return this.available
  }

  dispose(): void {
    this.enabled = false
    Atomics.store(this.activeView, 0, 0)
    Atomics.store(this.hwndView, 0, 0n)

    const worker = this.worker
    const tid = this.workerThreadId
    this.worker = null
    this.workerThreadId = 0

    if (tid > 0 && this.postThreadMessageFn) {
      try {
        // 发送 WM_QUIT 优雅退出 GetMessageW 循环并卸载系统钩子
        this.postThreadMessageFn(tid, 0x0012, 0, 0)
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
