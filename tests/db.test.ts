/**
 * db.ts 核心回归测试：迁移、查询构建（作用域/关键词/筛选/排序/分页）、
 * FTS 触发器同步、智能相册、dupCache 失效语义。
 * 每个用例使用独立临时 userData 目录，避免跨用例状态污染。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'

let userData: string

vi.mock('electron', () => ({
  // getPath 仅在 initDb 等函数内被调用，届时 userData 已初始化
  app: { getPath: () => userData },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBoxSync: () => 0 },
}))

import * as db from '../src/main/db'
import { flopDhash, hamming64 } from '../src/main/phashCore'
import { bumpThumbGeneration, enqueueThumb } from '../src/main/thumbs'
// 隔离相似哈希管线：缩略图成功后不再触发真实 phash 读取，
// 避免 Windows 下 afterEach 清理 userData 时拇指文件仍被句柄占用（EBUSY）
vi.mock('../src/main/phash', () => ({ enqueuePhash: vi.fn(), bumpPhashGeneration: vi.fn() }))

const IMPORT_TS = Date.parse('2026-01-01T00:00:00Z')

function seed(
  folderId: number,
  name: string,
  opts: {
    title?: string
    description?: string
    rating?: number
    size?: number
    takenAt?: number
    importedAt?: number
    missing?: boolean
  } = {},
): number {
  const id = db.insertPhoto({
    folder_id: folderId,
    path: `C:\\pics\\${name}.jpg`,
    name: `${name}.jpg`,
    ext: 'jpg',
    size: opts.size ?? 1000,
    mtime: 1,
    imported_at: opts.importedAt ?? IMPORT_TS,
  })
  if (opts.title !== undefined || opts.description !== undefined) {
    db.updatePhotoMeta(id, { title: opts.title, description: opts.description })
  }
  if (opts.rating !== undefined) db.updatePhotoMeta(id, { rating: opts.rating })
  if (opts.takenAt !== undefined) db.setPhotoDimsAndDate(id, 100, 100, opts.takenAt)
  if (opts.missing) db.updatePhotoFileFields(id, { missing: 1 })
  return id
}

function newFolder(p: string): number {
  return db.addFolder(p, path.basename(p))
}

beforeEach(async () => {
  userData = mkdtempSync(path.join(tmpdir(), 'framora-db-test-'))
  await db.initDb()
  db.markPhashDirty()
})

afterEach(() => {
  db.closeDb()
  try {
    rmSync(userData, { recursive: true, force: true })
  } catch {
    // Windows：刚写出的缩略图可能被杀软/句柄短暂锁定，延迟重试一次，仍失败留给临时目录自清理
    setTimeout(() => {
      try {
        rmSync(userData, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }, 500)
  }
})

describe('迁移与设置', () => {
  it('重复 initDb 幂等，数据保留（user_version 不回退）', () => {
    db.setSetting('theme', 'dark')
    db.closeDb()
    return db.initDb().then(() => {
      expect(db.getSetting('theme')).toBe('dark')
    })
  })

  it('全部迁移执行完毕（v4 智能相册表、v5 phash 列可用）', () => {
    expect(db.listSmartAlbums()).toEqual([])
    const f = newFolder('C:\\pics')
    const id = seed(f, 'p0')
    db.setPhotoPhash(id, 7, 9) // v5 列存在
    expect(db.libraryStats().total).toBe(1)
  })
})

describe('迁移守卫与备份策略', () => {
  it('版本号错位的历史库重跑迁移幂等（加列/触发器守卫生效）', async () => {
    const f = newFolder('C:\\pics')
    const id = seed(f, 'guard-1')
    db.closeDb()
    // 模拟 schema 领先、user_version 落后的历史库：迁移会重跑 v6..v8
    const raw = new Database(path.join(userData, 'framora.db'))
    raw.pragma('user_version = 5')
    raw.close()
    await db.initDb()
    // 数据保留，且 v8 相册名检索触发器重建后仍工作
    expect(db.libraryStats().total).toBe(1)
    const album = db.createAlbum('重跑相册', null)
    db.batchAlbum([id], album)
    expect(db.queryPhotos({ scope: 'all', keyword: '重跑相册' }).total).toBe(1)
  })

  it('损坏库（非数据库文件）被隔离并重建，原文件留存', async () => {
    db.closeDb()
    writeFileSync(path.join(userData, 'framora.db'), 'not a database at all')
    // SQLITE_NOTADB 属损坏类错误：自动隔离 + 重建，不应抛出
    await db.initDb()
    expect(db.libraryStats().total).toBe(0)
    const kept = readdirSync(userData).filter((n) => n.startsWith('framora.db.corrupt-'))
    expect(kept).toHaveLength(1)
  })

  it('仅实际发生迁移时备份；日常启动不重复备份', async () => {
    // beforeEach 的首次 initDb 执行 v1..v10 迁移 → 恰好一份迁移前备份
    const dir = path.join(userData, 'db-backups')
    expect(readdirSync(dir)).toHaveLength(1)
    db.closeDb()
    await db.initDb() // 已是最新版本，无迁移
    expect(readdirSync(dir)).toHaveLength(1)
  })
})

describe('缩略图续跑（O13）', () => {
  it('续跑清单包含未完成与历史失败行（status 0/2），排除缺失与已删行', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'pend-0')
    const b = seed(f, 'pend-2')
    seed(f, 'pend-missing', { missing: true })
    const d = seed(f, 'pend-del')
    db.setThumbStatus(b, 2)
    db.softDeletePhotos([d])
    expect(db.listPhotoIdsPendingThumb().sort()).toEqual([a, b].sort())
  })
})

describe('缩略图管线（O13 真实集成）', () => {
  /** 写入真实图片文件并入库（行路径指向真实文件，缩略图管线可直接处理） */
  async function makePhoto(
    folderId: number,
    name: string,
    opts: { orientation?: number } = {},
  ): Promise<number> {
    const imgPath = path.join(userData, name)
    const img = sharp({
      create: opts.orientation
        ? { width: 20, height: 40, channels: 3, background: '#7fb3d5' }
        : { width: 60, height: 40, channels: 3, background: '#7fb3d5' },
    })
    if (opts.orientation) img.withMetadata({ orientation: opts.orientation })
    await img.jpeg().toFile(imgPath)
    return db.insertPhoto({
      folder_id: folderId,
      path: imgPath,
      name,
      ext: 'jpg',
      size: 1000,
      mtime: 1,
      imported_at: IMPORT_TS,
    })
  }

  beforeEach(() => {
    mkdirSync(path.join(userData, 'thumbs'), { recursive: true })
  })

  it('入库宽高按 EXIF 方向换算为显示尺寸', async () => {
    const f = newFolder('C:\\pics')
    // 像素 20×40 + orientation 6（竖存横显）→ 显示尺寸 40×20
    const id = await makePhoto(f, 'orient-1.jpg', { orientation: 6 })
    enqueueThumb(id)
    await new Promise((r) => setTimeout(r, 250))
    const row = db.getPhotoRow(id)
    expect(row?.thumb_status).toBe(1)
    expect(row?.width).toBe(40)
    expect(row?.height).toBe(20)
    expect(existsSync(path.join(userData, 'thumbs', `${id}.webp`))).toBe(true)
  })

  it('视频不进入 sharp 管线：直接标记就绪、不生成缩略图文件、不参与感知哈希', async () => {
    const f = newFolder('C:\\pics')
    const vid = path.join(userData, 'clip.mp4')
    writeFileSync(vid, 'fake-video')
    const id = db.insertPhoto({
      folder_id: f,
      path: vid,
      name: 'clip.mp4',
      ext: 'mp4',
      size: 10,
      mtime: 1,
      imported_at: IMPORT_TS,
    })
    enqueueThumb(id)
    await new Promise((r) => setTimeout(r, 100))

    expect(db.getPhotoRow(id)?.thumb_status).toBe(1)
    expect(existsSync(path.join(userData, 'thumbs', `${id}.webp`))).toBe(false)
    expect(db.listPhashes().some((p) => p.id === id)).toBe(false)
  })

  it('瞬时失败自动退避重试直至成功', async () => {
    const f = newFolder('C:\\pics')
    const id = await makePhoto(f, 'retry-1.jpg')
    const imgPath = path.join(userData, 'retry-1.jpg')
    // 首次尝试时源文件暂不可见（模拟短暂占用/同步窗口）
    renameSync(imgPath, `${imgPath}.pending`)
    enqueueThumb(id)
    await new Promise((r) => setTimeout(r, 150))
    expect(db.getPhotoRow(id)?.thumb_status).toBe(0) // 退避中不进入失败态
    // 文件就位后退避重试成功
    renameSync(`${imgPath}.pending`, imgPath)
    await new Promise((r) => setTimeout(r, 1600))
    const row = db.getPhotoRow(id)
    expect(row?.thumb_status).toBe(1)
    expect(existsSync(path.join(userData, 'thumbs', `${id}.webp`))).toBe(true)
  })

  it('重试次数耗尽后进入失败态', async () => {
    const f = newFolder('C:\\pics')
    // ghost 路径：每次尝试都失败（首次 + 两次退避重试 1s/3s）
    const id = db.insertPhoto({
      folder_id: f,
      path: path.join(userData, 'ghost.jpg'),
      name: 'ghost.jpg',
      ext: 'jpg',
      size: 1,
      mtime: 1,
      imported_at: IMPORT_TS,
    })
    enqueueThumb(id)
    await new Promise((r) => setTimeout(r, 4500))
    expect(db.getPhotoRow(id)?.thumb_status).toBe(2)
  })

  it('换库后代次递增：在途缩略图任务写入作废', async () => {
    const f = newFolder('C:\\pics')
    const id = await makePhoto(f, 'gen-1.jpg')
    // run 在 enqueueThumb 内同步启动并捕获代次，随后递增使全部写入作废
    enqueueThumb(id)
    bumpThumbGeneration()
    await new Promise((r) => setTimeout(r, 200))
    const row = db.getPhotoRow(id)
    expect(row?.thumb_status).toBe(0)
    expect(existsSync(path.join(userData, 'thumbs', `${id}.webp`))).toBe(false)
  })
})

