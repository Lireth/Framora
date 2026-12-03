import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

const rows = new Map<number, Record<string, unknown>>()
const broadcasts: { done: number; total: number }[] = []

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('../src/main/db', () => ({
  getPhotoRow: (id: number) => rows.get(id),
  // OPT-43：migrateLegacyEditBackups 改经批量取行判定行存在性，与 getPhotoRow 同源
  listPhotoRowsByIds: (ids: number[]) =>
    ids.map((id) => rows.get(id)).filter((r) => r !== undefined),
  setThumbStatus: vi.fn(),
  setPhotoContentHash: vi.fn(),
  updatePhotoFileFields: vi.fn(),
  updatePhotoMeta: vi.fn()
}))
vi.mock('../src/main/thumbs', () => ({
  backupsDir: () => tmpdir(),
  enqueueThumb: vi.fn(),
  previewPath: (id: number) => path.join(previewDir, `${id}.preview.jpg`)
}))
vi.mock('../src/main/scanner', () => ({
  broadcastExport: (e: { done: number; total: number }) => broadcasts.push(e)
}))

import {
  exportPhotos,
  pickName,
  resolveRenameTarget,
  saveEdits,
  cancelExport,
  revertEdits,
  listBackups,
  rekeyEditBackups,
  migrateLegacyEditBackups
} from '../src/main/imageops'
import { previewPath } from '../src/main/thumbs'
import { setThumbStatus } from '../src/main/db'
import exifr from 'exifr'
import type { ExportOptions } from '@shared/types'

let srcDir: string
let destDir: string
/** RAW 嵌入预览缓存目录（mock 的 previewPath 落点，随测试运行重建） */
let previewDir: string

interface RowInit {
  id: number
  file?: string
  ext?: string
  orientation?: number
  flipH?: boolean
  flipV?: boolean
}

function addRow(r: RowInit): void {
  rows.set(r.id, {
    id: r.id,
    path: r.file ? path.join(srcDir, r.file) : path.join(srcDir, `ghost-${r.id}.jpg`),
    name: r.file ?? `ghost-${r.id}.jpg`,
    ext: r.ext ?? 'jpg',
    missing: 0,
    orientation: r.orientation ?? 0,
    flip_h: r.flipH ? 1 : 0,
    flip_v: r.flipV ? 1 : 0,
    taken_at: null,
    imported_at: Date.parse('2026-01-01T00:00:00Z')
  })
}

async function makeJpeg(name: string, w = 40, h = 20): Promise<string> {
  const p = path.join(srcDir, name)
  await sharp({ create: { width: w, height: h, channels: 3, background: '#7fb3d5' } })
    .jpeg()
    .toFile(p)
  return p
}

/** 带测试 EXIF 与 Orientation=6 的源图（竖存横显：像素 20×40，自动转正后 40×20） */
async function makeExifJpeg(name: string): Promise<void> {
  await sharp({ create: { width: 40, height: 20, channels: 3, background: '#7fb3d5' } })
    .rotate(90)
    .withMetadata({ exif: { IFD0: { Make: 'framora-test' } }, orientation: 6 })
    .jpeg()
    .toFile(path.join(srcDir, name))
}

/**
 * 仿真 RAW 源：真实 CR2/NEF 为 TIFF 容器（libvips 无 libraw 时解码失败），内嵌全尺寸 JPEG 预览。
 * 用 TIFF 魔数 + 填充字节 + 嵌入 JPEG 与之同构：sharp 直接解码必然失败，
 * rawPreview 的字节级扫描可提取到嵌入段。嵌入图使用高斯噪声保证压缩后体积
 * 超过 rawPreview 的 MIN_PREVIEW_BYTES（1024）有效段门槛（纯色图会被判定为伪标记丢弃）。
 */
async function makeFakeRaw(name: string, w = 600, h = 400): Promise<string> {
  const jpeg = await sharp({
    create: {
      width: w,
      height: h,
      channels: 3,
      background: '#000000',
      noise: { type: 'gaussian', mean: 128, sigma: 30 }
    }
  })
    .jpeg()
    .toBuffer()
  const p = path.join(srcDir, name)
  // 填充字节 0x41/0x42 不构成 JPEG 标记（FFD8/FFD9），不会干扰嵌入段扫描
  writeFileSync(p, Buffer.concat([Buffer.alloc(2048, 0x41), jpeg, Buffer.alloc(1024, 0x42)]))
  return p
}

