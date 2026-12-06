import { createWriteStream } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { UpdateCheckResult, UpdateDownloadProgress } from '@shared/types'

export const GITHUB_REPO = 'hension-code/HavenXForWindows'
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`

export interface GitHubReleaseAsset {
  name: string
  browser_download_url: string
  size: number
}

interface GitHubReleaseResponse {
  tag_name?: string
  html_url?: string
  body?: string
  published_at?: string
  assets?: GitHubReleaseAsset[]
}

export function normalizeVersion(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0].split('+')[0]
  const parts = cleaned.split('.').map((n) => {
    const parsed = parseInt(n, 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  })
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
}

/**
 * 比较两个语义化版本号：a > b 返回 1，相等返回 0，a < b 返回 -1
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const va = normalizeVersion(a)
  const vb = normalizeVersion(b)
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return 1
    if (va[i] < vb[i]) return -1
  }
  return 0
}

export function pickWindowsInstallerAsset(
  assets: GitHubReleaseAsset[] | undefined
): GitHubReleaseAsset | undefined {
  if (!assets || assets.length === 0) return undefined
  const setupExe = assets.find(
    (a) => a.name.toLowerCase().endsWith('-setup.exe') && !a.name.toLowerCase().endsWith('.blockmap')
  )
  if (setupExe) return setupExe
  return assets.find((a) => a.name.toLowerCase().endsWith('.exe'))
}

export async function checkForUpdates(currentVersion: string): Promise<UpdateCheckResult> {
  const res = await fetch(LATEST_RELEASE_API, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `HavenXForWindows/${currentVersion}`
    },
    signal: AbortSignal.timeout(12_000)
  })

  if (!res.ok) {
    throw new Error(`GitHub API returned HTTP ${res.status}`)
  }

  const data = (await res.json()) as GitHubReleaseResponse
  const latestTag = (data.tag_name ?? currentVersion).trim()
  const latestVersion = latestTag.replace(/^v/i, '')
  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0
  const asset = pickWindowsInstallerAsset(data.assets)

  return {
    currentVersion,
    latestVersion,
    hasUpdate,
    releaseUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases`,
    releaseNotes: (data.body ?? '').trim(),
    publishedAt: data.published_at,
    assetName: asset?.name,
    assetDownloadUrl: asset?.browser_download_url,
    assetSize: asset?.size
  }
}

export async function downloadInstaller(
  downloadUrl: string,
  fileName: string,
  onProgress: (progress: UpdateDownloadProgress) => void
): Promise<string> {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'HavenX-setup.exe'
  const destPath = join(tmpdir(), safeName)

  const res = await fetch(downloadUrl, {
    headers: { 'User-Agent': 'HavenXForWindows-Updater' },
    redirect: 'follow'
  })

  if (!res.ok || !res.body) {
    const errMsg = `Download failed (HTTP ${res.status})`
    onProgress({ status: 'error', downloadedBytes: 0, totalBytes: 0, percent: 0, error: errMsg })
    throw new Error(errMsg)
  }

  const totalBytes = Number(res.headers.get('content-length') ?? 0)
  let downloadedBytes = 0
  let lastEmit = 0

  const writer = createWriteStream(destPath)
  const reader = res.body.getReader()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        downloadedBytes += value.byteLength
        if (!writer.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => writer.once('drain', resolve))
        }
        const now = Date.now()
        if (now - lastEmit >= 150) {
          lastEmit = now
          const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0
          onProgress({ status: 'downloading', downloadedBytes, totalBytes, percent })
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      writer.on('error', reject)
      writer.end(() => resolve())
    })

    onProgress({
      status: 'ready',
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      percent: 100,
      filePath: destPath
    })
    return destPath
  } catch (err) {
    writer.destroy()
    const errMsg = err instanceof Error ? err.message : String(err)
    onProgress({ status: 'error', downloadedBytes, totalBytes, percent: 0, error: errMsg })
    throw err
  }
}
