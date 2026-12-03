import path from 'node:path'
import fs from 'node:fs'
import exifr from 'exifr'
import sharp from 'sharp'
import { BrowserWindow, dialog, ipcMain, shell, app } from 'electron'
import type {
  IpcMainInvokeEvent,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from 'electron'
import * as db from './db'
import {
  findOwnerFolder,
  parsePresets,
  relocatedPath,
  sanitizeAdjustments,
  selectRedundantRows,
} from './ipcLogic'
import { IMAGE_EXTS, MEDIA_EXTS, formatBytes, formatDateTime } from '@shared/formats'
import {
  broadcastExport,
  broadcastLibraryChanged,
  cancelScan,
  importFolder,
  suppressTracking,
  splitImportPaths,
  trackNewFile,
  trackNewFilesBatch,
  waitForScansIdle,
} from './scanner'
import {
  backupsDir,
  bumpThumbGeneration,
  cleanupOrphanThumbs,
  clearThumbQueue,
  enqueueThumb,
  previewPath,
  rebuildAllThumbs,
  thumbPath,
  thumbsDir,
} from './thumbs'
import { bumpPhashGeneration } from './phash'
import { bumpContentHashGeneration, clearContentHashQueue } from './contentHash'
import { reconcileWatchers, startWatcher, stopAllWatchers, stopWatcher } from './watcher'
import {
  cancelExport,
  cleanupOrphanBackups,
  clearAllBackups,
  exportPhotos,
  listBackups,
  migrateLegacyEditBackups,
  pickName,
  rekeyEditBackupsBatch,
  removePhotoBackups,
  resolveRenameTarget,
  revertEdits,
  saveEdits,
  watermarkLogoPath,
} from './imageops'
import { bumpExifMetaGeneration, clearExifMetaQueue } from './exifmeta'
import { logsDir, logError } from './log'
import { IO_CONCURRENCY, mapLimited } from './disk'
import { listFolders } from './db'
import {
  cleanAllPreviews,
  enforceStorageBudgets,
  setStorageLimits,
  storageStats,
} from './storage'
import {
  cancelUpdateDownload,
  checkForUpdates,
  downloadUpdate,
  getUpdateState,
  installUpdate,
} from './updater'
import type {
  ConvertResult,
  DeleteResult,
  EditSpec,
  ExportOptions,
  EditPreset,
  IpcChannel,
  MetaPair,
  PhotoQuery,
  SmartAlbumQuery,
  StorageLimits,
  ThemeMode,
} from '@shared/types'
import { SETTING_READ_KEYS, SETTING_WRITE_KEYS } from '@shared/types'
import { UndoStore } from './undo'

/* ---------- 元数据删除撤销栈 ----------
 * 栈管理与持久化格式过滤在 ./undo（OPT-22 抽取，纯逻辑可单测），
 * 此处仅注入 settings 读写并把各类恢复动作接到 db。 */

const undoStore = new UndoStore({
  read: () => db.getSetting('undoStack'),
  write: (raw) => db.setSetting('undoStack', raw),
})

/* ---------- 编辑预设（FEAT-10）---------- */

/** 预设解析为纯逻辑（O6 抽取至 ipcLogic）：脏 JSON / 非法条目逐条丢弃 */
function readPresets(): EditPreset[] {
  return parsePresets(db.getSetting('editPresets'))
}

/* ---------- 对话框宿主窗口（OPT-46） ----------
 * 此前六处对话框依赖 getFocusedWindow() + 非空断言：应用失焦时（典型场景是从
 * 资源管理器拖拽文件触发导入）返回 null，showOpenDialog(null) 直接抛错导致
 * 导入/导出对话框失效。统一按 IPC 来源定位窗口，兜底现有主窗口。 */
function dialogWin(e: IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getAllWindows()[0] ?? undefined
}

function showOpenDialogFor(
  e: IpcMainInvokeEvent,
  options: OpenDialogOptions
): Promise<OpenDialogReturnValue> {
  const win = dialogWin(e)
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
}

function showSaveDialogFor(
  e: IpcMainInvokeEvent,
  options: SaveDialogOptions
): Promise<SaveDialogReturnValue> {
  const win = dialogWin(e)
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}

/**
 * handler 注册包装（O8）：通道名受 shared 注册表 `IpcChannel` 约束——handler 名
 * 不在 IPC_CHANNELS 中即编译失败，preload 白名单与主进程实现不再可能漂移。
 */
function handle(
  channel: IpcChannel,
  listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
): void {
  ipcMain.handle(channel, listener)
}

export function registerIpc(): void {
  // 旧版编辑备份（裸 id 命名）按当前库一次性重绑定到路径哈希命名（O3）
  migrateLegacyEditBackups()
  undoStore.load()

  handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
  }))

  /* ---------- settings ---------- */
  // 读侧白名单（OPT-47）：键注册表在 shared/types（与写侧 OPT-32 同源可测），
  // undoStack/editPresets/windowBounds 等主进程内部状态不暴露原文
  handle('settings:get', (_e, key: string) =>
    typeof key === 'string' && SETTING_READ_KEYS.has(key) ? db.getSetting(key) : null
  )
  handle('settings:set', (_e, key: string, value: string) => {
    if (!SETTING_WRITE_KEYS.has(key) || typeof value !== 'string') return
    db.setSetting(key, value)
  })

  /* ---------- storage（占用统计与预算清理） ---------- */
  handle('storage:stats', () => storageStats())
  handle('storage:setLimits', (_e, limits: StorageLimits) => setStorageLimits(limits))
  handle('storage:cleanPreviews', () => cleanAllPreviews())
  handle('storage:enforce', () => enforceStorageBudgets())

  /* ---------- dialogs ---------- */
  handle('dialog:pickFolder', async (e) => {
    const r = await showOpenDialogFor(e, {
      title: '选择包含照片 / 视频的文件夹',
      properties: ['openDirectory', 'createDirectory'],
    })
    return r.canceled ? null : r.filePaths[0]
  })

  handle('dialog:pickExportDir', async (e) => {
    const r = await showOpenDialogFor(e, {
      title: '选择导出位置',
      properties: ['openDirectory', 'createDirectory'],
    })
    return r.canceled ? null : r.filePaths[0]
  })

  handle('dialog:pickFiles', async (e) => {
    const r = await showOpenDialogFor(e, {
      title: '选择要导入的照片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '照片 / 视频', extensions: [...MEDIA_EXTS] }],
    })
    return r.canceled ? null : r.filePaths
  })

  /** Logo 水印图片：主进程归一化为 PNG 并保存到应用数据目录（渲染层只传布尔开关，不传任意路径） */
  handle('watermark:pickLogo', async (e) => {
    const r = await showOpenDialogFor(e, {
      title: '选择 Logo 图片（推荐透明 PNG）',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: [...IMAGE_EXTS] }],
    })
    const src = r.canceled ? undefined : r.filePaths[0]
    if (!src) return null
    await sharp(src, { failOn: 'none' })
      .rotate()
      .resize({ width: 1200, withoutEnlargement: true })
      .png()
      .toFile(watermarkLogoPath())
    return true
  })

  handle('watermark:clearLogo', async () => {
    await fs.promises.rm(watermarkLogoPath(), { force: true })
  })

  /* ---------- library ---------- */
  handle('library:listFolders', () => listFolders())

  handle('library:importFolder', async (_e, folderPath: string) => {
    // 新注册 / 待复活的文件夹先挂监听再扫描（OPT-17）：消除「扫描完成 → watcher
    // 启动」窗口内新建/删除事件的同步盲区（此窗口内新建的文件直到下次手动重扫
    // 才会被索引）。ignoreInitial 保证挂载本身不触发导入；扫描内部复用此处注册
    // 的文件夹行。已有正常文件夹无此盲区，维持扫描后挂载。
    const existing = db.getFolderByPath(folderPath)
    const fresh = existing === undefined || existing.deleted_at != null
    if (fresh && fs.existsSync(folderPath)) {
      const folderId = existing ? existing.id : db.addFolder(folderPath, path.basename(folderPath))
      await startWatcher(folderId, folderPath)
    }
    const result = await importFolder(folderPath)
    const folder = db.getFolderByPath(folderPath)
    if (folder) await startWatcher(folder.id, folder.path) // 已挂载时为幂等 no-op
    // 重新导入同一路径会复活已移除的文件夹，对应撤销条目已失去意义
    undoStore.drop('folder', result.folderId)
    return result
  })

  handle('library:importFiles', async (e, filePaths: string[]) => {
    // 拖入/选择可能混合文件与文件夹：按真实类型分流（渲染层拿不到可靠的目录标记）
    const { dirs, files, skipped: classifySkipped } = await splitImportPaths(filePaths)
    let skipped = classifySkipped

    // 文件夹：已在资料库内的重扫所属根目录（不注册嵌套根）；库外则注册并监听。
    // 先处理文件夹，随后同批拖入的子文件会自然归入新资料库，不再弹目标目录选择。
    dirs.sort((a, b) => a.length - b.length)
    const acceptedDirs: string[] = []
    let folders = 0
    for (const dir of dirs) {
      const lower = dir.toLowerCase()
      // 同批拖入父子目录时只处理父级，避免重复扫描
      if (acceptedDirs.some((a) => lower === a || lower.startsWith(a + path.sep))) continue
      acceptedDirs.push(lower)
      try {
        const owner = findOwnerFolder(dir, listFolders())
        if (owner) {
          await importFolder(owner.path)
        } else {
          const res = await importFolder(dir)
          await startWatcher(res.folderId, dir)
        }
        folders++
      } catch (err) {
        logError('importFiles:folder', err)
        skipped++
      }
    }

    const foldersNow = listFolders()
    const internal: { folderId: number; path: string }[] = []
    const external: string[] = []
    for (const p of files) {
      const owner = findOwnerFolder(p, foldersNow)
      if (owner) internal.push({ folderId: owner.id, path: p })
      else external.push(p)
    }
    let copied = 0
    if (external.length) {
      const r = await showOpenDialogFor(e, {
        title: '选择库外照片的导入目标文件夹',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (r.canceled) {
        skipped += external.length
      } else {
        const dest = r.filePaths[0]
        await fs.promises.mkdir(dest, { recursive: true })
        const used = new Set<string>()
        // 命名须串行分配（重名判定依赖 used 集合），复制本身走有界并发（O13）：
        // 相机卡/手机相册一次拖入数百张时，串行复制让总耗时≈逐张之和
        const planned = external.flatMap((src) => {
          try {
            const ext = path.extname(src).toLowerCase().slice(1)
            const base = path.basename(src, path.extname(src))
            const { outPath } = pickName(dest, base, ext, used)
            used.add(outPath.toLowerCase())
            return [{ src, outPath }]
          } catch (err) {
            logError('importFiles', err)
            return []
          }
        })
        const copiedFlags = await mapLimited(planned, IO_CONCURRENCY, (t) =>
          fs.promises.copyFile(t.src, t.outPath).then(
            () => true,
            (err) => {
              logError('importFiles', err)
              return false
            },
          ),
        )
        const copiedPaths = planned.filter((_, i) => copiedFlags[i]).map((t) => t.outPath)
        copied = copiedPaths.length
        skipped += external.length - copied
        if (copiedPaths.length) {
          // 目标已在某资料库内则批量入库，避免把子目录注册成嵌套根；否则按新文件夹导入并监听
          const owner = findOwnerFolder(dest, listFolders())
          if (owner) {
            // 复制产物整批走集合插入快速通道（OPT-43），不再逐文件微事务
            await trackNewFilesBatch(owner.id, copiedPaths)
          } else {
            const res = await importFolder(dest)
            await startWatcher(res.folderId, dest)
          }
        }
      }
    }
    // 等待全部入库完成再返回，渲染进程随后刷新即可看到新行；
    // 返回真正新增的数量（已索引/仅改名不计数）
    const added = await Promise.all(internal.map((f) => trackNewFile(f.folderId, f.path)))
    return { indexed: added.filter(Boolean).length, copied, skipped, folders }
  })

  handle('library:rescan', async (_e, folderId: number) => {
    const folders = listFolders()
    const folder = folders.find((f) => f.id === folderId)
    if (!folder) throw new Error('文件夹不存在')
    return importFolder(folder.path)
  })

  handle('library:cancelScan', () => cancelScan())

  /**
   * 资料库文件夹重新定位：根目录改名 / 移动 / 换盘后，用新路径替换旧根前缀，
   * 保留照片 id 与标签/评分/相册等全部整理成果；完成后按新路径重扫并重挂监听。
   */
  handle('library:relocateFolder', async (_e, folderId: number, newPath: string) => {
    const folder = listFolders().find((f) => f.id === folderId)
    if (!folder) throw new Error('文件夹不存在')
    if (typeof newPath !== 'string' || !newPath.trim()) throw new Error('未选择新的文件夹路径')
    const target = path.resolve(newPath.trim())
    const st = await fs.promises.stat(target).catch(() => null)
    if (!st || !st.isDirectory()) throw new Error('所选路径不是有效的文件夹')
    if (target.toLowerCase() === folder.path.toLowerCase()) {
      return { updated: 0, scanned: { added: 0, updated: 0, missing: 0 } }
    }
    if (
      listFolders().some((f) => f.id !== folderId && f.path.toLowerCase() === target.toLowerCase())
    ) {
      throw new Error('该路径已在资料库中')
    }
    // 抽样校验：新根下应能按旧相对路径找到照片，避免误选目录后整库索引被改写。
    // 优先抽样未缺失的行：早期文件被删过的资料库里，缺失行不代表新目录选错了
    const rowsOfFolder = db.listPhotoRowsByFolder(folderId)
    const present = rowsOfFolder.filter((r) => !r.missing)
    const sample = (present.length ? present : rowsOfFolder).slice(0, 20)
    if (sample.length) {
      const matched = sample.filter((r) => {
        const next = relocatedPath(folder.path, r.path, target)
        return next !== null && fs.existsSync(next)
      }).length
      if (!matched) throw new Error('所选目录中没有找到该资料库的照片，已取消重新定位')
    }
    await stopWatcher(folderId)
    try {
      const moved = db.relocateFolder(folderId, target)
      // 编辑备份按「id + 路径哈希」命名（O3）：路径改写后整批重绑定，历史版本仍可恢复
      rekeyEditBackupsBatch(
        db.listPhotoRowsByFolder(folderId).map((r) => ({ id: r.id, newPath: r.path })),
      )
      // 静默重扫：按磁盘实际清单恢复缺失标记 / 更新 size/mtime / 纳入新增文件
      const scan = await importFolder(target, { quiet: true })
      broadcastLibraryChanged()
      return {
        updated: moved.updated,
        scanned: { added: scan.added, updated: scan.updated, missing: scan.missing ?? 0 },
      }
    } finally {
      // 无论重扫是否成功，都按库里登记（可能已更新）的路径重挂监听
      const latest = listFolders().find((f) => f.id === folderId)
      if (latest) await startWatcher(folderId, latest.path)
    }
  })

  handle('library:removeFolder', async (_e, folderId: number) => {
    await stopWatcher(folderId)
    // 软删除：照片行、标签/相册关系、缩略图全部保留，撤销时无需重建
    const info = db.softRemoveFolder(folderId)
    if (!info) return { removed: 0 }
    undoStore.push({ kind: 'folder', id: folderId, label: info.name, photos: info.photos })
    broadcastLibraryChanged()
    return { removed: info.photos }
  })

  handle('library:stats', () => db.libraryStats())
  handle('library:distribution', () => db.libraryDistributionCached())
  // 侧栏摘要（O12）：文件夹/标签/相册/智能相册/统计一次返回，5 次往返 → 1 次
  handle('library:summary', () => db.librarySummary())

  /* ---------- 编辑预设（FEAT-10）：持久化在 settings 的 editPresets 键 ---------- */
  handle('presets:list', () => readPresets())
  handle('presets:save', (_e, preset: EditPreset) => {
    const name = typeof preset?.name === 'string' ? preset.name.trim().slice(0, 40) : ''
    if (!name) throw new Error('预设名称不能为空')
    // id 必须为字符串（OPT-47）：非字符串 id 曾被原样存入 JSON
    const id = typeof preset?.id === 'string' ? preset.id : ''
    const adjust = sanitizeAdjustments(preset?.adjust)
    const list = readPresets().filter((x) => x.id !== id)
    list.push({ id: id || crypto.randomUUID(), name, adjust })
    db.setSetting('editPresets', JSON.stringify(list))
    return list
  })
  handle('presets:delete', (_e, id: string) => {
    const list = readPresets().filter((x) => x.id !== id)
    db.setSetting('editPresets', JSON.stringify(list))
    return list
  })

  /** 导出索引库备份为单文件 */
  handle('library:exportBackup', async (e) => {
    const d = new Date()
    const pad = (n: number): string => String(n).padStart(2, '0')
    const defaultName = `framora-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.db`
    const r = await showSaveDialogFor(e, {
      title: '导出索引库备份',
      defaultPath: defaultName,
      filters: [{ name: 'SQLite 数据库', extensions: ['db'] }],
    })
    if (r.canceled || !r.filePath) return null
    await db.exportBackup(r.filePath)
    return r.filePath
  })

  /** 用备份文件替换当前索引库，并重挂监听、补建缺失缩略图 */
  handle('library:importBackup', async (e) => {
    const r = await showOpenDialogFor(e, {
      title: '选择索引库备份文件',
      properties: ['openFile'],
      filters: [{ name: 'SQLite 数据库', extensions: ['db'] }],
    })
    if (r.canceled || !r.filePaths[0]) return null
    // 换库前置闸门（OPT-16）：db.importBackup 会 closeDb → 文件替换 → 重开，
    // 在途扫描闭包持有的语句将指向已关闭/被移走的库文件（SQLITE_MISUSE 或 IO 错误），
    // 且取消令牌无法跨换库生效。先取消扫描并等待全部退出、清空缩略图待生成队列，
    // 再执行换库；导出任务只读已解析到内存的行且产物写库外，不受换库影响。
    cancelScan()
    await waitForScansIdle()
    clearThumbQueue()
    await db.importBackup(r.filePaths[0])
    // 换库后旧库实体 id 全部失效，撤销栈必须清空
    undoStore.clear()
    // 库代次递增：旧库在途的缩略图/感知哈希任务检测到代次变化即作废写入（O3）
    bumpThumbGeneration()
    bumpPhashGeneration()
    bumpContentHashGeneration()
    bumpExifMetaGeneration()
    clearExifMetaQueue()
    clearContentHashQueue()
    void db.markPhashDirty()
    // 旧库的 watcher 与新库 id 不对应，全部停掉后按新库对账重建
    await stopAllWatchers()
    await reconcileWatchers()
    // 清空全部按 id 命名的缩略图产物：旧库 id 与新库照片错位，immutable 缓存
    // 会把错位结果固化，必须全量重建而非仅补缺失
    const thumbs = thumbsDir()
    try {
      for (const name of fs.readdirSync(thumbs)) {
        fs.rmSync(path.join(thumbs, name), { force: true, recursive: true })
      }
    } catch {
      /* 目录尚不存在等 */
    }
    const ids = db.listAllPhotoIds()
    // 万级换库：单条集合语句置状态 + 逐个入队（队列为内存操作，非逐行事务）（OPT-43）
    db.setThumbStatusBatch(ids, 0)
    for (const id of ids) enqueueThumb(id)
    return { photos: db.libraryStats().total, rebuiltThumbs: ids.length }
  })

  /** 重复治理：每组保留一张（最佳=体积最大，其次最早；最早=导入时间最早），选中其余冗余项 */
  handle(
    'duplicates:selectRedundant',
    async (_e, mode: 'best' | 'oldest', source: 'phash' | 'exact' = 'phash') => {
      // exact：内容哈希相同的精确重复簇；phash：感知哈希相似簇
      const clusters = source === 'exact' ? db.exactDuplicateClusters() : await db.duplicateClusters()
    // 一次分块 IN 批量取行 + 内存按 id 索引：替代逐簇 N+1 点查（万级重复照片曾达数千次点查）（OPT-43）
    const rows = db.listPhotoRowsByIds(clusters.flat())
    // 保留策略为纯逻辑（O6 抽取至 ipcLogic），此层只负责取数与组装
    const ids = selectRedundantRows(
      clusters,
      new Map(rows.map((r) => [r.id, r])),
      mode
    )
    return { ids, clusters: clusters.length }
  })

  /**
   * 逐组复核数据（F4）：按簇分页返回成员照片与推荐保留项。
   * 每簇默认推荐「保留最佳」，渲染层只负责用户覆盖，不重复实现取舍规则。
   */
  handle(
    'duplicates:review',
    (_e, source: 'phash' | 'exact' = 'phash', offset = 0, limit = 100) =>
      db.duplicateReviewPage(source === 'exact' ? 'exact' : 'phash', offset, limit),
  )

  /** 相似度阈值（汉明距离上限）：保存设置并置脏聚类缓存，下次查询按新阈值重算 */
  handle('duplicates:setThreshold', (_e, v: number) => {
    if (!Number.isFinite(v)) return db.phashThreshold()
    const clamped = Math.min(12, Math.max(2, Math.floor(v)))
    db.setSetting('phashThreshold', String(clamped))
    db.markPhashDirty()
    return clamped
  })

  /* ---------- photos ---------- */
  // 地点视图数据源（FEAT-07）
  handle('photos:geo', () => db.listGeoPhotos())

  handle('photos:query', (_e, q: PhotoQuery) => {
    if (q.scope === 'duplicates') return db.queryDuplicates(q)
    if (q.scope === 'exact') return db.queryExactDuplicates(q)
    if (q.scope === 'similar') return db.querySimilar(q)
    return db.queryPhotos(q)
  })
  handle('photos:queryIds', (_e, q: PhotoQuery) => {
    if (q.scope === 'duplicates') return db.duplicatePhotoIds()
    if (q.scope === 'exact') return db.exactDuplicatePhotoIds()
    if (q.scope === 'similar') return db.similarPhotoIds(q.scopeId ?? 0)
    return db.queryPhotoIds(q)
  })
  handle('photos:get', (_e, id: number) => db.getPhotoRecord(id))

  handle(
    'photos:updateMeta',
    (
      _e,
      id: number,
      patch: Partial<{
        rating: number
        title: string | null
        description: string | null
        orientation: number
      }>,
    ) => {
      db.updatePhotoMeta(id, patch)
      return db.getPhotoRecord(id)
    },
  )

  handle('photos:metadata', async (_e, id: number) => {
    const row = db.getPhotoRecord(id)
    if (!row) throw new Error('照片不存在')
    const pairs: MetaPair[] = [
      { label: '文件名', value: row.name },
      { label: '格式', value: row.ext.toUpperCase() },
      { label: '尺寸', value: row.width && row.height ? `${row.width} × ${row.height}` : '未知' },
      { label: '大小', value: formatBytes(row.size) },
      { label: '拍摄时间', value: row.taken_at ? formatDateTime(row.taken_at) : '未知' },
      { label: '导入时间', value: formatDateTime(row.imported_at) },
      { label: '路径', value: row.path },
    ]
    let src = row.path
    if (!fs.existsSync(src)) {
      // 源文件缺失时用「绑定当前路径」的最新备份解析 EXIF：复用 listBackups 的路径哈希
      // 身份校验与时间倒序（O3）——此前按 id 前缀 + 字典序取第一个，重命名或换库错位后
      // 会拿别的照片的备份解析出错误元数据
      const latest = (await listBackups(id))[0]
      if (latest) src = path.join(backupsDir(), latest.name)
    }
    // EXIF 解析按 源文件+mtime 缓存，避免重复查看时反复解析大文件
    const cacheKey = `${src}|${row.mtime}`
    const cached = exifCacheGet(cacheKey)
    if (cached) {
      pairs.push(...cached)
    } else {
      const exifPairs: MetaPair[] = []
      try {
        const d = await exifr.parse(src, {
          tiff: true,
          exif: true,
          gps: true,
          xmp: false,
          icc: false,
          iptc: false,
          translateValues: true,
          reviveValues: true,
        })
        if (d) {
          pushPair(exifPairs, '相机制造商', d.Make)
          pushPair(exifPairs, '相机型号', d.Model)
          pushPair(exifPairs, '镜头', d.LensModel ?? d.LensMake)
          pushPair(exifPairs, 'ISO', d.ISO)
          pushPair(exifPairs, '光圈', d.FNumber ? `f/${d.FNumber}` : undefined)
          pushPair(exifPairs, '快门', d.ExposureTime ? formatShutter(d.ExposureTime) : undefined)
          pushPair(exifPairs, '焦距', d.FocalLength ? `${Math.round(d.FocalLength)}mm` : undefined)
          pushPair(exifPairs, '曝光补偿', d.ExposureCompensation)
          pushPair(exifPairs, '白平衡', d.WhiteBalance)
          pushPair(exifPairs, '闪光灯', d.Flash)
          pushPair(exifPairs, '软件', d.Software)
          if (typeof d.latitude === 'number' && typeof d.longitude === 'number') {
            pushPair(exifPairs, 'GPS', `${d.latitude.toFixed(5)}, ${d.longitude.toFixed(5)}`)
          }
        }
      } catch {
        /* exif 不可用时仅显示文件信息 */
      }
      exifCachePut(cacheKey, exifPairs)
      pairs.push(...exifPairs)
    }
    return { pairs }
  })

  handle('photos:delete', async (_e, ids: number[]) => {
    // 软删除：索引移入回收站视图，磁盘文件保留在原位置，可随时还原或彻底删除
    const n = db.softDeletePhotos(ids)
    broadcastLibraryChanged()
    return { deleted: n, failed: ids.length - n }
  })

  /** 彻底删除：磁盘文件移入系统回收站，索引行与缩略图一并清除（不可在应用内还原） */
  async function purgePhotoRows(rows: { id: number; path: string }[]): Promise<DeleteResult> {
    let failed = 0
    const okIds: number[] = []
    let cursor = 0
    const CONCURRENCY = 4
    const worker = async (): Promise<void> => {
      while (cursor < rows.length) {
        const row = rows[cursor++]
        try {
          if (fs.existsSync(row.path)) {
            await shell.trashItem(row.path)
          }
          okIds.push(row.id)
        } catch {
          failed++
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(CONCURRENCY, rows.length)) }, worker),
    )
    db.deletePhotoRows(okIds)
    await Promise.all(
      okIds.flatMap((id) => [
        fs.promises.rm(thumbPath(id), { force: true }).catch(() => undefined),
        fs.promises.rm(previewPath(id), { force: true }).catch(() => undefined),
        // 编辑备份随照片彻底删除一并清理（OPT-21：否则 backups 只增不减且不可见）
        removePhotoBackups(id),
      ]),
    )
    broadcastLibraryChanged()
    return { deleted: okIds.length, failed }
  }

  handle('photos:restore', (_e, ids: number[]) => {
    const restored = db.restorePhotos(ids)
    broadcastLibraryChanged()
    return { restored }
  })

  handle('photos:purge', async (_e, ids: number[]) => {
    // 仅允许彻底删除已在回收站中的照片（安全过滤）
    return purgePhotoRows(await db.listDeletedRows(ids))
  })

  handle('photos:emptyTrash', async () => purgePhotoRows(db.listAllDeletedRows()))

  handle('photos:export', async (_e, ids: number[], destDir: string, opts: ExportOptions) =>
    exportPhotos(ids, destDir, opts),
  )

  handle('photos:cancelExport', () => cancelExport())

  /**
   * 库内格式转换（O14）：逐张导出到源文件夹后把源文件移入回收站。
   * 全程在单次 IPC 内完成——此前渲染层逐张 getPhoto + export + delete，
   * 500 张即 1000+ 次往返且取消只能落在单张边界。
   */
  handle('photos:convert', async (_e, ids: number[], opts: ExportOptions) => {
    // 一次分块取行：源目录由行内路径决定，避免逐张点查（OPT-43 口径）
    const byId = new Map(db.listPhotoRowsByIds(ids).map((r) => [r.id, r]))
    const converted: number[] = []
    let failed = 0
    let cancelled = false
    let done = 0
    for (const id of ids) {
      const row = byId.get(id)
      if (!row || row.missing) {
        failed++
      } else {
        // silent：进度由本循环按整批累计推送，避免每张都推 1/1
        const r = await exportPhotos([id], path.dirname(row.path), opts, true)
        if (r.cancelled) {
          cancelled = true
          break
        }
        if (r.exported > 0) converted.push(id)
        else failed++
      }
      done++
      broadcastExport({ done, total: ids.length })
    }
    // 已完成部分先软删源（与旧流程一致：取消时已转换的也移入回收站，可还原）
    const deleted = converted.length ? db.softDeletePhotos(converted) : 0
    if (deleted) broadcastLibraryChanged()
    return { converted: converted.length, deleted, failed, cancelled } satisfies ConvertResult
  })

  handle('photos:saveEdits', async (_e, id: number, edit: EditSpec) => {
    await saveEdits(id, edit)
    return db.getPhotoRecord(id)
  })

  handle('photos:revert', async (_e, id: number, backupName?: string) => {
    await revertEdits(id, backupName)
    return db.getPhotoRecord(id)
  })

  handle('photos:listBackups', async (_e, id: number) => listBackups(id))

  handle('photos:openInExplorer', (_e, id: number) => {
    const row = db.getPhotoRow(id)
    if (!row) return
    shell.showItemInFolder(row.path)
  })

  /** 用系统默认程序打开媒体文件：视频不内嵌播放，双击/「用系统播放器打开」走此入口 */
  handle('photos:openPath', async (_e, id: number) => {
    const row = db.getPhotoRow(id)
    if (!row || row.missing) throw new Error('文件不存在或已丢失')
    if (!fs.existsSync(row.path)) throw new Error('文件已丢失')
    const err = await shell.openPath(row.path)
    if (err) throw new Error(err)
  })

  // 在系统浏览器打开 OpenStreetMap 定位照片拍摄地点：渲染层只传坐标数值，
  // URL 在主进程构造，不拼入任意字符串
  handle('photos:openInMap', (_e, lat: number, lon: number) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return
    const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`
    void shell.openExternal(url)
  })

  handle('photos:regenerateThumb', (_e, id: number) => {
    db.setThumbStatus(id, 0)
    // 用户显式请求：以紧急优先级入队，不排在批量导入之后
    enqueueThumb(id, 'urgent')
  })

  handle('thumbs:rebuildAll', () => rebuildAllThumbs())

  handle('thumbs:cleanupOrphans', () => cleanupOrphanThumbs())

  handle('thumbs:clearQueue', () => clearThumbQueue())

  /* ---------- undo（元数据软删除撤销） ---------- */

  handle('undo:peek', () => undoStore.peek())

  // 撤销历史（FEAT-24）：栈顶在前，仅供状态栏历史展示（撤销仍按栈顶顺序执行）
  handle('undo:list', () => undoStore.list())

  handle('undo:perform', async () => {
    const entry = undoStore.peek()
    if (!entry) return null
    // 先恢复成功再出栈：恢复抛错时保留条目，用户可重试
    if (entry.kind === 'folder') {
      const folder = db.restoreFolder(entry.id)
      // 路径已不存在时仅恢复索引（照片会在下次扫描标记缺失），不重挂监听
      if (folder && fs.existsSync(folder.path)) {
        await startWatcher(entry.id, folder.path)
        // 自动重扫对账（OPT-47）：文件夹被整体移动/改名后撤销删除，索引行仍是
        // missing=1 的空壳——复用导入的完整 diff（同路径行复活，不新建重复根）
        void importFolder(folder.path).catch((err) => logError('undoRescan', err))
      }
    } else if (entry.kind === 'tag') {
      db.restoreTag(entry.id)
    } else if (entry.kind === 'album') {
      db.restoreAlbum(entry.id)
    } else {
      db.restoreSmartAlbum(entry.id)
    }
    undoStore.pop()
    broadcastLibraryChanged()
    return entry
  })

  /* ---------- tags ---------- */
  handle('tags:list', () => db.listTags())
  handle('tags:create', (_e, name: string, color: string | null) => {
    const tag = db.createTag(name.trim(), color)
    // 同名新建会复活软删除标签，旧撤销条目不再适用
    undoStore.drop('tag', tag.id)
    return tag
  })
  handle('tags:rename', (_e, id: number, name: string) => db.renameTag(id, name.trim()))
  handle('tags:setColor', (_e, id: number, color: string | null) =>
    db.setTagColor(id, color),
  )
  handle('tags:delete', (_e, id: number) => {
    const info = db.deleteTag(id)
    if (!info) throw new Error('标签不存在或已删除')
    undoStore.push({ kind: 'tag', id, label: info.name, photos: info.photos })
    broadcastLibraryChanged()
    return info
  })
  handle('photos:setTags', (_e, photoId: number, tagIds: number[]) =>
    db.setPhotoTags(photoId, tagIds),
  )

  handle(
    'photos:batchTags',
    (_e, ids: number[], addTagIds: number[], removeTagIds: number[]) =>
      db.batchTags(ids, addTagIds, removeTagIds),
  )

  handle('photos:batchRename', async (_e, ids: number[], template: string) => {
    let renamed = 0
    let skipped = 0
    let failed = 0
    const used = new Set<string>()
    // 备份重绑定收集后整批处理（OPT-43）：替代逐张全目录扫描
    const rekeyEntries: { id: number; newPath: string }[] = []
    // 一次分块取行（O15）：此前逐张 getPhotoRow 点查，千级重命名即千次主进程同步查询
    const rowsById = new Map(db.listPhotoRowsByIds(ids).map((r) => [r.id, r]))
    for (let i = 0; i < ids.length; i++) {
      const row = rowsById.get(ids[i])
      if (!row || row.missing || !fs.existsSync(row.path)) {
        failed++
        continue
      }
      try {
        // 目标解析为纯逻辑（O6 抽取至 imageops.resolveRenameTarget），此层只执行 IO
        const decision = resolveRenameTarget(row, template, i, used, fs.existsSync)
        if (decision.kind === 'skip') {
          skipped++
          continue
        }
        const { newPath, newName } = decision
        // 重命名的 unlink/add 监听事件异步到达（awaitWriteFinish 约 600ms），必须在
        // rename 之前逐对抑制：大批量超过该延迟后，循环结束才抑制会让早期事件
        // 先行触发——旧行误标缺失、新路径重复入库、随后撞唯一路径索引计 failed。
        // suppressTracking 为集合累加 + 15s 滑动清空，逐对调用使抑制窗口覆盖整批。
        suppressTracking([row.path, newPath])
        await fs.promises.rename(row.path, newPath)
        used.add(newPath.toLowerCase())
        db.updatePhotoPath(row.id, newPath, newName)
        // 路径哈希变化：编辑备份重绑定到新路径，历史保持可恢复（O3）
        rekeyEntries.push({ id: row.id, newPath })
        renamed++
      } catch (err) {
        logError('batchRename', err)
        failed++
      }
    }
    rekeyEditBackupsBatch(rekeyEntries)
    return { renamed, skipped, failed }
  })
  handle('photos:batchRate', (_e, ids: number[], rating: number) =>
    db.batchRate(ids, rating),
  )
  /**
   * 批量编辑元数据（FEAT-26）：标题 / 描述 / 拍摄时间，未提供的字段不改。
   * 字符串在 IPC 边界裁剪长度，时间戳钳制为有限整数（OPT-32 口径）。
   */
  handle(
    'photos:batchMeta',
    (
      _e,
      ids: number[],
      patch: { title?: string | null; description?: string | null; takenAt?: number | null },
    ) => {
      const clean: { title?: string | null; description?: string | null; takenAt?: number | null } =
        {}
      if (typeof patch?.title === 'string') clean.title = patch.title.slice(0, 200)
      else if (patch?.title === null) clean.title = null
      if (typeof patch?.description === 'string') clean.description = patch.description.slice(0, 2000)
      else if (patch?.description === null) clean.description = null
      if (patch?.takenAt === null) clean.takenAt = null
      else if (typeof patch?.takenAt === 'number' && Number.isFinite(patch.takenAt)) {
        clean.takenAt = Math.round(patch.takenAt)
      }
      db.batchUpdateMeta(ids, clean)
      return { updated: ids.length }
    },
  )
  handle('photos:batchAlbum', (_e, ids: number[], albumId: number | null) =>
    db.batchAlbum(ids, albumId),
  )
  handle('photos:removeAlbum', (_e, photoId: number, albumId: number) =>
    db.removeFromAlbum(photoId, albumId),
  )

  /* ---------- albums ---------- */
  handle('albums:list', () => db.listAlbums())
  handle('albums:create', (_e, name: string, color: string | null) =>
    db.createAlbum(name.trim(), color),
  )
  handle('albums:rename', (_e, id: number, name: string) => db.renameAlbum(id, name.trim()))
  handle('albums:setColor', (_e, id: number, color: string | null) =>
    db.setAlbumColor(id, color),
  )
  // 相册封面（F3）：photoId 为 null 时恢复「相册内第一张」
  handle('albums:setCover', (_e, id: number, photoId: number | null) =>
    db.setAlbumCover(id, photoId),
  )
  handle('albums:delete', (_e, id: number) => {
    const info = db.deleteAlbum(id)
    if (!info) throw new Error('相册不存在或已删除')
    undoStore.push({ kind: 'album', id, label: info.name, photos: info.photos })
    broadcastLibraryChanged()
    return info
  })

  /* ---------- smart albums ---------- */
  handle('smartAlbums:list', () => db.listSmartAlbums())
  handle('smartAlbums:create', (_e, name: string, query: SmartAlbumQuery) =>
    db.createSmartAlbum(name.trim(), query),
  )
  handle('smartAlbums:rename', (_e, id: number, name: string) =>
    db.renameSmartAlbum(id, name.trim()),
  )
  handle(
    'smartAlbums:update',
    (_e, id: number, name: string, query: SmartAlbumQuery) =>
      db.updateSmartAlbum(id, name.trim(), query),
  )
  handle('smartAlbums:setColor', (_e, id: number, color: string | null) =>
    db.setSmartAlbumColor(id, color),
  )

  handle('smartAlbums:delete', (_e, id: number) => {
    // 软删除（FEAT-13）：与普通相册一致纳入撤销栈，并同步广播侧栏刷新
    // （OPT-47：tags/albums/folder 删除都广播 evt:library，唯独此处曾遗漏）
    const info = db.deleteSmartAlbum(id)
    if (!info) return null
    undoStore.push({ kind: 'smart', id, label: info.name, photos: info.photos })
    broadcastLibraryChanged()
    return info
  })

  /* ---------- window / theme ---------- */
  handle('window:setTheme', (_e, mode: ThemeMode) => {
    if (mode !== 'dark' && mode !== 'light' && mode !== 'system') return
    db.setSetting('theme', mode)
  })

  handle('window:minimize', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize()
  })

  handle('window:maximizeToggle', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })

  handle('window:isMaximized', (e) => {
    return BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false
  })

  handle('window:close', (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close()
  })

  handle('window:toggleFullscreen', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) win.setFullScreen(!win.isFullScreen())
  })

  handle('app:openDataDir', () => {
    shell.openPath(app.getPath('userData'))
  })

  handle('app:openThumbsDir', () => {
    shell.openPath(thumbsDir())
  })

  handle('app:clearBackups', () => clearAllBackups())

  // 清理无主编辑备份（照片行已不存在的 id 组）：删除照片/换库遗留，backups 可收敛
  handle('app:cleanupOrphanBackups', () => cleanupOrphanBackups())

  handle('app:openLogsDir', () => {
    shell.openPath(logsDir())
  })

  handle('app:dragOutPhotos', async (_e, ids: number[]) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || !ids.length) return
    // 解析全部有效行：文件已不存在的项跳过（多选拖出允许部分成功）
    const rows = ids.flatMap((id) => {
      const row = db.getPhotoRow(id)
      return row && fs.existsSync(row.path) ? [row] : []
    })
    if (!rows.length) return
    // 生成 48px 拖拽图标（优先用首张缩略图），随后启动原生 OS 拖拽；
    // 文件名带时间戳避免连续拖拽互相覆盖，超过 1 分钟的旧图标顺手清理
    const userData = app.getPath('userData')
    for (const f of fs.readdirSync(userData)) {
      const m = /^drag-icon-(\d+)\.png$/.exec(f)
      if (m && Date.now() - Number(m[1]) > 60_000) {
        fs.rmSync(path.join(userData, f), { force: true })
      }
    }
    const iconPath = path.join(userData, `drag-icon-${Date.now()}.png`)
    try {
      const src = fs.existsSync(thumbPath(rows[0].id)) ? thumbPath(rows[0].id) : rows[0].path
      await sharp(src, { failOn: 'none' })
        .rotate()
        .resize(48, 48, { fit: 'inside' })
        .png()
        .toFile(iconPath)
    } catch {
      // 打包产物不含 build/ 目录（files 仅打包 out/**），应用图标兜底会缺失；
      // 合成占位图标，保证拖拽手势不会静默失效
      await sharp({ create: { width: 48, height: 48, channels: 3, background: '#e0b36a' } })
        .png()
        .toFile(iconPath)
        .catch(() => undefined)
      if (!fs.existsSync(iconPath)) return
    }
    win.webContents.startDrag({
      file: rows[0].path,
      files: rows.map((r) => r.path),
      icon: iconPath,
    })
  })

  /* ---------- update（手动检查，隐私优先） ---------- */
  handle('update:check', () => checkForUpdates())
  handle('update:download', () => downloadUpdate())
  handle('update:cancelDownload', () => cancelUpdateDownload())
  handle('update:install', () => installUpdate())
  handle('update:getState', () => getUpdateState())
}

/* ---------- helpers ---------- */

/** EXIF 解析结果 LRU 缓存（键 path|mtime，重复查看同一照片免重复解析大文件） */
const EXIF_CACHE_MAX = 200
const exifCache = new Map<string, MetaPair[]>()

function exifCacheGet(key: string): MetaPair[] | undefined {
  const hit = exifCache.get(key)
  if (hit !== undefined) {
    // LRU：命中后移到最新位置
    exifCache.delete(key)
    exifCache.set(key, hit)
  }
  return hit
}

function exifCachePut(key: string, pairs: MetaPair[]): void {
  exifCache.set(key, pairs)
  if (exifCache.size > EXIF_CACHE_MAX) {
    const oldest = exifCache.keys().next().value
    if (oldest !== undefined) exifCache.delete(oldest)
  }
}

function pushPair(pairs: MetaPair[], label: string, value: unknown): void {
  if (value === undefined || value === null || value === '') return
  pairs.push({ label, value: String(value) })
}

function formatShutter(sec: number): string {
  if (sec >= 1) return `${sec}s`
  return `1/${Math.round(1 / sec)}s`
}