describe('路径大小写归一化', () => {
  it('路径等值匹配大小写不敏感（照片与文件夹）', () => {
    const f = newFolder('C:\\Pics')
    const id = seed(f, 'Case1')
    expect(db.findPhotoByPath('c:\\pics\\CASE1.JPG')?.id).toBe(id)
    // 变体重注册文件夹返回同一行，不产生重复资料库
    expect(db.addFolder('c:\\PICS', 'pics')).toBe(f)
    expect(db.listFolders()).toHaveLength(1)
  })

  it('批量插入对大小写冲突行幂等忽略，返回实际新增 id', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'Dup1')
    const ids = db.insertPhotosBatch([
      {
        folder_id: f,
        path: 'C:\\pics\\dup1.jpg',
        name: 'dup1.jpg',
        ext: 'jpg',
        size: 1000,
        mtime: 1,
        imported_at: IMPORT_TS,
      },
      {
        folder_id: f,
        path: 'C:\\pics\\fresh2.jpg',
        name: 'fresh2.jpg',
        ext: 'jpg',
        size: 1000,
        mtime: 1,
        imported_at: IMPORT_TS,
      },
    ])
    expect(ids).toHaveLength(1)
    expect(db.libraryStats().total).toBe(2)
  })

  it('v9 迁移合并大小写重复行并建立唯一约束', async () => {
    const f = newFolder('C:\\pics')
    seed(f, 'Case1')
    db.closeDb()
    // 绕过应用层注入大小写变体重复行：先移除 CI 索引模拟 v9 之前的历史库，
    // 再将 user_version 回退到 8，让 initDb 重跑 v9 迁移
    const raw = new Database(path.join(userData, 'framora.db'))
    raw.exec('DROP INDEX IF EXISTS idx_photos_path_ci; DROP INDEX IF EXISTS idx_folders_path_ci;')
    raw
      .prepare(
        `INSERT INTO photos (folder_id, path, name, ext, size, mtime, imported_at, search_text)
         VALUES (?, ?, ?, 'jpg', 1000, 1, ?, '')`,
      )
      .run(f, 'C:\\PICS\\case1.jpg', 'case1.jpg', IMPORT_TS)
    raw.pragma('user_version = 8')
    raw.close()
    await db.initDb()
    // 重复行被合并：保留最早未删除行，检索仍按大小写不敏感命中
    expect(db.libraryStats().total).toBe(1)
    expect(db.findPhotoByPath('c:\\pics\\CASE1.JPG')).toBeDefined()
    // 大小写不敏感唯一索引生效（BINARY 索引拦不住该变体）
    expect(() =>
      db.insertPhoto({
        folder_id: f,
        path: 'C:\\Pics\\case1.jpg',
        name: 'case1.jpg',
        ext: 'jpg',
        size: 1,
        mtime: 1,
        imported_at: IMPORT_TS,
      }),
    ).toThrow()
    // 回收站按路径还原同样大小写不敏感
    db.softDeletePhotos([db.findPhotoByPath('C:\\pics\\Case1.jpg')!.id])
    expect(db.findDeletedPhotoId('C:\\PICS\\CASE1.jpg')).not.toBeNull()
  })
})

describe('queryPhotos 分页与总数', () => {
  it('limit/offset 正确切片且 total 为全量', () => {
    const f = newFolder('C:\\pics')
    for (let i = 0; i < 5; i++) seed(f, `p${i}`, { importedAt: IMPORT_TS + i })
    const p1 = db.queryPhotos({ scope: 'all', limit: 2, sort: 'imported', dir: 'asc' })
    expect(p1.items).toHaveLength(2)
    expect(p1.total).toBe(5)
    const p3 = db.queryPhotos({ scope: 'all', limit: 2, offset: 4, sort: 'imported', dir: 'asc' })
    expect(p3.items).toHaveLength(1)
    expect(p3.total).toBe(5)
  })

  it('queryPhotoIds 返回全部匹配 id（不受分页限制）', () => {
    const f = newFolder('C:\\pics')
    for (let i = 0; i < 3; i++) seed(f, `p${i}`)
    expect(db.queryPhotoIds({ scope: 'all' })).toHaveLength(3)
  })
})

describe('关键词检索（FTS + LIKE 双路径）', () => {
  it('≥3 字走 trigram FTS，命中文件名/标题/描述', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'IMG_1', { title: '樱花树下的小路' })
    seed(f, 'IMG_2', { description: '黄昏的海边' })
    seed(f, 'IMG_3')
    expect(db.queryPhotos({ scope: 'all', keyword: '樱花树' }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'all', keyword: '海边' }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'all', keyword: 'IMG_3' }).total).toBe(1)
  })

  it('<3 字回退 LIKE 子串匹配', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'IMG_1', { title: '猫' })
    expect(db.queryPhotos({ scope: 'all', keyword: '猫' }).total).toBe(1)
  })

  it('标签参与检索文本（setPhotoTags 后重算）', () => {
    const f = newFolder('C:\\pics')
    const id = seed(f, 'IMG_1')
    const tag = db.createTag('旅行记忆', null)
    db.setPhotoTags(id, [tag.id])
    expect(db.queryPhotos({ scope: 'all', keyword: '旅行记' }).total).toBe(1)
  })

  it('相册名参与检索（成员变更与重命名经触发器联动）', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'IMG_1')
    seed(f, 'IMG_2')
    const album = db.createAlbum('海边旅拍', null)
    db.batchAlbum([a], album)
    // ≥3 字走 FTS：命中相册名，且未入相册的照片不误中
    expect(db.queryPhotos({ scope: 'all', keyword: '海边旅拍' }).total).toBe(1)
    // <3 字走 LIKE：对 search_text 冗余列匹配，同样命中相册名
    expect(db.queryPhotos({ scope: 'all', keyword: '旅拍' }).total).toBe(1)
    // 相册重命名后旧名不再命中、新名命中（albums_search_rename 触发器）
    db.renameAlbum(album, '雪山旅拍')
    expect(db.queryPhotos({ scope: 'all', keyword: '海边旅拍' }).total).toBe(0)
    expect(db.queryPhotos({ scope: 'all', keyword: '雪山旅拍' }).total).toBe(1)
    // 移出相册后不再命中（album_photos_search_delete 触发器）
    db.removeFromAlbum(a, album)
    expect(db.queryPhotos({ scope: 'all', keyword: '雪山旅拍' }).total).toBe(0)
    // 智能相册的关键词条件共享同一过滤管线
    const sa = db.createSmartAlbum('雪山智能', { keyword: '雪山旅拍' })
    db.batchAlbum([a], album)
    expect(db.queryPhotos({ scope: 'smart', scopeId: sa }).items[0].id).toBe(a)
  })

  it('FTS 短语引号被转义，不触发语法错误', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'IMG_1', { title: 'normal' })
    expect(() => db.queryPhotos({ scope: 'all', keyword: '"破坏"' })).not.toThrow()
    expect(db.queryPhotos({ scope: 'all', keyword: '"破坏"' }).total).toBe(0)
  })

  it('删除照片后 FTS 同步移除（不再命中）', () => {
    const f = newFolder('C:\\pics')
    const id = seed(f, 'IMG_1', { title: '落日余晖很美' })
    expect(db.queryPhotos({ scope: 'all', keyword: '落日余晖' }).total).toBe(1)
    db.deletePhotoRows([id])
    expect(db.queryPhotos({ scope: 'all', keyword: '落日余晖' }).total).toBe(0)
  })
})

