/**
 * RAW 全尺寸嵌入预览提取：
 * - 快路径（TIFF 系容器：CR2/NEF/ARW/DNG/PEF 等）：解析 IFD 链中登记的预览段偏移/长度，
 *   用文件句柄只读取所需区间——读盘量从「整文件」降到「头部 + IFD 块 + 1–2 个预览段」
 * - 回退路径（CR3/RAF 等非常规容器或标签缺失）：扫描文件内完整的 JPEG 嵌入段
 *   （CR2/NEF 的 JpgFromRaw、ARW/DNG 的 PreviewImage 等格式各异且 exifr 未提供统一提取 API）
 * - 相比仅取 IFD1 缩略图（exifr.thumbnail，部分机型仅 160px 级），查看器画质跨档提升
 * - 预览分档（P1/OPT-12）：最大段用于查看器/导出，≥128KB 的最小段用于缩略图——
 *   512px 缩略图无需解码 8000×5000 级全尺寸预览，解码像素量差 4–100 倍
 * - 扫描不到有效大图时回退 exifr 嵌入缩略图（与旧行为一致）
 * - 大文件读取以 2 路受限并发执行：快路径峰值内存仅为预览段大小；回退路径为临时行为，
 *   峰值受 2 路并发约束（相比旧版全局串行链不再使 thumbs 的 6 并发队列退化为 1）
 *
 * JPEG 结构事实：熵编码段内 FF 会被 0x00 填充转义，真实标记不会出现在数据段中，
 * 故 SOI(FFD8FF)/EOI(FFD9) 字节匹配可靠；预览 EXIF 段内嵌的缩略图 JPEG 通过嵌套跳过处理。
 */
import fs from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import exifr from 'exifr'

const SOI = Buffer.from([0xff, 0xd8, 0xff])
const EOI = Buffer.from([0xff, 0xd9])
/** 有效预览的最小字节数：过滤填充数据中的伪 SOI/EOI 噪声 */
const MIN_PREVIEW_BYTES = 1024

/** 中档预览的最小字节数：≥ 此值的候选视为可产出清晰 512px 缩略图的预览；
 *  排除 IFD1 级 160px 缩略图（通常 10–30KB），偏小候选回退用最大段兜底 */
const MID_PREVIEW_MIN_BYTES = 128 * 1024

/** FFD8 后应紧跟 FF + 段标记（APPn/DQT/DHT/SOF/SOS/COM 等），用于过滤伪标记 */
function plausibleJpegStart(buf: Buffer, start: number): boolean {
  const m = buf[start + 3]
  if (m === undefined) return false
  return (
    (m >= 0xc0 && m <= 0xcf) ||
    (m >= 0xe0 && m <= 0xef) ||
    m === 0xdb ||
    m === 0xdd ||
    m === 0xda ||
    m === 0xd9 ||
    m === 0xfe
  )
}

/** 从 SOI 起定位匹配的 EOI 位置（跳过嵌套 JPEG）；未找到返回 -1 */
function findJpegEnd(buf: Buffer, start: number): number {
  let i = start + 3
  for (;;) {
    const eoi = buf.indexOf(EOI, i)
    if (eoi < 0) return -1
    const soi = buf.indexOf(SOI, i)
    if (soi >= 0 && soi < eoi) {
      const nestedEnd = findJpegEnd(buf, soi)
      if (nestedEnd < 0) return -1
      i = nestedEnd + 2
      continue
    }
    return eoi
  }
}

/** 在缓冲中收集全部完整 JPEG 嵌入段，按字节数升序返回（无有效段时返回空数组） */
function collectJpegSegments(buf: Buffer): Buffer[] {
  const out: Buffer[] = []
  let p = buf.indexOf(SOI)
  while (p >= 0) {
    if (plausibleJpegStart(buf, p)) {
      const e = findJpegEnd(buf, p)
      if (e < 0) break
      if (e + 2 - p >= MIN_PREVIEW_BYTES) out.push(buf.subarray(p, e + 2))
      p = buf.indexOf(SOI, e + 2)
    } else {
      p = buf.indexOf(SOI, p + 1)
    }
  }
  out.sort((a, b) => a.length - b.length)
  return out
}

