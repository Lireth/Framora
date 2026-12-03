/**
 * F4 RAW 支持技术验证（spike）：
 * RAW 文件（CR2/NEF/ARW/DNG 均为 TIFF 系容器）的元数据读取依赖 exifr 的 TIFF IFD 解析能力。
 * 本测试在纯 JS 中构造最小合法 TIFF（IFD0 + Exif 子 IFD + 字符串标签），
 * 验证 exifr 能正确走 IFD 链、解码 ASCII 与日期标签 —— 这是 RAW 元数据管线的基础。
 *
 * 待真实 RAW 样本验证的开放项：嵌入预览像素提取（全尺寸 preview / 缩略图 JPEG 的偏移解析）。
 */
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import exifr from 'exifr'
import sharp from 'sharp'
import { extractRawPreviewPair, findLargestJpeg, readQuickExif } from '../src/main/rawPreview'

/** 构造最小合法 TIFF：II 字节序，IFD0{Make, Model, ExifIFDPointer} → ExifIFD{DateTimeOriginal} */
function buildTiff(): Uint8Array {
  const enc = new TextEncoder()
  const make = enc.encode('FramoraTest\0')
  const model = enc.encode('TestCam\0')
  const dto = enc.encode('2026:01:02 03:04:05\0')

  const ifd0Off = 8
  const exifOff = ifd0Off + 2 + 3 * 12 + 4
  const makeOff = exifOff + 2 + 1 * 12 + 4
  const modelOff = makeOff + make.length
  const dtoOff = modelOff + model.length
  const total = dtoOff + dto.length

  const buf = new ArrayBuffer(total)
  const v = new DataView(buf)
  v.setUint8(0, 0x49)
  v.setUint8(1, 0x49) // 'II' 小端
  v.setUint16(2, 42, true)
  v.setUint32(4, ifd0Off, true)

  const w = (off: number, tag: number, type: number, count: number, value: number): void => {
    v.setUint16(off, tag, true)
    v.setUint16(off + 2, type, true)
    v.setUint32(off + 4, count, true)
    v.setUint32(off + 8, value, true)
  }

  // IFD0：标签需按升序
  v.setUint16(ifd0Off, 3, true)
  w(ifd0Off + 2, 0x010f, 2, make.length, makeOff) // Make
  w(ifd0Off + 14, 0x0110, 2, model.length, modelOff) // Model
  w(ifd0Off + 26, 0x8769, 4, 1, exifOff) // ExifIFDPointer
  v.setUint32(ifd0Off + 38, 0, true)

  // Exif 子 IFD
  v.setUint16(exifOff, 1, true)
  w(exifOff + 2, 0x9003, 2, dto.length, dtoOff) // DateTimeOriginal
  v.setUint32(exifOff + 14, 0, true)

  const bytes = new Uint8Array(buf)
  bytes.set(make, makeOff)
  bytes.set(model, modelOff)
  bytes.set(dto, dtoOff)
  return bytes
}

describe('RAW spike: exifr 对 TIFF 系容器的解析能力', () => {
  it('解析 IFD0 的 Make/Model 字符串标签', async () => {
    const d = await exifr.parse(buildTiff(), { tiff: true, exif: true, reviveValues: true })
    expect(d?.Make).toBe('FramoraTest')
    expect(d?.Model).toBe('TestCam')
  })

  it('解析 Exif 子 IFD 的 DateTimeOriginal 并还原为 Date', async () => {
    const d = await exifr.parse(buildTiff(), { tiff: true, exif: true, reviveValues: true })
    expect(d?.DateTimeOriginal).toBeInstanceOf(Date)
    const dt = d?.DateTimeOriginal as Date
    expect(dt.getFullYear()).toBe(2026)
    expect(dt.getMonth()).toBe(0)
    expect(dt.getDate()).toBe(2)
    expect(dt.getHours()).toBe(3)
    expect(dt.getMinutes()).toBe(4)
    expect(dt.getSeconds()).toBe(5)
  })

  it('无嵌入缩略图时 thumbnail 优雅返回空值', async () => {
    const thumb = await exifr.thumbnail(buildTiff())
    expect(thumb == null).toBe(true)
  })

  it('readQuickExif 从缓冲解析轻量 EXIF（OPT-45：提取闸内解析后释放整块缓冲）', async () => {
    const ex = await readQuickExif(buildTiff())
    expect(ex.camera).toBe('FramoraTest TestCam')
    expect(ex.takenAt).not.toBeNull()
    const d = new Date(ex.takenAt!)
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 0, 2])
    expect(ex.lat).toBeNull()
    expect(ex.lon).toBeNull()
  })
})

