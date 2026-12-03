import React, { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { useStore, type SortKey } from '../store'
import { api } from '../lib/api'
import { chipCls, ChipGroup, GhostButton, Modal, PrimaryButton, toggleId } from './ui'
import { SORT_OPTIONS } from '@shared/formats'
import type { SmartAlbumInfo, SmartAlbumQuery } from '@shared/types'

const INPUT_CLS =
  'h-8 w-full rounded-md border border-line bg-panel px-2.5 text-xs outline-none focus:border-[var(--c-accent)]'

/** 数值条件输入 → 查询值（空串/非法/非正数视为未设置） */
function numOrUndef(v: string): number | undefined {
  const n = Number(v)
  return v !== '' && Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 智能相册条件编辑器：新建（album=null，draft 为当前筛选）与编辑已有相册共用。
 * 条件语义：多标签 AND、多相册/文件夹 OR，再与关键词/日期/星级取交集。
 */
export function SmartAlbumDialog({
  open,
  album,
  draft,
  onClose,
}: {
  open: boolean
  album: SmartAlbumInfo | null
  draft: SmartAlbumQuery | null
  onClose: () => void
}): React.JSX.Element | null {
  const tags = useStore((s) => s.tags)
  const albums = useStore((s) => s.albums)
  const folders = useStore((s) => s.folders)

  const [name, setName] = useState('')
  const [keyword, setKeyword] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [minRating, setMinRating] = useState(0)
  const [tagIds, setTagIds] = useState<number[]>([])
  const [albumIds, setAlbumIds] = useState<number[]>([])
  const [folderIds, setFolderIds] = useState<number[]>([])
  const [untagged, setUntagged] = useState(false)
  const [camera, setCamera] = useState('')
  const [orientation, setOrientation] = useState<'' | 'landscape' | 'portrait'>('')
  const [lens, setLens] = useState('')
  const [minFocal, setMinFocal] = useState('')
  const [maxFocal, setMaxFocal] = useState('')
  const [maxAperture, setMaxAperture] = useState('')
  const [maxIso, setMaxIso] = useState('')
  const [cameras, setCameras] = useState<{ name: string; count: number }[]>([])
  const [lenses, setLenses] = useState<{ name: string; count: number }[]>([])
  const [sort, setSort] = useState<SortKey>('taken')
  const [dir, setDir] = useState<'asc' | 'desc'>('desc')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    const q = album?.query ?? draft ?? {}
    setName(album?.name ?? '')
    setKeyword(q.keyword ?? '')
    setDateFrom(q.dateFrom ?? '')
    setDateTo(q.dateTo ?? '')
    setMinRating(q.minRating ?? 0)
    setTagIds(q.tagIds ?? [])
    setAlbumIds(q.albumIds ?? [])
    setFolderIds(q.folderIds ?? [])
    setUntagged(q.untagged ?? false)
    setCamera(q.camera ?? '')
    setOrientation(q.orientation ?? '')
    setLens(q.lens ?? '')
    setMinFocal(q.minFocal !== undefined ? String(q.minFocal) : '')
    setMaxFocal(q.maxFocal !== undefined ? String(q.maxFocal) : '')
    setMaxAperture(q.maxAperture !== undefined ? String(q.maxAperture) : '')
    setMaxIso(q.maxIso !== undefined ? String(q.maxIso) : '')
    setSort(q.sort ?? 'taken')
    setDir(q.dir ?? 'desc')
    setSaving(false)
    // 相机候选（FEAT-20）：与工具栏筛选面板同源（统计分布 TOP-N）
    api
      .distribution()
      .then((d) => {
        setCameras(d.byCamera)
        setLenses(d.byLens)
      })
      .catch(() => undefined)
  }, [open, album, draft])

  if (!open) return null

  const hasFilter =
    !!keyword.trim() ||
    !!dateFrom ||
    !!dateTo ||
    minRating > 0 ||
    tagIds.length > 0 ||
    albumIds.length > 0 ||
    folderIds.length > 0 ||
    untagged ||
    !!camera ||
    !!orientation ||
    !!lens ||
    !!minFocal ||
    !!maxFocal ||
    !!maxAperture ||
    !!maxIso

  const save = async (): Promise<void> => {
    const s = useStore.getState()
    const trimmed = name.trim()
    if (!trimmed) {
      s.toast('info', '请填写智能相册名称')
      return
    }
    if (!hasFilter) {
      s.toast('info', '请至少设置一个筛选条件（关键词 / 日期 / 星级 / 标签 / 相册 / 文件夹）')
      return
    }
    const query: SmartAlbumQuery = {
      keyword: keyword.trim() || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      minRating: minRating || undefined,
      tagIds: untagged || !tagIds.length ? undefined : tagIds,
      albumIds: albumIds.length ? albumIds : undefined,
      folderIds: folderIds.length ? folderIds : undefined,
      untagged: untagged || undefined,
      camera: camera || undefined,
      orientation: orientation || undefined,
      lens: lens || undefined,
      minFocal: numOrUndef(minFocal),
      maxFocal: numOrUndef(maxFocal),
      maxAperture: numOrUndef(maxAperture),
      maxIso: numOrUndef(maxIso),
      sort,
      dir,
    }
    setSaving(true)
    try {
      if (album) await api.updateSmartAlbum(album.id, trimmed, query)
      else await api.createSmartAlbum(trimmed, query)
      s.toast('success', album ? '智能相册已更新' : '智能相册已保存')
      await s.refreshLibrary()
      if (album && s.scope === 'smart' && s.scopeId === album.id) s.refreshPhotos()
      onClose()
    } catch (e) {
      s.toast('error', e instanceof Error ? e.message : '保存智能相册失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={album ? '编辑智能相册' : '保存为智能相册'}
      width={560}
      footer={
        <>
          <GhostButton onClick={onClose} disabled={saving}>
            取消
          </GhostButton>
          <PrimaryButton onClick={() => void save()} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </PrimaryButton>
        </>
      }
    >
      <div className="space-y-4 text-[13px]">
        <div>
          <p className="mb-1.5 text-[12px] text-ink3">名称</p>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：2024 旅行精选"
            autoFocus
            className={INPUT_CLS}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2">
            <p className="mb-1.5 text-[12px] text-ink3">关键词</p>
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="文件名 / 标题 / 描述 / 标签名"
              className={INPUT_CLS}
            />
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">起始日期</p>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className={INPUT_CLS}
            />
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">结束日期</p>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className={INPUT_CLS}
            />
          </div>
        </div>

        <div>
          <p className="mb-1.5 text-[12px] text-ink3">最低星级</p>
          <div className="flex flex-wrap gap-1.5">
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                onClick={() => setMinRating(n)}
                className={chipCls(minRating === n)}
              >
                {n === 0 ? '不限' : `${n}★ 以上`}
              </button>
            ))}
          </div>
        </div>

        <ChipGroup
          label="标签（同时包含全部所选）"
          action={
            <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink3">
              <input
                type="checkbox"
                checked={untagged}
                onChange={(e) => {
                  setUntagged(e.target.checked)
                  if (e.target.checked) setTagIds([])
                }}
                className="accent-[var(--c-accent)]"
              />
              仅未加标签
            </label>
          }
          items={tags}
          selected={tagIds}
          onToggle={(id) => setTagIds((list) => toggleId(list, id))}
          disabled={untagged}
          emptyText="暂无标签"
        />

        <ChipGroup
          label="相册（属于任一所选）"
          items={albums}
          selected={albumIds}
          onToggle={(id) => setAlbumIds((list) => toggleId(list, id))}
          emptyText="暂无相册"
        />

        <ChipGroup
          label="文件夹（限定在任一所选，留空为全库）"
          items={folders}
          selected={folderIds}
          onToggle={(id) => setFolderIds((list) => toggleId(list, id))}
          emptyText="暂无资料库文件夹"
        />

        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">方向（FEAT-20）</p>
            <div className="flex gap-1.5">
              {(
                [
                  ['', '不限'],
                  ['landscape', '横幅'],
                  ['portrait', '竖幅']
                ] as const
              ).map(([v, label]) => (
                <button key={v || 'any'} onClick={() => setOrientation(v)} className={chipCls(orientation === v)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">相机（FEAT-20）</p>
            <select
              value={camera}
              onChange={(e) => setCamera(e.target.value)}
              className={INPUT_CLS}
            >
              <option value="">全部相机</option>
              {cameras.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}（{c.count}）
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">镜头</p>
            <select value={lens} onChange={(e) => setLens(e.target.value)} className={INPUT_CLS}>
              <option value="">全部镜头</option>
              {lenses.map((l) => (
                <option key={l.name} value={l.name}>
                  {l.name}（{l.count}）
                </option>
              ))}
            </select>
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">光圈上限</p>
            <select
              value={maxAperture}
              onChange={(e) => setMaxAperture(e.target.value)}
              className={INPUT_CLS}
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
            <p className="mb-1.5 text-[12px] text-ink3">焦距下限（mm）</p>
            <input
              type="number"
              min={1}
              max={5000}
              value={minFocal}
              onChange={(e) => setMinFocal(e.target.value)}
              placeholder="不限"
              className={INPUT_CLS}
            />
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">焦距上限（mm）</p>
            <input
              type="number"
              min={1}
              max={5000}
              value={maxFocal}
              onChange={(e) => setMaxFocal(e.target.value)}
              placeholder="不限"
              className={INPUT_CLS}
            />
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">ISO 上限</p>
            <select
              value={maxIso}
              onChange={(e) => setMaxIso(e.target.value)}
              className={INPUT_CLS}
            >
              <option value="">不限</option>
              {['100', '200', '400', '800', '1600', '3200', '6400'].map((v) => (
                <option key={v} value={v}>
                  ISO ≤ {v}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">排序</p>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortKey)}
              className={INPUT_CLS}
            >
              {SORT_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <p className="mb-1.5 text-[12px] text-ink3">方向</p>
            <div className="flex gap-1.5">
              {(['desc', 'asc'] as const).map((d) => (
                <button key={d} onClick={() => setDir(d)} className={chipCls(dir === d)}>
                  {dir === d && <Check size={11} />}
                  {d === 'desc' ? '降序' : '升序'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <p className="text-[11px] leading-relaxed text-ink3">
          条件取交集：多个标签需同时具备，多个相册 / 文件夹满足其一即可。保存后按条件动态更新，
          照片新增、打标或入册都会自动反映。
        </p>
      </div>
    </Modal>
  )
}