beforeAll(async () => {
  srcDir = mkdtempSync(path.join(tmpdir(), 'framora-exp-src-'))
  destDir = mkdtempSync(path.join(tmpdir(), 'framora-exp-dest-'))
  previewDir = mkdtempSync(path.join(tmpdir(), 'framora-preview-'))
  await makeJpeg('a.jpg')
})

describe('pickName 导出命名防覆盖', () => {
  it('目标目录无同名文件时使用原始名称', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-export-'))
    const r = pickName(dir, 'IMG_1001', 'jpg', new Set())
    expect(r.outName).toBe('IMG_1001.jpg')
  })

  it('磁盘已有同名文件时追加序号', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-export-'))
    writeFileSync(path.join(dir, 'IMG_1001.jpg'), 'x')
    const r = pickName(dir, 'IMG_1001', 'jpg', new Set())
    expect(r.outName).toBe('IMG_1001(1).jpg')
  })

  it('本次导出会话内已使用的名称不重复分配', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-export-'))
    const used = new Set<string>()
    const first = pickName(dir, 'a', 'png', used)
    used.add(first.outPath.toLowerCase())
    const second = pickName(dir, 'a', 'png', used)
    expect(second.outName).toBe('a(1).png')
  })

  it('序号超限后改用时间戳后缀，绝不返回已存在的路径（防覆盖）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'framora-export-'))
    // 预占 (1)-(999) 全部序号，模拟编号耗尽
    for (let i = 1; i <= 999; i++) writeFileSync(path.join(dir, `IMG_1001(${i}).jpg`), 'x')
    writeFileSync(path.join(dir, 'IMG_1001.jpg'), 'x')
    const r = pickName(dir, 'IMG_1001', 'jpg', new Set())
    expect(r.outName).toMatch(/^IMG_1001-\d+-\d+\.jpg$/)
    expect(existsSync(r.outPath)).toBe(false)
    // 分配出的新路径再次调用不重复
    const used = new Set([r.outPath.toLowerCase()])
    const again = pickName(dir, 'IMG_1001', 'jpg', used)
    expect(again.outPath.toLowerCase()).not.toBe(r.outPath.toLowerCase())
    expect(existsSync(again.outPath)).toBe(false)
  })
})

describe('批量改名目标解析（O6 抽取）', () => {
  const dir = path.join('C:', 'pics')
  const row = {
    path: path.join(dir, 'a.jpg'),
    name: 'a.jpg',
    taken_at: Date.parse('2026-01-02T03:04:05Z'),
    imported_at: Date.parse('2026-02-03T00:00:00Z'),
  }

  it('应用模板并保留原扩展名', () => {
    expect(resolveRenameTarget(row, 'photo-{index}', 4, new Set(), () => false)).toEqual({
      kind: 'rename',
      newPath: path.join(dir, 'photo-005.jpg'),
      newName: 'photo-005.jpg',
    })
  })

  it('模板产生同名（含大小写变体）时判 unchanged，不做无意义 rename', () => {
    expect(resolveRenameTarget(row, '{name}', 0, new Set(), () => false)).toEqual({
      kind: 'skip',
      reason: 'unchanged',
    })
    const upper = { ...row, path: path.join(dir, 'A.JPG'), name: 'A.JPG' }
    expect(resolveRenameTarget(upper, '{name}', 0, new Set(), () => false).kind).toBe('skip')
  })

  it('本批已占用或磁盘已存在时判 conflict，绝不覆盖', () => {
    const target = path.join(dir, 'photo-001.jpg')
    expect(
      resolveRenameTarget(row, 'photo-{index}', 0, new Set([target.toLowerCase()]), () => false)
    ).toEqual({ kind: 'skip', reason: 'conflict' })
    expect(resolveRenameTarget(row, 'photo-{index}', 0, new Set(), (p) => p === target)).toEqual({
      kind: 'skip',
      reason: 'conflict',
    })
  })

  it('Windows 非法字符被替换为下划线', () => {
    const d = resolveRenameTarget(row, 'a/b:c*?', 0, new Set(), () => false)
    expect(d.kind).toBe('rename')
    if (d.kind === 'rename') expect(d.newName).toBe('a_b_c__.jpg')
  })
})