/** 构造带 IFD1 缩略图与独立大预览的合成 TIFF：II 字节序 */
async function buildTiffWithPreview(): Promise<{ buf: Buffer; thumb: Buffer; preview: Buffer }> {
  const thumb = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } })
    .jpeg({ quality: 30 })
    .toBuffer()
  const preview = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#cc7733' } })
    .jpeg({ quality: 80 })
    .toBuffer()
  expect(preview.length).toBeGreaterThan(thumb.length)

  const ifd0 = 8
  const ifd1 = ifd0 + 2 + 12 + 4 // IFD0: 1 条目
  const thumbOff = ifd1 + 2 + 24 + 4 // IFD1: 2 条目
  const total = thumbOff + thumb.length + preview.length
  const buf = Buffer.alloc(total)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(ifd0, 4)

  // IFD0：1 条目（ImageWidth），next 指向 IFD1
  buf.writeUInt16LE(1, ifd0)
  buf.writeUInt16LE(0x0100, ifd0 + 2)
  buf.writeUInt16LE(3, ifd0 + 4) // SHORT
  buf.writeUInt32LE(1, ifd0 + 6)
  buf.writeUInt16LE(512, ifd0 + 10)
  buf.writeUInt32LE(ifd1, ifd0 + 14)

  // IFD1：ThumbnailOffset + ThumbnailLength，next = 0
  buf.writeUInt16LE(2, ifd1)
  buf.writeUInt16LE(0x0201, ifd1 + 2)
  buf.writeUInt16LE(4, ifd1 + 4) // LONG
  buf.writeUInt32LE(1, ifd1 + 6)
  buf.writeUInt32LE(thumbOff, ifd1 + 10)
  buf.writeUInt16LE(0x0202, ifd1 + 14)
  buf.writeUInt16LE(4, ifd1 + 16)
  buf.writeUInt32LE(1, ifd1 + 18)
  buf.writeUInt32LE(thumb.length, ifd1 + 22)
  buf.writeUInt32LE(0, ifd1 + 26)

  thumb.copy(buf, thumbOff)
  preview.copy(buf, thumbOff + thumb.length)
  return { buf, thumb, preview }
}

describe('RAW 全尺寸预览扫描（findLargestJpeg）', () => {
  it('多个嵌入 JPEG 时取最大者：全尺寸预览优先于 IFD1 缩略图', async () => {
    const { buf, thumb, preview } = await buildTiffWithPreview()
    // 旧行为对照：exifr.thumbnail 仅返回小缩略图
    const old = await exifr.thumbnail(buf)
    expect(old).toBeDefined()
    expect(old!.length).toBe(thumb.length)
    expect(old!.length).toBeLessThan(preview.length)

    // 新实现取最大嵌入段（即全尺寸预览），且段完整可被 sharp 解码
    const found = findLargestJpeg(buf)
    expect(found).not.toBeNull()
    expect(found!.length).toBe(preview.length)
    const meta = await sharp(found!).metadata()
    expect(meta.width).toBe(512)
  })

  it('跳过预览 EXIF 段内嵌缩略图，取完整外层 JPEG', async () => {
    const inner = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } })
      .jpeg()
      .toBuffer()
    // 填充使外层超过 MIN_PREVIEW_BYTES 阈值（纯色压缩率极高，需注意合成尺寸）
    const filler = Buffer.alloc(1500, 0x55)
    const pad = Buffer.alloc(200, 0x33)
    const outer = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x00, 0x00]),
      inner,
      filler,
      Buffer.from([0xff, 0xd9])
    ])
    const found = findLargestJpeg(Buffer.concat([pad, outer, pad]))
    expect(found?.length).toBe(outer.length)
    expect(found!.length).toBeGreaterThan(inner.length)
  })

  it('无 JPEG 数据或过小的伪标记段返回 null', () => {
    expect(findLargestJpeg(Buffer.alloc(4096, 0x33))).toBeNull()
    expect(findLargestJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull()
  })
})

