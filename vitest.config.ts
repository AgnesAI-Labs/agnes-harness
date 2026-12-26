// 从仓库根运行时，`vitest.shared.ts` 的递归匹配规则覆盖各包，包、示例和工具也可复用这份配置。
// `web-units` 从包内独立运行时使用自己的 `vitest.config.ts`，匹配 `test/**/*.test.ts`。
export { default } from './vitest.shared.js'