/** 在缓冲中找出最大的完整 JPEG 嵌入段（无有效段时返回 null；返回视图共享原缓冲） */
export function findLargestJpeg(buf: Buffer): Buffer | null {
  const segs = collectJpegSegments(buf)
  return segs.length ? segs[segs.length - 1] : null
}

/* ---------- TIFF 系容器的定点读取（快路径） ---------- */

/** TIFF 标签：预览段偏移/长度、单 strip JPEG 与 SubIFD 指针（TIFF 系 RAW 通用） */
const TAG_STRIP_OFFSETS = 0x0111
const TAG_STRIP_BYTE_COUNTS = 0x0117
const TAG_COMPRESSION = 0x0103
const TAG_SUB_IFDS = 0x014a
const TAG_JPEG_OFFSET = 0x0201
const TAG_JPEG_LENGTH = 0x0202
/** TIFF 压缩方式 6 = 旧式 JPEG：CR2/NEF/ARW 以单 strip JPEG 存放预览图 */
const COMPRESSION_OLD_JPEG = 6
/** IFD 遍历上限：防御环形指针与异常容器 */
const MAX_IFDS = 16
const MAX_IFD_ENTRIES = 512
/** 单个预览段的读取上限：异常标签（指向整块 RAW 数据）时放弃快路径，回退整文件扫描 */
const MAX_SPAN_BYTES = 64 * 1024 * 1024

interface PreviewSpan {
  offset: number
  length: number
}

interface IfdEntry {
  type: number
  count: number
  /** 4 字节值字段按 SHORT 解释（Compression 等） */
  u16: number
  /** 4 字节值字段按 LONG 解释；count > 1 时为数组偏移 */
  u32: number
}

async function readRange(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  const { bytesRead } = await fh.read(buf, 0, length, offset)
  return bytesRead === length ? buf : buf.subarray(0, bytesRead)
}

/**
 * 收集 TIFF IFD 链（IFD0/IFD1/SubIFD）中登记的 JPEG 预览段：
 * 只读头部与 IFD 区块（每块数 KB 级），不读取预览像素本身。
 * 非 TIFF（自定义 magic / CR3/RAF）或标签缺失、异常时返回空数组，由调用方回退整文件扫描。
 */