describe('RAW 预览分档提取（extractRawPreviewPair）', () => {
  /** 构造一个字节级合法的 JPEG 段（SOI + APP0 头 + 填充 + EOI），无需真实可解码 */
  function synthSegment(fillBytes: number): Buffer {
    return Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00]), // SOI + APP0 头
      Buffer.alloc(fillBytes, 0x55),
      Buffer.from([0xff, 0xd9])
    ])
  }

  function buildRawWithSegments(...segs: Buffer[]): Buffer {
    const pad = Buffer.alloc(64, 0x33)
    const parts: Buffer[] = [pad]
    for (const s of segs) {
      parts.push(Buffer.from([0x00, 0x00, 0x00, 0x00]), s, pad)
    }
    return Buffer.concat(parts)
  }

  it('分档：最大段给查看器，首个 ≥128KB 的最小段给缩略图', async () => {
    // 需要写入真实文件走文件读取路径
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-rawpair-'))
    const tiny = synthSegment(600) // 600B < MIN_PREVIEW_BYTES，应被忽略
    const small = synthSegment(100 * 1024) // 100KB < 128KB 中档下限，跳过
    const mid = synthSegment(200 * 1024) // 200KB ≥ 128KB → 中档
    const big = synthSegment(400 * 1024) // 400KB → 最大段
    const file = path.join(dir, 'sample.raw')
    writeFileSync(file, buildRawWithSegments(tiny, small, mid, big))
    const pair = await extractRawPreviewPair(file)
    expect(pair.largest!.length).toBe(big.length)
    expect(pair.mid!.length).toBe(mid.length)
    // OPT-45：返回值携带轻量 EXIF（合成段无真实 EXIF，字段为 null 态）；不再返回
    // fileBuf——预览段为独立副本，整块 RAW 缓冲在提取闸内解析后即释放
    expect(pair.exif).toBeDefined()
    expect(pair.exif.takenAt).toBeNull()
  })

  it('仅有单一候选或候选均不达标时 mid 回退为 largest（共享视图）', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-rawpair-'))
    const only = synthSegment(300 * 1024)
    const file = path.join(dir, 'single.raw')
    writeFileSync(file, buildRawWithSegments(only))
    const pair = await extractRawPreviewPair(file)
    expect(pair.largest!.length).toBe(only.length)
    expect(pair.mid!.length).toBe(only.length)
    expect(pair.mid === pair.largest).toBe(true)
  })

  it('无嵌入 JPEG 且容器不可解析时抛错（由调用方兜底，与旧行为一致）', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-rawpair-'))
    const file = path.join(dir, 'empty.raw')
    writeFileSync(file, Buffer.alloc(4096, 0x33))
    await expect(extractRawPreviewPair(file)).rejects.toThrow()
  })
})

