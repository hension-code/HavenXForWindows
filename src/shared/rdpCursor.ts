export type InvertedCursorAnalysis =
  | { kind: 'normal' }
  | { kind: 'ibeam' }
  | { kind: 'inverted-other' }

export interface SolidOutlinedCursorResult {
  rgba: Uint8ClampedArray
  width: number
  height: number
  hotspotX: number
  hotspotY: number
}

export type CursorStyleCallbackFn = (
  cursorKind: string,
  cursorData: string | undefined,
  hotspotX: number | undefined,
  hotspotY: number | undefined
) => void

const MAX_BROWSER_CURSOR_SIZE = 32

/**
 * 识别 IronRDP 在硬件指针模式下为 Windows 反色（XOR）光标生成的 1x1 黑白棋盘格位图。
 *
 * IronRDP (ironrdp-graphics/src/pointer.rs) 将反色像素解码为：
 * `(row + col) % 2 === 0` 时纯白 (255,255,255,255)，否则纯黑 (0,0,0,255)。
 * 对于 1px 宽的 I-beam 竖干，这会导致黑白像素交替，在浅/深背景上看起来像一条虚线。
 */
export function analyzeCheckerboardInvertedCursor(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): InvertedCursorAnalysis {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { kind: 'normal' }
  }

  let opaqueCount = 0
  let blackCount = 0
  let whiteCount = 0
  let parityMatch0 = 0
  let parityMatch1 = 0

  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1

  // 0 = 透明，1 = 纯黑，2 = 纯白
  const state = new Uint8Array(width * height)
  const rowCount = new Int32Array(height)
  const rowMinX = new Int32Array(height).fill(width)
  const rowMaxX = new Int32Array(height).fill(-1)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const r = rgba[idx]
      const g = rgba[idx + 1]
      const b = rgba[idx + 2]
      const a = rgba[idx + 3]

      if (a === 0) continue
      // 存在半透明像素（抗锯齿/投影）则不是纯棋盘格反色光标
      if (a < 250) return { kind: 'normal' }

      const isBlack = r === 0 && g === 0 && b === 0
      const isWhite = r === 255 && g === 255 && b === 255
      if (!isBlack && !isWhite) {
        return { kind: 'normal' }
      }

      opaqueCount++
      if (isBlack) blackCount++
      else whiteCount++

      const even = ((x + y) & 1) === 0
      if ((even && isWhite) || (!even && isBlack)) parityMatch0++
      if ((even && isBlack) || (!even && isWhite)) parityMatch1++

      state[y * width + x] = isBlack ? 1 : 2
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y

      rowCount[y]++
      if (x < rowMinX[y]) rowMinX[y] = x
      if (x > rowMaxX[y]) rowMaxX[y] = x
    }
  }

  if (opaqueCount < 8 || blackCount < 2 || whiteCount < 2) {
    return { kind: 'normal' }
  }

  // 全局棋盘格奇偶一致性校验
  const parityRatio = Math.max(parityMatch0, parityMatch1) / opaqueCount
  if (parityRatio < 0.96) {
    return { kind: 'normal' }
  }

  // 4-邻域黑白交替校验：避免将常规黑白实心图形误判为棋盘格
  let adjPairs = 0
  let altPairs = 0
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const cur = state[y * width + x]
      if (cur === 0) continue
      if (x + 1 <= maxX) {
        const right = state[y * width + (x + 1)]
        if (right !== 0) {
          adjPairs++
          if (right !== cur) altPairs++
        }
      }
      if (y + 1 <= maxY) {
        const down = state[(y + 1) * width + x]
        if (down !== 0) {
          adjPairs++
          if (down !== cur) altPairs++
        }
      }
    }
  }

  if (adjPairs < 4 || altPairs / adjPairs < 0.96) {
    return { kind: 'normal' }
  }

  // 几何特征判定：标准 I-beam（工字形 / 文本选择竖线）
  const bboxW = maxX - minX + 1
  const bboxH = maxY - minY + 1
  if (bboxH >= 10 && bboxH <= 32 && bboxW <= 18 && bboxH >= bboxW * 1.25) {
    const centerX = (minX + maxX) / 2
    const trim = Math.max(2, Math.floor(bboxH * 0.22))
    const midStart = minY + trim
    const midEnd = maxY - trim

    if (midEnd >= midStart + 3) {
      let stemValid = true
      for (let y = midStart; y <= midEnd; y++) {
        if (rowCount[y] <= 0) {
          stemValid = false
          break
        }
        const span = rowMaxX[y] - rowMinX[y] + 1
        const rowMidX = (rowMinX[y] + rowMaxX[y]) / 2
        if (span > 3 || Math.abs(rowMidX - centerX) > 2) {
          stemValid = false
          break
        }
      }
      if (stemValid) {
        return { kind: 'ibeam' }
      }
    }
  }

  return { kind: 'inverted-other' }
}