async function tiffPreviewSpans(fh: FileHandle, fileSize: number): Promise<PreviewSpan[]> {
  const header = await readRange(fh, 0, 8)
  if (header.length < 8) return []
  const littleEndian =
    header[0] === 0x49 && header[1] === 0x49
      ? true
      : header[0] === 0x4d && header[1] === 0x4d
        ? false
        : null
  if (littleEndian === null) return []
  const u16 = (b: Buffer, o: number): number =>
    littleEndian ? b.readUInt16LE(o) : b.readUInt16BE(o)
  const u32 = (b: Buffer, o: number): number =>
    littleEndian ? b.readUInt32LE(o) : b.readUInt32BE(o)
  // 仅标准 TIFF（magic 42）；ORF/RW2 的自定义 magic 与 CR3/RAF 交由整文件扫描回退
  if (u16(header, 2) !== 42) return []

  const queue: number[] = [u32(header, 4)]
  const visited = new Set<number>()
  const spans: PreviewSpan[] = []
  const pushSpan = (offset: number, length: number): void => {
    if (!Number.isInteger(offset) || !Number.isInteger(length)) return
    if (offset < 8 || length < MIN_PREVIEW_BYTES || length > MAX_SPAN_BYTES) return
    if (offset + length > fileSize) return
    spans.push({ offset, length })
  }

  while (queue.length && visited.size < MAX_IFDS) {
    const ifdOffset = queue.shift() as number
    if (!Number.isInteger(ifdOffset) || ifdOffset < 8 || ifdOffset + 2 > fileSize) continue
    if (visited.has(ifdOffset)) continue
    visited.add(ifdOffset)

    const countBuf = await readRange(fh, ifdOffset, 2)
    if (countBuf.length < 2) continue
    const count = u16(countBuf, 0)
    if (count <= 0 || count > MAX_IFD_ENTRIES) continue
    const blockLen = count * 12 + 4
    if (ifdOffset + 2 + blockLen > fileSize) continue
    const block = await readRange(fh, ifdOffset + 2, blockLen)
    if (block.length < blockLen) continue

    const entries = new Map<number, IfdEntry>()
    for (let i = 0; i < count; i++) {
      const o = i * 12
      entries.set(u16(block, o), {
        type: u16(block, o + 2),
        count: u32(block, o + 4),
        u16: u16(block, o + 8),
        u32: u32(block, o + 8),
      })
    }
    // IFD 链下一项
    const next = u32(block, count * 12)
    if (next) queue.push(next)
    // SubIFD 指针：单条（type IFD 或 count=1）内联，多条为偏移数组（通常 ≤8 条）
    const sub = entries.get(TAG_SUB_IFDS)
    if (sub && sub.count > 0) {
      if (sub.count === 1 || sub.type === 13) queue.push(sub.u32)
      else if (sub.count <= 8) {
        const arr = await readRange(fh, sub.u32, sub.count * 4)
        for (let i = 0; i + 4 <= arr.length; i += 4) queue.push(u32(arr, i))
      }
    }
    // 预览候选 ①：JPEGInterchangeFormat(Offset) + Length
    const jpegOffset = entries.get(TAG_JPEG_OFFSET)
    const jpegLength = entries.get(TAG_JPEG_LENGTH)
    if (jpegOffset && jpegLength) pushSpan(jpegOffset.u32, jpegLength.u32)
    // 预览候选 ②：单 strip 旧式 JPEG（CR2/NEF/ARW 的预览图）；多 strip 不在此处理
    const compression = entries.get(TAG_COMPRESSION)
    const stripOffsets = entries.get(TAG_STRIP_OFFSETS)
    const stripLengths = entries.get(TAG_STRIP_BYTE_COUNTS)
    if (
      compression?.u16 === COMPRESSION_OLD_JPEG &&
      stripOffsets &&
      stripLengths &&
      stripOffsets.count === 1 &&
      stripLengths.count === 1
    ) {
      pushSpan(
        stripOffsets.type === 3 ? stripOffsets.u16 : stripOffsets.u32,
        stripLengths.type === 3 ? stripLengths.u16 : stripLengths.u32,
      )
    }
  }
  return spans
}

/** 读取并校验单个预览段：必须为完整 JPEG（SOI 可信 + 找到匹配 EOI），返回裁到 EOI 的副本 */
async function readJpegSpan(fh: FileHandle, span: PreviewSpan): Promise<Buffer | null> {
  const raw = await readRange(fh, span.offset, span.length)
  if (raw.length < MIN_PREVIEW_BYTES || !plausibleJpegStart(raw, 0)) return null
  const end = findJpegEnd(raw, 0)
  if (end < 0) return null
  // 与父缓冲（仅本段区间）共享视图即可：段外数据本就不在本缓冲内
  return raw.subarray(0, end + 2)
}

/**
 * 快路径：按 TIFF 登记的偏移只读取「最大段 + 中档段」两个区间。
 * 标签只给出缩略图级小块（< 中档下限）时返回 null，交由整文件扫描确认是否存在更大的
 * 未登记预览——保证与旧实现相比不会把查看器画质降到 160px 缩略图。
 */
async function extractTaggedPair(
  filePath: string,
  fileSize: number,
  needMid: boolean,
): Promise<{ largest: Buffer; mid: Buffer } | null> {
  let fh: FileHandle
  try {
    fh = await fs.promises.open(filePath, 'r')
  } catch {
    return null
  }
  try {
    const spans = await tiffPreviewSpans(fh, fileSize)
    if (!spans.length) return null
    // 多个标签可能登记同一段（如 IFD0 与 SubIFD 重复），按偏移+长度去重后只读一次
    const unique = new Map<string, PreviewSpan>()
    for (const s of spans) unique.set(`${s.offset}:${s.length}`, s)
    const ascending = [...unique.values()].sort((a, b) => a.length - b.length)
    let largestSpan: PreviewSpan | null = null
    let largest: Buffer | null = null
    for (let i = ascending.length - 1; i >= 0; i--) {
      const seg = await readJpegSpan(fh, ascending[i])
      if (seg) {
        largestSpan = ascending[i]
        largest = seg
        break
      }
    }
    if (!largest || largest.length < MID_PREVIEW_MIN_BYTES) return null
    // 查看器预览重建只需要最大段：不再额外读取中档段
    if (!needMid) return { largest, mid: largest }
    // 中档 = 升序候选中首个 ≥128KB 的段；即最大段时共享同一副本（与扫描路径语义一致）
    let mid: Buffer = largest
    for (const span of ascending) {
      if (span.length < MID_PREVIEW_MIN_BYTES) continue
      if (span === largestSpan) break
      const seg = await readJpegSpan(fh, span)
      if (seg) {
        mid = seg
        break
      }
    }
    return { largest, mid }
  } finally {
    await fh.close()
  }
}

