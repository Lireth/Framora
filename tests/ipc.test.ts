import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 被注册的通道名：electron mock 在 ipc.ts 调用 ipcMain.handle 时收集 */
const { handled } = vi.hoisted(() => ({ handled: [] as string[] }))

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0-test', getPath: () => 'C:/framora-test' },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  ipcMain: {
    handle: (channel: string) => {
      handled.push(channel)
    },
  },
  shell: {},
}))

vi.mock('../src/main/db', () => ({
  getSetting: () => null,
  listFolders: () => [],
}))

vi.mock('../src/main/scanner', () => ({
  broadcastLibraryChanged: () => undefined,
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
  exportPhotos: async () => ({ exported: 0, failed: 0 }),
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

describe('IPC 通道注册与白名单同源（O8）', () => {
  beforeEach(() => {
    handled.length = 0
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
