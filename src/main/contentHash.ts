/**
 * 精确重复检测的内容哈希队列（FEAT-25）。
 *
 * 与感知哈希互补：SHA-256 相同即字节级完全一致（精确重复），phash 负责相似变体。
 * 流式读取（1MB 分块）使内存占用与文件大小无关；队列与库代次守卫复用
 * taskQueue（O10），换库（备份导入）后在途结果作废。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { isVideoExt } from '@shared/formats'
import { getPhotoRow, listPhotosForContentHash, setPhotoContentHash } from './db'
import { logError } from './log'
import { createTaskQueue } from './taskQueue'

/** 流式计算文件内容哈希（小写十六进制）；读取失败向上抛 */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 })
  for await (const chunk of stream) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const queue = createTaskQueue({
  concurrency: 2,
  onError: (err) => logError('contentHash', err),
  run: (id, { stale }) => computeHash(id, stale),
})

async function computeHash(id: number, stale: () => boolean): Promise<void> {
  const row = getPhotoRow(id)
  // 视频不参与内容哈希：大文件逐字节读取会放大导入期 I/O（精确重复视图仅覆盖照片）
  if (!row || row.missing || isVideoExt(row.ext)) return
  if (!fs.existsSync(row.path)) return
  const hash = await sha256File(row.path)
  // 库代次已变（换库）：旧行的哈希属于错位行，不写入
  if (stale()) return
  setPhotoContentHash(id, hash)
}

export function enqueueContentHash(id: number): void {
  queue.push(id)
}

/** 换库（备份导入）后递增：在途计算作废 */
export function bumpContentHashGeneration(): void {
  queue.bumpGeneration()
}

export function clearContentHashQueue(): number {
  return queue.clear()
}

/** 启动续跑：为尚无内容哈希（或文件变化后已置空）的存量照片补算 */
export function resumeContentHash(): void {
  for (const r of listPhotosForContentHash()) enqueueContentHash(r.id)
}