describe('exportPhotos（两阶段并行导出回归）', () => {
  const out = (name: string): string => path.join(destDir, name)

  it('原格式无变换 = 逐字节复制', async () => {
    rows.clear()
    broadcasts.length = 0
    addRow({ id: 1, file: 'a.jpg' })
    const r = await exportPhotos([1], destDir, { format: 'original' } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    const src = readFileSync(path.join(srcDir, 'a.jpg'))
    expect(readFileSync(out('a.jpg'))).toEqual(src)
  })

  it('重编码 + 长边限制生效', async () => {
    rows.clear()
    addRow({ id: 2, file: 'a.jpg' })
    const dest2 = mkdtempSync(path.join(tmpdir(), 'framora-exp-2-'))
    const r = await exportPhotos([2], dest2, { format: 'jpeg', maxSide: 10, quality: 80 } as ExportOptions)
    expect(r.exported).toBe(1)
    const meta = await sharp(path.join(dest2, 'a.jpg')).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(10)
  })

  it('同会话重名自动追加序号，不覆盖首个输出', async () => {
    rows.clear()
    addRow({ id: 3, file: 'a.jpg' })
    const dest3 = mkdtempSync(path.join(tmpdir(), 'framora-exp-3-'))
    await exportPhotos([3, 3], dest3, { format: 'jpeg' } as ExportOptions)
    const first = readFileSync(path.join(dest3, 'a.jpg'))
    expect(first.length).toBeGreaterThan(0)
    expect(readFileSync(path.join(dest3, 'a(1).jpg')).length).toBeGreaterThan(0)
  })

  it('多任务并行：全部产出、名称唯一、进度单调', async () => {
    rows.clear()
    broadcasts.length = 0
    const ids: number[] = []
    for (let i = 0; i < 6; i++) {
      const fname = `bulk-${i}.jpg`
      await makeJpeg(fname, 30 + i, 20)
      addRow({ id: 100 + i, file: fname })
      ids.push(100 + i)
    }
    const dest4 = mkdtempSync(path.join(tmpdir(), 'framora-exp-4-'))
    const r = await exportPhotos(ids, dest4, {
      format: 'webp',
      nameTemplate: '{index}'
    } as ExportOptions)
    expect(r).toEqual({ exported: 6, failed: 0 })
    const names = ['001', '002', '003', '004', '005', '006'].map((n) => `${n}.webp`)
    for (const n of names) expect(readFileSync(path.join(dest4, n)).length).toBeGreaterThan(0)
    // 进度节流（OPT-19）：每 25 张或末张推送——6 张导出只产生末张事件
    expect(broadcasts).toEqual([{ done: 6, total: 6 }])
  })

  it('源文件缺失计入 failed 且仍广播进度', async () => {
    rows.clear()
    broadcasts.length = 0
    addRow({ id: 9, file: undefined })
    const r = await exportPhotos([9], destDir, { format: 'jpeg' } as ExportOptions)
    expect(r).toEqual({ exported: 0, failed: 1 })
    // 单张导出：末张即首次推送
    expect(broadcasts).toEqual([{ done: 1, total: 1 }])
  })

  it('取消导出：不产生输出，结果标记 cancelled', async () => {
    rows.clear()
    broadcasts.length = 0
    for (let i = 0; i < 20; i++) {
      addRow({ id: 200 + i, file: 'a.jpg' })
    }
    const dest6 = mkdtempSync(path.join(tmpdir(), 'framora-exp-cancel-'))
    // exportPhotos 在首个 await 前同步登记取消令牌，随后取消即可确定性命中
    const pending = exportPhotos([200], dest6, { format: 'jpeg' } as ExportOptions)
    cancelExport()
    const r = await pending
    expect(r).toEqual({ exported: 0, failed: 0, cancelled: true })
  })
})

describe('RAW 导出（嵌入预览转码）', () => {
  /** 前置校验：仿真 RAW 与真实 CR2/NEF 同构 —— sharp 直接解码必然失败（libvips 无 libraw） */
  it('仿真 RAW 无法被 sharp 直接解码（模拟保真）', async () => {
    await makeFakeRaw('raw-check.cr2')
    await expect(sharp(path.join(srcDir, 'raw-check.cr2')).metadata()).rejects.toThrow()
  })

  it('RAW 导出 JPEG：经嵌入预览转码成功并回填预览缓存', async () => {
    rows.clear()
    broadcasts.length = 0
    await makeFakeRaw('r1.cr2')
    addRow({ id: 600, file: 'r1.cr2', ext: 'cr2' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-raw1-'))
    const r = await exportPhotos([600], dest, { format: 'jpeg' } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    const meta = await sharp(path.join(dest, 'r1.jpg')).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBe(600)
    // 按需提取的预览同步回填缓存，后续查看器/再导出可直接命中
    expect((await sharp(previewPath(600)).metadata()).format).toBe('jpeg')
  })

  it('RAW 原格式无变换 = 逐字节复制 RAW 本体', async () => {
    rows.clear()
    const rawPath = await makeFakeRaw('r2.nef')
    addRow({ id: 601, file: 'r2.nef', ext: 'nef' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-raw2-'))
    const r = await exportPhotos([601], dest, { format: 'original' } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    expect(readFileSync(path.join(dest, 'r2.nef'))).toEqual(readFileSync(rawPath))
  })

  it('RAW 原格式 + 尺寸限制：走预览转码且输出 jpg 扩展名（非 RAW 扩展名）', async () => {
    rows.clear()
    await makeFakeRaw('r3.arw')
    addRow({ id: 602, file: 'r3.arw', ext: 'arw' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-raw3-'))
    const r = await exportPhotos([602], dest, {
      format: 'original',
      maxSide: 100
    } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    const meta = await sharp(path.join(dest, 'r3.jpg')).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(100)
  })

  it('RAW 预览缓存命中：优先使用已缓存预览而非重新提取', async () => {
    rows.clear()
    await makeFakeRaw('r4.cr2') // 嵌入 600×400
    // 缓存预置 80×60：导出尺寸以此为准即可证明命中缓存
    await sharp({ create: { width: 80, height: 60, channels: 3, background: '#e74c3c' } })
      .jpeg()
      .toFile(previewPath(603))
    addRow({ id: 603, file: 'r4.cr2', ext: 'cr2' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-raw4-'))
    const r = await exportPhotos([603], dest, { format: 'jpeg' } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    const meta = await sharp(path.join(dest, 'r4.jpg')).metadata()
    expect(meta.width).toBe(80)
    expect(meta.height).toBe(60)
  })

  it('RAW 无嵌入预览时计入 failed 且仍广播进度', async () => {
    rows.clear()
    broadcasts.length = 0
    // 纯填充字节：既无嵌入 JPEG 段也无 EXIF 缩略图
    writeFileSync(path.join(srcDir, 'r5.cr2'), Buffer.alloc(4096, 0x41))
    addRow({ id: 604, file: 'r5.cr2', ext: 'cr2' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-raw5-'))
    const r = await exportPhotos([604], dest, { format: 'jpeg' } as ExportOptions)
    expect(r).toEqual({ exported: 0, failed: 1 })
    expect(broadcasts).toEqual([{ done: 1, total: 1 }])
  })
})

describe('EXIF 元数据保留（编辑写回 / 导出重编码不丢元数据）', () => {
  it('导出重编码保留 EXIF 且 Orientation 归一为 1', async () => {
    rows.clear()
    broadcasts.length = 0
    await makeExifJpeg('exif-export.jpg')
    addRow({ id: 500, file: 'exif-export.jpg' })
    const dest5 = mkdtempSync(path.join(tmpdir(), 'framora-exp-exif-'))
    const r = await exportPhotos([500], dest5, { format: 'jpeg', maxSide: 100 } as ExportOptions)
    expect(r).toEqual({ exported: 1, failed: 0 })
    const outPath = path.join(dest5, 'exif-export.jpg')
    const meta = await sharp(outPath).metadata()
    expect(meta.orientation).toBe(1)
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(100)
    const exif = await exifr.parse(outPath)
    expect(exif?.Make).toBe('framora-test')
  })

  it('编辑写回保留 EXIF 且像素转正、Orientation 归一', async () => {
    rows.clear()
    await makeExifJpeg('exif-edit.jpg')
    addRow({ id: 501, file: 'exif-edit.jpg' })
    await saveEdits(501, { brightness: 10 })
    const p = path.join(srcDir, 'exif-edit.jpg')
    const meta = await sharp(p).metadata()
    expect(meta.orientation).toBe(1)
    // EXIF 方向 6（竖存横显）经自动转正后回到原始显示尺寸
    expect(meta.width).toBe(40)
    expect(meta.height).toBe(20)
    const exif = await exifr.parse(p)
    expect(exif?.Make).toBe('framora-test')
  })
})

describe('编辑写回原子性（O2 回归）', () => {
  it('编辑写回成功后无临时/旧文件残留', async () => {
    rows.clear()
    await makeExifJpeg('atomic-2.jpg')
    addRow({ id: 701, file: 'atomic-2.jpg' })
    await saveEdits(701, { brightness: 5 })
    expect(readdirSync(srcDir).filter((n) => n.includes('.framora-'))).toEqual([])
    expect(existsSync(path.join(srcDir, 'atomic-2.jpg'))).toBe(true)
  })

  it('新内容落位失败时回滚原图（不留空档）', async () => {
    rows.clear()
    await makeExifJpeg('atomic-1.jpg')
    addRow({ id: 700, file: 'atomic-1.jpg' })
    const target = path.join(srcDir, 'atomic-1.jpg')
    const before = readFileSync(target)
    const realRename = fs.promises.rename.bind(fs.promises)
    // 仅拦截「新图落位」一步（源为 framora-tmp 的 rename），原图移位/回滚放行
    const spy = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) => {
        if (String(from).includes('.framora-tmp')) throw new Error('ELOCK: 目标被占用')
        return realRename(from as string, to as string)
      })
    try {
      await expect(saveEdits(700, { brightness: 10 })).rejects.toThrow('ELOCK')
    } finally {
      spy.mockRestore()
    }
    // 原图字节原样回到原位，tmp 与 .old 均无残留
    expect(readFileSync(target)).toEqual(before)
    expect(readdirSync(srcDir).filter((n) => n.includes('.framora-'))).toEqual([])
  })

  it('恢复编辑后像素回到备份版本且无残留', async () => {
    rows.clear()
    await makeExifJpeg('revert-1.jpg')
    addRow({ id: 702, file: 'revert-1.jpg' })
    const original = readFileSync(path.join(srcDir, 'revert-1.jpg'))
    await saveEdits(702, { brightness: 30 })
    await revertEdits(702)
    expect(readFileSync(path.join(srcDir, 'revert-1.jpg'))).toEqual(original)
    expect(readdirSync(srcDir).filter((n) => n.includes('.framora-'))).toEqual([])
  })

  it('恢复前先备份当前状态：恢复后可再撤销回被覆盖的版本（A↔B 往返，OPT-33）', async () => {
    rows.clear()
    await makeExifJpeg('revert-roundtrip.jpg')
    addRow({ id: 710, file: 'revert-roundtrip.jpg' })
    const originalBytes = readFileSync(path.join(srcDir, 'revert-roundtrip.jpg'))
    await saveEdits(710, { brightness: 40 })
    const editedBytes = readFileSync(path.join(srcDir, 'revert-roundtrip.jpg'))
    expect(editedBytes).not.toEqual(originalBytes)
    // 恢复到原始版本；被覆盖的编辑态此刻应有备份
    await revertEdits(710)
    expect(readFileSync(path.join(srcDir, 'revert-roundtrip.jpg'))).toEqual(originalBytes)
    const backups = await listBackups(710)
    expect(backups.length).toBeGreaterThanOrEqual(2)
    // 指定「恢复前的编辑态」备份再恢复一次：回到编辑后版本
    const editedBackup = backups.find((b) => b.ts > 0 && b.size > 0 && b.name !== backups[backups.length - 1].name)
    await revertEdits(710, editedBackup!.name)
    expect(readFileSync(path.join(srcDir, 'revert-roundtrip.jpg'))).toEqual(editedBytes)
  })
})

describe('编辑后缩略图状态（O4 回归）', () => {
  it('写回与恢复都把 thumb_status 置 0，崩溃窗口内不会固化陈旧缩略图', async () => {
    rows.clear()
    await makeExifJpeg('thumb-reset.jpg')
    addRow({ id: 720, file: 'thumb-reset.jpg' })
    await saveEdits(720, { brightness: 5 })
    expect(setThumbStatus).toHaveBeenCalledWith(720, 0)
    vi.mocked(setThumbStatus).mockClear()
    await revertEdits(720)
    expect(setThumbStatus).toHaveBeenCalledWith(720, 0)
  })
})

describe('编辑备份身份绑定（O3）', () => {
  it('换库 id 错位（同 id 不同路径）后旧备份不提供、不可恢复', async () => {
    rows.clear()
    await makeExifJpeg('bind-1.jpg')
    addRow({ id: 800, file: 'bind-1.jpg' })
    await saveEdits(800, { brightness: 10 })
    expect(await listBackups(800)).toHaveLength(1)
    // 模拟备份导入后 id 800 指向另一张照片（路径不同）
    const row = rows.get(800)!
    rows.set(800, { ...row, path: path.join(srcDir, 'other.jpg'), name: 'other.jpg' })
    expect(await listBackups(800)).toEqual([])
    await expect(revertEdits(800)).rejects.toThrow('没有可恢复的编辑备份')
    // 显式指定错位备份名同样被身份校验拒绝（哈希不匹配）
    await expect(revertEdits(800, `800-deadbeef-123.jpg`)).rejects.toThrow('无效的备份文件名')
  })

  it('rekeyEditBackups 把历史备份重绑定到新路径哈希，重命名后历史可恢复', async () => {
    rows.clear()
    // id 每次运行唯一：backupsDir 指向共享的 tmpdir 根，跨运行残留会污染按 id 断言
    const uid = 800100 + (Date.now() % 100000)
    await makeExifJpeg('rekey-1.jpg')
    addRow({ id: uid, file: 'rekey-1.jpg' })
    const original = readFileSync(path.join(srcDir, 'rekey-1.jpg'))
    await saveEdits(uid, { brightness: 10 })
    // 应用内批量重命名：先重命名磁盘文件，再更新行路径并重绑定备份
    fs.renameSync(path.join(srcDir, 'rekey-1.jpg'), path.join(srcDir, 'renamed.jpg'))
    const row = rows.get(uid)!
    rows.set(uid, { ...row, path: path.join(srcDir, 'renamed.jpg'), name: 'renamed.jpg' })
    rekeyEditBackups(uid, path.join(srcDir, 'renamed.jpg'))
    expect(await listBackups(uid)).toHaveLength(1)
    await revertEdits(uid)
    expect(readFileSync(path.join(srcDir, 'renamed.jpg'))).toEqual(original)
  })

  it('migrateLegacyEditBackups 把裸 id 旧版备份按当前库重绑定', async () => {
    rows.clear()
    await makeExifJpeg('legacy-1.jpg')
    addRow({ id: 802, file: 'legacy-1.jpg' })
    writeFileSync(path.join(tmpdir(), `802-1700000000000.jpg`), 'legacy-backup-bytes')
    migrateLegacyEditBackups()
    const items = await listBackups(802)
    expect(items).toHaveLength(1)
    expect(items[0].ts).toBe(1700000000000)
  })
})

describe('导出中心裁剪（FEAT-22）', () => {
  it('40×20 显示画面按 1:1 中心裁剪为 20×20（裁剪先于尺寸缩放）', async () => {
    rows.clear()
    await makeExifJpeg('crop-1.jpg')
    addRow({ id: 900, file: 'crop-1.jpg' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-crop-'))
    const r = await exportPhotos([900], dest, { format: 'jpeg', cropAspect: 1 })
    expect(r).toEqual({ exported: 1, failed: 0 })
    const meta = await sharp(path.join(dest, 'crop-1.jpg')).metadata()
    expect(meta.width).toBe(20)
    expect(meta.height).toBe(20)
  })

  it('4:3 目标比例：宽画面按高定宽居中裁剪', async () => {
    rows.clear()
    await sharp({ create: { width: 120, height: 60, channels: 3, background: '#336699' } })
      .jpeg()
      .toFile(path.join(srcDir, 'crop-wide.jpg'))
    addRow({ id: 901, file: 'crop-wide.jpg' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-crop2-'))
    const r = await exportPhotos([901], dest, { format: 'jpeg', cropAspect: 4 / 3 })
    expect(r.exported).toBe(1)
    const meta = await sharp(path.join(dest, 'crop-wide.jpg')).metadata()
    // 120×60 → 目标 4:3 → 高 60 定宽 80
    expect(meta.width).toBe(80)
    expect(meta.height).toBe(60)
  })

  it('比例与原画面一致时不裁剪（尺寸不变），裁剪强制重编码（original 也生效）', async () => {
    rows.clear()
    await sharp({ create: { width: 40, height: 40, channels: 3, background: '#336699' } })
      .png()
      .toFile(path.join(srcDir, 'crop-same.png'))
    addRow({ id: 902, file: 'crop-same.png', ext: 'png' })
    const dest = mkdtempSync(path.join(tmpdir(), 'framora-exp-crop3-'))
    const r = await exportPhotos([902], dest, { format: 'original', cropAspect: 1 })
    expect(r).toEqual({ exported: 1, failed: 0 })
    const meta = await sharp(path.join(dest, 'crop-same.png')).metadata()
    expect(meta.width).toBe(40)
    expect(meta.height).toBe(40)
  })
})

describe('Logo 图片水印（FEAT-11 增强）', () => {
  it('使用应用内保存的 Logo 合成到导出副本（右下角出现 Logo 颜色）', async () => {
    const logoPath = path.join(tmpdir(), 'watermark-logo.png')
    await sharp({
      create: { width: 100, height: 50, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } }
    })
      .png()
      .toFile(logoPath)
    await sharp({ create: { width: 400, height: 300, channels: 3, background: '#ffffff' } })
      .jpeg()
      .toFile(path.join(srcDir, 'wm-white.jpg'))
    addRow({ id: 900, file: 'wm-white.jpg' })

    const dest = mkdtempSync(path.join(tmpdir(), 'framora-wm-'))
    const r = await exportPhotos([900], dest, {
      format: 'jpeg',
      watermark: { text: '', image: true, position: 'br', fontSize: 36, opacity: 100 }
    })
    expect(r.exported).toBe(1)

    const { data, info } = await sharp(path.join(dest, 'wm-white.jpg'))
      .raw()
      .toBuffer({ resolveWithObject: true })
    let red = 0
    for (let y = Math.floor(info.height * 0.7); y < info.height; y++) {
      for (let x = Math.floor(info.width * 0.7); x < info.width; x++) {
        const i = (y * info.width + x) * info.channels
        if (data[i] > 180 && data[i + 1] < 80 && data[i + 2] < 80) red++
      }
    }
    expect(red).toBeGreaterThan(50)
    rmSync(logoPath, { force: true })
  })

  it('Logo 文件缺失时导出继续，不中断整批', async () => {
    rmSync(path.join(tmpdir(), 'watermark-logo.png'), { force: true })
    await sharp({ create: { width: 200, height: 120, channels: 3, background: '#ffffff' } })
      .jpeg()
      .toFile(path.join(srcDir, 'wm-plain.jpg'))
    addRow({ id: 901, file: 'wm-plain.jpg' })

    const dest = mkdtempSync(path.join(tmpdir(), 'framora-wm2-'))
    const r = await exportPhotos([901], dest, {
      format: 'jpeg',
      watermark: { text: '', image: true, position: 'br', fontSize: 36, opacity: 60 }
    })
    expect(r).toEqual({ exported: 1, failed: 0 })
  })
})
