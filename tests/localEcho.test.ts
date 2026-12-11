import { describe, expect, it } from 'vitest'
import {
  isLikelyShellPromptLine,
  isSensitivePromptLine,
  TerminalLocalEchoEngine,
  type LocalEchoInputContext
} from '../src/shared/terminalLocalEcho'

function makeCtx(overrides: Partial<LocalEchoInputContext> = {}): LocalEchoInputContext {
  return {
    lineBeforeCursor: 'user@la-vps:~$ ',
    isAlternateBuffer: false,
    cursorX: 15,
    cols: 100,
    now: 1000,
    ...overrides
  }
}

describe('TerminalLocalEchoEngine', () => {
  it('recognizes password prompts and standard shell prompts', () => {
    expect(isSensitivePromptLine('[sudo] password for ubuntu: ')).toBe(true)
    expect(isSensitivePromptLine("Enter passphrase for key '/home/u/.ssh/id_ed25519': ")).toBe(true)
    expect(isSensitivePromptLine('请输入密码：')).toBe(true)
    expect(isSensitivePromptLine('user@la-vps:~$ ')).toBe(false)

    expect(isLikelyShellPromptLine('user@la-vps:~$ ')).toBe(true)
    expect(isLikelyShellPromptLine('[root@vps ~]# ')).toBe(true)
    expect(isLikelyShellPromptLine('➜  app ')).toBe(false)
    expect(isLikelyShellPromptLine('➜ ')).toBe(true)
    expect(isLikelyShellPromptLine('[sudo] password for ubuntu: ')).toBe(false)
  })

  it('auto-enables prediction when measured RTT >= 60ms and stays silent on LAN', () => {
    const lan = new TerminalLocalEchoEngine('AUTO')
    let ov = lan.onUserInput('l', makeCtx({ now: 1000 }))
    expect(ov.visible).toBe(false) // 尚未测出 RTT
    lan.onRemoteData('l', 1012) // 12ms LAN
    expect(lan.getRttMs()).toBe(12)
    ov = lan.onUserInput('s', makeCtx({ now: 1020, cursorX: 16 }))
    expect(ov.visible).toBe(false) // 局域网低于阈值，不介入

    const wan = new TerminalLocalEchoEngine('AUTO')
    wan.onUserInput('l', makeCtx({ now: 1000 }))
    wan.onRemoteData('l', 1190) // 190ms 跨太平洋
    expect(wan.getRttMs()).toBe(190)
    ov = wan.onUserInput('s', makeCtx({ now: 1200, cursorX: 16 }))
    expect(ov.visible).toBe(true)
    expect(ov.text).toBe('s')
    expect(ov.offsetCols).toBe(0)
  })

  it('predicts continuous typing and reconciles seamlessly with SGR-colored echo', () => {
    const engine = new TerminalLocalEchoEngine('ALWAYS')
    engine.onUserInput('l', makeCtx({ now: 1000 }))
    engine.onUserInput('s', makeCtx({ now: 1020 }))
    engine.onUserInput(' ', makeCtx({ now: 1040 }))
    const ov = engine.onUserInput('-', makeCtx({ now: 1060 }))
    expect(ov).toEqual({ text: 'ls -', offsetCols: 0, visible: true })

    // 远端带 zsh 颜色高亮分批回显
    const r1 = engine.onRemoteData('\x1b[32ml\x1b[0m', 1200)
    expect(r1.overlay).toEqual({ text: 's -', offsetCols: 0, visible: true })
    expect(engine.getRttMs()).toBe(200)

    const r2 = engine.onRemoteData('s -', 1240)
    expect(r2.overlay).toEqual({ text: '', offsetCols: 0, visible: false })
  })

  it('handles speculative backspace cleanly across out-of-order echo arrival', () => {
    const engine = new TerminalLocalEchoEngine('ALWAYS')
    engine.onUserInput('a', makeCtx({ now: 1000 }))
    engine.onUserInput('\x7f', makeCtx({ now: 1020 }))
    let ov = engine.onUserInput('b', makeCtx({ now: 1040 }))
    expect(ov).toEqual({ text: 'b', offsetCols: 0, visible: true })

    // 远端先回显 'a'：此时真实光标多右移 1 格，overlay 左移 1 格盖住 'a' 并显示 'b'
    const r1 = engine.onRemoteData('a', 1200)
    expect(r1.overlay).toEqual({ text: 'b', offsetCols: -1, visible: true })

    // 远端再回显退格序列 \b \b：真实光标退回原位，offsetCols 归零
    const r2 = engine.onRemoteData('\b \b', 1220)
    expect(r2.overlay).toEqual({ text: 'b', offsetCols: 0, visible: true })

    // 远端最后回显 'b'：全部核销完成
    const r3 = engine.onRemoteData('b', 1240)
    expect(r3.overlay).toEqual({ text: '', offsetCols: 0, visible: false })
  })

  it('never leaks password characters on password prompts or unconfirmed no-echo inputs', () => {
    const engine = new TerminalLocalEchoEngine('ALWAYS')

    // 显式密码提示行
    const ov1 = engine.onUserInput(
      's',
      makeCtx({ lineBeforeCursor: '[sudo] password for root: ', now: 1000 })
    )
    expect(ov1.visible).toBe(false)

    // 未知自定义提示行（回车后未确认状态 + 远端关闭 echo 无回显）
    engine.onUserInput('\r', makeCtx({ now: 2000 }))
    const ov2 = engine.onUserInput('p', makeCtx({ lineBeforeCursor: 'Enter code> ', now: 2100 }))
    const ov3 = engine.onUserInput('1', makeCtx({ lineBeforeCursor: 'Enter code> ', now: 2120 }))
    expect(ov2.visible).toBe(false)
    expect(ov3.visible).toBe(false)
  })

  it('stays conservative in alternate buffer (vim normal mode) until echo is confirmed', () => {
    const engine = new TerminalLocalEchoEngine('ALWAYS')
    // vim normal mode 按 j，不应显示 'j'
    const ov1 = engine.onUserInput(
      'j',
      makeCtx({ lineBeforeCursor: 'const x = 1', isAlternateBuffer: true, now: 1000 })
    )
    expect(ov1.visible).toBe(false)
    // 远端返回光标下移 ESC 序列，清空并保持未确认
    const r1 = engine.onRemoteData('\x1b[B', 1180)
    expect(r1.overlay.visible).toBe(false)

    // 切到 vim insert mode，输入 'a' 并被远端字面回显确认后，后续打字即刻预测
    engine.onUserInput('a', makeCtx({ lineBeforeCursor: '', isAlternateBuffer: true, now: 1300 }))
    engine.onRemoteData('a', 1480)
    const ov2 = engine.onUserInput(
      'b',
      makeCtx({ lineBeforeCursor: 'a', isAlternateBuffer: true, now: 1500 })
    )
    expect(ov2).toEqual({ text: 'b', offsetCols: 0, visible: true })
  })

  it('clears predictions on control keys, mismatch, line wrap edge, and stale timeout', () => {
    const engine = new TerminalLocalEchoEngine('ALWAYS')
    engine.onUserInput('a', makeCtx({ now: 1000 }))
    // Tab 补全清空预测
    expect(engine.onUserInput('\t', makeCtx({ now: 1020 })).visible).toBe(false)

    // 超时自动撤销
    engine.onUserInput('x', makeCtx({ now: 2000 }))
    expect(engine.getOverlayState().visible).toBe(true)
    expect(engine.pruneStale(3300)).toBe(true)
    expect(engine.getOverlayState().visible).toBe(false)

    // 逼近行尾不追加，防止折行错位
    const edgeOv = engine.onUserInput('z', makeCtx({ cursorX: 98, cols: 100, now: 4000 }))
    expect(edgeOv.visible).toBe(false)
  })

  it('disables prediction in OFF mode while still measuring RTT', () => {
    const engine = new TerminalLocalEchoEngine('OFF')
    const ov = engine.onUserInput('k', makeCtx({ now: 1000 }))
    expect(ov.visible).toBe(false)
    engine.onRemoteData('k', 1210)
    expect(engine.getRttMs()).toBe(210)
  })
})
