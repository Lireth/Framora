/**
 * 通用任务队列（O10）：有界并发 + 双优先级 + 库代次守卫 + 错误隔离。
 *
 * thumbs / phash / exifmeta 此前各自维护一份「队列数组 + 去重集合 + 泵 + 代次」，
 * 换库（备份导入）守卫与退出时序一旦调整就要同步三处，漏改只会出现在换库/退出
 * 这类最难复现的路径上。收拢为单一实现后，守卫语义只在这里定义。
 */
import { logError } from './log'

/** 任务体上下文：所有写库 / 写盘动作前都必须先检查 stale() */
export interface TaskContext {
  /** 任务开始时捕获的库代次已失效（换库 / 退出），本次写入应放弃 */
  stale: () => boolean
}

export interface TaskQueue {
  /** 入队；同 id 已在队列中时忽略（不提升优先级，与各队列原语义一致） */
  push(id: number, priority?: 'urgent' | 'bulk'): void
  /** 清空待处理队列（在途任务自然完成），返回被移除的数量 */
  clear(): number
  /** 库代次 +1：在途任务在下一次 stale() 检查处放弃写入 */
  bumpGeneration(): void
  /** 当前库代次（队列之外的旁路写盘方做基准捕获用） */
  generation(): number
}

export interface TaskQueueOptions {
  concurrency: number
  /** 任务体：必须在任何写入前检查 ctx.stale() */
  run: (id: number, ctx: TaskContext) => Promise<void>
  /** 任务体抛错（不含自行捕获的部分）；缺省仅记录日志 */
  onError?: (err: unknown, id: number) => void
}

export function createTaskQueue(opts: TaskQueueOptions): TaskQueue {
  const urgent: number[] = []
  const bulk: number[] = []
  const queuedUrgent = new Set<number>()
  const queuedBulk = new Set<number>()
  let running = 0
  let gen = 0

  const pump = (): void => {
    while (running < opts.concurrency && (urgent.length > 0 || bulk.length > 0)) {
      // urgent 通道优先取用；去重集合按所属通道清理
      const isUrgent = urgent.length > 0
      const id = isUrgent ? urgent.shift()! : bulk.shift()!
      if (isUrgent) queuedUrgent.delete(id)
      else queuedBulk.delete(id)
      running++
      // 代次基准在任务开始时捕获：之后任何 bumpGeneration 都让本任务 stale()
      const taskGen = gen
      void (async () => {
        try {
          await opts.run(id, { stale: () => taskGen !== gen })
        } catch (err) {
          if (opts.onError) opts.onError(err, id)
          else logError('taskQueue', err)
        } finally {
          running--
          pump()
        }
      })()
    }
  }

  return {
    push(id, priority = 'bulk') {
      if (queuedUrgent.has(id) || queuedBulk.has(id)) return
      if (priority === 'urgent') {
        queuedUrgent.add(id)
        urgent.push(id)
      } else {
        queuedBulk.add(id)
        bulk.push(id)
      }
      pump()
    },
    clear() {
      const drained = urgent.length + bulk.length
      urgent.length = 0
      bulk.length = 0
      queuedUrgent.clear()
      queuedBulk.clear()
      return drained
    },
    bumpGeneration() {
      gen++
    },
    generation: () => gen,
  }
}
