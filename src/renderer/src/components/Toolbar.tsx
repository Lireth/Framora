import React, { useEffect, useRef, useState } from 'react'
import { Clock, FilePlus, FolderPlus, Grid3x3, Info, LayoutGrid, Search, SlidersHorizontal, Square, Trash2, X } from 'lucide-react'
import { emptyFilters, useStore, type SortKey } from '../store'
import { api } from '../lib/api'
import { emptyTrashAction, importFilesAction, importFolderAction, selectRedundantAction } from '../lib/actions'
import { DuplicateReviewDialog } from './DuplicateReviewDialog'
import { SORT_OPTIONS } from '@shared/formats'
import {
  chipCls,
  ChipGroup,
  cn,
  ConfirmDialog,
  IconButton,
  StarRating,
  toggleId,
  useOutsideClose,
  useOverlayGuard
} from './ui'

/** 短关键词提示阈值：库规模达到该量级后，1–2 字关键词的逐行匹配才会有可感知延迟 */
const SHORT_TERM_HINT_MIN_TOTAL = 20000

function useScopeLabel(): string {
  const scope = useStore((s) => s.scope)
  const scopeId = useStore((s) => s.scopeId)
  const folders = useStore((s) => s.folders)
  const albums = useStore((s) => s.albums)
  const smartAlbums = useStore((s) => s.smartAlbums)
  const tags = useStore((s) => s.tags)
  switch (scope) {
    case 'all':
      return '全部照片'
    case 'recent':
      return '最近导入'
    case 'untagged':
      return '未加标签'
    case 'missing':
      return '缺失文件'
    case 'trash':
      return '回收站'
    case 'duplicates':
      return '疑似重复'
    case 'exact':
      return '精确重复'
    case 'similar':
      return '相似照片'
    case 'folder':
      return folders.find((f) => f.id === scopeId)?.name ?? '文件夹'
    case 'album':
      return albums.find((a) => a.id === scopeId)?.name ?? '相册'
    case 'smart':
      return smartAlbums.find((a) => a.id === scopeId)?.name ?? '智能相册'
    case 'tag':
      return `# ${tags.find((t) => t.id === scopeId)?.name ?? '标签'}`
    default:
      return '照片'
  }
}

