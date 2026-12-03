import type {
  AlbumInfo,
  AppInfo,
  BackupInfo,
  BatchMetaPatch,
  CleanupResult,
  ConvertResult,
  DeleteResult,
  EditSpec,
  EventChannel,
  ExifData,
  EditPreset,
  ExportOptions,
  ExportResult,
  FolderInfo,
  ImportFilesResult,
  ImportResult,
  LibraryDistribution,
  LibraryStats,
  LibrarySummary,
  PhotoQuery,
  PhotoRecord,
  UpdateCheckResult,
  UpdateState,
  QueryResult,
  RelocateFolderResult,
  ReviewPage,
  SmartAlbumInfo,
  SmartAlbumQuery,
  StorageEnforceResult,
  StorageLimits,
  StorageStats,
  TagInfo,
  ThemeMode,
  UndoEntry,
  GeoPhoto,
} from '@shared/types'

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>
type On = (channel: string, cb: (data: unknown) => void) => () => void

declare global {
  interface Window {
    framora: {
      invoke: Invoke
      on: On
      /** 拖入文件/文件夹的绝对路径；无法解析时为空串 */
      getPathForFile: (file: File) => string
    }
  }
}

/**
 * Electron 把 `ipcRenderer.invoke` 的拒绝统一包装为
 * `Error invoking remote method '<channel>': Error: <主进程原文>`。
 * 主进程的抛错文案本就是可直接展示的中文（如「标签不存在或已删除」），
 * 这里剥离包装前缀，避免 toast / 错误态出现半截英文技术串。
 */
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/

function unwrapIpcError(err: unknown): Error {
  const e = err instanceof Error ? err : new Error(String(err))
  if (IPC_ERROR_PREFIX.test(e.message)) {
    const clean = e.message.replace(IPC_ERROR_PREFIX, '')
    // 同步修正 stack 首行，保留堆栈其余帧便于排查
    if (e.stack) e.stack = e.stack.replace(e.message, clean)
    e.message = clean
  }
  return e
}

const call = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  (window.framora.invoke(channel, ...args) as Promise<T>).catch((err: unknown) => {
    throw unwrapIpcError(err)
  })

