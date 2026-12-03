/**
 * EXIF 扩展元数据回填队列（FEAT-07/08）：GPS 坐标与相机型号的存量补算。
 * 队列 / 库代次守卫与 phash、thumbs 共用 taskQueue（O10）；启动续跑见文件末尾。
 * 解析走 exifr（TIFF IFD 级，不解码像素），对 JPEG 与 RAW 均适用。
 * 无 GPS 的照片解析后标记 gps_checked，不会每次启动重复入队。
 */
import fs from 'node:fs'
import exifr from 'exifr'
import { isVideoExt } from '@shared/formats'
import {
  getPhotoRow,
  listPhotoIdsForGps,
  markGpsChecked,
  markGpsFailed,
  setPhotoCamera,
  setPhotoGps,
} from './db'
import { logError } from './log'
import { createTaskQueue } from './taskQueue'

/** 本会话内已失败一次的照片：再次失败即标记失败态（OPT-47），损坏文件不再
 *  每次启动重放；首次失败保留 gps_checked=0，下次启动仍给一次机会 */
const gpsFailedOnce = new Set<number>()

/** 队列与库代次守卫统一由 taskQueue 提供（O10） */
const queue = createTaskQueue({
  concurrency: 2,
  onError: (err) => logError('exifMeta', err),
  run: (id, { stale }) => runBackfill(id, stale),
})

/** 库代次：换库（备份导入）后递增，旧库在途任务作废 */
export function bumpExifMetaGeneration(): void {
  queue.bumpGeneration()
}

export function enqueueGpsBackfill(id: number): void {
  queue.push(id)
}

/** 清空待处理队列（换库时旧 id 无意义） */
export function clearExifMetaQueue(): number {
  return queue.clear()
}

async function runBackfill(id: number, stale: () => boolean): Promise<void> {
  const row = getPhotoRow(id)
  if (!row || row.missing || isVideoExt(row.ext)) return
  try {
    if (fs.existsSync(row.path)) {
      const d = await exifr.parse(row.path, {
        tiff: true,
        exif: true,
        gps: true,
        xmp: false,
        icc: false,
        iptc: false,
      })
      if (stale()) return
      if (
        typeof d?.latitude === 'number' &&
        typeof d?.longitude === 'number' &&
        Number.isFinite(d.latitude) &&
        Number.isFinite(d.longitude) &&
        Math.abs(d.latitude) <= 90 &&
        Math.abs(d.longitude) <= 180
      ) {
        setPhotoGps(id, d.latitude, d.longitude)
      }
      const camera = [d?.Make, d?.Model]
        .filter((x): x is string => typeof x === 'string')
        .join(' ')
        .trim()
      if (camera) setPhotoCamera(id, camera)
    }
    // 无论是否解析出坐标都标记已检查：无 GPS 的照片不再重复入队
    if (stale()) return
    gpsFailedOnce.delete(id)
    markGpsChecked(id)
  } catch (err) {
    logError('exifMeta', err)
    // 两振失败态（OPT-47）：损坏/不支持的照片不再每次启动无限重放
    if (stale()) return
    if (gpsFailedOnce.has(id)) {
      gpsFailedOnce.delete(id)
      markGpsFailed(id)
    } else {
      gpsFailedOnce.add(id)
    }
  }
}

/** 启动续跑：为未解析过 GPS 的存量照片补算 */
export function resumeExifMetaBackfill(): void {
  for (const id of listPhotoIdsForGps()) enqueueGpsBackfill(id)
}
