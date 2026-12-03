import React, { useEffect, useState } from 'react'
import { useStore } from '../store'
import { api } from '../lib/api'
import { GhostButton, Modal, PrimaryButton } from './ui'
import type { BatchMetaPatch } from '@shared/types'

/**
 * 批量元数据编辑（FEAT-26）：标题 / 描述 / 拍摄时间。
 *
 * 每个字段独立启用——只有勾选的字段会写入，未勾选保持不变；
 * 勾选后留空即清空该字段（拍摄日期必须选择有效日期）。
 * 单次 IPC 完成整批写入，标题/描述由主进程入检索脏队列重算。
 */
export function BatchMetaDialog({
  open,
  ids,
  onClose
}: {
  open: boolean
  ids: number[]
  onClose: () => void
}): React.JSX.Element | null {
  const [useTitle, setUseTitle] = useState(false)
  const [title, setTitle] = useState('')
  const [useDesc, setUseDesc] = useState(false)
  const [desc, setDesc] = useState('')
  const [useDate, setUseDate] = useState(false)
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setUseTitle(false)
    setTitle('')
    setUseDesc(false)
    setDesc('')
    setUseDate(false)
    setDate('')
    setBusy(false)
  }, [open])

  if (!open) return null

  const apply = async (): Promise<void> => {
    const s = useStore.getState()
    if (!useTitle && !useDesc && !useDate) {
      s.toast('info', '请先勾选要修改的字段')
      return
    }
    const patch: BatchMetaPatch = {}
    if (useTitle) patch.title = title.trim() || null
    if (useDesc) patch.description = desc.trim() || null
    if (useDate) {
      const ts = date ? new Date(`${date}T00:00:00`).getTime() : Number.NaN
      if (!Number.isFinite(ts)) {
        s.toast('info', '请选择有效的拍摄日期')
        return
      }
      patch.takenAt = ts
    }
    setBusy(true)
    try {
      const r = await api.batchMeta(ids, patch)
      s.toast('success', `已更新 ${r.updated} 张照片的元数据`)
      onClose()
      s.refreshPhotos()
      s.refreshLibrary()
    } catch (e) {
      s.toast('error', e instanceof Error ? e.message : '批量编辑失败')
    } finally {
      setBusy(false)
    }
  }

  const row = (
    label: string,
    on: boolean,
    set: (v: boolean) => void,
    hint: string
  ): React.JSX.Element => (
    <label className="flex items-center gap-2 text-[12.5px] text-ink2">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => set(e.target.checked)}
        className="accent-[var(--c-accent)]"
      />
      <span className="w-[64px] shrink-0">{label}</span>
      <span className="text-[11px] text-ink3">{hint}</span>
    </label>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`批量编辑 ${ids.length} 张照片的信息`}
      width={480}
      footer={
        <>
          <GhostButton onClick={onClose} disabled={busy}>
            取消
          </GhostButton>
          <PrimaryButton onClick={apply} disabled={busy}>
            {busy ? '正在写入…' : '应用修改'}
          </PrimaryButton>
        </>
      }
    >
      <div className="space-y-4 text-[13px]">
        <p className="rounded-md border border-line bg-panel px-3 py-2 text-[11.5px] leading-relaxed text-ink2">
          只写入勾选的字段，未勾选的内容保持不变；勾选后留空即清空该字段。
          拍摄日期改动会影响时间线分组与排序。
        </p>

        <div className="space-y-2">
          {row('标题', useTitle, setUseTitle, '留空表示清空标题')}
          <input
            value={title}
            disabled={!useTitle}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            placeholder="批量标题"
            className="h-8 w-full rounded-md border border-line bg-panel px-2.5 text-xs outline-none focus:border-[var(--c-accent)] disabled:opacity-40"
          />
        </div>

        <div className="space-y-2">
          {row('描述', useDesc, setUseDesc, '留空表示清空描述')}
          <textarea
            value={desc}
            disabled={!useDesc}
            onChange={(e) => setDesc(e.target.value)}
            maxLength={2000}
            rows={3}
            placeholder="批量描述备注"
            className="w-full resize-none rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs outline-none focus:border-[var(--c-accent)] disabled:opacity-40"
          />
        </div>

        <div className="space-y-2">
          {row('拍摄日期', useDate, setUseDate, '写入当天 00:00（本地时区）')}
          <input
            type="date"
            value={date}
            disabled={!useDate}
            onChange={(e) => setDate(e.target.value)}
            className="h-8 w-full rounded-md border border-line bg-panel px-2.5 text-xs outline-none focus:border-[var(--c-accent)] disabled:opacity-40"
          />
        </div>
      </div>
    </Modal>
  )
}