describe('作用域与筛选', () => {
  it('folder / album / tag / untagged / missing 作用域', () => {
    const f1 = newFolder('C:\\pics\\a')
    const f2 = newFolder('C:\\pics\\b')
    const id1 = seed(f1, 'a1')
    const id2 = seed(f2, 'b1')
    seed(f2, 'b2', { missing: true })

    expect(db.queryPhotos({ scope: 'folder', scopeId: f1 }).total).toBe(1)
    const album = db.createAlbum('精选', null)
    db.batchAlbum([id1, id2], album)
    expect(db.queryPhotos({ scope: 'album', scopeId: album }).total).toBe(2)
    const tag = db.createTag('人像', null)
    db.setPhotoTags(id1, [tag.id])
    expect(db.queryPhotos({ scope: 'tag', scopeId: tag.id }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'untagged' }).total).toBe(2)
    expect(db.queryPhotos({ scope: 'missing' }).total).toBe(1)
  })

  it('minRating 与日期范围（COALESCE taken/imported）', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'r3', { rating: 3, takenAt: Date.parse('2026-03-10T12:00:00') })
    seed(f, 'r5', { rating: 5, takenAt: Date.parse('2026-05-10T12:00:00') })
    expect(db.queryPhotos({ scope: 'all', minRating: 4 }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'all', dateFrom: '2026-04-01' }).total).toBe(1)
    expect(
      db.queryPhotos({ scope: 'all', dateFrom: '2026-01-01', dateTo: '2026-04-01' }).total,
    ).toBe(1)
  })

  it('1–2 字短词逐行匹配覆盖名称 / 标题 / 描述 / 标签 / 相册 / 文件夹', () => {
    const f = newFolder('C:\\pics\\海边')
    const a = seed(f, 'a', { title: '日落' })
    const b = seed(f, 'b', { description: '黄昏时分' })
    const tag = db.createTag('风景', null)
    db.setPhotoTags(b, [tag.id])
    const album = db.createAlbum('旅拍', null)
    db.batchAlbum([a], album)

    const names = (kw: string): string[] =>
      db.queryPhotos({ scope: 'all', keyword: kw }).items.map((p) => p.name)

    // 1 字关键词（长度 < 3 走 search_text 逐行匹配分支）
    expect(names('日')).toEqual(['a.jpg'])
    // 2 字关键词：标题 / 标签 / 相册 / 文件夹名均在检索文本内
    expect(names('日落')).toEqual(['a.jpg'])
    expect(names('风景')).toEqual(['b.jpg'])
    expect(names('旅拍')).toEqual(['a.jpg'])
    expect(names('海边').sort()).toEqual(['a.jpg', 'b.jpg'])
  })

  it('日期范围筛选命中 sort_ts 索引区间（防止回退为整索引扫描）', () => {
    const f = newFolder('C:\\pics')
    const hit = seed(f, 'apr', { takenAt: Date.parse('2026-04-10T12:00:00') })
    seed(f, 'mar', { takenAt: Date.parse('2026-03-10T12:00:00') })

    // 捕获 queryPhotos 实际提交给 SQLite 的语句：断言基于真实 SQL，
    // 避免在测试里复制一份 WHERE 条件导致被改回时仍然通过
    const spy = vi.spyOn(Database.prototype, 'prepare')
    const r = db.queryPhotos({ scope: 'all', dateFrom: '2026-04-01', dateTo: '2026-04-30' })
    const sql = spy.mock.calls
      .map((c) => c[0])
      .find((s) => s.includes('COUNT(*) OVER()') && s.includes('@dateFrom'))
    spy.mockRestore()

    expect(r.total).toBe(1)
    expect(r.items[0]?.id).toBe(hit)
    expect(sql).toBeDefined()

    const raw = new Database(path.join(userData, 'framora.db'))
    const plan = raw
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all({
        dateFrom: Date.parse('2026-04-01T00:00:00'),
        dateTo: Date.parse('2026-04-30T23:59:59.999'),
        _limit: 500,
        _offset: 0,
      }) as { detail: string }[]
    raw.close()

    // 应命中 sort_ts 区间定位（规划器实际选用 folder+sort 复合索引，区间仍落在 sort_ts 上）；
    // 旧写法 COALESCE(...) 时该条件只剩 folder_id=? 等值查找，日期区间不再参与索引
    expect(
      plan.some((p) => p.detail.startsWith('SEARCH') && p.detail.includes('sort_ts>?')),
    ).toBe(true)
  })
})

