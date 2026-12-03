import { describe, expect, it } from 'vitest'
import {
  DEFAULT_EXPORT_OPTIONS,
  parseExportOptions,
  serializeExportOptions,
} from '../src/renderer/src/lib/exportOptions'

describe('导出设置持久化解析（exportOptions）', () => {
  it('null / 损坏 JSON / 非对象回落默认', () => {
    expect(parseExportOptions(null)).toEqual(DEFAULT_EXPORT_OPTIONS)
    expect(parseExportOptions('{bad')).toEqual(DEFAULT_EXPORT_OPTIONS)
    expect(parseExportOptions('[1,2]')).toEqual(DEFAULT_EXPORT_OPTIONS)
    expect(parseExportOptions('"x"')).toEqual(DEFAULT_EXPORT_OPTIONS)
  })

  it('往返保存与读取保持一致（含 Logo 开关）', () => {
    const v = {
      ...DEFAULT_EXPORT_OPTIONS,
      fmt: 'webp' as const,
      quality: 80,
      maxSide: 2048,
      wmImage: true,
      wmPos: 'center' as const,
      wmText: '',
    }
    expect(parseExportOptions(serializeExportOptions(v))).toEqual(v)
  })

  it('非法字段逐项回落：未知格式/非法尺寸/越界数值/错误类型', () => {
    const raw = JSON.stringify({
      fmt: 'bmp',
      maxSide: 1234,
      quality: 999,
      cropAspect: -1,
      nameTemplate: 42,
      presetId: 'p1',
      wmText: 'x'.repeat(80),
      wmPos: 'left',
      wmSize: 1,
      wmOpacity: 0,
      wmImage: 'yes',
    })
    const o = parseExportOptions(raw)
    expect(o.fmt).toBe('jpeg')
    expect(o.maxSide).toBe(0)
    expect(o.quality).toBe(100)
    expect(o.cropAspect).toBe(0)
    expect(o.nameTemplate).toBe('{name}')
    expect(o.presetId).toBe('p1')
    expect(o.wmText).toHaveLength(60)
    expect(o.wmPos).toBe('br')
    expect(o.wmSize).toBe(12)
    expect(o.wmOpacity).toBe(10)
    expect(o.wmImage).toBe(false)
  })
})
