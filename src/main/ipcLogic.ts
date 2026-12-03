/**
 * IPC 边界纯逻辑（O6 自 ipc.ts 抽取）：不依赖 electron / 数据库 / 文件系统，
 * 只做「输入 → 决策」的确定性计算，便于单元测试覆盖接线层最容易出错的分支。
 * ipc.ts 仅保留副作用编排（对话框、事务、广播），判定逻辑一律在此。
 */
import path from 'node:path'
import type { EditAdjustments, EditPreset, FolderInfo } from '@shared/types'

/** 调整参数白名单与钳制：越界/非数值一律视为未设置，异常值不进入导出管线 */
export function sanitizeAdjustments(a: EditAdjustments | undefined): EditAdjustments {
  const clamp100 = (v: unknown, lo: number, hi: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined
  return {
    brightness: clamp100(a?.brightness, -100, 100),
    contrast: clamp100(a?.contrast, -100, 100),
    saturation: clamp100(a?.saturation, -100, 100),
    temperature: clamp100(a?.temperature, -100, 100),
    tint: clamp100(a?.tint, -100, 100),
    sharpen: clamp100(a?.sharpen, 0, 100),
  }
}

/**
 * 解析设置中的编辑预设（JSON 原文）：损坏 JSON / 非数组 / 非法条目直接丢弃，
 * 不抛错不污染列表——渲染层可写任意 JSON，任何一条脏数据都不应让预设功能整体失效。
 */
export function parsePresets(raw: string | null): EditPreset[] {
  if (!raw) return []
  try {
    const list = JSON.parse(raw) as unknown
    if (!Array.isArray(list)) return []
    return list.flatMap((x) => {
      const p = x as Partial<EditPreset>
      if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !p.name.trim()) return []
      return [{ id: p.id, name: p.name, adjust: sanitizeAdjustments(p.adjust) }]
    })
  } catch {
    return []
  }
}

/**
 * 找到包含该路径的资料库根文件夹（最长前缀匹配，Windows 路径大小写不敏感）。
 * 前缀拼接固定补分隔符，避免「C:\lib-evil」被误判为「C:\lib」的子路径。
 */
export function findOwnerFolder(
  filePath: string,
  folders: readonly FolderInfo[]
): FolderInfo | null {
  const rp = path.resolve(filePath).toLowerCase()
  let best: FolderInfo | null = null
  let bestLen = -1
  for (const f of folders) {
    const r = path.resolve(f.path).toLowerCase()
    const prefix = r.endsWith(path.sep) ? r : r + path.sep
    if ((rp === r || rp.startsWith(prefix)) && r.length > bestLen) {
      best = f
      bestLen = r.length
    }
  }
  return best
}

/**
 * 资料库重新定位的路径换算：保留旧根之后的相对部分并拼到新根下。
 * 兼容根路径带尾部分隔符的旧数据；旧路径不以 oldRoot 开头（大小写不敏感）时返回 null，
 * 调用方据此保持该行原样，不误改其它资料库的照片。
 */
export function relocatedPath(
  oldRoot: string,
  oldPath: string,
  newRoot: string,
): string | null {
  if (!oldPath.toLowerCase().startsWith(oldRoot.toLowerCase())) return null
  const rest = oldPath.slice(oldRoot.length).replace(/^[\\/]+/, '')
  return rest ? path.join(newRoot, rest) : newRoot
}

/** 「保留最佳 / 保留最早」判定所需的最小行字段 */
export interface RedundantRow {
  id: number
  size: number
  imported_at: number
}

/**
 * 组内保留项：best=体积最大优先、其次最早导入；oldest=最早导入优先；并列取 id 小者。
 * 抽为独立函数（F4）：批量选择冗余与逐组复核的推荐保留项共用同一规则。
 */
export function pickKeeper<T extends RedundantRow>(
  members: readonly T[],
  mode: 'best' | 'oldest'
): T {
  return members.reduce((a, b) => {
    if (mode === 'best' && b.size !== a.size) return b.size > a.size ? b : a
    if (b.imported_at !== a.imported_at) return b.imported_at < a.imported_at ? b : a
    return b.id < a.id ? b : a
  })
}

/**
 * 重复簇治理：每簇保留一张，返回其余冗余 id（按簇顺序）。
 * best=体积最大优先、其次最早导入；oldest=最早导入优先；并列取 id 小者。
 * 簇内的失效 id（聚类后已被彻底删除）跳过；有效成员不足 2 个的簇不产生冗余。
 */
export function selectRedundantRows(
  clusters: readonly (readonly number[])[],
  byId: ReadonlyMap<number, RedundantRow>,
  mode: 'best' | 'oldest'
): number[] {
  const redundant: number[] = []
  for (const cluster of clusters) {
    const members = cluster
      .map((id) => byId.get(id))
      .filter((r): r is RedundantRow => r !== undefined)
    if (members.length < 2) continue
    const keeper = pickKeeper(members, mode)
    for (const r of members) if (r.id !== keeper.id) redundant.push(r.id)
  }
  return redundant
}
