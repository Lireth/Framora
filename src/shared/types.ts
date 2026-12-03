export interface FolderInfo {
  id: number
  path: string
  name: string
  count: number
  added_at: number
}

export interface PhotoLite {
  id: number
  path: string
  name: string
  ext: string
  size: number
  folder_id: number
  rating: number
  width: number | null
  height: number | null
  taken_at: number | null
  imported_at: number
  thumb_status: 0 | 1 | 2
  thumb_ts: number
  missing: 0 | 1
  orientation: number
}

export interface TagRef {
  id: number
  name: string
}

export interface PhotoRecord extends PhotoLite {
  title: string | null
  description: string | null
  mtime: number
  tags: TagRef[]
  albums: TagRef[]
}

export interface TagInfo {
  id: number
  name: string
  color: string | null
  count: number
}

export interface AlbumInfo {
  id: number
  name: string
  color: string | null
  count: number
  created_at: number
  /** 相册封面照片 id（相册内第一张照片，空相册为 undefined） */
  cover_id?: number | null
  /** 封面照片的缩略图缓存版本（thumb:// 缓存戳；空相册为 undefined） */
  cover_thumb_ts?: number | null
  /** 手工指定的封面照片 id（null = 未指定，读取时回落到相册内第一张） */
  cover_photo_id?: number | null
}

export type PhotoScope =
  | 'all'
  | 'recent'
  | 'missing'
  | 'folder'
  | 'album'
  | 'tag'
  | 'untagged'
  | 'smart'
  | 'duplicates'
  | 'exact'
  | 'similar'
  | 'trash'
  | 'map'

export interface PhotoQuery {
  scope: PhotoScope
  scopeId?: number
  keyword?: string
  dateFrom?: string
  dateTo?: string
  minRating?: number
  /** 必须同时包含这些标签（AND；已删除标签自动忽略） */
  tagIds?: number[]
  /** 属于其中任一相册（OR） */
  albumIds?: number[]
  /** 限定在这些文件夹内（OR） */
  folderIds?: number[]
  /** 仅返回未加标签的照片 */
  untagged?: boolean
  /** 按相机精确筛选（FEAT-20："Make Model" 组合串，来自统计分布 TOP-N） */
  camera?: string
  /** 按方向筛选（FEAT-20：显示宽高，已按 EXIF 方向换算） */
  orientation?: 'landscape' | 'portrait'
  /** 镜头精确筛选（LensModel，来自统计分布 TOP-N） */
  lens?: string
  /** 焦距范围（mm，含端点） */
  minFocal?: number
  maxFocal?: number
  /** 光圈范围（f 值，含端点；数字越小光圈越大） */
  minAperture?: number
  maxAperture?: number
  /** ISO 上限（含） */
  maxIso?: number
  sort?: 'taken' | 'imported' | 'name' | 'rating' | 'size'
  dir?: 'asc' | 'desc'
  limit?: number
  offset?: number
}

export interface QueryResult {
  items: PhotoLite[]
  total: number
}

export interface CropRect {
  /** 归一化裁剪区域（相对当前视觉画面，0..1） */
  x: number
  y: number
  w: number
  h: number
}

export interface EditSpec {
  rotateDelta?: number
  flipH?: boolean
  flipV?: boolean
  brightness?: number
  contrast?: number
  saturation?: number
  /** 色温：正=暖，负=冷 */
  temperature?: number
  /** 色调：正=品红，负=偏绿 */
  tint?: number
  /** 锐化强度 0..100 */
  sharpen?: number
  /** 裁剪（归一化，应用在旋转/翻转后的视觉空间） */
  crop?: CropRect
}

/** 调整类编辑参数（FEAT-10 预设；不含裁剪/旋转等与单张几何相关的操作） */
export interface EditAdjustments {
  brightness?: number
  contrast?: number
  saturation?: number
  temperature?: number
  tint?: number
  sharpen?: number
}

/** 编辑预设：查看器调整参数的命名快照，批量导出/转换时应用 */
export interface EditPreset {
  id: string
  name: string
  adjust: EditAdjustments
}

/** 文字 / Logo 水印（FEAT-11）：导出/转换管线末端合成 */
export interface WatermarkOptions {
  /** 文字水印内容；使用 Logo 图片时可为空串 */
  text: string
  position: 'tl' | 'tr' | 'bl' | 'br' | 'center' | 'tile'
  /** 字号 px（输出坐标系，仅文字水印） */
  fontSize: number
  /** 不透明度 0-100 */
  opacity: number
  /** 使用应用内已保存的 Logo 图片（经水印图片选择器归一化保存，渲染层只传布尔值） */
  image?: boolean
}