/* ---------- 轻量 EXIF 提取（原 thumbs.readExifQuick，OPT-45 迁入） ---------- */

/** 缩略图管线的轻量 EXIF：拍摄时间 + GPS + 相机 + 拍摄参数（同一解析趟，避免重复读盘） */
export interface ExifQuick {
  takenAt: number | null
  lat: number | null
  lon: number | null
  camera: string | null
  /** 镜头型号（LensModel / LensMake） */
  lens: string | null
  /** 焦距（mm） */
  focal: number | null
  /** 光圈 f 值（数字越小光圈越大） */
  aperture: number | null
  /** ISO 感光度 */
  iso: number | null
}

/** 接受路径或缓冲：路径输入走 exifr 分块读取（默认仅数百 KB），缓冲输入沿用整块解析 */
export interface QuickExifOptions {
  /** 放大 exifr 分块读取范围：RAW 的 IFD/GPS 段落可能位于文件前段较深处，
   *  默认 ~200KB 上限可能漏标签；放大后仍远小于整文件（2MB 首块 + 4×1MB 追加） */
  deepChunks?: boolean
}

export async function readQuickExif(
  src: string | Uint8Array,
  opts: QuickExifOptions = {},
): Promise<ExifQuick> {
  const out: ExifQuick = {
    takenAt: null,
    lat: null,
    lon: null,
    camera: null,
    lens: null,
    focal: null,
    aperture: null,
    iso: null
  }
  const deep = opts.deepChunks === true && typeof src === 'string'
  try {
    const d = await exifr.parse(src, {
      tiff: true,
      exif: true,
      gps: true,
      xmp: false,
      icc: false,
      iptc: false,
      ...(deep ? { firstChunkSize: 2 * 1024 * 1024, chunkSize: 1024 * 1024, chunkLimit: 4 } : {})
    })
    const raw = d?.DateTimeOriginal ?? d?.CreateDate ?? d?.ModifyDate
    if (raw instanceof Date && !isNaN(raw.getTime())) out.takenAt = raw.getTime()
    else if (typeof raw === 'string') {
      const t = Date.parse(raw)
      if (!isNaN(t)) out.takenAt = t
    }
    if (
      typeof d?.latitude === 'number' &&
      typeof d?.longitude === 'number' &&
      Number.isFinite(d.latitude) &&
      Number.isFinite(d.longitude) &&
      Math.abs(d.latitude) <= 90 &&
      Math.abs(d.longitude) <= 180
    ) {
      out.lat = d.latitude
      out.lon = d.longitude
    }
    const camera = [d?.Make, d?.Model]
      .filter((x): x is string => typeof x === 'string')
      .join(' ')
      .trim()
    if (camera) out.camera = camera
    // 拍摄参数（v20）：镜头 / 焦距 / 光圈 / ISO，逐项做范围校验后入库
    const lens = [d?.LensModel, d?.LensMake].find(
      (x): x is string => typeof x === 'string' && x.trim().length > 0
    )
    if (lens) out.lens = lens.trim()
    const focal = d?.FocalLength
    if (typeof focal === 'number' && Number.isFinite(focal) && focal > 0 && focal <= 5000) {
      out.focal = focal
    }
    const aperture = d?.FNumber
    if (
      typeof aperture === 'number' &&
      Number.isFinite(aperture) &&
      aperture >= 0.5 &&
      aperture <= 128
    ) {
      out.aperture = aperture
    }
    const iso = d?.ISO
    if (typeof iso === 'number' && Number.isFinite(iso) && iso > 0 && iso <= 10_000_000) {
      out.iso = Math.round(iso)
    }
  } catch {
    /* no exif */
  }
  return out
}

