import { describe, expect, it } from 'vitest'
import { clusterGeoPhotos } from '../src/renderer/src/components/MapPanel'
import type { GeoPhoto } from '@shared/types'

/** 地点视图聚簇（finding-4）：重心改为「累计和 + 计数」增量维护后的正确性回归 */
function geo(id: number, lat: number, lon: number): GeoPhoto {
  return { id, name: `${id}.jpg`, lat, lon, thumb_ts: 0, taken_at: null }
}

describe('地点视图聚簇（增量重心）', () => {
  it('同网格内的照片聚为一簇，重心为成员均值', () => {
    const list = [geo(1, 31.1, 121.1), geo(2, 31.6, 121.6), geo(3, 31.9, 121.9)]
    const clusters = clusterGeoPhotos(list)

    expect(clusters).toHaveLength(1)
    expect(clusters[0].items.map((p) => p.id)).toEqual([1, 2, 3])
    expect(clusters[0].lat).toBeCloseTo((31.1 + 31.6 + 31.9) / 3, 10)
    expect(clusters[0].lon).toBeCloseTo((121.1 + 121.6 + 121.9) / 3, 10)
  })

  it('不同网格分开聚簇；单张簇重心即自身坐标', () => {
    const clusters = clusterGeoPhotos([geo(1, 31.1, 121.1), geo(2, -33.9, 151.2)])

    expect(clusters).toHaveLength(2)
    const byId = new Map(clusters.map((c) => [c.items[0].id, c]))
    expect(byId.get(1)?.lat).toBe(31.1)
    expect(byId.get(1)?.lon).toBe(121.1)
    expect(byId.get(2)?.lat).toBe(-33.9)
    expect(byId.get(2)?.lon).toBe(151.2)
  })

  it('万级同网格照片：重心与逐簇重算一致，成员完整保留', () => {
    const list = Array.from({ length: 20000 }, (_, i) =>
      geo(i + 1, 30 + (i % 100) / 100, 120 + (i % 100) / 100)
    )
    const clusters = clusterGeoPhotos(list)

    expect(clusters).toHaveLength(1)
    expect(clusters[0].items).toHaveLength(20000)
    const expectedLat = list.reduce((n, p) => n + p.lat, 0) / list.length
    const expectedLon = list.reduce((n, p) => n + p.lon, 0) / list.length
    expect(clusters[0].lat).toBeCloseTo(expectedLat, 10)
    expect(clusters[0].lon).toBeCloseTo(expectedLon, 10)
  })
})