export interface ExportOptions {
  maxSide?: number
  quality?: number
  format?: 'original' | 'jpeg' | 'webp' | 'png' | 'avif'
  /** 文件名模板，支持 {name} 原文件名、{date} 拍摄日期、{index} 三位序号 */
  nameTemplate?: string
  /** 应用编辑预设的调整参数（FEAT-10）：写导出副本，不改原图 */
  adjust?: EditAdjustments
  /** 文字水印（FEAT-11） */
  watermark?: WatermarkOptions
  /** 中心裁剪到指定宽高比（FEAT-22，如 1 = 1:1、4/3 = 4:3）：作用于旋转/翻转后的
   *  视觉空间，裁剪先于 maxSide 缩放；缺省为不裁剪。裁剪强制走重编码管线 */
  cropAspect?: number
}

export interface SmartAlbumInfo {
  id: number
  name: string
  color: string | null
  created_at: number
  /** 保存的筛选条件（编辑与条件摘要用） */
  query: SmartAlbumQuery
}

/** 智能相册保存的筛选条件 */
export interface SmartAlbumQuery {
  keyword?: string
  dateFrom?: string
  dateTo?: string
  minRating?: number
  /** 必须同时包含这些标签（AND） */
  tagIds?: number[]
  /** 属于其中任一相册（OR） */
  albumIds?: number[]
  /** 限定在这些文件夹内（OR） */
  folderIds?: number[]
  /** 仅未加标签 */
  untagged?: boolean
  /** 按相机精确筛选（FEAT-20） */
  camera?: string
  /** 按方向筛选（FEAT-20） */
  orientation?: 'landscape' | 'portrait'
  /** 镜头精确筛选 */
  lens?: string
  /** 焦距范围（mm，含端点） */
  minFocal?: number
  maxFocal?: number
  /** 光圈范围（f 值，含端点） */
  minAperture?: number
  maxAperture?: number
  /** ISO 上限（含） */
  maxIso?: number
  /** 保存时固定排序；缺省则沿用工具栏当前排序 */
  sort?: 'taken' | 'imported' | 'name' | 'rating' | 'size'
  dir?: 'asc' | 'desc'
}

/** 地点视图点（FEAT-07）：已解析 GPS 的照片精简行 */
export interface GeoPhoto {
  id: number
  name: string
  lat: number
  lon: number
  thumb_ts: number
  taken_at: number | null
}

/** 资料库统计分布（FEAT-08） */
export interface LibraryDistribution {
  /** 按拍摄月（无拍摄时间用导入时间），近 24 个月，旧→新 */
  byMonth: { ym: string; count: number }[]
  /** 星级 0-5 计数 */
  byRating: number[]
  /** 标签 TOP-N */
  topTags: { name: string; count: number }[]
  /** 相机 TOP-N（Make + Model，未解析到的照片不计入） */
  byCamera: { name: string; count: number }[]
  /** 镜头 TOP-N（LensModel，未解析到的照片不计入） */
  byLens: { name: string; count: number }[]
}

export interface MetaPair {
  label: string
  value: string
}

export interface ExifData {
  pairs: MetaPair[]
}

export interface LibraryStats {
  total: number
  missing: number
  untagged: number
  /** 回收站中的照片数（软删除） */
  trash: number
}

/** 资料库摘要（O12）：侧栏所需的五类数据一次取齐，替代 5 次 IPC 往返 */
export interface LibrarySummary {
  folders: FolderInfo[]
  tags: TagInfo[]
  albums: AlbumInfo[]
  smartAlbums: SmartAlbumInfo[]
  stats: LibraryStats
}

/** 逐组复核的一个重复簇（F4）：成员照片 + 主进程按「保留最佳」算出的推荐保留项 */
export interface ReviewCluster {
  /** 推荐保留的照片 id（与 members 顺序无关） */
  keeper: number
  photos: PhotoLite[]
}

/** 逐组复核分页结果（F4）：clusters 为当前页，total 为簇总数 */
export interface ReviewPage {
  clusters: ReviewCluster[]
  total: number
}

/** 批量元数据补丁（FEAT-26）：字段缺省表示不修改；null 表示清空 */
export interface BatchMetaPatch {
  title?: string | null
  description?: string | null
  /** 拍摄时间（毫秒）；null 表示清除（时间线回落到导入时间） */
  takenAt?: number | null
}

/** 库内格式转换结果（O14）：转换产物留在源目录，源文件转换后移入回收站 */
export interface ConvertResult {
  converted: number
  /** 实际移入回收站的源文件数 */
  deleted: number
  failed: number
  /** 用户取消（已完成的转换与软删保留） */
  cancelled?: boolean
}