/* ---------- 提取并发闸（2 路受限并发，槽位直接接力避免计数竞态） ---------- */

const RAW_EXTRACT_CONCURRENCY = 2
let activeExtracts = 0
const extractWaiters: (() => void)[] = []

async function acquireExtractSlot(): Promise<void> {
  if (activeExtracts < RAW_EXTRACT_CONCURRENCY) {
    activeExtracts++
    return
  }
  // 由 release 直接把槽位交接给等待者（不经过计数递减），计数保持守恒
  await new Promise<void>((resolve) => extractWaiters.push(resolve))
}

function releaseExtractSlot(): void {
  const next = extractWaiters.shift()
  if (next) next()
  else activeExtracts--
}

/** RAW 预览分档提取结果 */
export interface RawPreviewPair {
  /** 最大嵌入预览：查看器显示源 / 导出转码源，落盘为 .preview.jpg */
  largest: Buffer | null
  /** 中档预览：缩略图解码源；无更小候选时与 largest 共享同一副本 */
  mid: Buffer | null
  /** 轻量 EXIF（拍摄时间/GPS/相机）：快路径走 exifr 分块读取，
   *  回退路径从整块 RAW 缓冲解析——嵌入预览段未必内嵌 EXIF 块 */
  exif: ExifQuick
}

/**
 * 提取策略：TIFF 系容器走定点读取（头部 + IFD + 1–2 个预览段）；
 * 其余容器（CR3/RAF/自定义 magic）或标签异常时回退整文件扫描，行为与旧实现一致。
 */
async function extractPair(filePath: string, needMid: boolean): Promise<RawPreviewPair> {
  const stat = await fs.promises.stat(filePath)
  const tagged = await extractTaggedPair(filePath, stat.size, needMid)
  if (tagged) {
    const exif = await readQuickExif(filePath, { deepChunks: true })
    return { largest: tagged.largest, mid: tagged.mid, exif }
  }
  // 回退路径：整文件读入后扫描（缓冲在返回前释放，预览段为独立副本，OPT-45）
  const buf = await fs.promises.readFile(filePath)
  const exif = await readQuickExif(buf)
  const segs = collectJpegSegments(buf)
  if (!segs.length) {
    // 从已读入的缓冲提取 IFD1 缩略图，免去对同一文件的二次读盘；解析失败向上抛
    // （容器完全不可解析时由调用方兜底，与旧行为一致）
    const small = await exifr.thumbnail(buf)
    const smallBuf = small && small.length ? Buffer.from(small) : null
    return { largest: smallBuf, mid: smallBuf, exif }
  }
  const largestSrc = segs[segs.length - 1]
  // 中档 = 升序候选中首个达到中档下限的段；无达标候选（或仅有最大段）时与最大段共享副本
  const midSrc = segs.find((s) => s.length >= MID_PREVIEW_MIN_BYTES) ?? largestSrc
  const largest = Buffer.from(largestSrc)
  const mid = midSrc === largestSrc ? largest : Buffer.from(midSrc)
  return { largest, mid, exif }
}

/** RAW 预览分档提取：最大段 + 中档段 + 轻量 EXIF（快路径只读所需区间） */
export async function extractRawPreviewPair(filePath: string): Promise<RawPreviewPair> {
  await acquireExtractSlot()
  try {
    return await extractPair(filePath, true)
  } finally {
    releaseExtractSlot()
  }
}

/** RAW 预览提取（最大段）：查看器/导出路径用；两者皆无返回 null */
export async function extractRawPreview(filePath: string): Promise<Buffer | null> {
  await acquireExtractSlot()
  try {
    // 只需要最大段：快路径跳过中档段的额外读取
    return (await extractPair(filePath, false)).largest
  } finally {
    releaseExtractSlot()
  }
}
