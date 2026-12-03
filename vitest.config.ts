import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@': resolve(__dirname, 'src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    coverage: {
      // 覆盖率门禁（OPT-50）：统计 src/main + shared + build 全部源文件（含零覆盖
      // 的入口/胶水模块，默认 all 行为）。当前真实基线 ≈ 语句 63.6% / 分支 55.8%：
      // O6/O8 后 ipcLogic 达 100%，ipc.ts 由 0 → 约 19%（handler 注册 + 通道一致性）；
      // index/watcher/exifmeta/updater 仍为 0%，阈值保守维持在原下限，待这些安全
      // 边界补测后再上调。渲染层暂无门禁（store 逻辑已在 tests/store.test.ts 覆盖）。
      include: ['src/main/**', 'src/shared/**', 'src/build/**'],
      thresholds: { statements: 58, branches: 51, functions: 54, lines: 61 }
    }
  }
})