/**
 * 将棋盘格反色光标重绘为「实心黑色 + 1px 白色外描边」，保证深浅背景均清晰连续。
 */
export function renderSolidOutlinedCursor(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  hotspotX: number,
  hotspotY: number
): SolidOutlinedCursorResult {
  const padX = width + 2 <= MAX_BROWSER_CURSOR_SIZE ? 1 : 0
  const padY = height + 2 <= MAX_BROWSER_CURSOR_SIZE ? 1 : 0
  const outW = width + padX * 2
  const outH = height + padY * 2
  const out = new Uint8ClampedArray(outW * outH * 4)

  const setPixel = (x: number, y: number, r: number, g: number, b: number, a: number): void => {
    if (x < 0 || y < 0 || x >= outW || y >= outH) return
    const idx = (y * outW + x) * 4
    out[idx] = r
    out[idx + 1] = g
    out[idx + 2] = b
    out[idx + 3] = a
  }

  // 第一遍：为每个不透明像素的四邻域绘制 1px 白色外描边
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] === 0) continue
      const ox = x + padX
      const oy = y + padY
      setPixel(ox - 1, oy, 255, 255, 255, 255)
      setPixel(ox + 1, oy, 255, 255, 255, 255)
      setPixel(ox, oy - 1, 255, 255, 255, 255)
      setPixel(ox, oy + 1, 255, 255, 255, 255)
    }
  }

  // 第二遍：将原光标不透明像素统一绘为实心黑色，覆盖内部描边
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] === 0) continue
      setPixel(x + padX, y + padY, 0, 0, 0, 255)
    }
  }

  return {
    rgba: out,
    width: outW,
    height: outH,
    hotspotX: Math.min(outW - 1, Math.max(0, Math.round(hotspotX) + padX)),
    hotspotY: Math.min(outH - 1, Math.max(0, Math.round(hotspotY) + padY))
  }
}

/**
 * 代理 IronRDP SessionBuilder 构造函数，拦截 setCursorStyleCallback 与其上下文，
 * 同时保持所有其它方法（包括链式调用）完全透传。
 */
export function wrapSessionBuilderCursorCallback<T extends { SessionBuilder: new () => unknown }>(
  backend: T,
  wrapCallback: (origCb: CursorStyleCallbackFn, getCtx: () => unknown) => CursorStyleCallbackFn
): Record<string, unknown> {
  const RealSessionBuilder = backend.SessionBuilder

  class ProxiedSessionBuilder {
    constructor() {
      const realBuilder = new RealSessionBuilder() as Record<string, unknown>
      let origCtx: unknown = undefined

      const proxy: Record<string, unknown> = new Proxy(realBuilder, {
        get(target, prop) {
          if (prop === 'setCursorStyleCallbackContext') {
            return (ctx: unknown) => {
              origCtx = ctx
              ;(target.setCursorStyleCallbackContext as (c: unknown) => unknown)(ctx)
              return proxy
            }
          }

          if (prop === 'setCursorStyleCallback') {
            return (origCb: CursorStyleCallbackFn) => {
              const wrapped = wrapCallback(origCb, () => origCtx)
              ;(target.setCursorStyleCallback as (cb: CursorStyleCallbackFn) => unknown)(wrapped)
              return proxy
            }
          }

          const val = Reflect.get(target, prop)
          if (typeof val === 'function') {
            return (...args: unknown[]) => {
              const res = val.apply(target, args)
              return res === target ? proxy : res
            }
          }
          return val
        }
      })

      return proxy
    }
  }

  return {
    ...backend,
    SessionBuilder: ProxiedSessionBuilder
  }
}