export interface ScanEvent {
  phase: 'start' | 'progress' | 'done' | 'error'
  folderId: number
  found?: number
  added?: number
  updated?: number
  processed?: number
  /** 已识别但当前构建无法解码的格式数量（如 HEIC），用于导入完成提示 */
  unsupported?: number
  /** 本次扫描标记为缺失的数量（目录清单中已不存在的已知文件） */
  missing?: number
  /** 未跟随的符号链接 / junction 数量（OPT-47：此前整棵子树静默漏索引无提示） */
  symlinks?: number
  /** 用户取消扫描（此时尚未写库，无半成品索引） */
  cancelled?: boolean
  /** 静默扫描（重新定位等自带结果提示的流程）：渲染层只刷新，不弹扫描完成提示 */
  quiet?: boolean
  message?: string
}

export interface ExportEvent {
  done: number
  total: number
}

export interface ExportResult {
  exported: number
  failed: number
  /** 用户取消导出（已完成部分保留） */
  cancelled?: boolean
}

export interface ThumbEvent {
  id: number
  status: 'ok' | 'fail'
}

export interface WatchEvent {
  type: 'add' | 'change' | 'unlink'
  photo?: PhotoLite
  id?: number
  folderId: number
}

export interface DeleteResult {
  deleted: number
  failed: number
}

export interface ImportResult {
  folderId: number
  added: number
  updated: number
  found: number
  /** 已识别但当前构建无法解码的格式数量（如 HEIC） */
  unsupported?: number
  /** 本次扫描标记为缺失的数量（目录清单中已不存在的已知文件） */
  missing?: number
  /** 未跟随的符号链接 / junction 数量（OPT-47） */
  symlinks?: number
  /** 用户取消导入 */
  cancelled?: boolean
}

/** 资料库文件夹重新定位结果：旧根前缀替换为新根后重写的照片数 + 新路径重扫摘要 */
export interface RelocateFolderResult {
  /** 已重写路径的照片数 */
  updated: number
  /** 重定位后按新路径重扫的结果 */
  scanned: { added: number; updated: number; missing: number }
}

/** 单张照片的编辑备份条目（按时间倒序） */
export interface BackupInfo {
  name: string
  ts: number
  size: number
}

export interface ImportFilesResult {
  /** 资料库内直接入库的数量 */
  indexed: number
  /** 资料库外复制到目标文件夹后入库的数量 */
  copied: number
  /** 拖入/选择时一并导入（或重扫）的文件夹数量 */
  folders: number
  /** 非图片 / 复制失败 / 取消目标选择而跳过的数量 */
  skipped: number
}

export interface AppInfo {
  version: string
  electron: string
  platform: string
}

/** 主题模式：system 跟随操作系统深浅色（渲染层经 prefers-color-scheme 解析） */
export type ThemeMode = 'dark' | 'light' | 'system'

/** 手动检查更新的结果 */
export interface UpdateCheckResult {
  /** dev：开发模式无更新配置；up-to-date：已是最新；available：有新版本；error：检查失败 */
  status: 'dev' | 'up-to-date' | 'available' | 'error'
  /** 新版本号（available 时） */
  version?: string
  error?: string
}

/** 更新流程事件（下载进度等） */
export interface UpdateEvent {
  phase: 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error'
  version?: string
  /** 下载进度 0-100 */
  percent?: number
  message?: string
}

/** 更新流程状态快照（主进程持有，供设置页重开时恢复） */
export interface UpdateState {
  phase: 'idle' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error'
  version?: string
  percent?: number
  message?: string
}

/** 可撤销的元数据删除类型：资料库文件夹 / 标签 / 相册 */
export type UndoKind = 'folder' | 'tag' | 'album' | 'smart'

/** 一次可撤销的元数据删除（软删除，恢复即清除 deleted_at） */
export interface UndoEntry {
  kind: UndoKind
  id: number
  /** 删除前的显示名，用于状态栏与提示文案 */
  label: string
  /** 受影响的可见照片数 */
  photos: number
  /** 操作时间戳（毫秒），用于旧条目排序与展示 */
  at: number
}

export const UNDO_KIND_LABEL: Record<UndoKind, string> = {
  folder: '文件夹',
  tag: '标签',
  album: '相册',
  smart: '智能相册',
}

/* ---------- 设置键注册表（OPT-32 写侧 / OPT-47 读侧白名单） ---------- */

/** 渲染层可写键（settings:set 白名单）：预算/阈值等有各自专用通道与校验 */
export const SETTING_WRITE_KEYS: ReadonlySet<string> = new Set([
  'theme',
  'viewState',
  'searchHistory',
  'exportOptions',
])

/** 渲染层可读键（settings:get 白名单）：undoStack/editPresets/windowBounds 等
 *  主进程内部状态不暴露原文 */
