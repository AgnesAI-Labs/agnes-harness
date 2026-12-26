import { fileURLToPath } from 'node:url'
import { defaultExclude, defineConfig } from 'vitest/config'
import { checkToolchain } from './tools/toolchain/check.mjs'

checkToolchain()

const zeroTestReporter = fileURLToPath(new URL('./tools/guards/src/zero-test-reporter.mjs', import.meta.url))

// 根级配置以及包、示例和工具中的复用配置共享这里的匹配与排除规则。
// `web-units` 从包内独立运行时使用自己的配置，仅匹配 `test/**/*.test.ts`。
// 在 Vitest 默认排除规则上追加 `dist`，避免收集编译产物中的测试副本。
// Vitest applies the `--exclude` CLI flag to the root config only, not inside `projects`, so a run
// that must hold named files out (CI runs a few contention-sensitive files alone on Windows) lists
// them in AGNES_TEST_EXCLUDE as comma-separated globs relative to the repository root (run from the
// root). A non-empty list is printed so a stray variable cannot silently drop tests.
const held = (process.env.AGNES_TEST_EXCLUDE ?? '')
  .split(',')
  .map((glob) => glob.trim())
  .filter(Boolean)
if (held.length > 0) process.stderr.write(`AGNES_TEST_EXCLUDE holds out: ${held.join(', ')}\n`)
// The optional Jev payload's index.mjs is generated from packages/loop-jev and not committed.
const ensureJevPayload = fileURLToPath(
  new URL('./packages/package-manager/tools/ensure-jev-payload.mjs', import.meta.url),
)
// A nested Git worktree has its own checkout, configuration and test suite.
const exclude = [...defaultExclude, '**/dist/**', '**/.worktrees/**', ...held]

// Test tiers are chosen by file name. `*.e2e.test.*` starts real daemons, workers or CLI processes
// and exercises real signals and exit cleanup; `*.slow.test.*` builds large ledgers or waits on
// real timers. Both belong to `heavy`; every other test file belongs to `fast`. The two include
// sets partition `**/*.test.{ts,tsx,jsx}`, so running both projects runs every test file exactly
// once. The extension set covers `.tsx`/`.jsx` tests: the include pattern used to be `.ts` only,
// so component tests written as `.tsx` were never collected (the zero-test reporter above now
// fails the run when a file collects nothing instead of hiding it).
const heavy = ['**/*.e2e.test.{ts,tsx,jsx}', '**/*.slow.test.{ts,tsx,jsx}']

export default defineConfig({
  test: {
    exclude,
    globalSetup: [
      fileURLToPath(new URL('./tools/native-test-setup.mjs', import.meta.url)),
      ensureJevPayload,
      fileURLToPath(new URL('./packages/package-manager/tools/ensure-judgment-payload.mjs', import.meta.url)),
      fileURLToPath(
        new URL('./packages/package-manager/tools/ensure-knowledge-payload.mjs', import.meta.url),
      ),
      fileURLToPath(
        new URL('./packages/package-manager/tools/ensure-superagent-payload.mjs', import.meta.url),
      ),
      fileURLToPath(new URL('./packages/package-manager/tools/ensure-fusion-x-payload.mjs', import.meta.url)),
      fileURLToPath(new URL('./tools/presentation-test-setup.mjs', import.meta.url)),
    ],
    reporters: ['default', zeroTestReporter],
    // Windows suites start real PowerShell, daemon and worker processes; macOS hosted runners
    // also hit the default 5s deadline in unrelated suites when the full gate runs concurrently.
    // Keep functional checks finite without changing product-level deadlines.
    // Explicit per-test timeouts and CLI maxWorkers overrides still take precedence.
    ...(['win32', 'darwin'].includes(process.platform) ? { maxWorkers: 2, testTimeout: 15_000 } : {}), // guards-allow-platform: hosted OS test-runner limits.
    // Hosted runners also run the Vite coordinator and dependency transforms. Keep one isolated
    // fork per runner; shard across runners rather than sharing all CPUs with test workers.
    ...(process.env.CI ? { maxWorkers: 1, pool: 'forks' as const } : {}),
    projects: [
      // `extends: true` concatenates the root exclude, so fast only adds the heavy globs.
      { extends: true, test: { name: 'fast', include: ['**/*.test.{ts,tsx,jsx}'], exclude: heavy } },
      { extends: true, test: { name: 'heavy', include: heavy } },
    ],
  },
})
