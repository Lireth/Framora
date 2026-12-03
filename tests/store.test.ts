import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhotoLite } from '@shared/types'

/** 渲染层数据层测试（O7）：store 在 node 环境即可测——不渲染组件，只验证状态机 */
const apiMock = vi.hoisted(() => ({
  queryPhotos: vi.fn(),
  queryPhotoIds: vi.fn(),
  librarySummary: vi.fn(),
  peekUndo: vi.fn(),
  performUndo: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  info: vi.fn(),
}))

vi.mock('../src/renderer/src/lib/api', () => ({ api: apiMock, onEvent: vi.fn() }))

import {
  emptyFilters,
  filtersToSmartQuery,
  hasSmartQueryCondition,
  photoIndexOf,
  useStore,
  type Filters
} from '../src/renderer/src/store'

function photo(id: number, patch: Partial<PhotoLite> = {}): PhotoLite {
  return {
    id,
    path: `C:/lib/${id}.jpg`,
    name: `${id}.jpg`,
    ext: 'jpg',
    size: 1000,
    folder_id: 1,
    rating: 0,
    width: 100,
    height: 100,
    taken_at: null,
    imported_at: id,
    thumb_status: 0,
    thumb_ts: 0,
    missing: 0,
    orientation: 0,
    ...patch,
  }
}

const initial = useStore.getState()

beforeEach(() => {
  useStore.setState(initial, true)
  vi.resetAllMocks()
})

describe('photoIndexOf', () => {
  it('按数组建立 id→下标映射，null / 不存在返回 -1', () => {
    const list = [photo(5), photo(9)]
    expect(photoIndexOf(list, 9)).toBe(1)
    expect(photoIndexOf(list, 5)).toBe(0)
    expect(photoIndexOf(list, 1)).toBe(-1)
    expect(photoIndexOf(list, null)).toBe(-1)
  })
})

describe('选择模型', () => {
  it('范围选择以锚点为起点补齐区间（含两端）', () => {
    useStore.setState({
      photos: [1, 2, 3, 4, 5].map((i) => photo(i)),
      anchorId: 2,
      selection: new Set([2]),
    })
    useStore.getState().toggleSelect(4, { range: true })
    expect([...useStore.getState().selection].sort()).toEqual([2, 3, 4])
  })

  it('additive 为切换语义，并更新锚点', () => {
    useStore.setState({ photos: [photo(1), photo(2)] })
    useStore.getState().toggleSelect(2, { additive: true })
    expect([...useStore.getState().selection]).toEqual([2])
    expect(useStore.getState().anchorId).toBe(2)
    useStore.getState().toggleSelect(2, { additive: true })
    expect([...useStore.getState().selection]).toEqual([])
  })

  it('普通点击清空既有选择，仅保留目标项', () => {
    useStore.setState({ photos: [photo(1), photo(2)], selection: new Set([1, 2]) })
    useStore.getState().toggleSelect(1)
    expect([...useStore.getState().selection]).toEqual([1])
  })

  it('全选以主进程返回的完整 id 集为准（不受已加载分页限制）', async () => {
    apiMock.queryPhotoIds.mockResolvedValueOnce([1, 2, 3, 4, 5])
    await useStore.getState().selectAll()
    expect([...useStore.getState().selection].sort()).toEqual([1, 2, 3, 4, 5])
    expect(useStore.getState().anchorId).toBeNull()
  })
})