describe('排序', () => {
  it('name 按 NOCASE 升序', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'Bella')
    seed(f, 'apple')
    const items = db.queryPhotos({ scope: 'all', sort: 'name', dir: 'asc' }).items
    expect(items.map((p) => p.name)).toEqual(['apple.jpg', 'Bella.jpg'])
  })

  it('taken 排序使用 COALESCE(taken_at, imported_at)', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'noExif', { importedAt: Date.parse('2026-06-01T00:00:00Z') })
    seed(f, 'withExif', { takenAt: Date.parse('2020-01-01T00:00:00') })
    const items = db.queryPhotos({ scope: 'all', sort: 'taken', dir: 'asc' }).items
    expect(items[0].name).toBe('withExif.jpg')
  })

  it('默认排序走 sort_ts 物化列，随 taken_at 更新自动跟随', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'may', { takenAt: Date.parse('2026-05-01T00:00:00'), importedAt: IMPORT_TS })
    const b = seed(f, 'jan', { importedAt: Date.parse('2026-01-10T00:00:00Z') })
    // taken_at 缺失时 sort_ts 回退导入时间（b=1 月 < a=5 月），desc 下 a 在前
    expect(
      db.queryPhotos({ scope: 'all', sort: 'taken', dir: 'desc' }).items.map((p) => p.id),
    ).toEqual([a, b])
    // 生成列随源列自动跟随，无需显式重算
    db.setPhotoDimsAndDate(a, 100, 100, Date.parse('2025-12-01T00:00:00'))
    expect(
      db.queryPhotos({ scope: 'all', sort: 'taken', dir: 'desc' }).items.map((p) => p.id),
    ).toEqual([b, a])
  })

  it('默认排序查询命中 sort_ts 索引（免全量重排）', async () => {
    const f = newFolder('C:\\pics')
    seed(f, 'plan-1')
    db.closeDb()
    const raw = new Database(path.join(userData, 'framora.db'))
    const plan = raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM photos
         WHERE deleted_at IS NULL ORDER BY sort_ts DESC, id DESC LIMIT 500 OFFSET 0`,
      )
      .all() as { detail: string }[]
    raw.close()
    await db.initDb()
    // v10 单列索引或 v13 部分复合索引（更优，规划器实际选用）均可接受
    expect(
      plan.some(
        (p) => p.detail.includes('idx_photos_sort_ts') || p.detail.includes('idx_photos_view_sort_ts'),
      ),
    ).toBe(true)
  })
})

describe('智能相册（保存的搜索条件）', () => {
  it('scope=smart 应用保存的筛选条件', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'r5', { rating: 5, title: '海边日落' })
    seed(f, 'r2', { rating: 2, title: '雪山' })
    const sa = db.createSmartAlbum('高分海景', { minRating: 4, keyword: '海边日落' })
    const r = db.queryPhotos({ scope: 'smart', scopeId: sa })
    expect(r.total).toBe(1)
    expect(r.items[0].name).toBe('r5.jpg')
  })

  it('删除智能相册后列表移除', () => {
    const sa = db.createSmartAlbum('空条件', {})
    expect(db.listSmartAlbums().map((a) => a.id)).toContain(sa)
    db.deleteSmartAlbum(sa)
    expect(db.listSmartAlbums()).toHaveLength(0)
  })

  it('智能相册软删除：返回受影响照片数，可恢复且恢复后条件仍生效（FEAT-13）', () => {
    const f = newFolder('C:/pics')
    seed(f, 'sa-1', { title: '海边日落', rating: 5 })
    seed(f, 'sa-2', { title: '雪山' })
    const sa = db.createSmartAlbum('五星海景', { minRating: 4, keyword: '海边日落' })
    expect(db.queryPhotos({ scope: 'smart', scopeId: sa }).total).toBe(1)
    // 软删除：不再列出、条件解析失效、返回受影响照片数
    const info = db.deleteSmartAlbum(sa)
    expect(info).toEqual({ name: '五星海景', photos: 1 })
    expect(db.listSmartAlbums()).toHaveLength(0)
    expect(db.getSmartAlbumQuery(sa)).toBeUndefined()
    // 恢复：重新列出且保存的条件继续生效
    expect(db.restoreSmartAlbum(sa)?.name).toBe('五星海景')
    expect(db.listSmartAlbums().map((a) => a.id)).toContain(sa)
    expect(db.queryPhotos({ scope: 'smart', scopeId: sa }).total).toBe(1)
  })

  it('损坏/非法的条件字段被丢弃，查询不再崩溃且相册可正常列出', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'ok1', { title: '海边' })
    // 直接写库模拟损坏数据：类型错误 / 非法值 / 非 JSON。
    // 期望值区分两种语义：字段非法被丢弃 → 条件失效返回全部；
    // id 数组类型合法但无匹配相册 → 条件正常生效返回空
    const raw = new Database(path.join(userData, 'framora.db'))
    const bad: [string, number][] = [
      [JSON.stringify({ keyword: 123 }), 1],
      [JSON.stringify({ dateFrom: 456, keyword: '海边' }), 1],
      [JSON.stringify({ minRating: 'high', tagIds: 'x', albumIds: [1, 'y', 2] }), 0],
      [JSON.stringify({ sort: 'drop table', dir: 'sideways', untagged: 'yes' }), 1],
      ['not-json{', 1],
      ['[1,2,3]', 1],
    ]
    for (const [json, expected] of bad) {
      const info = raw
        .prepare('INSERT INTO smart_albums (name, color, query, created_at) VALUES (?, NULL, ?, ?)')
        .run('坏条件', json, Date.now())
      const id = Number(info.lastInsertRowid)
      expect(() => db.queryPhotos({ scope: 'smart', scopeId: id })).not.toThrow()
      const r = db.queryPhotos({ scope: 'smart', scopeId: id })
      expect(r.total).toBe(expected)
      if (expected === 1) expect(r.items[0]?.name).toBe('ok1.jpg')
      expect(db.listSmartAlbums().find((a) => a.id === id)).toBeDefined()
      db.deleteSmartAlbum(id)
    }
    raw.close()
  })
})

describe('智能相册条件模型（P1-5）', () => {
  const ids = (r: { items: { id: number }[] }): number[] =>
    r.items.map((p) => p.id).sort((a, b) => a - b)

  function setup(): {
    fB: number
    tagTrip: number
    tagFamily: number
    albumBest: number
    p1: number
    p2: number
    p3: number
    p4: number
  } {
    const fA = newFolder('C:\\pics\\a')
    const fB = newFolder('C:\\pics\\b')
    const tagTrip = db.createTag('旅行', null).id
    const tagFamily = db.createTag('家人', null).id
    const albumBest = db.createAlbum('精选', null)
    const albumOther = db.createAlbum('另一册', null)

    const p1 = seed(fA, 'p1', { rating: 5, title: '海边' })
    const p2 = seed(fA, 'p2', { rating: 3 })
    const p3 = seed(fB, 'p3', { rating: 5 })
    const p4 = seed(fB, 'p4', { rating: 5 })
    db.setPhotoTags(p1, [tagTrip, tagFamily])
    db.setPhotoTags(p2, [tagTrip])
    db.setPhotoTags(p3, [tagTrip, tagFamily])
    db.batchAlbum([p1, p2], albumBest)
    db.batchAlbum([p3], albumOther)
    return { fB, tagTrip, tagFamily, albumBest, p1, p2, p3, p4 }
  }

  it('多标签 AND、多相册 OR、文件夹限定、未加标签与星级取交集', () => {
    const { fB, tagTrip, tagFamily, albumBest, p1, p2, p3, p4 } = setup()

    expect(ids(db.queryPhotos({ scope: 'all', tagIds: [tagTrip, tagFamily], minRating: 5 })))
      .toEqual([p1, p3].sort((a, b) => a - b))

    expect(ids(db.queryPhotos({ scope: 'all', tagIds: [tagTrip], albumIds: [albumBest] })))
      .toEqual([p1, p2].sort((a, b) => a - b))

    expect(
      ids(db.queryPhotos({ scope: 'all', tagIds: [tagTrip, tagFamily], folderIds: [fB] })),
    ).toEqual([p3])

    expect(ids(db.queryPhotos({ scope: 'all', untagged: true, minRating: 5 }))).toEqual([p4])

    expect(ids(db.queryPhotos({ scope: 'all', keyword: '海边', tagIds: [tagTrip] }))).toEqual([p1])
  })

  it('已删除标签/相册不再参与条件匹配，恢复后回归', () => {
    const { tagTrip, tagFamily, albumBest, p1, p2, p3 } = setup()
    db.deleteTag(tagFamily)
    expect(ids(db.queryPhotos({ scope: 'all', tagIds: [tagTrip, tagFamily] }))).toEqual([])
    db.restoreTag(tagFamily)
    expect(ids(db.queryPhotos({ scope: 'all', tagIds: [tagTrip, tagFamily] }))).toEqual(
      [p1, p3].sort((a, b) => a - b),
    )

    db.deleteAlbum(albumBest)
    expect(ids(db.queryPhotos({ scope: 'all', albumIds: [albumBest] }))).toEqual([])
    db.restoreAlbum(albumBest)
    expect(ids(db.queryPhotos({ scope: 'all', albumIds: [albumBest] }))).toEqual(
      [p1, p2].sort((a, b) => a - b),
    )
  })

  it('保存/更新条件可回读，smart scope 使用新条件', () => {
    const { fB, tagTrip, albumBest, p1, p2, p3, p4 } = setup()
    const sa = db.createSmartAlbum('动态', {
      tagIds: [tagTrip],
      albumIds: [albumBest],
    })
    const info = db.listSmartAlbums().find((a) => a.id === sa)
    expect(info?.query.tagIds).toEqual([tagTrip])
    expect(ids(db.queryPhotos({ scope: 'smart', scopeId: sa }))).toEqual(
      [p1, p2].sort((a, b) => a - b),
    )
    expect(db.queryPhotoIds({ scope: 'smart', scopeId: sa }).sort((a, b) => a - b)).toEqual(
      [p1, p2].sort((a, b) => a - b),
    )

    db.updateSmartAlbum(sa, '改名', { minRating: 5, folderIds: [fB] })
    const updated = db.listSmartAlbums().find((a) => a.id === sa)
    expect(updated?.name).toBe('改名')
    expect(updated?.query.folderIds).toEqual([fB])
    expect(ids(db.queryPhotos({ scope: 'smart', scopeId: sa }))).toEqual(
      [p3, p4].sort((a, b) => a - b),
    )
  })

  it('保存的排序覆盖工具栏排序；未保存排序时沿用工具栏', () => {
    const f = newFolder('C:\\pics\\sort')
    seed(f, 'b')
    seed(f, 'a')
    seed(f, 'c')

    const fixed = db.createSmartAlbum('按名', { minRating: 0, sort: 'name', dir: 'asc' })
    expect(
      db.queryPhotos({ scope: 'smart', scopeId: fixed, sort: 'size', dir: 'desc' }).items.map(
        (p) => p.name,
      ),
    ).toEqual(['a.jpg', 'b.jpg', 'c.jpg'])

    const loose = db.createSmartAlbum('沿用', { sort: undefined })
    expect(
      db.queryPhotos({ scope: 'smart', scopeId: loose, sort: 'name', dir: 'desc' }).items.map(
        (p) => p.name,
      ),
    ).toEqual(['c.jpg', 'b.jpg', 'a.jpg'])
  })

  it('parseSmartQuery 丢弃不可解析日期（OPT-47）：相册查询不再因非法日期永久报错', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'dated-1', { takenAt: Date.parse('2024-01-05T00:00:00') })
    // 非法日期（此前 NaN 绑定抛 TypeError → 相册永久打不开）被逐字段丢弃 → 无日期过滤
    const bad = db.createSmartAlbum('坏日期', {
      dateFrom: 'abc',
      dateTo: '2024-13-99',
    } as never)
    expect(db.queryPhotos({ scope: 'smart', scopeId: bad }).total).toBe(1)
    // 合法日期正常生效
    db.updateSmartAlbum(bad, '好日期', { dateFrom: '2024-01-01', dateTo: '2024-12-31' })
    expect(db.queryPhotos({ scope: 'smart', scopeId: bad }).total).toBe(1)
    db.updateSmartAlbum(bad, '窄日期', { dateFrom: '2025-01-01' })
    expect(db.queryPhotos({ scope: 'smart', scopeId: bad }).total).toBe(0)
  })
})

describe('dupCache 失效语义（第一批修复回归）', () => {
  function dupPair(f: number, lo: number): [number, number] {
    const a = seed(f, `dup-${lo}-a`)
    const b = seed(f, `dup-${lo}-b`)
    db.setPhotoPhash(a, lo, 0)
    db.setPhotoPhash(b, lo, 0)
    return [a, b]
  }

  it('相同哈希聚为一簇；删除成员后缓存立即失效', async () => {
    const f = newFolder('C:\\pics')
    const [a, b] = dupPair(f, 1)
    expect((await db.duplicatePhotoIds()).sort()).toEqual([a, b].sort())
    db.deletePhotoRows([a])
    // 簇仅剩 1 名成员 → 不再视为重复（若缓存未失效此处仍为 2）
    expect(await db.duplicatePhotoIds()).toHaveLength(0)
  })

  it('相似度阈值设置影响聚类（距离 8：标准 6 不聚簇、宽松 8 聚簇），置脏后生效', async () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'dist-a')
    const b = seed(f, 'dist-b')
    // 汉明距离恰为 8：lo 低 8 位全异
    db.setPhotoPhash(a, 0, 0)
    db.setPhotoPhash(b, 0x000000ff, 0)
    // 默认（未设置 = 标准 6）：距离 8 > 6，不聚簇
    expect(await db.duplicatePhotoIds()).toHaveLength(0)
    // 宽松 8：聚为一簇（setSetting 后必须置脏，与 IPC 处理器行为一致）
    db.setSetting('phashThreshold', '8')
    db.markPhashDirty()
    expect((await db.duplicatePhotoIds()).sort()).toEqual([a, b].sort())
    // 严格 4：回到不聚簇
    db.setSetting('phashThreshold', '4')
    db.markPhashDirty()
    expect(await db.duplicatePhotoIds()).toHaveLength(0)
  })

  it('标记 missing 后从重复簇排除', async () => {
    const f = newFolder('C:\\pics')
    const [, b] = dupPair(f, 2)
    expect(await db.duplicatePhotoIds()).toHaveLength(2)
    db.updatePhotoFileFields(b, { missing: 1 })
    expect(await db.duplicatePhotoIds()).toHaveLength(0)
    db.updatePhotoFileFields(b, { missing: 0 })
    expect(await db.duplicatePhotoIds()).toHaveLength(2)
  })

  it('移除资料库后其照片不再出现在重复结果', async () => {
    const f1 = newFolder('C:\\pics\\x')
    const f2 = newFolder('C:\\pics\\y')
    dupPair(f1, 3)
    dupPair(f2, 4)
    expect(await db.duplicatePhotoIds()).toHaveLength(4)
    db.softRemoveFolder(f1)
    expect(await db.duplicatePhotoIds()).toHaveLength(2)
  })

  it('duplicateClusters 保留簇边界且与拍平 id 一致', async () => {
    const f = newFolder('C:\\pics')
    const [a, b] = dupPair(f, 0x00000000)
    // 第二簇用与 0 汉明距离 32 位的哈希，确保不与第一簇合并
    const c = seed(f, 'dup-2nd-a')
    const d = seed(f, 'dup-2nd-b')
    db.setPhotoPhash(c, 0xffffffff, 0xffffffff)
    db.setPhotoPhash(d, 0xffffffff, 0xffffffff)
    const clusters = await db.duplicateClusters()
    expect(clusters).toHaveLength(2)
    expect(clusters.every((x) => x.length === 2)).toBe(true)
    expect(clusters.flat().sort((x, y) => x - y)).toEqual(
      (await db.duplicatePhotoIds()).sort((x, y) => x - y),
    )
    expect(clusters.flat().sort((x, y) => x - y)).toEqual([a, b, c, d].sort((x, y) => x - y))
  })

  it('哈希持续置脏时复用同一在途聚类，不排队叠加全量计算', async () => {
    const f = newFolder('C:\\pics')
    dupPair(f, 7)
    const p1 = db.duplicateClusters()
    db.markPhashDirty()
    const p2 = db.duplicateClusters()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe(r2)
    // 结果代次已过期，不写入缓存：下一次查询必须重算
    expect(await db.duplicateClusters()).not.toBe(r1)
  })

  it('queryDuplicates 按簇顺序分页', async () => {
    const f = newFolder('C:\\pics')
    const [a, b] = dupPair(f, 5)
    const r = await db.queryDuplicates({ limit: 1 })
    expect(r.total).toBe(2)
    expect(r.items).toHaveLength(1)
    expect([a, b]).toContain(r.items[0].id)
  })
})

describe('queryDuplicates 分块查询（OPT-44）', () => {
  /** 批量构造成对同哈希照片：对内距离 0 聚簇，对间经乘法混合散开（距离 > 阈值） */
  function bulkDupPairs(folderId: number, pairs: number): number[] {
    const rows = Array.from({ length: pairs * 2 }, (_, i) => ({
      folder_id: folderId,
      path: `C:\\pics\\dup-${i}.jpg`,
      name: `dup-${i}.jpg`,
      ext: 'jpg',
      size: 1000 + i,
      mtime: 1,
      imported_at: IMPORT_TS,
    }))
    const ids = db.insertPhotosBatch(rows)
    ids.forEach((id, i) => {
      // Fibonacci 散列：相邻索引的哈希在汉明距离上充分散开，避免退化成单一巨簇
      const lo = Math.imul(Math.floor(i / 2), 2654435761) >>> 0
      db.setPhotoPhash(id, lo, 0)
    })
    return ids
  }

  it('跨 900 分批边界：顺序与 total 保持，跨批分页切片正确', async () => {
    const f = newFolder('C:\\pics')
    bulkDupPairs(f, 950)
    const expected = await db.duplicatePhotoIds()
    expect(expected).toHaveLength(1900)

    const r = await db.queryDuplicates({})
    expect(r.total).toBe(1900)
    expect(r.items.map((p) => p.id)).toEqual(expected)

    // 900/批：该页起点恰在两批之间，切片端点亦跨批
    const page = await db.queryDuplicates({ limit: 950, offset: 900 })
    expect(page.items.map((p) => p.id)).toEqual(expected.slice(900, 1850))
  })

  it('重复照片数超过 SQLite 变量上限（33000 > 32766）时默认调用路径可用', { timeout: 30_000 }, async () => {
    const f = newFolder('C:\\pics')
    bulkDupPairs(f, 16500)
    // 旧实现将整段 id 直接作为 IN 参数：> 32766 必抛「Too many parameter variables」
    const r = await db.queryDuplicates({})
    expect(r.total).toBe(33000)
    expect(r.items).toHaveLength(33000)
    // 末页不足一批：分页路径同样不依赖巨型参数列表
    const page = await db.queryDuplicates({ limit: 500, offset: 32900 })
    expect(page.items).toHaveLength(100)
    expect(page.total).toBe(33000)
  })
})

describe('v15 检索文本纳入文件夹名', () => {
  it('按文件夹名检索命中其中照片（存量重算与新插入路径一致）', () => {
    const f = newFolder('C:/travel-photos')
    seed(f, 'f1', { title: '海边' })
    // 存量行（v15 迁移重算）
    expect(db.queryPhotos({ scope: 'all', keyword: 'travel-photos' }).total).toBe(1)
    // 新插入行（脏队列按新表达式维护）
    seed(f, 'f2')
    expect(db.queryPhotos({ scope: 'all', keyword: 'travel-photos' }).total).toBe(2)
    // 其他文件夹不受影响
    const other = newFolder('C:/misc')
    seed(other, 'm1')
    expect(db.queryPhotos({ scope: 'all', keyword: 'travel-photos' }).total).toBe(2)
    expect(db.queryPhotos({ scope: 'all', keyword: 'misc' }).total).toBe(1)
  })
})

describe('v13 插入路径搜索文本与部分复合索引', () => {
  it('批量插入超过同步上限（>64 行）后立即检索，读取前冲刷兜底命中', () => {
    const f = newFolder('C:\\pics')
    const rows = Array.from({ length: 80 }, (_, i) => ({
      folder_id: f,
      path: `C:\\pics\\batch-${String(i).padStart(3, '0')}.jpg`,
      name: `batch-${String(i).padStart(3, '0')}.jpg`,
      ext: 'jpg',
      size: 1000,
      mtime: 1,
      imported_at: Date.now() + i,
    }))
    const ids = db.insertPhotosBatch(rows)
    expect(ids).toHaveLength(80)
    // 后台脏队列尚未冲刷（setImmediate 未运行）：关键词检索的读取前冲刷必须兜底
    const r = db.queryPhotos({ scope: 'all', keyword: 'batch-079' })
    expect(r.total).toBe(1)
    expect(r.items[0]?.name).toBe('batch-079.jpg')
  })

  it('单张插入走同步路径（≤64 行），检索即时一致', () => {
    const f = newFolder('C:\\pics')
    const id = db.insertPhoto({
      folder_id: f,
      path: 'C:\\pics\\single-樱花.jpg',
      name: 'single-樱花.jpg',
      ext: 'jpg',
      size: 1000,
      mtime: 1,
      imported_at: Date.now(),
    })
    const r = db.queryPhotos({ scope: 'all', keyword: 'single-樱花' })
    expect(r.items[0]?.id).toBe(id)
  })

  it('v13 部分复合索引建立，folder+sort 查询由复合索引供序', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'ix1')
    const raw = new Database(path.join(userData, 'framora.db'))
    const names = (
      raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_photos_%sort%' OR name LIKE 'idx_photos_view_%'",
        )
        .all() as { name: string }[]
    ).map((r) => r.name)
    for (const expected of [
      'idx_photos_view_sort_ts',
      'idx_photos_folder_sort_ts',
      'idx_photos_view_imported',
      'idx_photos_view_name',
      'idx_photos_view_rating',
      'idx_photos_view_size',
    ]) {
      expect(names).toContain(expected)
    }
    // 与 buildPhotoFilter 的 folder 作用域 + 默认排序查询同构，计划应使用复合索引
    const plan = raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT p.id FROM photos p
         WHERE p.folder_id = @scopeId
           AND p.folder_id IN (SELECT id FROM folders WHERE deleted_at IS NULL)
           AND p.deleted_at IS NULL
         ORDER BY p.sort_ts DESC, p.id DESC LIMIT 500 OFFSET 0`,
      )
      .all({ scopeId: f }) as { detail: string }[]
    expect(plan.some((p) => p.detail.includes('idx_photos_folder_sort_ts'))).toBe(true)
    raw.close()
  })
})