export const SETTING_READ_KEYS: ReadonlySet<string> = new Set([
  'theme',
  'viewState',
  'searchHistory',
  'phashThreshold',
  'exportOptions',
])

/* ---------- 存储占用与预算 ---------- */

export interface StorageBucket {
  bytes: number
  files: number
}

export interface StorageLimits {
  /** RAW 预览缓存上限（MB）；0 = 不限制 */
  previewBudgetMb: number
  /** 编辑备份总上限（MB）；0 = 不限制；超限时每张照片至少保留最近一份 */
  backupBudgetMb: number
}

export interface StorageStats {
  /** 索引库主文件 + WAL/SHM */
  db: StorageBucket
  /** 512px WebP 缩略图 */
  thumbs: StorageBucket
  /** RAW 全尺寸嵌入预览缓存 */
  previews: StorageBucket
  /** 编辑备份 */
  backups: StorageBucket
  logs: StorageBucket
  /** 迁移/导入前的索引库备份 */
  dbBackups: StorageBucket
  totalBytes: number
  /** 数据目录所在卷的可用字节；无法获取时为 null */
  freeBytes: number | null
  limits: StorageLimits
}

export interface CleanupResult {
  deleted: number
  bytes: number
}

export interface StorageEnforceResult {
  previews: CleanupResult
  backups: CleanupResult
}

/* ---------- IPC 通道注册表（O8） ---------- */

/**
 * 渲染层可 invoke 的通道：preload 白名单与主进程 handler 名的唯一来源。
 * 新增通道只需在此追加——preload 直接派生白名单，ipc.ts 的 handler 名受
 * `IpcChannel` 约束（漏加或拼错即编译失败），不再有三处手工清单漂移。
 */
export const IPC_CHANNELS = [
  'app:info',
  'settings:get',
  'settings:set',
  'storage:stats',
  'storage:setLimits',
  'storage:cleanPreviews',
  'storage:enforce',
  'dialog:pickFolder',
  'dialog:pickFiles',
  'dialog:pickExportDir',
  'watermark:pickLogo',
  'watermark:clearLogo',
  'library:listFolders',
  'library:importFolder',
  'library:importFiles',
  'library:rescan',
  'library:relocateFolder',
  'library:cancelScan',
  'library:removeFolder',
  'library:stats',
  'library:distribution',
  'library:summary',
  'presets:list',
  'presets:save',
  'presets:delete',
  'library:exportBackup',
  'library:importBackup',
  'undo:peek',
  'undo:perform',
  'duplicates:selectRedundant',
  'duplicates:setThreshold',
  'duplicates:review',
  'photos:query',
  'photos:geo',
  'photos:queryIds',
  'photos:get',
  'photos:updateMeta',
  'photos:metadata',
  'photos:delete',
  'photos:restore',
  'photos:purge',
  'photos:emptyTrash',
  'photos:export',
  'photos:cancelExport',
  'photos:saveEdits',
  'photos:revert',
  'photos:listBackups',
  'photos:openInExplorer',
  'photos:openPath',
  'photos:openInMap',
  'photos:regenerateThumb',
  'photos:setTags',
  'photos:batchTags',
  'photos:batchRate',
  'photos:batchMeta',
  'photos:batchAlbum',
  'photos:batchRename',
  'photos:convert',
  'photos:removeAlbum',
  'thumbs:rebuildAll',
  'thumbs:cleanupOrphans',
  'thumbs:clearQueue',
  'tags:list',
  'tags:create',
  'tags:rename',
  'tags:setColor',
  'tags:delete',
  'albums:list',
  'albums:create',
  'albums:rename',
  'albums:setColor',
  'albums:setCover',
  'albums:delete',
  'smartAlbums:list',
  'smartAlbums:create',
  'smartAlbums:rename',
  'smartAlbums:update',
  'smartAlbums:setColor',
  'smartAlbums:delete',
  'undo:list',
  'window:setTheme',
  'window:minimize',
  'window:maximizeToggle',
  'window:isMaximized',
  'window:close',
  'window:toggleFullscreen',
  'app:openDataDir',
  'app:openThumbsDir',
  'app:clearBackups',
  'app:cleanupOrphanBackups',
  'app:openLogsDir',
  'app:dragOutPhotos',
  'update:check',
  'update:download',
  'update:cancelDownload',
  'update:install',
  'update:getState',
] as const

export type IpcChannel = (typeof IPC_CHANNELS)[number]

/** 主进程可回推的事件通道（preload `on` 白名单与渲染层订阅类型的唯一来源） */
export const EVENT_CHANNELS = [
  'evt:scan',
  'evt:thumbBatch',
  'evt:watch',
  'evt:library',
  'evt:export',
  'evt:update',
  'evt:maximize',
] as const

export type EventChannel = (typeof EVENT_CHANNELS)[number]
