import { describe, expect, it } from 'vitest'
import { createTaskQueue } from '../src/main/taskQueue'

/** 可控放行的 deferred：用于精确控制任务完成时机 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** 等待若干宏任务：队列的补位与收尾都在微任务/定时器之后完成 */
const wait = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('createTaskQueue', () => {
  it('并发不超过声明上限', async () => {
    let active = 0
    let max = 0
    const q = createTaskQueue({
      concurrency: 2,
      run: async () => {
        active++
        max = Math.max(max, active)
        await wait(1)
        active--
      },
    })
    for (const id of [1, 2, 3, 4, 5]) q.push(id)
    await wait(40)
    expect(max).toBe(2)
    expect(active).toBe(0)
  })

  it('urgent 通道优先于 bulk 出队', async () => {
    const started: number[] = []
    const gate = deferred()
    const q = createTaskQueue({
      concurrency: 1,
      run: async (id) => {
        started.push(id)
        await gate.promise
      },
    })
    q.push(1) // 占住唯一并发位
    q.push(2) // bulk 排队
    q.push(3, 'urgent') // urgent 插队
    gate.resolve()
    await wait()
    expect(started).toEqual([1, 3, 2])
  })

  it('同 id 重复入队只执行一次（跨优先级通道同样去重）', async () => {
    const seen: number[] = []
    const gate = deferred()
    const q = createTaskQueue({
      concurrency: 1,
      run: async (id) => {
        seen.push(id)
        await gate.promise
      },
    })
    q.push(0) // 占位，保证后续入队停留在排队区
    q.push(1, 'bulk')
    q.push(1, 'urgent')
    q.push(1)
    gate.resolve()
    await wait()
    expect(seen).toEqual([0, 1])
  })

  it('clear 清空排队任务并返回数量，在途任务不受影响', async () => {
    const seen: number[] = []
    const gate = deferred()
    const q = createTaskQueue({
      concurrency: 1,
      run: async (id) => {
        seen.push(id)
        await gate.promise
      },
    })
    q.push(1)
    q.push(2)
    q.push(3)
    expect(q.clear()).toBe(2)
    gate.resolve()
    await wait()
    expect(seen).toEqual([1])
  })

  it('bumpGeneration 后，在途任务在下一次检查处看到 stale=true', async () => {
    const states: boolean[] = []
    const gate = deferred()
    const q = createTaskQueue({
      concurrency: 1,
      run: async (_id, { stale }) => {
        states.push(stale())
        await gate.promise
        states.push(stale())
      },
    })
    q.push(1)
    const before = q.generation()
    q.bumpGeneration()
    expect(q.generation()).toBe(before + 1)
    gate.resolve()
    await wait()
    expect(states).toEqual([false, true])
  })

  it('换库后在途任务过期，新入队任务以新代次为基准', async () => {
    const states: boolean[] = []
    const gate = deferred()
    const q = createTaskQueue({
      concurrency: 1,
      run: async (id, { stale }) => {
        if (id === 1) await gate.promise
        states.push(stale())
      },
    })
    q.push(1)
    q.bumpGeneration()
    q.push(2) // 新任务在新代次下开始
    gate.resolve()
    await wait()
    // 任务 1 的基准代次已失效；任务 2 捕获的是新代次，不应被误判过期
    expect(states).toEqual([true, false])
  })

  it('任务抛错走 onError，队列继续执行后续任务', async () => {
    const seen: number[] = []
    const errors: string[] = []
    const q = createTaskQueue({
      concurrency: 1,
      run: async (id) => {
        seen.push(id)
        if (id === 1) throw new Error('boom')
      },
      onError: (err) => errors.push((err as Error).message),
    })
    q.push(1)
    q.push(2)
    await wait()
    expect(seen).toEqual([1, 2])
    expect(errors).toEqual(['boom'])
  })
})
