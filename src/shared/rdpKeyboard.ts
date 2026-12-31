export interface RdpCapturedKeyEvent {
  type: 'keydown' | 'keyup'
  code: string
  key: string
  metaKey: boolean
  altKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
}

export interface DomKeyMapping {
  code: string
  key: string
}

const VK_MAP: Record<number, DomKeyMapping> = {
  0x08: { code: 'Backspace', key: 'Backspace' },
  0x09: { code: 'Tab', key: 'Tab' },
  0x0d: { code: 'Enter', key: 'Enter' },
  0x13: { code: 'Pause', key: 'Pause' },
  0x14: { code: 'CapsLock', key: 'CapsLock' },
  0x1b: { code: 'Escape', key: 'Escape' },
  0x20: { code: 'Space', key: ' ' },
  0x21: { code: 'PageUp', key: 'PageUp' },
  0x22: { code: 'PageDown', key: 'PageDown' },
  0x23: { code: 'End', key: 'End' },
  0x24: { code: 'Home', key: 'Home' },
  0x25: { code: 'ArrowLeft', key: 'ArrowLeft' },
  0x26: { code: 'ArrowUp', key: 'ArrowUp' },
  0x27: { code: 'ArrowRight', key: 'ArrowRight' },
  0x28: { code: 'ArrowDown', key: 'ArrowDown' },
  0x2c: { code: 'PrintScreen', key: 'PrintScreen' },
  0x2d: { code: 'Insert', key: 'Insert' },
  0x2e: { code: 'Delete', key: 'Delete' },
  0x5b: { code: 'MetaLeft', key: 'Meta' },
  0x5c: { code: 'MetaRight', key: 'Meta' },
  0x5d: { code: 'ContextMenu', key: 'ContextMenu' },
  0x6a: { code: 'NumpadMultiply', key: '*' },
  0x6b: { code: 'NumpadAdd', key: '+' },
  0x6d: { code: 'NumpadSubtract', key: '-' },
  0x6e: { code: 'NumpadDecimal', key: '.' },
  0x6f: { code: 'NumpadDivide', key: '/' },
  0x90: { code: 'NumLock', key: 'NumLock' },
  0x91: { code: 'ScrollLock', key: 'ScrollLock' },
  0xa0: { code: 'ShiftLeft', key: 'Shift' },
  0xa1: { code: 'ShiftRight', key: 'Shift' },
  0xa2: { code: 'ControlLeft', key: 'Control' },
  0xa3: { code: 'ControlRight', key: 'Control' },
  0xa4: { code: 'AltLeft', key: 'Alt' },
  0xa5: { code: 'AltRight', key: 'Alt' },
  0xba: { code: 'Semicolon', key: ';' },
  0xbb: { code: 'Equal', key: '=' },
  0xbc: { code: 'Comma', key: ',' },
  0xbd: { code: 'Minus', key: '-' },
  0xbe: { code: 'Period', key: '.' },
  0xbf: { code: 'Slash', key: '/' },
  0xc0: { code: 'Backquote', key: '`' },
  0xdb: { code: 'BracketLeft', key: '[' },
  0xdc: { code: 'Backslash', key: '\\' },
  0xdd: { code: 'BracketRight', key: ']' },
  0xde: { code: 'Quote', key: "'" }
}

/**
 * 将 Windows Virtual-Key Code 与扩展键标志转换为标准 DOM KeyboardEvent.code / key。
 * 供 RDP 独占键盘钩子向 IronRDP 准确转发扫描码。
 */
export function winVkToDomKey(vkCode: number, isExtended: boolean): DomKeyMapping | null {
  // 0 - 9
  if (vkCode >= 0x30 && vkCode <= 0x39) {
    const ch = String.fromCharCode(vkCode)
    return { code: `Digit${ch}`, key: ch }
  }
  // A - Z
  if (vkCode >= 0x41 && vkCode <= 0x5a) {
    const ch = String.fromCharCode(vkCode)
    return { code: `Key${ch}`, key: ch.toLowerCase() }
  }
  // Numpad 0 - 9
  if (vkCode >= 0x60 && vkCode <= 0x69) {
    const digit = String(vkCode - 0x60)
    return { code: `Numpad${digit}`, key: digit }
  }
  // F1 - F12
  if (vkCode >= 0x70 && vkCode <= 0x7b) {
    const n = vkCode - 0x6f
    return { code: `F${n}`, key: `F${n}` }
  }
  // 小键盘 Enter
  if (vkCode === 0x0d && isExtended) {
    return { code: 'NumpadEnter', key: 'Enter' }
  }
  return VK_MAP[vkCode] ?? null
}

export interface RdpShortcutState {
  winDown: boolean
  altDown: boolean
  ctrlDown: boolean
  shiftDown: boolean
  wasSwallowed: boolean
}

/**
 * 判断按键是否属于需要从宿主机截获并转发给远程的 Windows 系统快捷键。
 * 该函数会被内嵌到键盘钩子 Worker 中执行，必须保持为不依赖外部变量的纯函数。
 */
export function shouldCaptureRdpShortcut(
  vkCode: number,
  isDown: boolean,
  state: RdpShortcutState
): boolean {
  const VK_TAB = 0x09
  const VK_ESCAPE = 0x1b
  const VK_SPACE = 0x20
  const VK_SNAPSHOT = 0x2c
  const VK_LWIN = 0x5b
  const VK_RWIN = 0x5c
  const VK_F4 = 0x73
  const VK_NUMLOCK = 0x90

  if (vkCode === VK_LWIN || vkCode === VK_RWIN) {
    // 吞掉本机 Win 键，防止弹出本机开始菜单或触发本机 Win+* 热键
    return true
  }
  if (isDown && state.winDown) {
    // Win 键按住期间的所有按键（如 Win+E / Win+R / Win+D / Win+Tab / Win+Ctrl+Shift+B）一律转发
    return true
  }
  if (
    isDown &&
    state.altDown &&
    (vkCode === VK_TAB || vkCode === VK_ESCAPE || vkCode === VK_F4 || vkCode === VK_SPACE)
  ) {
    // Alt+Tab / Alt+Esc / Alt+F4 / Alt+Space 交给远程处理
    return true
  }
  if (isDown && state.ctrlDown && vkCode === VK_ESCAPE) {
    // Ctrl+Esc 与 Ctrl+Shift+Esc（打开任务管理器）都交给远程处理
    return true
  }
  if (isDown && state.altDown && state.shiftDown && vkCode === VK_NUMLOCK) {
    // Alt+Shift+NumLock（鼠标键）这一三键无障碍快捷键也交给远程处理
    return true
  }
  if (isDown && vkCode === VK_SNAPSHOT) {
    // PrintScreen（含 Alt+PrintScreen / Alt+Shift+PrintScreen / Win+PrintScreen）交给远程处理
    return true
  }
  if (!isDown && state.wasSwallowed) {
    // 凡是按下时被吞掉的键，抬起时必须也吞掉并配对释放，杜绝卡键
    return true
  }
  return false
}
