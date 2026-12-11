import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildDropFilesBuffer,
  parseDropFilesBuffer,
  RdpClipboardBridge,
  resolveTopLevelStagePaths,
  sanitizeClipboardFileName,
  sanitizeClipboardRelPath,
  scanLocalPathsForRdp
} from '../src/main/desktop/rdpClipboardBridge'

const tempDirs: string[] = []
const bridges: RdpClipboardBridge[] = []

function makeTempDir(prefix = 'havenx-rdp-clip-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (bridges.length > 0) {
    bridges.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DROPFILES (CF_HDROP) binary encoding', () => {
  it('round-trips multiple unicode and spaced paths with double-null terminator', () => {
    const input = [
      'C:\\Users\\测试用户\\Desktop\\项目 文档.pdf',
      'D:/Work/Repo/README.md',
      'E:\\folder with space\\中文目录'
    ]
    const buf = buildDropFilesBuffer(input)

    // DROPFILES 固定头校验
    expect(buf.readUInt32LE(0)).toBe(20)
    expect(buf.readUInt32LE(16)).toBe(1) // fWide = TRUE
    // 末尾应为双 UTF-16 NULL (4 个 0 字节)
    expect(buf.subarray(buf.length - 4).equals(Buffer.from([0, 0, 0, 0]))).toBe(true)

    const parsed = parseDropFilesBuffer(buf)
    expect(parsed).toEqual([
      'C:\\Users\\测试用户\\Desktop\\项目 文档.pdf',
      'D:\\Work\\Repo\\README.md',
      'E:\\folder with space\\中文目录'
    ])
  })

  it('returns empty list on truncated or malformed buffers', () => {
    expect(parseDropFilesBuffer(Buffer.alloc(0))).toEqual([])
    expect(parseDropFilesBuffer(Buffer.alloc(16))).toEqual([])
  })
})

describe('Clipboard path sanitization', () => {
  it('strips traversal and illegal characters from file names and relative paths', () => {
    expect(sanitizeClipboardFileName('..\\..\\evil/report?.txt')).toBe('report_.txt')
    expect(sanitizeClipboardFileName('...')).toBe('_')
    expect(sanitizeClipboardRelPath('C:\\Users\\..\\docs/sub\\inner')).toBe('Users\\docs\\sub\\inner')
    expect(sanitizeClipboardRelPath('..\\..')).toBeUndefined()
  })
})

describe('scanLocalPathsForRdp', () => {
  it('recursively scans files, nested folders, and empty folders with MS-RDPECLIP relative paths', () => {
    const root = makeTempDir()
    const topFile = join(root, 'notes.txt')
    writeFileSync(topFile, 'hello rdp')

    const projDir = join(root, 'Project')
    const subDir = join(projDir, 'sub')
    const emptyDir = join(projDir, 'empty')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(emptyDir, { recursive: true })
    writeFileSync(join(projDir, 'a.bin'), Buffer.alloc(128, 7))
    writeFileSync(join(subDir, '中文.txt'), '内容')

    const { descriptors, localPaths } = scanLocalPathsForRdp([topFile, projDir, topFile])
    expect(descriptors.length).toBe(localPaths.length)

    const byKey = new Map(
      descriptors.map((d, idx) => [`${d.path ?? ''}::${d.name}`, { d, p: localPaths[idx] }])
    )
    expect(byKey.get('::notes.txt')?.d.isDirectory).toBe(false)
    expect(byKey.get('::notes.txt')?.d.size).toBe(9)
    expect(byKey.get('::notes.txt')?.p).toBe(topFile)

    expect(byKey.get('::Project')?.d.isDirectory).toBe(true)
    expect(byKey.get('::Project')?.p).toBeNull()

    expect(byKey.get('Project::a.bin')?.d.size).toBe(128)
    expect(byKey.get('Project::sub')?.d.isDirectory).toBe(true)
    expect(byKey.get('Project\\sub::中文.txt')?.d.isDirectory).toBe(false)
    expect(byKey.get('Project::empty')?.d.isDirectory).toBe(true)
  })
})

describe('resolveTopLevelStagePaths', () => {
  it('returns only top-level entries for nested folders and avoids duplicating child files', () => {
    const stageDir = makeTempDir()
    mkdirSync(join(stageDir, 'FolderA', 'sub'), { recursive: true })
    writeFileSync(join(stageDir, 'FolderA', 'sub', 'x.txt'), 'x')
    writeFileSync(join(stageDir, 'root.txt'), 'r')

    const paths = resolveTopLevelStagePaths(stageDir, [
      { name: 'FolderA', size: 0, lastModified: 0, isDirectory: true },
      { name: 'sub', path: 'FolderA', size: 0, lastModified: 0, isDirectory: true },
      { name: 'x.txt', path: 'FolderA\\sub', size: 1, lastModified: 0, isDirectory: false },
      { name: 'root.txt', size: 1, lastModified: 0, isDirectory: false }
    ])

    expect(paths).toEqual([join(stageDir, 'FolderA'), join(stageDir, 'root.txt')])
  })

  it('infers top-level folder even when remote omits explicit directory descriptors (e.g. xrdp)', () => {
    const stageDir = makeTempDir()
    mkdirSync(join(stageDir, 'Pkg', 'nested'), { recursive: true })
    writeFileSync(join(stageDir, 'Pkg', 'nested', 'data.json'), '{}')

    const paths = resolveTopLevelStagePaths(stageDir, [
      { name: 'data.json', path: 'Pkg\\nested', size: 2, lastModified: 0, isDirectory: false }
    ])

    expect(paths).toEqual([join(stageDir, 'Pkg')])
  })
})

