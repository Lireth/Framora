import { describe, expect, it } from 'vitest'
import path from 'node:path'
import {
  findOwnerFolder,
  parsePresets,
  pickKeeper,
  relocatedPath,
  sanitizeAdjustments,
  selectRedundantRows,
  type RedundantRow,
} from '../src/main/ipcLogic'
import type { FolderInfo } from '@shared/types'

function folder(id: number, p: string, name = p): FolderInfo {
  return { id, path: p, name, count: 0, added_at: 0 }
}

describe('sanitizeAdjustments', () => {
  it('越界值钳制到合法区间', () => {
    expect(
      sanitizeAdjustments({
        brightness: 300,
        contrast: -300,
        saturation: 50,
        temperature: -100,
        tint: 100,
        sharpen: 999,
      })
    ).toEqual({
      brightness: 100,
      contrast: -100,
      saturation: 50,
      temperature: -100,
      tint: 100,
      sharpen: 100,
    })
  })

  it('非数值 / NaN / Infinity 一律视为未设置', () => {
    const a = sanitizeAdjustments({
      brightness: '10' as never,
      contrast: Number.NaN,
      saturation: Number.POSITIVE_INFINITY,
      temperature: null as never,
      tint: undefined,
      sharpen: 0,
    })
    expect(a).toEqual({
      brightness: undefined,
      contrast: undefined,
      saturation: undefined,
      temperature: undefined,
      tint: undefined,
      sharpen: 0,
    })
  })

  it('缺省输入返回全 undefined（不写入任何非零调整）', () => {
    expect(sanitizeAdjustments(undefined)).toEqual({
      brightness: undefined,
      contrast: undefined,
      saturation: undefined,
      temperature: undefined,
      tint: undefined,
      sharpen: undefined,
    })
  })
})

describe('parsePresets', () => {
  it('空值 / 损坏 JSON / 非数组返回空列表且不抛错', () => {
    expect(parsePresets(null)).toEqual([])
    expect(parsePresets('')).toEqual([])
    expect(parsePresets('{')).toEqual([])
    expect(parsePresets('{"id":"a"}')).toEqual([])
    expect(parsePresets('null')).toEqual([])
  })

  it('逐条丢弃非法条目，保留合法条目并钳制调整参数', () => {
    const raw = JSON.stringify([
      { id: 'a', name: '暖调', adjust: { brightness: 500, tint: -20 } },
      { id: 2, name: '非法 id' },
      { id: 'c', name: '   ' },
      { id: 'd', name: '冷调', adjust: { saturation: 10 } },
      null,
    ])
    expect(parsePresets(raw)).toEqual([
      { id: 'a', name: '暖调', adjust: { brightness: 100, tint: -20 } },
      { id: 'd', name: '冷调', adjust: { saturation: 10 } },
    ])
  })
})

describe('findOwnerFolder', () => {
  const root = path.resolve('C:/library')
  const nested = path.resolve('C:/library/2024')
  const folders = [folder(1, root), folder(2, nested)]

  it('精确命中根目录与嵌套目录', () => {
    expect(findOwnerFolder(root, folders)?.id).toBe(1)
    expect(findOwnerFolder(nested, folders)?.id).toBe(2)
  })

  it('最长前缀优先（嵌套根中的文件归嵌套根）', () => {
    expect(findOwnerFolder(path.join(nested, 'a.jpg'), folders)?.id).toBe(2)
    expect(findOwnerFolder(path.join(root, 'b.jpg'), folders)?.id).toBe(1)
  })

  it('大小写不敏感（Windows FS 语义）', () => {
    const upper = path.join(nested, 'A.JPG').toUpperCase()
    expect(findOwnerFolder(upper, folders)?.id).toBe(2)
  })

  it('共享前缀的兄弟目录不算命中（C:\\library-evil 不属于 C:\\library）', () => {
    expect(findOwnerFolder(path.resolve('C:/library-evil/a.jpg'), folders)).toBeNull()
  })

  it('库外路径返回 null', () => {
    expect(findOwnerFolder(path.resolve('D:/other/a.jpg'), folders)).toBeNull()
    expect(findOwnerFolder(path.resolve('C:/library/a.jpg'), [])).toBeNull()
  })
})

