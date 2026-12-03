import type { WatermarkOptions } from '@shared/types'

/**
 * 导出/转换设置的持久化形态（settings 键 exportOptions）：
 * 渲染层只保存白名单字段与 Logo 开关（图片本体由主进程保存在应用数据目录），
 * 读取时逐字段校验，损坏/旧版/越界数据回落默认值，不让设置页打不开。
 */
export type ExportFormat = 'original' | 'jpeg' | 'webp' | 'png' | 'avif'

export interface PersistedExportOptions {
  fmt: ExportFormat
  maxSide: number
  quality: number
  cropAspect: number
  nameTemplate: string
  presetId: string
  wmText: string
  wmPos: WatermarkOptions['position']
  wmSize: number
  wmOpacity: number
  /** 使用应用内保存的 Logo 图片水印 */
  wmImage: boolean
}

export const DEFAULT_EXPORT_OPTIONS: PersistedExportOptions = {
  fmt: 'jpeg',
  maxSide: 0,
  quality: 92,
  cropAspect: 0,
  nameTemplate: '{name}',
  presetId: '',
  wmText: '',
  wmPos: 'br',
  wmSize: 36,
  wmOpacity: 60,
  wmImage: false,
}

const FORMATS = new Set<string>(['original', 'jpeg', 'webp', 'png', 'avif'])
const POSITIONS = new Set<string>(['tl', 'tr', 'bl', 'br', 'center', 'tile'])
/** 尺寸档位与导出对话框一致（自定义值一律回落原始尺寸） */
const SIDES = new Set<number>([0, 4096, 2048, 1080, 800])

function intIn(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.min(hi, Math.max(lo, Math.round(v)))
    : fallback
}

function strIn(v: unknown, maxLen: number, fallback: string): string {
  return typeof v === 'string' ? v.slice(0, maxLen) : fallback
}

/** 解析持久化设置（null / 损坏 JSON / 非对象 / 非法字段均回落默认） */
export function parseExportOptions(raw: string | null): PersistedExportOptions {
  const d = DEFAULT_EXPORT_OPTIONS
  if (!raw) return d
  let src: Record<string, unknown>
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return d
    src = parsed as Record<string, unknown>
  } catch {
    return d
  }
  const cropAspect =
    typeof src.cropAspect === 'number' &&
    Number.isFinite(src.cropAspect) &&
    src.cropAspect >= 0 &&
    src.cropAspect <= 4
      ? src.cropAspect
      : d.cropAspect
  return {
    fmt: typeof src.fmt === 'string' && FORMATS.has(src.fmt) ? (src.fmt as ExportFormat) : d.fmt,
    maxSide: typeof src.maxSide === 'number' && SIDES.has(src.maxSide) ? src.maxSide : d.maxSide,
    quality: intIn(src.quality, 10, 100, d.quality),
    cropAspect,
    nameTemplate: strIn(src.nameTemplate, 100, d.nameTemplate),
    presetId: strIn(src.presetId, 100, ''),
    wmText: strIn(src.wmText, 60, ''),
    wmPos:
      typeof src.wmPos === 'string' && POSITIONS.has(src.wmPos)
        ? (src.wmPos as WatermarkOptions['position'])
        : d.wmPos,
    wmSize: intIn(src.wmSize, 12, 200, d.wmSize),
    wmOpacity: intIn(src.wmOpacity, 10, 100, d.wmOpacity),
    wmImage: src.wmImage === true,
  }
}

/** 序列化为设置值（只写白名单字段） */
export function serializeExportOptions(o: PersistedExportOptions): string {
  return JSON.stringify(o)
}
