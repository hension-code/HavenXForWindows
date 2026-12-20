import { describe, expect, it, vi } from 'vitest'
import {
  analyzeCheckerboardInvertedCursor,
  renderSolidOutlinedCursor,
  wrapSessionBuilderCursorCallback
} from '../src/shared/rdpCursor'

/** 按 IronRDP 棋盘格规则把指定掩码坐标绘成 RGBA 缓冲区 */
function buildCheckerboardRgba(
  width: number,
  height: number,
  coords: Array<[number, number]>,
  parityFlip = 0
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (const [x, y] of coords) {
    const idx = (y * width + x) * 4
    const isWhite = (((x + y + parityFlip) & 1) === 0)
    const v = isWhite ? 255 : 0
    rgba[idx] = v
    rgba[idx + 1] = v
    rgba[idx + 2] = v
    rgba[idx + 3] = 255
  }
  return rgba
}

/** 构造标准 Windows 工字形 I-beam 坐标（9x17） */
function makeClassicIBeamCoords(): Array<[number, number]> {
  const pts: Array<[number, number]> = []
  // 顶部横杠（y=0, x=1..7, 中间 x=4 可留空或相连，此处模拟经典 Windows 工字）
  for (const x of [1, 2, 3, 5, 6, 7]) pts.push([x, 0])
  // 中央 1px 竖干（x=4, y=1..15）
  for (let y = 1; y <= 15; y++) pts.push([4, y])
  // 底部横杠（y=16）
  for (const x of [1, 2, 3, 5, 6, 7]) pts.push([x, 16])
  return pts
}