describe('统计分布缓存', () => {
  it('缓存期内复用同一份聚合结果，失效后重新计算', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'a', { rating: 5 })
    const first = db.libraryDistributionCached()
    expect(first.byRating[5]).toBe(1)

    // 缓存期内（反复开关筛选面板 / 统计弹窗）：不再重新聚合，直接复用快照
    seed(f, 'b', { rating: 5 })
    expect(db.libraryDistributionCached()).toBe(first)

    // 库变更触发失效（broadcastLibraryChanged → invalidateLibraryStats）后重新聚合
    db.invalidateLibraryStats()
    expect(db.libraryDistributionCached().byRating[5]).toBe(2)
  })

  it('超过 TTL 后自动重新聚合', () => {
    vi.useFakeTimers()
    try {
      const f = newFolder('C:\\pics')
      seed(f, 'a', { rating: 4 })
      expect(db.libraryDistributionCached().byRating[4]).toBe(1)

      seed(f, 'b', { rating: 4 })
      vi.advanceTimersByTime(2001)
      expect(db.libraryDistributionCached().byRating[4]).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('直接查询入口不读缓存，始终反映最新数据', () => {
    const f = newFolder('C:\\pics')
    seed(f, 'a', { rating: 3 })
    db.libraryDistributionCached() // 预热缓存
    seed(f, 'b', { rating: 3 })
    expect(db.libraryDistribution().byRating[3]).toBe(2)
  })
})

describe('回收站（软删除）语义', () => {
  it('软删除后所有常规视图不可见，回收站可见；还原后回到原位', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'del-1', { takenAt: Date.parse('2026-03-01') })
    const b = seed(f, 'keep-1', { takenAt: Date.parse('2026-03-02') })

    expect(db.softDeletePhotos([a])).toBe(1)
    // 常规视图排除已删行
    expect(db.queryPhotos({ scope: 'all' }).total).toBe(1)
    expect(db.queryPhotoIds({ scope: 'all' })).toEqual([b])
    expect(db.queryPhotos({ scope: 'folder', scopeId: f }).total).toBe(1)
    // 回收站视图只含已删行，按删除时间倒序
    const trash = db.queryPhotos({ scope: 'trash' })
    expect(trash.total).toBe(1)
    expect(trash.items[0].id).toBe(a)
    // 统计口径
    const stats = db.libraryStats()
    expect(stats.total).toBe(1)
    expect(stats.trash).toBe(1)

    // 还原后回到原作用域
    expect(db.restorePhotos([a])).toBe(1)
    expect(db.queryPhotos({ scope: 'all' }).total).toBe(2)
    expect(db.libraryStats().trash).toBe(0)
  })

  it('重复软删除幂等，还原未删除项计 0', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'del-2')
    expect(db.softDeletePhotos([a])).toBe(1)
    expect(db.softDeletePhotos([a])).toBe(0)
    expect(db.restorePhotos([a])).toBe(1)
    expect(db.restorePhotos([a])).toBe(0)
  })

  it('已删行不参与相似聚类与缩略图重建，孤儿清理仍保留其缩略图', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'dup-soft-a')
    const b = seed(f, 'dup-soft-b')
    const c = seed(f, 'dup-soft-c')
    db.setPhotoPhash(a, 123, 0)
    db.setPhotoPhash(b, 123, 0)
    db.setPhotoPhash(c, 123, 0)

    db.softDeletePhotos([a])
    return db.duplicatePhotoIds().then((ids) => {
      // 剩余 b/c 仍构成一簇，已删的 a 不参与
      expect(ids.sort()).toEqual([b, c].sort())
      // 重建与续跑排除已删行
      expect(db.listPhotoIdsForRebuild().sort()).toEqual([b, c].sort())
      expect(db.listPhotoIdsPendingThumb().sort()).toEqual([b, c].sort())
      // 孤儿清理的全量 id 集合包含已删行（其缩略图在还原时需可用）
      expect(db.listAllPhotoIds()).toHaveLength(3)
    })
  })

  it('listDeletedRows / findDeletedPhotoId 安全过滤', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'del-3')
    const b = seed(f, 'del-4')
    db.softDeletePhotos([a])

    expect(db.findDeletedPhotoId('C:\\pics\\del-3.jpg')).toBe(a)
    expect(db.findDeletedPhotoId('C:\\pics\\del-4.jpg')).toBeNull()
    // purge 安全过滤：只返回已删行
    expect(db.listDeletedRows([a, b]).map((r) => r.id)).toEqual([a])
    expect(db.listAllDeletedRows()).toHaveLength(1)
  })

  it('文件夹/相册/标签计数排除已删行', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'cnt-1')
    seed(f, 'cnt-2')
    const tag = db.createTag('计数标签', null)
    db.setPhotoTags(a, [tag.id])
    const album = db.createAlbum('计数相册', null)
    db.batchAlbum([a], album)

    db.softDeletePhotos([a])
    expect(db.listFolders()[0].count).toBe(1)
    expect(db.listTags()[0].count).toBe(0)
    expect(db.listAlbums()[0].count).toBe(0)
    expect(db.listAlbums()[0].cover_id == null).toBe(true)
  })
})