/** 构造 TIFF：IFD0（EXIF 指针 + SubIFD 指针数组）→ 两个 SubIFD 各登记一个 JPEG 预览 */
async function buildTiffWithTaggedPreviews(): Promise<{
  buf: Buffer
  mid: Buffer
  large: Buffer
}> {
  // 噪声图确保 JPEG 体积超过中档下限（128KB），便于验证分档选择
  const noise = (size: number): Buffer => {
    const b = Buffer.alloc(size * size * 3)
    for (let i = 0; i < b.length; i++) b[i] = (Math.imul(i, 2654435761) >>> 24) & 0xff
    return b
  }
  const encode = (size: number): Promise<Buffer> =>
    sharp(noise(size), { raw: { width: size, height: size, channels: 3 } })
      .jpeg({ quality: 90 })
      .toBuffer()
  const mid = await encode(1000)
  const large = await encode(1600)
  expect(mid.length).toBeGreaterThan(128 * 1024)
  expect(large.length).toBeGreaterThan(mid.length)

  const make = Buffer.from('FramoraTest\0', 'ascii')
  const model = Buffer.from('TestCam\0', 'ascii')
  const dto = Buffer.from('2026:01:02 03:04:05\0', 'ascii')

  const ifd = (entries: [number, number, number, number][]): Buffer => {
    const b = Buffer.alloc(2 + entries.length * 12 + 4)
    b.writeUInt16LE(entries.length, 0)
    entries.forEach(([tag, type, count, value], i) => {
      const o = 2 + i * 12
      b.writeUInt16LE(tag, o)
      b.writeUInt16LE(type, o + 2)
      b.writeUInt32LE(count, o + 4)
      b.writeUInt32LE(value, o + 8)
    })
    return b
  }
  const ifd0 = ifd([
    [0x010f, 2, make.length, 0],
    [0x0110, 2, model.length, 0],
    [0x014a, 4, 2, 0],
    [0x8769, 4, 1, 0]
  ])
  const exifIfd = ifd([[0x9003, 2, dto.length, 0]])
  const subMid = ifd([
    [0x0201, 4, 1, 0],
    [0x0202, 4, 1, 0]
  ])
  const subLarge = ifd([
    [0x0201, 4, 1, 0],
    [0x0202, 4, 1, 0]
  ])
  const subArray = Buffer.alloc(8)

  let cur = 8
  const ifd0Off = cur
  cur += ifd0.length
  const exifOff = cur
  cur += exifIfd.length
  const subMidOff = cur
  cur += subMid.length
  const subLargeOff = cur
  cur += subLarge.length
  const subArrayOff = cur
  cur += subArray.length
  const makeOff = cur
  cur += make.length
  const modelOff = cur
  cur += model.length
  const dtoOff = cur
  cur += dto.length
  const midOff = cur
  cur += mid.length
  const largeOff = cur
  cur += large.length

  // 回填各条目的值字段（第 i 条的值位于 2 + i*12 + 8）
  ifd0.writeUInt32LE(makeOff, 2 + 8)
  ifd0.writeUInt32LE(modelOff, 2 + 12 + 8)
  ifd0.writeUInt32LE(subArrayOff, 2 + 24 + 8)
  ifd0.writeUInt32LE(exifOff, 2 + 36 + 8)
  exifIfd.writeUInt32LE(dtoOff, 2 + 8)
  subMid.writeUInt32LE(midOff, 2 + 8)
  subMid.writeUInt32LE(mid.length, 2 + 12 + 8)
  subLarge.writeUInt32LE(largeOff, 2 + 8)
  subLarge.writeUInt32LE(large.length, 2 + 12 + 8)
  subArray.writeUInt32LE(subMidOff, 0)
  subArray.writeUInt32LE(subLargeOff, 4)

  const buf = Buffer.alloc(cur)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(ifd0Off, 4)
  ifd0.copy(buf, ifd0Off)
  exifIfd.copy(buf, exifOff)
  subMid.copy(buf, subMidOff)
  subLarge.copy(buf, subLargeOff)
  subArray.copy(buf, subArrayOff)
  make.copy(buf, makeOff)
  model.copy(buf, modelOff)
  dto.copy(buf, dtoOff)
  mid.copy(buf, midOff)
  large.copy(buf, largeOff)
  return { buf, mid, large }
}

