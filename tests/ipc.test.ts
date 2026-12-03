import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

/** 被注册的通道名与 handler：electron mock 在 ipc.ts 调用 ipcMain.handle 时收集 */
const { handled, handlers, openPathCalls } = vi.hoisted(() => ({
  handled: [] as string[],
  handlers: new Map<string, (event: unknown, ...args: any[]) => unknown>(),
  openPathCalls: [] as string[],
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0-test', getPath: () => 'C:/framora-test' },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, ...args: any[]) => unknown) => {
      handled.push(channel)
      handlers.set(channel, listener)
    },
  },
  shell: {
    openPath: async (p: string) => {
      openPathCalls.push(p)
      return ''
    },
  },
}))

vi.mock('../src/main/db', () => ({
  getSetting: () => null,
  getPhotoRow: vi.fn(),
  listFolders: vi.fn(() => []),
  listPhotoRowsByIds: vi.fn(() => []),
  listPhotoRowsByFolder: vi.fn(() => []),
  relocateFolder: vi.fn(),
  softDeletePhotos: vi.fn(() => 0),
}))

vi.mock('../src/main/scanner', () => ({
  broadcastExport: vi.fn(),
  broadcastLibraryChanged: vi.fn(),
  cancelScan: () => undefined,
  importFolder: vi.fn(async () => ({ folderId: 0, added: 0, updated: 0, found: 0 })),
  suppressTracking: () => undefined,
  splitImportPaths: async () => ({ dirs: [], files: [], skipped: 0 }),
  trackNewFile: async () => false,
  trackNewFilesBatch: async () => [],
  waitForScansIdle: async () => undefined,
}))

vi.mock('../src/main/thumbs', () => ({
  backupsDir: () => 'C:/framora-test/backups',
  bumpThumbGeneration: () => undefined,
  cleanupOrphanThumbs: async () => 0,
  clearThumbQueue: () => 0,
  enqueueThumb: () => undefined,
  previewPath: (id: number) => `C:/framora-test/thumbs/${id}.preview.jpg`,
  rebuildAllThumbs: async () => undefined,
  thumbPath: (id: number) => `C:/framora-test/thumbs/${id}.webp`,
  thumbsDir: () => 'C:/framora-test/thumbs',
}))

vi.mock('../src/main/phash', () => ({ bumpPhashGeneration: () => undefined }))

vi.mock('../src/main/watcher', () => ({
  reconcileWatchers: async () => undefined,
  startWatcher: vi.fn(async () => undefined),
  stopAllWatchers: async () => undefined,
  stopWatcher: vi.fn(async () => undefined),
}))

vi.mock('../src/main/imageops', () => ({
  cancelExport: () => undefined,
  cleanupOrphanBackups: () => 0,
  clearAllBackups: async () => 0,
  exportPhotos: vi.fn(async () => ({ exported: 0, failed: 0 })),
  listBackups: async () => [],
  migrateLegacyEditBackups: () => undefined,
  pickName: (dir: string, base: string, ext: string) => ({
    outName: `${base}.${ext}`,
    outPath: `${dir}/${base}.${ext}`,
  }),
  rekeyEditBackupsBatch: vi.fn(),
  removePhotoBackups: async () => undefined,
  resolveRenameTarget: () => ({ kind: 'skip', reason: 'unchanged' }),
  revertEdits: async () => undefined,
  saveEdits: async () => undefined,
}))

vi.mock('../src/main/exifmeta', () => ({
  bumpExifMetaGeneration: () => undefined,
  clearExifMetaQueue: () => 0,
}))

vi.mock('../src/main/log', () => ({
  logError: () => undefined,
  logsDir: () => 'C:/framora-test/logs',
}))

vi.mock('../src/main/storage', () => ({
  cleanAllPreviews: async () => ({ deleted: 0, bytes: 0 }),
  enforceStorageBudgets: async () => ({
    previews: { deleted: 0, bytes: 0 },
    backups: { deleted: 0, bytes: 0 },
  }),
  setStorageLimits: (limits: unknown) => limits,
  storageStats: async () => ({ totalBytes: 0 }),
}))

vi.mock('../src/main/updater', () => ({
  cancelUpdateDownload: () => undefined,
  checkForUpdates: async () => ({ status: 'dev' }),
  downloadUpdate: async () => undefined,
  getUpdateState: () => ({ phase: 'idle' }),
  installUpdate: () => undefined,
}))

import { EVENT_CHANNELS, IPC_CHANNELS } from '@shared/types'
import { registerIpc } from '../src/main/ipc'
import * as db from '../src/main/db'
import * as scanner from '../src/main/scanner'
import * as watcher from '../src/main/watcher'
import * as imageops from '../src/main/imageops'