describe('元数据软删除与撤销（P0-1）', () => {
  it('删除标签后从列表/照片/检索中消失，恢复后关系与检索回到原状', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'meta-tag-a')
    const tag = db.createTag('旅行', '#fff')
    db.setPhotoTags(a, [tag.id])
    expect(db.queryPhotos({ scope: 'all', keyword: '旅行' }).total).toBe(1)

    expect(db.deleteTag(tag.id)).toEqual({ name: '旅行', photos: 1 })
    expect(db.listTags()).toHaveLength(0)
    expect(db.getPhotoRecord(a)?.tags).toHaveLength(0)
    // 标签名从检索文本中移除，照片回到未加标签
    expect(db.queryPhotos({ scope: 'all', keyword: '旅行' }).total).toBe(0)
    expect(db.queryPhotos({ scope: 'untagged' }).total).toBe(1)

    expect(db.restoreTag(tag.id)?.name).toBe('旅行')
    expect(db.listTags()).toHaveLength(1)
    expect(db.getPhotoRecord(a)?.tags[0]?.name).toBe('旅行')
    expect(db.queryPhotos({ scope: 'all', keyword: '旅行' }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'untagged' }).total).toBe(0)
  })

  it('同名新建标签复活软删除行并保留照片关系', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'meta-tag-b')
    const tag = db.createTag('夜景', null)
    db.setPhotoTags(a, [tag.id])
    db.deleteTag(tag.id)

    const again = db.createTag('夜景', null)
    expect(again.id).toBe(tag.id)
    expect(db.listTags()).toHaveLength(1)
    expect(db.getPhotoRecord(a)?.tags.map((t) => t.name)).toEqual(['夜景'])
  })

  it('软删除标签的关联在编辑可见标签后仍保留，撤销时原样恢复', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'meta-tag-c')
    const oldTag = db.createTag('旅行', null)
    db.setPhotoTags(a, [oldTag.id])
    db.deleteTag(oldTag.id)

    const other = db.createTag('人像', null)
    db.setPhotoTags(a, [other.id])
    expect(db.getPhotoRecord(a)?.tags.map((t) => t.name)).toEqual(['人像'])

    db.restoreTag(oldTag.id)
    expect(
      db
        .getPhotoRecord(a)
        ?.tags.map((t) => t.name)
        .sort(),
    ).toEqual(['人像', '旅行'].sort())
  })

  it('删除相册后成员关系保留，恢复后计数与作用域回到原状', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'meta-album-a')
    const album = db.createAlbum('精选', null)
    db.batchAlbum([a], album)
    expect(db.listAlbums()[0].count).toBe(1)

    expect(db.deleteAlbum(album)).toEqual({ name: '精选', photos: 1 })
    expect(db.listAlbums()).toHaveLength(0)
    expect(db.getPhotoRecord(a)?.albums).toHaveLength(0)
    expect(db.queryPhotos({ scope: 'album', scopeId: album }).total).toBe(0)
    // 相册名从检索文本中移除
    expect(db.queryPhotos({ scope: 'all', keyword: '精选' }).total).toBe(0)

    expect(db.restoreAlbum(album)?.name).toBe('精选')
    expect(db.listAlbums()[0].count).toBe(1)
    expect(db.getPhotoRecord(a)?.albums[0]?.name).toBe('精选')
    expect(db.queryPhotos({ scope: 'album', scopeId: album }).total).toBe(1)
    expect(db.queryPhotos({ scope: 'all', keyword: '精选' }).total).toBe(1)
  })

  it('移除文件夹后照片从全部视图/统计/重复聚类中隐藏，恢复后回归', async () => {
    const f1 = newFolder('C:\\pics\\keep')
    const f2 = newFolder('C:\\pics\\hidden')
    const a = seed(f1, 'meta-folder-keep')
    const b = seed(f2, 'meta-folder-hidden')
    const tag = db.createTag('旅行', null)
    db.setPhotoTags(a, [tag.id])
    const album = db.createAlbum('精选', null)
    db.batchAlbum([a], album)
    db.setPhotoPhash(a, 10, 0)
    db.setPhotoPhash(b, 10, 0)

    expect(db.libraryStats().total).toBe(2)
    expect((await db.duplicatePhotoIds()).sort((x, y) => x - y)).toEqual(
      [a, b].sort((x, y) => x - y),
    )

    expect(db.softRemoveFolder(f2)).toEqual({ name: 'hidden', photos: 1 })
    expect(db.listFolders()).toHaveLength(1)
    expect(db.libraryStats().total).toBe(1)
    expect(db.queryPhotos({ scope: 'all' }).items.map((p) => p.id)).toEqual([a])
    // 隐藏文件夹中的照片不参与重复聚类：剩余单张不成簇
    expect(await db.duplicatePhotoIds()).toEqual([])
    expect(db.listTags()[0].count).toBe(1)
    expect(db.listAlbums()[0].count).toBe(1)

    expect(db.restoreFolder(f2)?.path).toBe('C:\\pics\\hidden')
    expect(db.listFolders()).toHaveLength(2)
    expect(db.libraryStats().total).toBe(2)
    expect(db.queryPhotos({ scope: 'all' }).total).toBe(2)
    expect((await db.duplicatePhotoIds()).sort((x, y) => x - y)).toEqual(
      [a, b].sort((x, y) => x - y),
    )
  })
})

