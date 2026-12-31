import { describe, expect, it } from 'vitest'
import {
  shouldCaptureRdpShortcut,
  winVkToDomKey,
  type RdpShortcutState
} from '../src/shared/rdpKeyboard'

const baseState: RdpShortcutState = {
  winDown: false,
  altDown: false,
  ctrlDown: false,
  shiftDown: false,
  wasSwallowed: false
}

describe('RDP system shortcut capture decision', () => {
  it('captures Ctrl+Shift+Esc (Task Manager) for the remote host', () => {
    expect(shouldCaptureRdpShortcut(0x1b, true, { ...baseState, ctrlDown: true, shiftDown: true })).toBe(true)
    // Ctrl+Esc is part of the same Escape capture rule.
    expect(shouldCaptureRdpShortcut(0x1b, true, { ...baseState, ctrlDown: true })).toBe(true)
    // Plain Esc and Shift+Esc (e.g. terminal sequences) must stay local.
    expect(shouldCaptureRdpShortcut(0x1b, true, baseState)).toBe(false)
    expect(shouldCaptureRdpShortcut(0x1b, true, { ...baseState, shiftDown: true })).toBe(false)
  })

  it('captures multi-key Win combinations including Win+Ctrl+Shift+B', () => {
    expect(shouldCaptureRdpShortcut(0x5b, true, baseState)).toBe(true)
    expect(shouldCaptureRdpShortcut(0x5c, true, baseState)).toBe(true)
    expect(
      shouldCaptureRdpShortcut(0x42, true, {
        ...baseState,
        winDown: true,
        ctrlDown: true,
        shiftDown: true
      })
    ).toBe(true)
  })

  it('captures Alt+Shift+NumLock (Mouse Keys) and PrintScreen accessibility shortcuts', () => {
    expect(
      shouldCaptureRdpShortcut(0x90, true, { ...baseState, altDown: true, shiftDown: true })
    ).toBe(true)
    expect(shouldCaptureRdpShortcut(0x90, true, { ...baseState, altDown: true })).toBe(false)
    expect(shouldCaptureRdpShortcut(0x2c, true, baseState)).toBe(true)
    expect(
      shouldCaptureRdpShortcut(0x2c, true, { ...baseState, altDown: true, shiftDown: true })
    ).toBe(true)
  })

  it('captures Alt+Tab / Alt+Esc / Alt+F4 / Alt+Space but not unrelated Alt combos', () => {
    for (const vk of [0x09, 0x1b, 0x73, 0x20]) {
      expect(shouldCaptureRdpShortcut(vk, true, { ...baseState, altDown: true })).toBe(true)
    }
    expect(shouldCaptureRdpShortcut(0x45, true, { ...baseState, altDown: true })).toBe(false)
  })

  it('captures key-up only for keys that were swallowed on key-down', () => {
    expect(shouldCaptureRdpShortcut(0x1b, false, { ...baseState, wasSwallowed: true })).toBe(true)
    expect(shouldCaptureRdpShortcut(0x1b, false, { ...baseState, wasSwallowed: false })).toBe(false)
  })

  it('leaves Ctrl+Alt+Del to the Windows secure attention sequence', () => {
    // Ctrl+Alt+Del is handled by winlogon and cannot be blocked by WH_KEYBOARD_LL;
    // the RDP UI provides a dedicated "Send Ctrl+Alt+Del" button instead.
    expect(
      shouldCaptureRdpShortcut(0x2e, true, { ...baseState, ctrlDown: true, altDown: true })
    ).toBe(false)
  })

  it('still maps the modifier and Escape virtual keys to DOM codes', () => {
    expect(winVkToDomKey(0xa2, false)).toEqual({ code: 'ControlLeft', key: 'Control' })
    expect(winVkToDomKey(0xa0, false)).toEqual({ code: 'ShiftLeft', key: 'Shift' })
    expect(winVkToDomKey(0x1b, false)).toEqual({ code: 'Escape', key: 'Escape' })
  })
})
