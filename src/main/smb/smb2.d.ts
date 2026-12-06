declare module '@marsaud/smb2' {
  export interface Smb2Options {
    share: string
    port?: number
    domain?: string
    username?: string
    password?: string
    autoCloseTimeout?: number
    packetConcurrency?: number
    debug?: boolean
  }

  export interface Smb2Stats {
    name: string
    size: number
    mtime: Date
    atime: Date
    ctime: Date
    birthtime: Date
    isDirectory(): boolean
    isFile(): boolean
  }

  export default class SMB2 {
    constructor(options: Smb2Options)
    disconnect(): void
    exists(path: string): Promise<boolean>
    readdir(path: string, options: { stats: true }): Promise<Smb2Stats[]>
    readdir(path: string): Promise<string[]>
    stat(path: string): Promise<Smb2Stats>
    getSize(path: string): Promise<number>
    mkdir(path: string): Promise<void>
    rmdir(path: string): Promise<void>
    unlink(path: string): Promise<void>
    rename(oldPath: string, newPath: string): Promise<void>
    readFile(path: string): Promise<Buffer>
    writeFile(path: string, data: Buffer | string): Promise<void>
    createReadStream(
      path: string,
      options?: { start?: number; end?: number; encoding?: BufferEncoding }
    ): Promise<NodeJS.ReadableStream>
    createWriteStream(
      path: string,
      options?: { encoding?: BufferEncoding }
    ): Promise<NodeJS.WritableStream>
  }
}