describe('rdpCursorFix — 棋盘格反色光标识别与修复', () => {
  it('能准确识别 IronRDP 棋盘格编码的经典 Windows I-beam 光标', () => {
    const rgba = buildCheckerboardRgba(9, 17, makeClassicIBeamCoords(), 0)
    expect(analyzeCheckerboardInvertedCursor(rgba, 9, 17)).toEqual({ kind: 'ibeam' })
  })

  it('裁剪偏移导致奇偶翻转的棋盘格 I-beam 也能准确识别', () => {
    const rgba = buildCheckerboardRgba(9, 17, makeClassicIBeamCoords(), 1)
    expect(analyzeCheckerboardInvertedCursor(rgba, 9, 17)).toEqual({ kind: 'ibeam' })
  })

  it('能识别纯竖线（无上下横杠）和 2px 粗竖干（高 DPI）的棋盘格 I-beam', () => {
    // 1px 纯竖线（1x18）
    const thinCoords: Array<[number, number]> = []
    for (let y = 0; y < 18; y++) thinCoords.push([0, y])
    expect(
      analyzeCheckerboardInvertedCursor(buildCheckerboardRgba(1, 18, thinCoords), 1, 18)
    ).toEqual({ kind: 'ibeam' })

    // 150% DPI 2px 粗竖干工字（11x24）
    const hidpiCoords: Array<[number, number]> = []
    for (let x = 1; x <= 9; x++) {
      hidpiCoords.push([x, 0], [x, 1], [x, 22], [x, 23])
    }
    for (let y = 2; y <= 21; y++) {
      hidpiCoords.push([5, y], [6, y])
    }
    expect(
      analyzeCheckerboardInvertedCursor(buildCheckerboardRgba(11, 24, hidpiCoords), 11, 24)
    ).toEqual({ kind: 'ibeam' })
  })

  it('能识别非 I-beam 的棋盘格反色光标（如十字线）并归类为 inverted-other', () => {
    const cross: Array<[number, number]> = []
    for (let i = 0; i < 15; i++) {
      cross.push([7, i])
      if (i !== 7) cross.push([i, 7])
    }
    const rgba = buildCheckerboardRgba(15, 15, cross)
    expect(analyzeCheckerboardInvertedCursor(rgba, 15, 15)).toEqual({ kind: 'inverted-other' })
  })

  it('不会误判常规黑白实心箭头或带半透明阴影/彩色的光标', () => {
    // 1. 常规黑白实心箭头（大块白色内部 + 黑色描边）
    const arrow = new Uint8ClampedArray(12 * 16 * 4)
    for (let y = 0; y < 14; y++) {
      for (let x = 0; x <= Math.min(y, 10); x++) {
        const idx = (y * 12 + x) * 4
        const isBorder = x === 0 || x === Math.min(y, 10) || y === 13
        const v = isBorder ? 0 : 255
        arrow[idx] = v
        arrow[idx + 1] = v
        arrow[idx + 2] = v
        arrow[idx + 3] = 255
      }
    }
    expect(analyzeCheckerboardInvertedCursor(arrow, 12, 16)).toEqual({ kind: 'normal' })

    // 2. 带半透明投影的光标
    const shadowed = buildCheckerboardRgba(9, 17, makeClassicIBeamCoords())
    shadowed[(5 * 9 + 5) * 4 + 3] = 128
    expect(analyzeCheckerboardInvertedCursor(shadowed, 9, 17)).toEqual({ kind: 'normal' })

    // 3. 含彩色像素的光标
    const colored = buildCheckerboardRgba(9, 17, makeClassicIBeamCoords())
    const mid = (8 * 9 + 4) * 4
    colored[mid] = 0
    colored[mid + 1] = 120
    colored[mid + 2] = 215
    colored[mid + 3] = 255
    expect(analyzeCheckerboardInvertedCursor(colored, 9, 17)).toEqual({ kind: 'normal' })
  })

  it('renderSolidOutlinedCursor 将反色光标重绘为实心黑色 + 1px 白色外描边并偏移热点', () => {
    const cross: Array<[number, number]> = []
    for (let i = 0; i < 11; i++) {
      cross.push([5, i])
      if (i !== 5) cross.push([i, 5])
    }
    const rgba = buildCheckerboardRgba(11, 11, cross)
    const out = renderSolidOutlinedCursor(rgba, 11, 11, 5, 5)

    expect(out.width).toBe(13)
    expect(out.height).toBe(13)
    expect(out.hotspotX).toBe(6)
    expect(out.hotspotY).toBe(6)

    // 中心线应全部变为实心纯黑
    for (let i = 1; i <= 11; i++) {
      const vIdx = (i * out.width + 6) * 4
      expect([out.rgba[vIdx], out.rgba[vIdx + 1], out.rgba[vIdx + 2], out.rgba[vIdx + 3]]).toEqual([
        0, 0, 0, 255
      ])
    }
    // 顶部端点的正上方 (6, 0) 应为 1px 纯白外描边
    const topHaloIdx = (0 * out.width + 6) * 4
    expect([
      out.rgba[topHaloIdx],
      out.rgba[topHaloIdx + 1],
      out.rgba[topHaloIdx + 2],
      out.rgba[topHaloIdx + 3]
    ]).toEqual([255, 255, 255, 255])

    // 32x32 上限边界不超出 32px
    const maxBuf = new Uint8ClampedArray(32 * 32 * 4)
    maxBuf[(16 * 32 + 16) * 4 + 3] = 255
    const maxOut = renderSolidOutlinedCursor(maxBuf, 32, 32, 16, 16)
    expect(maxOut.width).toBe(32)
    expect(maxOut.height).toBe(32)
    expect(maxOut.hotspotX).toBe(16)
    expect(maxOut.hotspotY).toBe(16)
  })

  it('SessionBuilder 代理正确转发方法并对非 url 光标原样透传', () => {
    let registeredCb:
      | ((kind: string, data?: string, hx?: number, hy?: number) => void)
      | null = null
    const destinationSpy = vi.fn()

    class MockSessionBuilder {
      destination(dest: string): this {
        destinationSpy(dest)
        return this
      }
      setCursorStyleCallbackContext(_ctx: unknown): this {
        return this
      }
      setCursorStyleCallback(
        cb: (kind: string, data?: string, hx?: number, hy?: number) => void
      ): this {
        registeredCb = cb
        return this
      }
    }

    const origCbSpy = vi.fn()
    let disposed = false
    const proxiedModule = wrapSessionBuilderCursorCallback(
      { SessionBuilder: MockSessionBuilder, extraProp: 'ok' },
      (origCb, getCtx) => (kind, data, hx, hy) => {
        if (disposed) return
        origCb.call(getCtx(), kind, data, hx, hy)
      }
    )

    expect(proxiedModule.extraProp).toBe('ok')
    const BuilderCtor = proxiedModule.SessionBuilder as new () => MockSessionBuilder
    const builder = new BuilderCtor()
    const fakeCtx = { tag: 'ctx' }
    builder.destination('127.0.0.1:3389').setCursorStyleCallbackContext(fakeCtx).setCursorStyleCallback(origCbSpy)

    expect(destinationSpy).toHaveBeenCalledWith('127.0.0.1:3389')
    expect(registeredCb).not.toBeNull()

    registeredCb!('default', undefined, undefined, undefined)
    expect(origCbSpy).toHaveBeenCalledTimes(1)
    expect(origCbSpy).toHaveBeenCalledWith('default', undefined, undefined, undefined)
    expect(origCbSpy.mock.instances[0]).toBe(fakeCtx)

    // dispose 后不再触发原回调
    disposed = true
    registeredCb!('hidden', undefined, undefined, undefined)
    expect(origCbSpy).toHaveBeenCalledTimes(1)
  })
})