describe('相机/方向筛选与智能相册颜色（FEAT-20）', () => {
  const ids = (r: { items: { id: number }[] }): number[] => r.items.map((p) => p.id)

  function camSetup(): { portraitId: number; landscapeId: number } {
    const f = newFolder('C:\\pics')
    const portraitId = seed(f, 'portrait-1')
    db.setPhotoDimsAndDate(portraitId, 80, 120, null)
    const landscapeId = seed(f, 'landscape-1')
    db.setPhotoDimsAndDate(landscapeId, 120, 80, null)
    return { portraitId, landscapeId }
  }

  it('方向筛选按显示宽高（横/竖），无尺寸行被排除', () => {
    const { portraitId, landscapeId } = camSetup()
    expect(ids(db.queryPhotos({ scope: 'all', orientation: 'portrait' }))).toEqual([portraitId])
    expect(ids(db.queryPhotos({ scope: 'all', orientation: 'landscape' }))).toEqual([landscapeId])
  })

  it('相机精确筛选；智能相册条件经 parseSmartQuery 透传', () => {
    camSetup()
    const f = newFolder('C:\\pics')
    const id = seed(f, 'cam-1')
    db.setPhotoDimsAndDate(id, 120, 80, null) // 横幅
    db.setPhotoCamera(id, 'Canon EOS R6')
    expect(ids(db.queryPhotos({ scope: 'all', camera: 'Canon EOS R6' }))).toEqual([id])
    expect(db.queryPhotos({ scope: 'all', camera: 'Canon' }).total).toBe(0)

    const sa = db.createSmartAlbum('R6 精选', { camera: 'Canon EOS R6', orientation: 'landscape' })
    expect(ids(db.queryPhotos({ scope: 'smart', scopeId: sa }))).toEqual([id])
  })

  it('setSmartAlbumColor 写入色点并可回读', () => {
    const sa = db.createSmartAlbum('有色的相册', { minRating: 5 })
    db.setSmartAlbumColor(sa, '#e0533d')
    expect(db.listSmartAlbums().find((a) => a.id === sa)?.color).toBe('#e0533d')
    db.setSmartAlbumColor(sa, null)
    expect(db.listSmartAlbums().find((a) => a.id === sa)?.color).toBeNull()
  })
})

describe('精确重复（FEAT-25）', () => {
  it('内容哈希相同的可见照片聚为一簇（哈希大小写归一），缺失/已删行退出', () => {
    const f1 = newFolder('C:\\pics')
    const f2 = newFolder('C:\\pics2')
    const a = seed(f1, 'a')
    const b = seed(f1, 'b')
    const c = seed(f2, 'c')
    const d = seed(f1, 'd')
    db.setPhotoContentHash(a, 'AA')
    db.setPhotoContentHash(b, 'aa')
    db.setPhotoContentHash(c, 'aa')
    db.setPhotoContentHash(d, 'bb')
    expect(db.exactDuplicateClusters()).toEqual([[a, b, c]])

    // 缺失行退出；簇内只剩 2 张仍然成簇
    db.updatePhotoFileFields(b, { missing: 1 })
    expect(db.exactDuplicateClusters()).toEqual([[a, c]])
    // 软删行退出；不足 2 张时不再出现在重复视图
    db.softDeletePhotos([c])
    expect(db.exactDuplicateClusters()).toEqual([])
    // 还原后与缺失恢复：簇回到 3 张，且 id 顺序稳定
    db.restorePhotos([c])
    db.updatePhotoFileFields(b, { missing: 0 })
    expect(db.exactDuplicatePhotoIds()).toEqual([a, b, c])
  })

  it('已移除资料库文件夹中的照片不参与精确重复', () => {
    const f1 = newFolder('C:\\pics')
    const f2 = newFolder('C:\\other')
    const a = seed(f1, 'a')
    const b = seed(f2, 'b')
    db.setPhotoContentHash(a, 'aa')
    db.setPhotoContentHash(b, 'aa')
    expect(db.exactDuplicateClusters()).toEqual([[a, b]])
    db.softRemoveFolder(f2)
    expect(db.exactDuplicateClusters()).toEqual([])
  })

  it('文件字段变化会把内容哈希置空，等待重新入队补算', () => {
    const f1 = newFolder('C:\\pics')
    const a = seed(f1, 'a')
    db.setPhotoContentHash(a, 'aa')
    expect(db.listPhotosForContentHash()).toEqual([])
    db.updatePhotoFileFields(a, { mtime: 123 })
    expect(db.listPhotosForContentHash().map((r) => r.id)).toEqual([a])
  })
})

describe('批量元数据（FEAT-26）', () => {
  it('未提供的字段保持不变；标题/描述参与检索', () => {
    const f1 = newFolder('C:\\pics')
    const a = seed(f1, 'a')
    const b = seed(f1, 'b')
    db.batchUpdateMeta([a, b], { title: '统一标题', description: '批量备注' })
    expect(db.getPhotoRecord(a)?.title).toBe('统一标题')
    expect(db.queryPhotos({ scope: 'all', keyword: '统一标题' }).total).toBe(2)

    // 只改描述：标题不得被清空
    db.batchUpdateMeta([a], { description: '仅描述' })
    const rec = db.getPhotoRecord(a)
    expect(rec?.title).toBe('统一标题')
    expect(rec?.description).toBe('仅描述')
  })

  it('拍摄时间写入驱动时间线排序，置空后回落导入时间', () => {
    const f1 = newFolder('C:\\pics')
    const a = seed(f1, 'a', { importedAt: 5000 })
    const b = seed(f1, 'b', { importedAt: 2000 })
    db.batchUpdateMeta([a], { takenAt: 1000 })
    expect(db.queryPhotos({ scope: 'all', sort: 'taken', dir: 'asc' }).items[0].id).toBe(a)
    db.batchUpdateMeta([a], { takenAt: 99_999 })
    expect(db.queryPhotos({ scope: 'all', sort: 'taken', dir: 'asc' }).items[0].id).toBe(b)
    db.batchUpdateMeta([a], { takenAt: null })
    expect(db.getPhotoRecord(a)?.taken_at).toBeNull()
  })
})

describe('逐组复核（F4）', () => {
  it('返回完整成员行与推荐保留项（体积最大优先），按簇分页且 total 为簇数', async () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'ra', { size: 100 })
    const b = seed(f, 'rb', { size: 900 })
    const c = seed(f, 'rc', { size: 300 })
    const d = seed(f, 'rd', { size: 10 }) // 单张不成簇
    db.setPhotoContentHash(a, 'h1')
    db.setPhotoContentHash(b, 'h1')
    db.setPhotoContentHash(c, 'h1')
    db.setPhotoContentHash(d, 'h2')

    const page = await db.duplicateReviewPage('exact', 0, 100)
    expect(page.total).toBe(1)
    expect(page.clusters).toHaveLength(1)
    expect(page.clusters[0].keeper).toBe(b)
    expect(page.clusters[0].photos.map((p) => p.id)).toEqual([a, b, c])
    // 复核瓦片直接取缩略图：行必须带 thumb 字段（不是精简行）
    expect(page.clusters[0].photos[0].thumb_ts).toBeTypeOf('number')

    // 翻页越过末尾：无簇但总数仍为 1
    const empty = await db.duplicateReviewPage('exact', 1, 100)
    expect(empty.total).toBe(1)
    expect(empty.clusters).toEqual([])
  })

  it('多簇时按簇分页，只返回当前页的簇', async () => {
    const f = newFolder('C:\\pics')
    const a1 = seed(f, 'pa1', { size: 10 })
    const a2 = seed(f, 'pa2', { size: 20 })
    const b1 = seed(f, 'pb1', { size: 30 })
    const b2 = seed(f, 'pb2', { size: 40 })
    db.setPhotoContentHash(a1, 'x1')
    db.setPhotoContentHash(a2, 'x1')
    db.setPhotoContentHash(b1, 'x2')
    db.setPhotoContentHash(b2, 'x2')

    const page = await db.duplicateReviewPage('exact', 0, 1)
    expect(page.total).toBe(2)
    expect(page.clusters).toHaveLength(1)
    expect(page.clusters[0].photos.map((p) => p.id)).toEqual([a1, a2])
  })
})

describe('相册封面（F3）', () => {
  const cover = (albumId: number): { id: number | null | undefined; custom: number | null | undefined } => {
    const a = db.listAlbums().find((x) => x.id === albumId)
    return { id: a?.cover_id, custom: a?.cover_photo_id }
  }

  it('指定封面优先于第一张；取消后回落；非成员与已删封面自动回落', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'cover-a')
    const b = seed(f, 'cover-b')
    const album = db.createAlbum('封面测试', null)
    db.batchAlbum([a, b], album)

    // 未指定：回落相册内第一张（最小成员 id）
    expect(cover(album)).toEqual({ id: a, custom: null })
    db.setAlbumCover(album, b)
    expect(cover(album)).toEqual({ id: b, custom: b })

    // 取消自定义 → 回落第一张
    db.setAlbumCover(album, null)
    expect(cover(album)).toEqual({ id: a, custom: null })

    // 指定非成员：不生效，但仍记录设定（读取回落）
    db.setAlbumCover(album, 999_999)
    expect(cover(album).id).toBe(a)

    // 指定的封面被软删：回落第一张；还原后恢复自定义封面
    db.setAlbumCover(album, b)
    db.softDeletePhotos([b])
    expect(cover(album).id).toBe(a)
    db.restorePhotos([b])
    expect(cover(album).id).toBe(b)
  })
})