describe('RdpClipboardBridge streaming upload & remote staging', () => {
  it('reads staged local files by arbitrary byte offsets without preloading into memory', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'stream.bin')
    const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    writeFileSync(filePath, content)

    const bridge = new RdpClipboardBridge({
      stageRootDir: join(dir, 'stage'),
      disableNativeWin32: true
    })
    bridges.push(bridge)

    const staged = bridge.stageLocalPaths([filePath])
    expect(staged.files).toHaveLength(1)

    const chunk1 = await bridge.readStagedFileChunk(staged.batchId, 0, 0, 10)
    const chunk2 = await bridge.readStagedFileChunk(staged.batchId, 0, 10, 100)
    expect(Buffer.from(chunk1).toString('utf8')).toBe('0123456789')
    expect(Buffer.from(chunk2).toString('utf8')).toBe('abcdefghijklmnopqrstuvwxyz')
  })

  it('streams remote files, empty files, and empty folders to disk and copies cached files', async () => {
    const dir = makeTempDir()
    const stageRoot = join(dir, 'stage')
    const outDir = join(dir, 'saved')
    const bridge = new RdpClipboardBridge({ stageRootDir: stageRoot, disableNativeWin32: true })
    bridges.push(bridge)

    const descriptors = [
      { name: 'Bundle', size: 0, lastModified: 0, isDirectory: true },
      { name: 'emptyDir', path: 'Bundle', size: 0, lastModified: 0, isDirectory: true },
      { name: 'hello.txt', path: 'Bundle', size: 11, lastModified: 1700000000000, isDirectory: false },
      { name: 'zero.txt', path: 'Bundle', size: 0, lastModified: 0, isDirectory: false }
    ]

    const { batchId, batchDir } = bridge.beginRemoteStageBatch('sess-1', descriptors)
    await bridge.writeRemoteStageChunk(batchId, 2, 0, Buffer.from('hello '))
    await bridge.writeRemoteStageChunk(batchId, 2, 6, Buffer.from('world'))
    await bridge.finishRemoteStageFile(batchId, 2, 1700000000000)
    await bridge.finishRemoteStageFile(batchId, 3, 0)

    expect(existsSync(join(batchDir, 'Bundle', 'emptyDir'))).toBe(true)
    expect(readFileSync(join(batchDir, 'Bundle', 'hello.txt'), 'utf8')).toBe('hello world')
    expect(readFileSync(join(batchDir, 'Bundle', 'zero.txt')).length).toBe(0)

    // 命中本地缓存直接保存
    const saved = bridge.copyStagedRemoteFile(batchId, 2, outDir, true)
    expect(saved.saved).toBe(true)
    expect(saved.filePath).toBe(join(outDir, 'Bundle', 'hello.txt'))
    expect(readFileSync(saved.filePath!, 'utf8')).toBe('hello world')
  })

  it('auto-expires and deletes remote staged files after TTL elapses', async () => {
    const dir = makeTempDir()
    const bridge = new RdpClipboardBridge({
      stageRootDir: join(dir, 'stage'),
      disableNativeWin32: true,
      remoteStageTtlMs: 80
    })
    bridges.push(bridge)

    const { batchId, batchDir } = bridge.beginRemoteStageBatch('sess-ttl', [
      { name: 'temp.txt', size: 4, lastModified: 0, isDirectory: false }
    ])
    await bridge.writeRemoteStageChunk(batchId, 0, 0, Buffer.from('test'))
    await bridge.finishRemoteStageFile(batchId, 0, 0)
    await bridge.commitRemoteStageToClipboard(batchId)

    expect(existsSync(batchDir)).toBe(true)
    expect(bridge.getStagedRemoteFilePath(batchId, 0)).not.toBeNull()

    await new Promise((resolve) => setTimeout(resolve, 160))

    expect(existsSync(batchDir)).toBe(false)
    expect(bridge.getStagedRemoteFilePath(batchId, 0)).toBeNull()
  })

  it('loads native Win32 clipboard bindings cleanly on Windows without modifying system clipboard', () => {
    if (process.platform !== 'win32') return
    const bridge = new RdpClipboardBridge({ stageRootDir: makeTempDir() })
    bridges.push(bridge)
    expect(bridge.isNativeSupported()).toBe(true)
    const snap = bridge.getLocalClipboardSnapshot()
    expect(typeof snap.seq).toBe('number')
    expect(typeof snap.hasFiles).toBe('boolean')
  })
})