describe('pickKeeper（F4 逐组复核的推荐保留项）', () => {
  it('best 取体积最大；oldest 取最早导入', () => {
    const rows = [
      { id: 1, size: 50, imported_at: 100 },
      { id: 2, size: 100, imported_at: 900 },
    ]
    expect(pickKeeper(rows, 'best').id).toBe(2)
    expect(pickKeeper(rows, 'oldest').id).toBe(1)
  })

  it('best 体积并列时取更早导入，再并列取 id 小者', () => {
    const sameSize = [
      { id: 3, size: 100, imported_at: 500 },
      { id: 4, size: 100, imported_at: 200 },
    ]
    expect(pickKeeper(sameSize, 'best').id).toBe(4)
    const sameAll = [
      { id: 6, size: 100, imported_at: 200 },
      { id: 5, size: 100, imported_at: 200 },
    ]
    expect(pickKeeper(sameAll, 'best').id).toBe(5)
  })
})

describe('selectRedundantRows', () => {
  const rows = new Map<number, RedundantRow>([
    [1, { id: 1, size: 100, imported_at: 300 }],
    [2, { id: 2, size: 500, imported_at: 200 }],
    [3, { id: 3, size: 100, imported_at: 100 }],
  ])

  it('best：保留体积最大的一张，其余按簇顺序返回', () => {
    expect(selectRedundantRows([[1, 2, 3]], rows, 'best')).toEqual([1, 3])
  })

  it('oldest：保留最早导入的一张', () => {
    expect(selectRedundantRows([[1, 2, 3]], rows, 'oldest')).toEqual([1, 2])
  })

  it('并列时按导入时间、再按 id 小者取胜（结果稳定）', () => {
    const tie = new Map<number, RedundantRow>([
      [7, { id: 7, size: 10, imported_at: 50 }],
      [8, { id: 8, size: 10, imported_at: 50 }],
    ])
    expect(selectRedundantRows([[8, 7]], tie, 'best')).toEqual([8])
    expect(selectRedundantRows([[8, 7]], tie, 'oldest')).toEqual([8])
  })

  it('簇内已彻底删除的 id 被跳过；有效成员不足 2 个不产生冗余', () => {
    expect(selectRedundantRows([[1, 99]], rows, 'best')).toEqual([])
    expect(selectRedundantRows([[99, 98]], rows, 'best')).toEqual([])
  })

  it('多簇结果按簇顺序拼接', () => {
    const multi = new Map<number, RedundantRow>([
      [1, { id: 1, size: 10, imported_at: 1 }],
      [2, { id: 2, size: 20, imported_at: 2 }],
      [3, { id: 3, size: 10, imported_at: 1 }],
      [4, { id: 4, size: 20, imported_at: 2 }],
    ])
    expect(selectRedundantRows([[1, 2], [3, 4]], multi, 'best')).toEqual([1, 3])
  })
})

describe('relocatedPath', () => {
  it('替换根前缀并保留相对路径（含子目录）', () => {
    expect(relocatedPath('C:\\pics', 'C:\\pics\\a.jpg', 'D:\\new')).toBe(
      path.join('D:\\new', 'a.jpg')
    )
    expect(relocatedPath('C:\\pics', 'C:\\pics\\sub\\b.jpg', 'D:\\new')).toBe(
      path.join('D:\\new', 'sub\\b.jpg')
    )
  })

  it('大小写不敏感，且兼容根路径带尾部分隔符的旧数据', () => {
    expect(relocatedPath('C:\\pics', 'c:\\PICS\\a.jpg', 'D:\\new')).toBe(
      path.join('D:\\new', 'a.jpg')
    )
    expect(relocatedPath('C:\\pics\\', 'C:\\pics\\a.jpg', 'D:\\new')).toBe(
      path.join('D:\\new', 'a.jpg')
    )
  })

  it('不属于旧根的行返回 null，不误改其它资料库的照片', () => {
    expect(relocatedPath('C:\\pics', 'C:\\other\\a.jpg', 'D:\\new')).toBeNull()
  })
})
