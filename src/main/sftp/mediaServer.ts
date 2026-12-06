import { randomBytes } from 'crypto'
import http, { type Server } from 'http'
import { extname } from 'path'
export interface RemoteFileStreamProvider {
  statFile(profileId: string, remotePath: string): Promise<{ size: number }>
  createRangeReadStream(
    profileId: string,
    remotePath: string,
    start: number,
    end: number
  ): Promise<NodeJS.ReadableStream>
}

interface MediaTokenEntry {
  profileId: string
  remotePath: string
  mimeType: string
  createdAt: number
}

const MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
}

export function guessMimeType(filePath: string): string {
  return MIME_MAP[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 复刻原版 LocalMediaPreviewServer：
 * 在 127.0.0.1 随机端口提供支持 HTTP Range 的流式预览，
 * 使用随机鉴权 Token 访问，避免整文件下载即可拖动播放远程音视频。
 */
export class LocalMediaPreviewServer {
  private readonly provider: RemoteFileStreamProvider
  private server: Server | null = null
  private port = 0
  private readonly tokens = new Map<string, MediaTokenEntry>()

  constructor(provider: RemoteFileStreamProvider) {
    this.provider = provider
  }

  private async ensureStarted(): Promise<number> {
    if (this.server && this.port > 0) return this.port

    return new Promise<number>((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const token = url.searchParams.get('token')
          if (!token || !this.tokens.has(token)) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
          const entry = this.tokens.get(token)!
          const { size } = await this.provider.statFile(entry.profileId, entry.remotePath)

          const rangeHeader = req.headers.range
          if (rangeHeader) {
            const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader)
            const start = match ? parseInt(match[1], 10) : 0
            const end = match && match[2] ? Math.min(parseInt(match[2], 10), size - 1) : size - 1
            if (start >= size || start > end) {
              res.writeHead(416, { 'Content-Range': `bytes */${size}` })
              res.end()
              return
            }
            const chunkSize = end - start + 1
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunkSize,
              'Content-Type': entry.mimeType
            })
            const stream = await this.provider.createRangeReadStream(
              entry.profileId,
              entry.remotePath,
              start,
              end
            )
            stream.pipe(res)
            req.on('close', () => {
              if ('destroy' in stream && typeof stream.destroy === 'function') {
                stream.destroy()
              }
            })
          } else {
            res.writeHead(200, {
              'Accept-Ranges': 'bytes',
              'Content-Length': size,
              'Content-Type': entry.mimeType
            })
            const stream = await this.provider.createRangeReadStream(
              entry.profileId,
              entry.remotePath,
              0,
              Math.max(0, size - 1)
            )
            stream.pipe(res)
            req.on('close', () => {
              if ('destroy' in stream && typeof stream.destroy === 'function') {
                stream.destroy()
              }
            })
          }
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500)
          }
          res.end(err instanceof Error ? err.message : 'Stream error')
        }
      })

      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Failed to start media preview server'))
          return
        }
        this.server = server
        this.port = addr.port
        resolve(this.port)
      })
    })
  }

  async createStreamUrl(profileId: string, remotePath: string): Promise<{ url: string; mimeType: string; token: string }> {
    const port = await this.ensureStarted()
    // 清理过旧 token（保留最近 20 个）
    if (this.tokens.size > 20) {
      const oldest = Array.from(this.tokens.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt)
      for (const [k] of oldest.slice(0, this.tokens.size - 20)) {
        this.tokens.delete(k)
      }
    }
    const token = randomBytes(24).toString('hex')
    const mimeType = guessMimeType(remotePath)
    this.tokens.set(token, {
      profileId,
      remotePath,
      mimeType,
      createdAt: Date.now()
    })
    return {
      url: `http://127.0.0.1:${port}/media?token=${token}`,
      mimeType,
      token
    }
  }

  revokeToken(token: string): void {
    this.tokens.delete(token)
  }

  dispose(): void {
    this.tokens.clear()
    if (this.server) {
      this.server.close()
      this.server = null
      this.port = 0
    }
  }
}