describe('IPC 通道注册与白名单同源（O8）', () => {
  beforeEach(() => {
    handled.length = 0
    handlers.clear()
  })

  it('注册的 handler 与 shared 注册表完全一致（无缺失 / 无多余 / 无重复）', () => {
    registerIpc()
    expect(handled).toHaveLength(IPC_CHANNELS.length)
    expect(new Set(handled)).toEqual(new Set(IPC_CHANNELS))
  })

  it('注册表自身无重复项，事件通道不混入 invoke 白名单', () => {
    expect(new Set(IPC_CHANNELS).size).toBe(IPC_CHANNELS.length)
    expect(new Set(EVENT_CHANNELS).size).toBe(EVENT_CHANNELS.length)
    const events = new Set<string>(EVENT_CHANNELS)
    expect((IPC_CHANNELS as readonly string[]).filter((c) => events.has(c))).toEqual([])
  })
})

describe('photos:convert（O14）', () => {
  const opts = { format: 'jpeg' } as const

  beforeEach(() => {
    handled.length = 0
    handlers.clear()
    vi.clearAllMocks()
    registerIpc()
  })

  function convert(ids: number[]): Promise<unknown> {
    const handler = handlers.get('photos:convert')
    expect(handler).toBeDefined()
    return Promise.resolve(handler!({}, ids, opts))
  }

  it('整批一次 IPC：逐张导出到源目录、进度累计推送、成功后软删源', async () => {
    vi.mocked(db.listPhotoRowsByIds).mockReturnValue([
      { id: 1, path: 'C:/lib/a.jpg', missing: 0 },
      { id: 2, path: 'C:/lib/sub/b.jpg', missing: 0 },
    ] as never)
    vi.mocked(imageops.exportPhotos).mockResolvedValue({ exported: 1, failed: 0 })
    vi.mocked(db.softDeletePhotos).mockReturnValue(2)

    const r = await convert([1, 2])

    expect(imageops.exportPhotos).toHaveBeenCalledTimes(2)
    expect(imageops.exportPhotos).toHaveBeenNthCalledWith(
      1,
      [1],
      path.dirname('C:/lib/a.jpg'),
      opts,
      true
    )
    expect(imageops.exportPhotos).toHaveBeenNthCalledWith(
      2,
      [2],
      path.dirname('C:/lib/sub/b.jpg'),
      opts,
      true
    )
    // 进度按整批累计推送（不是每张 1/1）
    expect(scanner.broadcastExport).toHaveBeenNthCalledWith(1, { done: 1, total: 2 })
    expect(scanner.broadcastExport).toHaveBeenNthCalledWith(2, { done: 2, total: 2 })
    expect(db.softDeletePhotos).toHaveBeenCalledWith([1, 2])
    expect(r).toEqual({ converted: 2, deleted: 2, failed: 0, cancelled: false })
    expect(scanner.broadcastLibraryChanged).toHaveBeenCalled()
  })

  it('取消时保留已完成部分并软删；缺失行计入失败且不导出', async () => {
    vi.mocked(db.listPhotoRowsByIds).mockReturnValue([
      { id: 1, path: 'C:/lib/a.jpg', missing: 0 },
      { id: 2, path: 'C:/lib/b.jpg', missing: 1 },
      { id: 3, path: 'C:/lib/c.jpg', missing: 0 },
    ] as never)
    vi.mocked(imageops.exportPhotos)
      .mockResolvedValueOnce({ exported: 1, failed: 0 })
      .mockResolvedValueOnce({ exported: 0, failed: 0, cancelled: true })
    vi.mocked(db.softDeletePhotos).mockReturnValue(1)

    const r = await convert([1, 2, 3])

    // 缺失行（2）不进入导出管线
    expect(imageops.exportPhotos).toHaveBeenCalledTimes(2)
    expect(imageops.exportPhotos).toHaveBeenNthCalledWith(
      2,
      [3],
      path.dirname('C:/lib/c.jpg'),
      opts,
      true
    )
    expect(db.softDeletePhotos).toHaveBeenCalledWith([1])
    expect(r).toEqual({ converted: 1, deleted: 1, failed: 1, cancelled: true })
  })
})