describe('资料库文件夹重新定位', () => {
  it('新根前缀替换旧根，保留 id / 标签 / 星级 / 相册，检索文本跟随文件夹名', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'a', { rating: 5 })
    seed(f, 'b')
    const tag = db.createTag('人像', null)
    db.setPhotoTags(a, [tag.id])
    const album = db.createAlbum('精选', null)
    db.batchAlbum([a], album)

    const r = db.relocateFolder(f, 'D:\\new')
    expect(r.updated).toBe(2)
    expect(r.previousPath).toBe('C:\\pics')

    // 路径按新根重写，id 与全部关联关系保留
    const rows = db.queryPhotos({ scope: 'folder', scopeId: f }).items
    expect(rows.map((p) => p.path).sort()).toEqual(['D:\\new\\a.jpg', 'D:\\new\\b.jpg'])
    expect(rows.some((p) => p.id === a)).toBe(true)
    const rec = db.getPhotoRecord(a)!
    expect(rec.rating).toBe(5)
    expect(rec.tags.map((t) => t.name)).toEqual(['人像'])
    expect(rec.albums.map((al) => al.name)).toEqual(['精选'])
    expect(db.listFolders().find((x) => x.id === f)?.name).toBe('new')

    // 文件夹名参与检索文本：新名可命中，旧名不再命中
    expect(db.queryPhotos({ scope: 'all', keyword: 'new' }).total).toBe(2)
    expect(db.queryPhotos({ scope: 'all', keyword: 'pics' }).total).toBe(0)
  })

  it('目标路径已被其它资料库占用时报错，且不修改任何行', () => {
    const f = newFolder('C:\\pics')
    newFolder('D:\\taken')
    const a = seed(f, 'a')

    expect(() => db.relocateFolder(f, 'D:\\TAKEN')).toThrow('该路径已被其它资料库文件夹占用')
    expect(db.getPhotoRow(a)?.path).toBe('C:\\pics\\a.jpg')
    expect(db.listFolders().find((x) => x.id === f)?.path).toBe('C:\\pics')
  })

  it('目标与原路径相同（大小写不敏感）时视为无变化', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'a')

    expect(db.relocateFolder(f, 'c:\\PICS').updated).toBe(0)
    expect(db.getPhotoRow(a)?.path).toBe('C:\\pics\\a.jpg')
    expect(db.listFolders().find((x) => x.id === f)?.path).toBe('C:\\pics')
  })
})

describe('视频行不参与照片专属补算', () => {
  it('感知哈希 / GPS / 内容哈希的待处理清单排除视频，照片不受影响', () => {
    const f = newFolder('C:\\pics')
    const img = db.insertPhoto({
      folder_id: f,
      path: 'C:\\pics\\a.jpg',
      name: 'a.jpg',
      ext: 'jpg',
      size: 1,
      mtime: 1,
      imported_at: Date.now(),
    })
    const vid = db.insertPhoto({
      folder_id: f,
      path: 'C:\\pics\\b.mp4',
      name: 'b.mp4',
      ext: 'mp4',
      size: 1,
      mtime: 1,
      imported_at: Date.now(),
    })

    expect(db.listPhotosForPhash().map((r) => r.id)).toEqual([img])
    expect(db.listPhotoIdsForExifBackfill()).toEqual([img])
    expect(db.listPhotosForContentHash().map((r) => r.id)).toEqual([img])
    expect(vid).not.toBe(img)
  })
})

describe('拍摄参数筛选（镜头 / 焦距 / 光圈 / ISO）', () => {
  it('镜头精确匹配与焦距/光圈/ISO 范围筛选；无 EXIF 的行不参与范围条件', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'a')
    const b = seed(f, 'b')
    const c = seed(f, 'c')
    db.setPhotoCaptureMeta(a, { lens: 'RF85mm F1.2 L', focal: 85, aperture: 1.2, iso: 100 })
    db.setPhotoCaptureMeta(b, { lens: 'RF24-70mm F2.8 L', focal: 50, aperture: 2.8, iso: 800 })

    const ids = (q: Parameters<typeof db.queryPhotos>[0]): number[] =>
      db.queryPhotos({ ...q, scope: 'all' }).items.map((p) => p.id)

    expect(ids({ scope: 'all', lens: 'RF85mm F1.2 L' })).toEqual([a])
    expect(ids({ scope: 'all', minFocal: 70 })).toEqual([a])
    expect(ids({ scope: 'all', maxFocal: 60 })).toEqual([b])
    expect(ids({ scope: 'all', maxAperture: 2 })).toEqual([a])
    expect(ids({ scope: 'all', maxIso: 400 })).toEqual([a])
    // c 无拍摄参数：不命中任何范围条件，但参与无条件下查询
    expect(ids({ scope: 'all' }).sort()).toEqual([a, b, c])
  })

  it('智能相册可保存并执行拍摄参数条件；非法值在解析时丢弃且不报错', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'a', { rating: 5 })
    db.setPhotoCaptureMeta(a, { lens: 'RF85mm F1.2 L', focal: 85, aperture: 1.2, iso: 100 })

    const sa = db.createSmartAlbum('85mm 大光圈', {
      lens: 'RF85mm F1.2 L',
      minFocal: 70,
      maxFocal: 100,
      maxAperture: 2,
      maxIso: 400,
    })
    const r = db.queryPhotos({ scope: 'smart', scopeId: sa })
    expect(r.total).toBe(1)
    expect(r.items[0].id).toBe(a)

    // 条件隔离：相册未保存镜头条件时，外部传入的镜头条件不得串入
    const plain = db.createSmartAlbum('仅星级', { minRating: 1 })
    expect(db.queryPhotos({ scope: 'smart', scopeId: plain, lens: '不存在的镜头' }).total).toBe(1)

    const dirty = db.createSmartAlbum('脏条件', {
      minFocal: -1,
      maxFocal: 99_999,
      maxAperture: 0,
      maxIso: Number.NaN,
    } as never)
    expect(() => db.queryPhotos({ scope: 'smart', scopeId: dirty })).not.toThrow()
  })

  it('统计分布返回镜头 TOP-N', () => {
    const f = newFolder('C:\\pics')
    const a = seed(f, 'a')
    seed(f, 'b')
    db.setPhotoCaptureMeta(a, { lens: 'RF85mm F1.2 L', focal: 85, aperture: 1.2, iso: 100 })

    expect(db.libraryDistribution().byLens).toEqual([{ name: 'RF85mm F1.2 L', count: 1 }])
  })
})

describe('单张照片相似检索（similar）', () => {
  it('按汉明距离升序返回近邻，排除自身与超阈值；querySimilar 数量与顺序一致', () => {
    const f = newFolder('C:\\pics')
    const base = seed(f, 'similar-base')
    const near = seed(f, 'similar-near')
    const mid = seed(f, 'similar-mid')
    seed(f, 'similar-far')
    db.setPhotoPhash(base, 0, 0)
    db.setPhotoPhash(near, 1, 0) // 距离 1
    db.setPhotoPhash(mid, 0b111, 0) // 距离 3
    const farId = db.queryPhotos({ scope: 'all' }).items.find((p) => p.name === 'similar-far.jpg')!.id
    db.setPhotoPhash(farId, 0xffffffff, 0xffffffff) // 距离 64 > 阈值

    expect(db.similarPhotoIds(base)).toEqual([near, mid])
    const r = db.querySimilar({ scopeId: base })
    expect(r.total).toBe(2)
    expect(r.items.map((p) => p.id)).toEqual([near, mid])
    // 基准照片无哈希：返回空（不误报全库）
    const noHash = seed(f, 'similar-nohash')
    expect(db.similarPhotoIds(noHash)).toEqual([])
  })

  it('镜像照片（水平翻转哈希相同）同样命中；颜色差异过大的近邻被排除', () => {
    const f = newFolder('C:\\pics')
    const base = seed(f, 'mirror-base')
    const baseLo = 0xf0f0f0f0
    const baseHi = 0x0f0f0f0f
    db.setPhotoPhash(base, baseLo, baseHi)
    const flip = flopDhash(baseLo, baseHi)
    expect(hamming64({ lo: baseLo, hi: baseHi }, flip)).toBeGreaterThan(6)

    const mirror = seed(f, 'mirror')
    db.setPhotoPhash(mirror, flip.lo, flip.hi)
    expect(db.similarPhotoIds(base)).toContain(mirror)

    // 颜色差过大：主哈希相同但（双方都有颜色均值时）按拆簇口径排除
    const red = seed(f, 'color-red')
    const green = seed(f, 'color-green')
    db.setPhotoPhash(red, 0, 0)
    db.setPhotoPhashExtra(red, 0, 0, 0xff0000)
    db.setPhotoPhash(green, 0, 0)
    db.setPhotoPhashExtra(green, 0, 0, 0x00ff00)
    expect(db.similarPhotoIds(red)).not.toContain(green)
  })
})
