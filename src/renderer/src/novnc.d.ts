declare module '@novnc/novnc' {
  export default class RFB {
    constructor(
      target: HTMLElement,
      urlOrChannel: string,
      options?: {
        credentials?: { password?: string; username?: string; target?: string }
        shared?: boolean
        wsProtocols?: string[]
      }
    )
    scaleViewport: boolean
    resizeSession: boolean
    clipViewport: boolean
    viewOnly: boolean
    qualityLevel: number
    compressionLevel: number
    disconnect(): void
    sendCtrlAltDel(): void
    clipboardPasteFrom(text: string): void
    sendCredentials(credentials: { password?: string; username?: string; target?: string }): void
    focus(): void
    addEventListener(type: string, listener: (ev: CustomEvent) => void): void
    removeEventListener(type: string, listener: (ev: CustomEvent) => void): void
  }
}