describe('library:relocateFolder（资料库重新定位）', () => {
  let root: string

  beforeEach(() => {
    handled.length = 0
    handlers.clear()
    vi.clearAllMocks()
    registerIpc()
    root = mkdtempSync(path.join(tmpdir(), 'framora-relocate-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const folderInfo = (p: string) => ({
    id: 7,
    path: p,
    name: path.basename(p),
    count: 1,
    added_at: 1,
  })

  function callRelocate(folderId: number, p: string): Promise<unknown> {
    const handler = handlers.get('library:relocateFolder')
    expect(handler).toBeDefined()
    return Promise.resolve(handler!({}, folderId, p))
  }

  it('校验通过后重写索引、静默重扫并重挂监听', async () => {
    const oldRoot = path.join(root, 'old')
    const newRoot = path.join(root, 'new')
    mkdirSync(newRoot, { recursive: true })
    writeFileSync(path.join(newRoot, 'a.jpg'), 'x')
    let current = oldRoot
    let relocated = false
    vi.mocked(db.listFolders).mockImplementation(() => [folderInfo(current)])
    vi.mocked(db.listPhotoRowsByFolder).mockImplementation(() => [
      {
        id: 1,
        path: relocated ? path.join(newRoot, 'a.jpg') : path.join(oldRoot, 'a.jpg'),
        mtime: 1,
        size: 1,
        missing: 1,
      },
    ])
    vi.mocked(db.relocateFolder).mockImplementation((_, p) => {
      current = p
      relocated = true
      return { previousPath: oldRoot, name: 'new', updated: 1 }
    })
    vi.mocked(scanner.importFolder).mockResolvedValue({
      folderId: 7,
      added: 0,
      updated: 0,
      found: 1,
      missing: 0,
    })

    const r = await callRelocate(7, newRoot)

    expect(r).toEqual({ updated: 1, scanned: { added: 0, updated: 0, missing: 0 } })
    expect(db.relocateFolder).toHaveBeenCalledWith(7, newRoot)
    // 编辑备份按路径哈希命名：路径改写后必须按新路径整批重绑定
    expect(imageops.rekeyEditBackupsBatch).toHaveBeenCalledWith([
      { id: 1, newPath: path.join(newRoot, 'a.jpg') },
    ])
    expect(scanner.importFolder).toHaveBeenCalledWith(newRoot, { quiet: true })
    expect(watcher.stopWatcher).toHaveBeenCalledWith(7)
    expect(watcher.startWatcher).toHaveBeenCalledWith(7, newRoot)
    expect(scanner.broadcastLibraryChanged).toHaveBeenCalled()
  })

  it('新目录中没有该资料库的照片时拒绝：不改索引、不停监听', async () => {
    const oldRoot = path.join(root, 'old')
    const empty = path.join(root, 'empty')
    mkdirSync(empty, { recursive: true })
    vi.mocked(db.listFolders).mockReturnValue([folderInfo(oldRoot)])
    vi.mocked(db.listPhotoRowsByFolder).mockReturnValue([
      { id: 1, path: path.join(oldRoot, 'a.jpg'), mtime: 1, size: 1, missing: 1 },
    ])

    await expect(callRelocate(7, empty)).rejects.toThrow('所选目录中没有找到该资料库的照片')
    expect(db.relocateFolder).not.toHaveBeenCalled()
    expect(watcher.stopWatcher).not.toHaveBeenCalled()
  })

  it('目标路径不存在时拒绝', async () => {
    vi.mocked(db.listFolders).mockReturnValue([folderInfo(path.join(root, 'old'))])

    await expect(callRelocate(7, path.join(root, 'nope'))).rejects.toThrow(
      '所选路径不是有效的文件夹'
    )
  })

  it('与当前路径相同（大小写不敏感）时直接返回 0，不触发重扫', async () => {
    const oldRoot = path.join(root, 'old')
    mkdirSync(oldRoot, { recursive: true })
    vi.mocked(db.listFolders).mockReturnValue([folderInfo(oldRoot)])

    const r = await callRelocate(7, oldRoot.toUpperCase())

    expect(r).toEqual({ updated: 0, scanned: { added: 0, updated: 0, missing: 0 } })
    expect(db.relocateFolder).not.toHaveBeenCalled()
  })
})

describe('photos:openPath（用系统默认程序打开）', () => {
  let root: string

  beforeEach(() => {
    handled.length = 0
    handlers.clear()
    vi.clearAllMocks()
    openPathCalls.length = 0
    registerIpc()
    root = mkdtempSync(path.join(tmpdir(), 'framora-openpath-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function callOpenPath(id: number): Promise<unknown> {
    const handler = handlers.get('photos:openPath')
    expect(handler).toBeDefined()
    return Promise.resolve(handler!({}, id))
  }

  it('视频/照片交给系统默认程序打开', async () => {
    const file = path.join(root, 'clip.mp4')
    writeFileSync(file, 'fake-video')
    vi.mocked(db.getPhotoRow).mockReturnValue({ id: 5, path: file, missing: 0 } as never)

    await callOpenPath(5)

    expect(openPathCalls).toEqual([file])
  })

  it('行不存在 / 标记缺失 / 文件已丢失时报错且不调用打开', async () => {
    vi.mocked(db.getPhotoRow).mockReturnValue(undefined as never)
    await expect(callOpenPath(9)).rejects.toThrow('文件不存在或已丢失')

    vi.mocked(db.getPhotoRow).mockReturnValue({
      id: 9,
      path: path.join(root, 'x.mp4'),
      missing: 1,
    } as never)
    await expect(callOpenPath(9)).rejects.toThrow('文件不存在或已丢失')

    vi.mocked(db.getPhotoRow).mockReturnValue({
      id: 9,
      path: path.join(root, 'nope.mp4'),
      missing: 0,
    } as never)
    await expect(callOpenPath(9)).rejects.toThrow('文件已丢失')
    expect(openPathCalls).toEqual([])
  })
})
