import type { UserInteraction } from '@devolutions/iron-remote-desktop'
import {
  analyzeCheckerboardInvertedCursor,
  renderSolidOutlinedCursor,
  wrapSessionBuilderCursorCallback,
  type CursorStyleCallbackFn
} from '@shared/rdpCursor'

type CursorFixAction =
  | { kind: 'passthrough' }
  | { kind: 'css'; value: string }
  | { kind: 'url'; dataUrl: string; hotspotX: number; hotspotY: number }

const CURSOR_CACHE_LIMIT = 64

function decodeDataUrlToImageData(dataUrl: string): Promise<ImageData | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width
        const h = img.naturalHeight || img.height
        if (w <= 0 || h <= 0) {
          resolve(null)
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.drawImage(img, 0, 0)
        resolve(ctx.getImageData(0, 0, w, h))
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = dataUrl
  })
}

function encodeImageDataToPngDataUrl(rgba: Uint8ClampedArray, width: number, height: number): string | null {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const imageData = ctx.createImageData(width, height)
    imageData.data.set(rgba)
    ctx.putImageData(imageData, 0, 0)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

export interface CursorFixController {
  module: Record<string, unknown>
  dispose: () => void
}

/**
 * 轻量代理 IronRDP Backend.SessionBuilder 的 setCursorStyleCallback：
 * - 将棋盘格反色 I-beam 映射为本机原生 CSS `text` 光标（实心、高 DPI 锐利、硬件自动反色）
 * - 将其他棋盘格反色光标重绘为实心黑 + 1px 白描边
 * - 常规光标与系统光标零损耗原样透传
 */
export function createCursorFixedRdpBackend<T extends { SessionBuilder: new () => unknown }>(
  backend: T,
  getUi: () => UserInteraction | null
): CursorFixController {
  let disposed = false
  let seq = 0
  let hasCssOverride = false
  const cache = new Map<string, CursorFixAction>()

  const cacheSet = (key: string, action: CursorFixAction): void => {
    if (cache.size >= CURSOR_CACHE_LIMIT) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) {
        cache.delete(oldestKey)
      }
    }
    cache.set(key, action)
  }

  const applyAction = (
    action: CursorFixAction,
    origCb: CursorStyleCallbackFn,
    origCtx: unknown,
    kind: string,
    dataUrl: string | undefined,
    hotspotX: number | undefined,
    hotspotY: number | undefined
  ): void => {
    const ui = getUi()
    if (action.kind === 'css' && ui) {
      hasCssOverride = true
      ui.setCursorStyleOverride(action.value)
      return
    }

    if (action.kind === 'url') {
      origCb.call(origCtx, 'url', action.dataUrl, action.hotspotX, action.hotspotY)
    } else {
      origCb.call(origCtx, kind, dataUrl, hotspotX, hotspotY)
    }

    if (hasCssOverride && ui) {
      hasCssOverride = false
      ui.setCursorStyleOverride(null)
    }
  }

  const module = wrapSessionBuilderCursorCallback(backend, (origCb, getCtx) => {
    return (kind, dataUrl, hotspotX, hotspotY) => {
      if (disposed) return
      const mySeq = ++seq

      if (kind !== 'url' || !dataUrl || !dataUrl.startsWith('data:image/')) {
        applyAction({ kind: 'passthrough' }, origCb, getCtx(), kind, dataUrl, hotspotX, hotspotY)
        return
      }

      const hx = hotspotX ?? 0
      const hy = hotspotY ?? 0
      const cacheKey = `${dataUrl}|${hx}|${hy}`
      const cached = cache.get(cacheKey)
      if (cached) {
        applyAction(cached, origCb, getCtx(), kind, dataUrl, hotspotX, hotspotY)
        return
      }

      void decodeDataUrlToImageData(dataUrl).then((imgData) => {
        if (disposed) return

        let action: CursorFixAction = { kind: 'passthrough' }
        if (imgData) {
          const analysis = analyzeCheckerboardInvertedCursor(
            imgData.data,
            imgData.width,
            imgData.height
          )
          if (analysis.kind === 'ibeam') {
            action = { kind: 'css', value: 'text' }
          } else if (analysis.kind === 'inverted-other') {
            const fixed = renderSolidOutlinedCursor(
              imgData.data,
              imgData.width,
              imgData.height,
              hx,
              hy
            )
            const encoded = encodeImageDataToPngDataUrl(fixed.rgba, fixed.width, fixed.height)
            if (encoded) {
              action = {
                kind: 'url',
                dataUrl: encoded,
                hotspotX: fixed.hotspotX,
                hotspotY: fixed.hotspotY
              }
            }
          }
        }

        cacheSet(cacheKey, action)
        if (mySeq !== seq) return
        applyAction(action, origCb, getCtx(), kind, dataUrl, hotspotX, hotspotY)
      })
    }
  })

  return {
    module,
    dispose: () => {
      disposed = true
      seq++
      hasCssOverride = false
      cache.clear()
    }
  }
}