describe('查询与分页', () => {
  it('同条件刷新保持已加载深度，条件变化才回首页（O11）', async () => {
    apiMock.queryPhotos.mockResolvedValueOnce({ items: [photo(1)], total: 1 })
    await useStore.getState().refreshPhotos()
    expect(apiMock.queryPhotos).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 500 }))

    // 模拟已翻到第 3 页
    const loaded = Array.from({ length: 1200 }, (_, i) => photo(i + 1))
    useStore.setState({ photos: loaded, total: 1200 })
    apiMock.queryPhotos.mockResolvedValueOnce({ items: loaded, total: 1200 })
    await useStore.getState().refreshPhotos()
    expect(apiMock.queryPhotos).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1200 }))

    // 过滤条件变化：回到首页大小
    useStore.setState({ keyword: '写真' })
    apiMock.queryPhotos.mockResolvedValueOnce({ items: [photo(1)], total: 1 })
    await useStore.getState().refreshPhotos()
    expect(apiMock.queryPhotos).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 500 }))
  })

  it('补页按 id 去重后拼接，并更新 hasMore', async () => {
    useStore.setState({ photos: [photo(1), photo(2)], total: 3, hasMore: true })
    apiMock.queryPhotos.mockResolvedValueOnce({ items: [photo(2), photo(3)], total: 3 })
    await useStore.getState().loadMorePhotos()
    const s = useStore.getState()
    expect(s.photos.map((p) => p.id)).toEqual([1, 2, 3])
    expect(s.hasMore).toBe(false)
    expect(apiMock.queryPhotos).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 2 }))
  })

  it('查询失败进入可重试错误态而非误导性空态', async () => {
    apiMock.queryPhotos.mockRejectedValueOnce(new Error('查询失败'))
    await useStore.getState().refreshPhotos()
    expect(useStore.getState().photosError).toBe('查询失败')
    expect(useStore.getState().loading).toBe(false)
  })
})

describe('筛选提交去重', () => {
  it('条件未变化时不重复发起查询（短词逐行匹配不被相同条件重复触发）', () => {
    apiMock.queryPhotos.mockResolvedValue({ items: [], total: 0 })
    useStore.setState({ keyword: '日落' })
    // Enter/失焦重复提交同一关键词：查询条件未变，不再走一次主进程查询
    useStore.getState().setFilter({ keyword: '日落' })
    expect(apiMock.queryPhotos).not.toHaveBeenCalled()

    useStore.getState().setFilter({ keyword: '日落海' })
    expect(apiMock.queryPhotos).toHaveBeenCalledTimes(1)
  })
})

describe('库摘要刷新（O12）', () => {
  it('侧栏刷新只发一次 summary 调用，并整体落库', async () => {
    apiMock.librarySummary.mockResolvedValueOnce({
      folders: [],
      tags: [],
      albums: [],
      smartAlbums: [],
      stats: { total: 7, missing: 1, untagged: 2, trash: 3 }
    })
    await useStore.getState().refreshLibrary()
    expect(apiMock.librarySummary).toHaveBeenCalledTimes(1)
    expect(useStore.getState().stats).toEqual({ total: 7, missing: 1, untagged: 2, trash: 3 })
  })
})

