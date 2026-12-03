/**
 * 内容哈希（FEAT-25）：流式 SHA-256 的结果必须与整块计算一致，
 * 且分块边界、空文件与缺失文件的行为明确。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
}))
vi.mock('../src/main/db', () => ({
  getPhotoRow: vi.fn(),
  listPhotosForContentHash: vi.fn(() => []),
  setPhotoContentHash: vi.fn(),
}))

import { sha256File } from '../src/main/contentHash'

let dir: string

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'framora-hash-'))
})

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Windows 句柄延迟释放，留给临时目录自清理 */
  }
})

const sha256 = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex')

describe('sha256File（FEAT-25）', () => {
  it('与整块计算一致（跨 1MB 分块边界不影响结果）', async () => {
    const p = path.join(dir, 'a.bin')
    const buf = Buffer.alloc(2.5 * 1024 * 1024, 7)
    writeFileSync(p, buf)
    await expect(sha256File(p)).resolves.toBe(sha256(buf))
  })

  it('空文件返回空内容的 SHA-256', async () => {
    const p = path.join(dir, 'empty.bin')
    writeFileSync(p, '')
    await expect(sha256File(p)).resolves.toBe(sha256(''))
  })

  it('文件不存在时 reject（由队列 onError 记录，不写入哈希）', async () => {
    await expect(sha256File(path.join(dir, 'missing.bin'))).rejects.toBeTruthy()
  })
})
