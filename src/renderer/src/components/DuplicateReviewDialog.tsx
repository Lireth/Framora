import React, { useEffect, useMemo, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Loader2, SkipForward, Trash2 } from 'lucide-react'
import { useStore } from '../store'
import { api } from '../lib/api'
import { formatBytes, formatDateTime, thumbUrl } from '../lib/format'
import { cn, GhostButton, Modal, PrimaryButton } from './ui'
import { deletePhotosAction } from '../lib/actions'
import type { ReviewCluster } from '@shared/types'

/**
 * 逐组复核（F4）：一簇一屏，点选保留项，其余在应用时移入回收站。
 *
 * 安全默认：打开后不预选任何组（零决策 = 零删除），避免「打开就应用」误删；
 * 「本组按推荐 / 全部按推荐」直接采用主进程算出的 keeper，取舍规则只维护一处。
 * 删除为软删除（回收站，可还原），应用后由 actions 统一提示与刷新。
 */
export function DuplicateReviewDialog({
  open,
  source,
  onClose
}: {
  open: boolean
  source: 'phash' | 'exact'
  onClose: () => void
}): React.JSX.Element | null {
  const [clusters, setClusters] = useState<ReviewCluster[] | null>(null)
  const [total, setTotal] = useState(0)
  const [error, setError] = useState('')
  const [idx, setIdx] = useState(0)
  /** clusterIndex → 保留的照片 id（缺省表示本组不处理） */
  const [decisions, setDecisions] = useState<Map<number, number>>(new Map())
  const [busy, setBusy] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setClusters(null)
    setTotal(0)
    setError('')
    setIdx(0)
    setDecisions(new Map())
    setBusy(false)
    api
      .reviewDuplicates(source, 0, 100)
      .then((r) => {
        if (cancelled) return
        setClusters(r.clusters)
        setTotal(r.total)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : '加载失败')
      })
    return () => {
      cancelled = true
    }
  }, [open, source, reloadTick])

  // 左右方向键切换分组（弹层打开时全局快捷键已让位）
  useEffect(() => {
    if (!open || !clusters?.length) return
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setIdx((i) => Math.max(0, i - 1))
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        setIdx((i) => Math.min(clusters.length - 1, i + 1))
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [open, clusters?.length])

  const toDelete = useMemo(() => {
    if (!clusters) return []
    const ids: number[] = []
    for (const [i, keeper] of decisions) {
      const cluster = clusters[i]
      if (!cluster) continue
      for (const p of cluster.photos) if (p.id !== keeper) ids.push(p.id)
    }
    return ids
  }, [clusters, decisions])

  if (!open) return null

  const current = clusters?.[idx]
  const decided = current ? decisions.get(idx) : undefined

  const toggleKeeper = (clusterIdx: number, photoId: number): void => {
    setDecisions((prev) => {
      const next = new Map(prev)
      if (next.get(clusterIdx) === photoId) next.delete(clusterIdx)
      else next.set(clusterIdx, photoId)
      return next
    })
  }

  const skip = (): void => {
    setDecisions((prev) => {
      if (!prev.has(idx)) return prev
      const next = new Map(prev)
      next.delete(idx)
      return next
    })
    setIdx((i) => Math.min((clusters?.length ?? 1) - 1, i + 1))
  }

  const applyRecommended = (clusterIdx: number): void => {
    const c = clusters?.[clusterIdx]
    if (!c) return
    setDecisions((prev) => new Map(prev).set(clusterIdx, c.keeper))
  }

  const apply = async (): Promise<void> => {
    if (!toDelete.length) {
      useStore.getState().toast('info', '还没有标记任何一组（可点「本组按推荐保留」）')
      return
    }
    setBusy(true)
    try {
      await deletePhotosAction(toDelete)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`逐组复核重复照片（${source === 'exact' ? '精确重复' : '疑似重复'}）`}
      width={760}
      footer={
        <>
          <span className="mr-auto self-center text-[11.5px] text-ink3">
            {clusters
              ? `已标记 ${decisions.size} 组 · 待删除 ${toDelete.length} 张${total > clusters.length ? ` · 仅加载前 ${clusters.length} 组` : ''}`
              : ''}
          </span>
          <GhostButton onClick={() => setIdx((i) => Math.max(0, i - 1))} disabled={idx <= 0}>
            <span className="flex items-center gap-1">
              <ChevronLeft size={13} /> 上一组
            </span>
          </GhostButton>
          <GhostButton
            onClick={() => setIdx((i) => Math.min((clusters?.length ?? 1) - 1, i + 1))}
            disabled={!clusters || idx >= clusters.length - 1}
          >
            <span className="flex items-center gap-1">
              下一组 <ChevronRight size={13} />
            </span>
          </GhostButton>
          <PrimaryButton onClick={apply} disabled={busy || !toDelete.length} danger>
            <span className="flex items-center gap-1.5">
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
              移入回收站（{toDelete.length}）
            </span>
          </PrimaryButton>
        </>
      }
    >
      {error ? (
        <div className="flex flex-col items-center gap-3 py-10 text-center text-ink3">
          <p className="text-[12.5px] text-ink2">复核数据加载失败：{error}</p>
          <button
            onClick={() => setReloadTick((t) => t + 1)}
            className="rounded-md border border-line px-3 py-1.5 text-xs text-ink2 hover:bg-hover hover:text-ink"
          >
            重试
          </button>
        </div>
      ) : !clusters ? (
        <div className="flex items-center justify-center gap-2 py-12 text-ink3">
          <Loader2 size={14} className="animate-spin" /> 正在聚合并加载重复组…
        </div>
      ) : clusters.length === 0 ? (
        <p className="py-12 text-center text-[12.5px] text-ink3">没有发现重复照片</p>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12.5px] text-ink2">
              第 <b className="text-ink">{idx + 1}</b> / {clusters.length} 组 · 点击照片选择要保留的一张，
              其余在应用时移入回收站（可还原）
            </p>
            <div className="flex items-center gap-1.5">
              <GhostButton onClick={() => applyRecommended(idx)} disabled={!current}>
                本组按推荐
              </GhostButton>
              <GhostButton
                onClick={() =>
                  setDecisions(new Map(clusters.map((c, i) => [i, c.keeper] as const)))
                }
              >
                全部按推荐
              </GhostButton>
              <GhostButton onClick={skip} disabled={!current}>
                <span className="flex items-center gap-1">
                  <SkipForward size={12} /> 跳过
                </span>
              </GhostButton>
            </div>
          </div>

          <div className="flex flex-wrap gap-3">
            {current?.photos.map((p) => {
              const chosen = decided === p.id
              const willDelete = decided !== undefined && !chosen
              return (
                <button
                  key={p.id}
                  onClick={() => toggleKeeper(idx, p.id)}
                  className={cn(
                    'relative w-[150px] overflow-hidden rounded-lg border text-left transition-colors',
                    chosen
                      ? 'border-[var(--c-accent)] ring-2 ring-[var(--c-accent)]'
                      : willDelete
                        ? 'border-line opacity-50'
                        : 'border-line hover:border-[var(--c-accent)]'
                  )}
                  title={p.path}
                >
                  <div className="relative h-[150px] bg-raised">
                    {p.thumb_status === 1 ? (
                      <img
                        src={thumbUrl(p)}
                        alt={p.name}
                        className="h-full w-full object-cover"
                        draggable={false}
                      />
                    ) : (
                      <div className="thumb-skeleton h-full w-full" />
                    )}
                    <span className="absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white/85">
                      {formatBytes(p.size)}
                    </span>
                    {current.keeper === p.id && (
                      <span className="absolute right-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white/70">
                        推荐
                      </span>
                    )}
                    {chosen && (
                      <span className="absolute bottom-1 left-1 flex items-center gap-0.5 rounded bg-[var(--c-accent)] px-1.5 py-0.5 text-[10px] font-semibold text-[#171310]">
                        <Check size={10} strokeWidth={3} /> 保留
                      </span>
                    )}
                    {willDelete && (
                      <span className="absolute bottom-1 left-1 rounded bg-red-600/90 px-1.5 py-0.5 text-[10px] text-white">
                        将移入回收站
                      </span>
                    )}
                  </div>
                  <div className="px-1.5 py-1">
                    <p className="truncate text-[11.5px] text-ink2">{p.name}</p>
                    <p className="text-[10.5px] text-ink3">
                      {p.width && p.height ? `${p.width}×${p.height} · ` : ''}
                      {formatDateTime(p.taken_at)}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </Modal>
  )
}