describe('TIFF 定点预览提取（按 IFD 偏移只读所需区间）', () => {
  it('按标签偏移读取中档/最大预览，不再整文件读盘，EXIF 仍可用', async () => {
    const { buf, mid, large } = await buildTiffWithTaggedPreviews()
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-tiff-'))
    const file = path.join(dir, 'sample.dng')
    writeFileSync(file, buf)
    const readFileSpy = vi.spyOn(fs.promises, 'readFile')
    try {
      const pair = await extractRawPreviewPair(file)
      expect(pair.largest!.equals(large)).toBe(true)
      expect(pair.mid!.equals(mid)).toBe(true)
      expect(pair.exif.camera).toBe('FramoraTest TestCam')
      expect(new Date(pair.exif.takenAt!).getFullYear()).toBe(2026)
      // 快路径不再整文件读入（exifr 分块读取走 open/read）
      expect(readFileSpy).not.toHaveBeenCalled()
    } finally {
      readFileSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非 TIFF 容器回退整文件扫描，行为与旧实现一致', async () => {
    const jpeg = await sharp({
      create: { width: 512, height: 512, channels: 3, background: '#336699' }
    })
      .jpeg()
      .toBuffer()
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-tiff-'))
    const file = path.join(dir, 'legacy.raw')
    writeFileSync(file, Buffer.concat([Buffer.alloc(64, 0x33), jpeg, Buffer.alloc(64, 0x33)]))
    const readFileSpy = vi.spyOn(fs.promises, 'readFile')
    try {
      const pair = await extractRawPreviewPair(file)
      expect(pair.largest!.equals(jpeg)).toBe(true)
      expect(readFileSpy).toHaveBeenCalled()
    } finally {
      readFileSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** 构造带拍摄参数标签的 TIFF：IFD0 → ExifIFD{LensModel, FocalLength, FNumber, ISO} */
function buildCaptureTiff(): Uint8Array {
  const lens = Buffer.from('RF85mm F1.2 L\0', 'ascii')
  const ifd0Off = 8
  const ifd0Len = 2 + 1 * 12 + 4
  const exifOff = ifd0Off + ifd0Len
  const exifLen = 2 + 4 * 12 + 4
  const lensOff = exifOff + exifLen
  const fnumOff = lensOff + lens.length
  const focalOff = fnumOff + 8
  const buf = Buffer.alloc(focalOff + 8)

  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(ifd0Off, 4)

  // IFD0：ExifIFDPointer
  buf.writeUInt16LE(1, ifd0Off)
  buf.writeUInt16LE(0x8769, ifd0Off + 2)
  buf.writeUInt16LE(4, ifd0Off + 4)
  buf.writeUInt32LE(1, ifd0Off + 6)
  buf.writeUInt32LE(exifOff, ifd0Off + 10)
  buf.writeUInt32LE(0, ifd0Off + 14)

  const entry = (off: number, tag: number, type: number, count: number, value: number): void => {
    buf.writeUInt16LE(tag, off)
    buf.writeUInt16LE(type, off + 2)
    buf.writeUInt32LE(count, off + 4)
    buf.writeUInt32LE(value, off + 8)
  }
  // ExifIFD：按标签升序 FNumber / ISO / FocalLength / LensModel
  buf.writeUInt16LE(4, exifOff)
  entry(exifOff + 2, 0x829d, 5, 1, fnumOff) // FNumber RATIONAL
  entry(exifOff + 14, 0x8827, 3, 1, 800) // ISO SHORT（内联值）
  entry(exifOff + 26, 0x920a, 5, 1, focalOff) // FocalLength RATIONAL
  entry(exifOff + 38, 0xa434, 2, lens.length, lensOff) // LensModel ASCII
  buf.writeUInt32LE(0, exifOff + 50)

  lens.copy(buf, lensOff)
  buf.writeUInt32LE(18, fnumOff) // f/1.8
  buf.writeUInt32LE(10, fnumOff + 4)
  buf.writeUInt32LE(85, focalOff) // 85mm
  buf.writeUInt32LE(1, focalOff + 4)
  return new Uint8Array(buf)
}

describe('轻量 EXIF 拍摄参数（v20）', () => {
  it('readQuickExif 提取镜头 / 焦距 / 光圈 / ISO', async () => {
    const ex = await readQuickExif(buildCaptureTiff())
    expect(ex.lens).toBe('RF85mm F1.2 L')
    expect(ex.focal).toBe(85)
    expect(ex.aperture).toBeCloseTo(1.8, 6)
    expect(ex.iso).toBe(800)
  })
})