function FilterPopover({ onClose }: { onClose: () => void }): React.JSX.Element {
  const scope = useStore((s) => s.scope)
  const dateFrom = useStore((s) => s.dateFrom)
  const dateTo = useStore((s) => s.dateTo)
  const minRating = useStore((s) => s.minRating)
  const tagIds = useStore((s) => s.tagIds)
  const albumIds = useStore((s) => s.albumIds)
  const folderIds = useStore((s) => s.folderIds)
  const untagged = useStore((s) => s.untagged)
  const camera = useStore((s) => s.camera)
  const orientation = useStore((s) => s.orientation)
  const lens = useStore((s) => s.lens)
  const minFocal = useStore((s) => s.minFocal)
  const maxFocal = useStore((s) => s.maxFocal)
  const maxAperture = useStore((s) => s.maxAperture)
  const maxIso = useStore((s) => s.maxIso)
  const tags = useStore((s) => s.tags)
  const albums = useStore((s) => s.albums)
  const folders = useStore((s) => s.folders)
  const sort = useStore((s) => s.sort)
  const dir = useStore((s) => s.dir)
  const setFilter = useStore((s) => s.setFilter)
  const ref = useRef<HTMLDivElement>(null)
  useOutsideClose(ref, onClose)
  // 打开期间进入弹层栈：全局快捷键守卫据此停用网格按键（OPT-42）
  useOverlayGuard()

  /* 组合筛选（FEAT-18）：多标签 AND、多相册/文件夹 OR，语义与智能相册条件一致 */
  const hasCombo = tagIds.length > 0 || albumIds.length > 0 || folderIds.length > 0 || untagged

  // 相机 / 镜头候选（FEAT-20、v20）：来自统计分布 TOP-N（面板短暂挂载，随开随取）
  const [cameras, setCameras] = useState<{ name: string; count: number }[]>([])
  const [lenses, setLenses] = useState<{ name: string; count: number }[]>([])
  useEffect(() => {
    let cancelled = false
    api
      .distribution()
      .then((d) => {
        if (cancelled) return
        setCameras(d.byCamera)
        setLenses(d.byLens)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div
      ref={ref}
      className="absolute right-0 top-10 z-40 max-h-[calc(100vh-64px)] w-[320px] overflow-y-auto rounded-xl border border-line bg-raised p-4 shadow-2xl animate-popIn"
    >
      <div className="space-y-3.5 text-[13px]">
        {scope === 'smart' && (
          <p className="text-[11px] leading-relaxed text-ink3">
            智能相册按其保存的条件过滤（含关键词/日期/星级/组合条件），此面板的筛选不参与计算；
            未固定排序时排序方式仍生效。
          </p>
        )}
        {scope === 'duplicates' && (
          <p className="text-[11px] leading-relaxed text-ink3">
            重复照片视图按簇排列，此面板的筛选不参与计算。
          </p>
        )}
        {scope === 'similar' && (
          <p className="text-[11px] leading-relaxed text-ink3">
            相似照片视图按与基准照片的相似度排列，此面板的筛选不参与计算。
          </p>
        )}
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">日期范围</p>
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setFilter({ dateFrom: e.target.value })}
              className="flex-1 rounded-md border border-line bg-panel px-2 py-1.5 text-xs outline-none focus:border-[var(--c-accent)]"
            />
            <span className="text-ink3">至</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setFilter({ dateTo: e.target.value })}
              className="flex-1 rounded-md border border-line bg-panel px-2 py-1.5 text-xs outline-none focus:border-[var(--c-accent)]"
            />
          </div>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">最低星级</p>
          <StarRating value={minRating} onChange={(v) => setFilter({ minRating: v })} size={17} />
        </div>
        <ChipGroup
          label="标签（同时包含全部所选）"
          action={
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-ink3">
              <input
                type="checkbox"
                checked={untagged}
                onChange={(e) =>
                  setFilter({
                    untagged: e.target.checked,
                    // 仅未加标签与标签条件互斥：勾选时清空已选标签
                    ...(e.target.checked ? { tagIds: [] } : {})
                  })
                }
                className="accent-[var(--c-accent)]"
              />
              仅未加标签
            </label>
          }
          items={tags}
          selected={tagIds}
          onToggle={(id) => setFilter({ tagIds: toggleId(tagIds, id) })}
          disabled={untagged}
          emptyText="暂无标签"
        />
        <ChipGroup
          label="相册（属于任一所选）"
          items={albums}
          selected={albumIds}
          onToggle={(id) => setFilter({ albumIds: toggleId(albumIds, id) })}
          emptyText="暂无相册"
        />
        <ChipGroup
          label="文件夹（限定在任一所选，留空为全库）"
          items={folders}
          selected={folderIds}
          onToggle={(id) => setFilter({ folderIds: toggleId(folderIds, id) })}
          emptyText="暂无资料库文件夹"
        />
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">方向（FEAT-20 按显示宽高）</p>
          <div className="flex gap-1.5">
            {(
              [
                ['', '不限'],
                ['landscape', '横幅'],
                ['portrait', '竖幅']
              ] as const
            ).map(([v, label]) => (
              <button
                key={v || 'any'}
                onClick={() => setFilter({ orientation: v })}
                className={chipCls(orientation === v)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">
            相机（来自统计解析的 TOP 机型）
          </p>
          <select
            value={camera}
            onChange={(e) => setFilter({ camera: e.target.value })}
            className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
          >
            <option value="">全部相机</option>
            {cameras.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}（{c.count}）
              </option>
            ))}
          </select>
          {camera && cameras.every((c) => c.name !== camera) && (
            <p className="mt-1 text-[10.5px] text-ink3">当前筛选的相机不在 TOP 8 内，仍按精确匹配生效</p>
          )}
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">镜头（来自统计解析的 TOP 镜头）</p>
          <select
            value={lens}
            onChange={(e) => setFilter({ lens: e.target.value })}
            className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
          >
            <option value="">全部镜头</option>
            {lenses.map((l) => (
              <option key={l.name} value={l.name}>
                {l.name}（{l.count}）
              </option>
            ))}
          </select>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">焦距范围（mm，留空为不限）</p>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={1}
              max={5000}
              value={minFocal}
              onChange={(e) => setFilter({ minFocal: e.target.value })}
              placeholder="最小"
              className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
            />
            <span className="text-[11px] text-ink3">至</span>
            <input
              type="number"
              min={1}
              max={5000}
              value={maxFocal}
              onChange={(e) => setFilter({ maxFocal: e.target.value })}
              placeholder="最大"
              className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
            />
          </div>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">光圈上限（f 值，数字越小光圈越大）</p>
          <select
            value={maxAperture}
            onChange={(e) => setFilter({ maxAperture: e.target.value })}
            className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
          >
            <option value="">不限</option>
            {['1.4', '2', '2.8', '4', '5.6', '8'].map((v) => (
              <option key={v} value={v}>
                f/{v} 及更大
              </option>
            ))}
          </select>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">ISO 上限</p>
          <select
            value={maxIso}
            onChange={(e) => setFilter({ maxIso: e.target.value })}
            className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs outline-none"
          >
            <option value="">不限</option>
            {['100', '200', '400', '800', '1600', '3200', '6400'].map((v) => (
              <option key={v} value={v}>
                ISO ≤ {v}
              </option>
            ))}
          </select>
        </div>
        <div>
          <p className="mb-1.5 text-[11.5px] text-ink3">排序方式</p>
          <div className="flex gap-2">
            <select
              value={sort}
              onChange={(e) => setFilter({ sort: e.target.value as SortKey })}
              className="flex-1 rounded-md border border-line bg-panel px-2 py-1.5 text-xs outline-none"
            >
              {SORT_OPTIONS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
            <button
              onClick={() => setFilter({ dir: dir === 'desc' ? 'asc' : 'desc' })}
              className="rounded-md border border-line px-2.5 py-1.5 text-xs text-ink2 hover:bg-hover hover:text-ink"
            >
              {dir === 'desc' ? '降序' : '升序'}
            </button>
          </div>
        </div>
        {(dateFrom ||
          dateTo ||
          minRating > 0 ||
          hasCombo ||
          camera ||
          orientation ||
          lens ||
          minFocal ||
          maxFocal ||
          maxAperture ||
          maxIso) && (
          <button
            onClick={() => setFilter(emptyFilters())}
            className="flex w-full items-center justify-center gap-1.5 rounded-md border border-line py-1.5 text-xs text-ink2 hover:bg-hover hover:text-ink"
          >
            <X size={12} /> 清除筛选条件
          </button>
        )}
      </div>
    </div>
  )
}

export function Toolbar(): React.JSX.Element {
  const total = useStore((s) => s.total)
  const scope = useStore((s) => s.scope)
  const keyword = useStore((s) => s.keyword)
  const tile = useStore((s) => s.tile)
  const detailOpen = useStore((s) => s.detailOpen)
  const dateFrom = useStore((s) => s.dateFrom)
  const dateTo = useStore((s) => s.dateTo)
  const minRating = useStore((s) => s.minRating)
  const tagIds = useStore((s) => s.tagIds)
  const albumIds = useStore((s) => s.albumIds)
  const folderIds = useStore((s) => s.folderIds)
  const untagged = useStore((s) => s.untagged)
  const camera = useStore((s) => s.camera)
  const orientation = useStore((s) => s.orientation)
  const lens = useStore((s) => s.lens)
  const minFocal = useStore((s) => s.minFocal)
  const maxFocal = useStore((s) => s.maxFocal)
  const maxAperture = useStore((s) => s.maxAperture)
  const maxIso = useStore((s) => s.maxIso)
  const searchHistory = useStore((s) => s.searchHistory)
  const stats = useStore((s) => s.stats)
  const setKeyword = useStore((s) => s.setFilter)
  const setTile = useStore((s) => s.setTile)
  const toggleDetail = useStore((s) => s.toggleDetail)
  const label = useScopeLabel()

  const [input, setInput] = useState(keyword)
  const [filterOpen, setFilterOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [searchFocused, setSearchFocused] = useState(false)
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const searchRef = useRef<HTMLDivElement>(null)
  const debounced = useRef<ReturnType<typeof setTimeout> | null>(null)

  useOutsideClose(searchRef, () => setHistoryOpen(false))

  // 外部关键词变化（如清除筛选）时同步输入框；卸载时清理防抖定时器
  useEffect(() => setInput(keyword), [keyword])
  useEffect(
    () => () => {
      if (debounced.current) clearTimeout(debounced.current)
    },
    [],
  )

  const onSearch = (v: string): void => {
    setInput(v)
    if (debounced.current) clearTimeout(debounced.current)
    // 仅做实时过滤，不记录历史：输入中途的停顿会把「s」「sa」这类碎片词
    // 写入历史并多次持久化（OPT-40），历史只在 Enter/失焦时记录
    debounced.current = setTimeout(() => setKeyword({ keyword: v }), 250)
  }

  const recordOnce = (v: string): void => {
    const t = v.trim()
    if (t) useStore.getState().recordSearch(t)
  }

  const applyHistory = (term: string): void => {
    setHistoryOpen(false)
    setKeyword({ keyword: term })
    setInput(term)
  }

  const activeFilterCount =
    (dateFrom ? 1 : 0) +
    (dateTo ? 1 : 0) +
    (minRating > 0 ? 1 : 0) +
    (tagIds.length ? 1 : 0) +
    (albumIds.length ? 1 : 0) +
    (folderIds.length ? 1 : 0) +
    (untagged ? 1 : 0) +
    (camera ? 1 : 0) +
    (orientation ? 1 : 0) +
    (lens ? 1 : 0) +
    (minFocal || maxFocal ? 1 : 0) +
    (maxAperture ? 1 : 0) +
    (maxIso ? 1 : 0)

  // 1–2 字关键词无法走 FTS5 trigram（分词最少 3 字），主进程退回 search_text 逐行匹配；
  // 仅在大库提示，避免小库（逐行匹配仅数毫秒）被无意义提示打扰。
  // 重复/精确重复/地图/智能相册视图的关键词不参与查询（各自固定条件），不提示
  const keywordApplies =
    scope !== 'duplicates' && scope !== 'exact' && scope !== 'map' && scope !== 'smart'
  const shortTerm = input.trim()
  const showShortTermHint =
    keywordApplies &&
    searchFocused &&
    shortTerm.length > 0 &&
    shortTerm.length < 3 &&
    stats.total >= SHORT_TERM_HINT_MIN_TOTAL

  return (
    <div className="relative flex h-12 shrink-0 items-center gap-2 border-b border-line bg-app px-4">
      <div className="min-w-0">
        <h1 className="truncate text-[14.5px] font-semibold leading-tight">{label}</h1>
        <p className="text-[11px] leading-tight text-ink3">{total} 张照片</p>
      </div>
      <div className="flex-1" />

      <div className="relative" ref={searchRef}>
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink3" />
        <input
          value={input}
          onChange={(e) => onSearch(e.target.value)}
          onKeyDown={(e) => {
            // Enter：立即提交并记录完整词条（替代碎片化的防抖中途记录）
            if (e.key === 'Enter') {
              if (debounced.current) clearTimeout(debounced.current)
              setKeyword({ keyword: input })
              recordOnce(input)
            }
          }}
          onBlur={() => {
            setSearchFocused(false)
            recordOnce(input)
          }}
          onFocus={() => {
            setSearchFocused(true)
            if (!input) setHistoryOpen(true)
          }}
          placeholder="搜索文件名、标题、标签…"
          className="h-8 w-[220px] rounded-md border border-line bg-panel pl-8 pr-7 text-[12.5px] outline-none transition-colors placeholder:text-ink3 focus:border-[var(--c-accent)] focus:w-[260px]"
        />
        {input && (
          <button
            className="absolute right-2 top-1/2 -translate-y-1/2 text-ink3 hover:text-ink"
            onClick={() => onSearch('')}
            aria-label="清空搜索"
          >
            <X size={13} />
          </button>
        )}
        {showShortTermHint && (
          <div className="absolute left-0 top-10 z-40 w-[260px] rounded-lg border border-line bg-raised px-3 py-2 text-[11px] leading-relaxed text-ink3 shadow-lg">
            「{shortTerm}」为 1–2 字短词，将逐行匹配全库文本（图库较大时较慢）；输入 3 个字以上可走全文索引。
          </div>
        )}
        {historyOpen && !input.trim() && searchHistory.length > 0 && (
          <div className="absolute left-0 top-10 z-40 w-[240px] rounded-lg border border-line bg-raised py-1 shadow-2xl animate-popIn">
            {searchHistory.map((h) => (
              <button
                key={h}
                onClick={() => applyHistory(h)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-ink2 hover:bg-hover hover:text-ink"
              >
                <Clock size={12} className="shrink-0 text-ink3" />
                <span className="flex-1 truncate">{h}</span>
              </button>
            ))}
            <div className="my-1 h-px bg-line" />
            <button
              onClick={() => {
                useStore.getState().clearSearchHistory()
                setHistoryOpen(false)
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-ink3 hover:bg-hover hover:text-ink2"
            >
              <Trash2 size={12} /> 清空搜索历史
            </button>
          </div>
        )}
      </div>

      <div className="relative">
        <IconButton
          icon={
            <span className="relative">
              <SlidersHorizontal size={15} />
              {activeFilterCount > 0 && (
                <span className="absolute -right-1.5 -top-1.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-[var(--c-accent)] px-0.5 text-[8px] font-bold text-[#171310]">
                  {activeFilterCount}
                </span>
              )}
            </span>
          }
          label="筛选与排序"
          active={filterOpen || activeFilterCount > 0}
          onClick={() => setFilterOpen(!filterOpen)}
        />
        {filterOpen && <FilterPopover onClose={() => setFilterOpen(false)} />}
      </div>

      {(scope === 'duplicates' || scope === 'exact') && (
        <div className="flex items-center overflow-hidden rounded-md border border-line">
          <button
            onClick={() => void selectRedundantAction('best', scope === 'exact' ? 'exact' : 'phash')}
            title="每组保留体积最大（其次最早导入）的一张，选中其余冗余项"
            className="h-8 px-2.5 text-[12px] text-ink2 hover:bg-hover hover:text-ink"
          >
            保留最佳
          </button>
          <span className="h-5 w-px bg-line" />
          <button
            onClick={() =>
              void selectRedundantAction('oldest', scope === 'exact' ? 'exact' : 'phash')
            }
            title="每组保留最早导入的一张，选中其余冗余项"
            className="h-8 px-2.5 text-[12px] text-ink2 hover:bg-hover hover:text-ink"
          >
            保留最早
          </button>
          <span className="h-5 w-px bg-line" />
          <button
            onClick={() => setReviewOpen(true)}
            title="逐组复核：一簇一屏，点选要保留的一张，其余移入回收站"
            className="h-8 px-2.5 text-[12px] text-ink2 hover:bg-hover hover:text-ink"
          >
            逐组复核
          </button>
        </div>
      )}

      {scope === 'trash' && stats.trash > 0 && (
        <button
          onClick={() => setEmptyTrashOpen(true)}
          title="彻底删除回收站中的全部照片（移入系统回收站，无法在应用内还原）"
          className="flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 text-[12px] text-ink2 transition-colors hover:bg-hover hover:text-ink"
        >
          <Trash2 size={13} /> 清空回收站
        </button>
      )}

      <div className="mx-1 h-5 w-px bg-line" />

      <div className="flex items-center rounded-md border border-line">
        {(['s', 'm', 'l'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTile(t)}
            title={['小', '中', '大'][['s', 'm', 'l'].indexOf(t)] + '缩略图'}
            className={cn(
              'grid h-8 w-8 place-items-center transition-colors first:rounded-l-md last:rounded-r-md',
              tile === t ? 'bg-accent-soft text-accent' : 'text-ink3 hover:bg-hover hover:text-ink'
            )}
          >
            {t === 's' ? (
              <Grid3x3 size={13} strokeWidth={1.6} />
            ) : t === 'm' ? (
              <LayoutGrid size={13} strokeWidth={1.6} />
            ) : (
              <Square size={13} strokeWidth={1.6} />
            )}
          </button>
        ))}
      </div>

      <IconButton
        icon={<Info size={15} />}
        label="信息面板"
        active={detailOpen}
        onClick={toggleDetail}
      />

      <button
        onClick={() => void importFilesAction()}
        className="ml-1 flex h-8 items-center gap-1.5 rounded-md border border-line px-3 text-[12.5px] font-medium text-ink2 transition-colors hover:bg-hover hover:text-ink"
      >
        <FilePlus size={14} />
        导入文件
      </button>

      <button
        onClick={() => importFolderAction()}
        className="flex h-8 items-center gap-1.5 rounded-md bg-[var(--c-accent)] px-3 text-[12.5px] font-medium text-[#171310] transition-colors hover:bg-[var(--c-accent-hover)]"
      >
        <FolderPlus size={14} />
        导入文件夹
      </button>

      <DuplicateReviewDialog
        open={reviewOpen}
        source={scope === 'exact' ? 'exact' : 'phash'}
        onClose={() => setReviewOpen(false)}
      />

      <ConfirmDialog
        open={emptyTrashOpen}
        title="清空回收站"
        message={`将把回收站中的 ${stats.trash} 张照片移入系统回收站并从索引中移除（无法在应用内还原）。确定继续吗？`}
        confirmText="全部彻底删除"
        danger
        onClose={() => setEmptyTrashOpen(false)}
        onConfirm={() => {
          setEmptyTrashOpen(false)
          void emptyTrashAction()
        }}
      />
    </div>
  )
}