export const api = {
  info: (): Promise<AppInfo> => call('app:info'),
  getSetting: (key: string): Promise<string | null> => call('settings:get', key),
  setSetting: (key: string, value: string): Promise<void> => call('settings:set', key, value),
  getStorageStats: (): Promise<StorageStats> => call('storage:stats'),
  setStorageLimits: (limits: StorageLimits): Promise<StorageLimits> =>
    call('storage:setLimits', limits),
  cleanPreviews: (): Promise<CleanupResult> => call('storage:cleanPreviews'),
  enforceStorage: (): Promise<StorageEnforceResult> => call('storage:enforce'),
  pickFolder: (): Promise<string | null> => call('dialog:pickFolder'),
  pickFiles: (): Promise<string[] | null> => call('dialog:pickFiles'),
  pickExportDir: (): Promise<string | null> => call('dialog:pickExportDir'),
  /** 选择并保存 Logo 水印图片（主进程归一化为 PNG；取消返回 null） */
  pickWatermarkLogo: (): Promise<boolean | null> => call('watermark:pickLogo'),
  clearWatermarkLogo: (): Promise<void> => call('watermark:clearLogo'),

  listFolders: (): Promise<FolderInfo[]> => call('library:listFolders'),
  importFolder: (p: string): Promise<ImportResult> => call('library:importFolder', p),
  importFiles: (paths: string[]): Promise<ImportFilesResult> => call('library:importFiles', paths),
  rescan: (id: number): Promise<ImportResult> => call('library:rescan', id),
  /** 重新定位资料库文件夹：新路径替换旧根前缀，保留照片 id 与整理成果 */
  relocateFolder: (id: number, newPath: string): Promise<RelocateFolderResult> =>
    call('library:relocateFolder', id, newPath),
  cancelScan: (): Promise<void> => call('library:cancelScan'),
  removeFolder: (id: number): Promise<{ removed: number }> => call('library:removeFolder', id),
  stats: (): Promise<LibraryStats> => call('library:stats'),
  distribution: (): Promise<LibraryDistribution> => call('library:distribution'),
  /** 侧栏摘要（O12）：5 类数据一次取齐，替代 5 次并行 IPC */
  librarySummary: (): Promise<LibrarySummary> => call('library:summary'),
  listPresets: (): Promise<EditPreset[]> => call('presets:list'),
  savePreset: (preset: EditPreset): Promise<EditPreset[]> => call('presets:save', preset),
  deletePreset: (id: string): Promise<EditPreset[]> => call('presets:delete', id),
  exportBackup: (): Promise<string | null> => call('library:exportBackup'),
  importBackup: (): Promise<{ photos: number; rebuiltThumbs: number } | null> =>
    call('library:importBackup'),
  peekUndo: (): Promise<UndoEntry | null> => call('undo:peek'),
  performUndo: (): Promise<UndoEntry | null> => call('undo:perform'),
  /** 撤销栈全量列表（FEAT-24 历史展示，栈顶在前） */
  listUndo: (): Promise<UndoEntry[]> => call('undo:list'),
  selectRedundant: (
    mode: 'best' | 'oldest',
    source: 'phash' | 'exact' = 'phash',
  ): Promise<{ ids: number[]; clusters: number }> =>
    call('duplicates:selectRedundant', mode, source),
  setPhashThreshold: (v: number): Promise<number> => call('duplicates:setThreshold', v),
  /** 逐组复核（F4）：按簇分页返回成员与推荐保留项 */
  reviewDuplicates: (source: 'phash' | 'exact', offset = 0, limit = 100): Promise<ReviewPage> =>
    call('duplicates:review', source, offset, limit),

  queryPhotos: (q: PhotoQuery): Promise<QueryResult> => call('photos:query', q),
  queryPhotoIds: (q: PhotoQuery): Promise<number[]> => call('photos:queryIds', q),
  queryGeoPhotos: (): Promise<GeoPhoto[]> => call('photos:geo'),
  getPhoto: (id: number): Promise<PhotoRecord> => call('photos:get', id),
  updateMeta: (
    id: number,
    patch: Partial<{ rating: number; title: string | null; description: string | null }>,
  ): Promise<PhotoRecord> => call('photos:updateMeta', id, patch),
  metadata: (id: number): Promise<ExifData> => call('photos:metadata', id),
  deletePhotos: (ids: number[]): Promise<DeleteResult> => call('photos:delete', ids),
  restorePhotos: (ids: number[]): Promise<{ restored: number }> => call('photos:restore', ids),
  purgePhotos: (ids: number[]): Promise<DeleteResult> => call('photos:purge', ids),
  emptyTrash: (): Promise<DeleteResult> => call('photos:emptyTrash'),
  exportPhotos: (ids: number[], dir: string, opts: ExportOptions): Promise<ExportResult> =>
    call('photos:export', ids, dir, opts),
  /** 库内格式转换（O14）：单次 IPC 完成整批导出到源目录 + 源软删 */
  convertPhotos: (ids: number[], opts: ExportOptions): Promise<ConvertResult> =>
    call('photos:convert', ids, opts),
  cancelExport: (): Promise<void> => call('photos:cancelExport'),
  saveEdits: (id: number, edit: EditSpec): Promise<PhotoRecord> =>
    call('photos:saveEdits', id, edit),
  revertEdits: (id: number, backupName?: string): Promise<PhotoRecord> =>
    call('photos:revert', id, backupName),
  listBackups: (id: number): Promise<BackupInfo[]> => call('photos:listBackups', id),
  openInExplorer: (id: number): Promise<void> => call('photos:openInExplorer', id),
  /** 用系统默认程序打开（视频播放等外部打开入口） */
  openPath: (id: number): Promise<void> => call('photos:openPath', id),
  openInMap: (lat: number, lon: number): Promise<void> => call('photos:openInMap', lat, lon),
  regenerateThumb: (id: number): Promise<void> => call('photos:regenerateThumb', id),
  rebuildThumbs: (): Promise<void> => call('thumbs:rebuildAll'),
  cleanupOrphanThumbs: (): Promise<number> => call('thumbs:cleanupOrphans'),
  clearThumbQueue: (): Promise<number> => call('thumbs:clearQueue'),

  setTags: (photoId: number, tagIds: number[]): Promise<void> =>
    call('photos:setTags', photoId, tagIds),
  batchTags: (ids: number[], add: number[], remove: number[]): Promise<void> =>
    call('photos:batchTags', ids, add, remove),
  batchRate: (ids: number[], rating: number): Promise<void> =>
    call('photos:batchRate', ids, rating),
  /** 批量编辑元数据（FEAT-26）：标题 / 描述 / 拍摄时间 */
  batchMeta: (ids: number[], patch: BatchMetaPatch): Promise<{ updated: number }> =>
    call('photos:batchMeta', ids, patch),
  batchAlbum: (ids: number[], albumId: number | null): Promise<void> =>
    call('photos:batchAlbum', ids, albumId),
  batchRename: (
    ids: number[],
    template: string,
  ): Promise<{ renamed: number; skipped: number; failed: number }> =>
    call('photos:batchRename', ids, template),
  removeAlbum: (photoId: number, albumId: number): Promise<void> =>
    call('photos:removeAlbum', photoId, albumId),

  listTags: (): Promise<TagInfo[]> => call('tags:list'),
  createTag: (name: string, color: string | null): Promise<TagInfo> =>
    call('tags:create', name, color),
  renameTag: (id: number, name: string): Promise<void> => call('tags:rename', id, name),
  setTagColor: (id: number, color: string | null): Promise<void> =>
    call('tags:setColor', id, color),
  deleteTag: (id: number): Promise<{ name: string; photos: number }> => call('tags:delete', id),

  listAlbums: (): Promise<AlbumInfo[]> => call('albums:list'),
  createAlbum: (name: string, color: string | null): Promise<number> =>
    call('albums:create', name, color),
  renameAlbum: (id: number, name: string): Promise<void> => call('albums:rename', id, name),
  setAlbumColor: (id: number, color: string | null): Promise<void> =>
    call('albums:setColor', id, color),
  /** 指定 / 取消相册封面（F3）：null 恢复「相册内第一张」 */
  setAlbumCover: (id: number, photoId: number | null): Promise<void> =>
    call('albums:setCover', id, photoId),
  deleteAlbum: (id: number): Promise<{ name: string; photos: number }> => call('albums:delete', id),

  listSmartAlbums: (): Promise<SmartAlbumInfo[]> => call('smartAlbums:list'),
  createSmartAlbum: (name: string, query: SmartAlbumQuery): Promise<number> =>
    call('smartAlbums:create', name, query),
  renameSmartAlbum: (id: number, name: string): Promise<void> =>
    call('smartAlbums:rename', id, name),
  updateSmartAlbum: (id: number, name: string, query: SmartAlbumQuery): Promise<void> =>
    call('smartAlbums:update', id, name, query),
  setSmartAlbumColor: (id: number, color: string | null): Promise<void> =>
    call('smartAlbums:setColor', id, color),
  deleteSmartAlbum: (id: number): Promise<void> => call('smartAlbums:delete', id),

  setTheme: (mode: ThemeMode): Promise<void> => call('window:setTheme', mode),
  minimizeWindow: (): Promise<void> => call('window:minimize'),
  toggleMaximize: (): Promise<void> => call('window:maximizeToggle'),
  isMaximized: (): Promise<boolean> => call('window:isMaximized'),
  closeWindow: (): Promise<void> => call('window:close'),
  toggleFullscreen: (): Promise<void> => call('window:toggleFullscreen'),
  openDataDir: (): Promise<void> => call('app:openDataDir'),
  openThumbsDir: (): Promise<void> => call('app:openThumbsDir'),
  clearBackups: (): Promise<number> => call('app:clearBackups'),
  cleanupOrphanBackups: (): Promise<number> => call('app:cleanupOrphanBackups'),
  openLogsDir: (): Promise<void> => call('app:openLogsDir'),
  dragOutPhotos: (ids: number[]): Promise<void> => call('app:dragOutPhotos', ids),

  checkForUpdate: (): Promise<UpdateCheckResult> => call('update:check'),
  downloadUpdate: (): Promise<void> => call('update:download'),
  cancelUpdateDownload: (): Promise<void> => call('update:cancelDownload'),
  installUpdate: (): Promise<void> => call('update:install'),
  getUpdateState: (): Promise<UpdateState> => call('update:getState'),
}

/** 事件通道类型与主进程回推清单同源（O8）：注册表在 @shared/types */
export type { EventChannel }
export const onEvent = (channel: EventChannel, cb: (data: never) => void): (() => void) =>
  window.framora.on(channel, cb as (data: unknown) => void)
