import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'

/** 被注册的通道名与 handler：electron mock 在 ipc.ts 调用 ipcMain.handle 时收集 */
const { handled, handlers } = vi.hoisted(() => ({
  handled: [] as string[],
  handlers: new Map<string, (event: unknown, ...args: any[]) => unknown>(),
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
  shell: {},
}))

vi.mock('../src/main/db', () => ({
  getSetting: () => null,
  listFolders: () => [],
  listPhotoRowsByIds: vi.fn(() => []),
  softDeletePhotos: vi.fn(() => 0),
}))

vi.mock('../src/main/scanner', () => ({
  broadcastExport: vi.fn(),
  broadcastLibraryChanged: vi.fn(),
  cancelScan: () => undefined,
  importFolder: async () => ({ folderId: 0, added: 0, updated: 0, found: 0 }),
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
  startWatcher: async () => undefined,
  stopAllWatchers: async () => undefined,
  stopWatcher: async () => undefined,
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
  rekeyEditBackupsBatch: () => undefined,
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