describe('缩略图事件切片（OPT-41）', () => {
  it('事件 32ms 合批后写入独立切片，并重算待生成计数', () => {
    vi.useFakeTimers()
    try {
      useStore.setState({ photos: [photo(1), photo(2)] })
      useStore.getState().applyThumbEvents([
        { id: 1, status: 'ok' },
        { id: 2, status: 'fail' },
      ])
      // 合批窗口内不落状态，避免导入期逐条重渲染
      expect(useStore.getState().thumbStatus.size).toBe(0)
      vi.advanceTimersByTime(40)
      expect(useStore.getState().thumbStatus.get(1)?.status).toBe(1)
      expect(useStore.getState().thumbStatus.get(2)?.status).toBe(2)
      expect(useStore.getState().pendingThumbCount).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('patch 缩略图状态时丢弃同 id 的事件覆盖，避免旧事件压过行值', () => {
    useStore.setState({
      photos: [photo(1), photo(2)],
      thumbStatus: new Map([
        [1, { status: 1, ts: 5 }],
        [2, { status: 1, ts: 6 }],
      ]),
    })
    useStore.getState().patchPhotos([1], { thumb_status: 0 })
    expect(useStore.getState().thumbStatus.has(1)).toBe(false)
    expect(useStore.getState().thumbStatus.has(2)).toBe(true)
    expect(useStore.getState().photos[0].thumb_status).toBe(0)
  })
})

describe('查看器与导航', () => {
  it('方向键导航按列数换算行列位移', () => {
    useStore.setState({
      photos: Array.from({ length: 12 }, (_, i) => photo(i + 1)),
      gridCols: 4,
      anchorId: 1,
      selection: new Set([1]),
    })
    useStore.getState().navigateGrid(1, 0)
    expect(useStore.getState().anchorId).toBe(2)
    useStore.getState().navigateGrid(0, 1)
    expect(useStore.getState().anchorId).toBe(6)
  })

  it('幻灯片在末张回绕到首张', () => {
    useStore.setState({ photos: [photo(1), photo(2)], activeId: 2 })
    useStore.getState().slideshowNext()
    expect(useStore.getState().activeId).toBe(1)
  })
})

describe('提示去重', () => {
  it('同类型同文案不重复堆叠（OPT-49）', () => {
    useStore.getState().toast('error', '保存失败')
    useStore.getState().toast('error', '保存失败')
    expect(useStore.getState().toasts).toHaveLength(1)
    useStore.getState().toast('success', '保存失败')
    expect(useStore.getState().toasts).toHaveLength(2)
  })
})

describe('筛选模型（O9）', () => {
  const base = (): Filters => ({
    scope: 'all',
    scopeId: undefined,
    ...emptyFilters(),
    sort: 'taken',
    dir: 'desc'
  })

  it('emptyFilters 每次返回独立数组，清除筛选不共享可变引用', () => {
    const a = emptyFilters()
    const b = emptyFilters()
    expect(a).toEqual(b)
    expect(a.tagIds).not.toBe(b.tagIds)
    expect(a.folderIds).not.toBe(b.folderIds)
  })

  it('作用域归属并入组合条件，相机 / 方向条件原样保留', () => {
    const q = filtersToSmartQuery({
      ...base(),
      scope: 'tag',
      scopeId: 7,
      keyword: '  写真 ',
      tagIds: [3],
      albumIds: [1],
      folderIds: [2],
      camera: 'Canon EOS R5',
      orientation: 'portrait'
    })
    expect(q).toEqual({
      keyword: '写真',
      camera: 'Canon EOS R5',
      orientation: 'portrait',
      sort: 'taken',
      dir: 'desc',
      tagIds: [3, 7],
      albumIds: [1],
      folderIds: [2]
    })
  })

  it('仅未加标签与标签条件互斥：勾选后不再携带 tagIds', () => {
    const q = filtersToSmartQuery({ ...base(), untagged: true, tagIds: [1, 2] })
    expect(q.untagged).toBe(true)
    expect(q.tagIds).toBeUndefined()
  })

  it('未加标签作用域同样映射为 untagged 条件', () => {
    expect(filtersToSmartQuery({ ...base(), scope: 'untagged' }).untagged).toBe(true)
  })

  it('仅有相机 / 方向也算有效条件（此前被误判为空）', () => {
    expect(hasSmartQueryCondition(filtersToSmartQuery({ ...base(), camera: 'X' }))).toBe(true)
    expect(
      hasSmartQueryCondition(filtersToSmartQuery({ ...base(), orientation: 'landscape' }))
    ).toBe(true)
    expect(hasSmartQueryCondition(filtersToSmartQuery(base()))).toBe(false)
  })

  it('拍摄参数条件映射为数值并参与有效条件判定（v20）', () => {
    const q = filtersToSmartQuery({
      ...base(),
      lens: 'RF85mm F1.2 L',
      minFocal: '70',
      maxFocal: '100',
      maxAperture: '2.8',
      maxIso: '400'
    })
    expect(q.lens).toBe('RF85mm F1.2 L')
    expect(q.minFocal).toBe(70)
    expect(q.maxFocal).toBe(100)
    expect(q.maxAperture).toBe(2.8)
    expect(q.maxIso).toBe(400)
    expect(hasSmartQueryCondition(q)).toBe(true)
    // 仅焦距条件同样算有效条件
    expect(hasSmartQueryCondition(filtersToSmartQuery({ ...base(), minFocal: '50' }))).toBe(true)
  })
})

describe('相似照片视图（similar）', () => {
  it('以基准照片 id 作为 scopeId 发起查询，并清空既有选择', () => {
    apiMock.queryPhotos.mockResolvedValueOnce({ items: [], total: 0 })
    useStore.setState({ selection: new Set([1]), anchorId: 1 })

    useStore.getState().setScope('similar', 42)

    expect(apiMock.queryPhotos).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'similar', scopeId: 42 })
    )
    expect(useStore.getState().scope).toBe('similar')
    expect(useStore.getState().selection.size).toBe(0)
    expect(useStore.getState().anchorId).toBeNull()
  })
})
