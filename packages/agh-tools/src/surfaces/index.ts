/**
 * capability: tool:surfaces.mounts
 *
 * 能力名：tool:surfaces.mounts
 * 它做什么：本桶文件只导出 surfaces.mounts 这一项能力的实现与插件入口，方便工具装配层
 *   与已有模块并排引用。
 * 源码里的调用形态：装配层 `import { apply as applySurfacesMounts } from './surfaces/index.js'`
 *   之后即可在 ctx 上注册同名工具；工具调用形态仍是 ctx.tools.register({ name: 'surfaces.mounts' })。
 * 为什么现有插件面替代不了：现有插件面只能在清单里静态声明面板，无法表达运行时挂载表的
 *   增删与排序，因此必须由独立能力面提供该状态。
 */

export {
  SURFACE_MOUNTS_TOOL_NAME,
  SurfaceMountError,
  bindMountService,
  createMemorySurfacesMountService,
  surfacesMountsTool,
  apply,
  apply as default,
} from './mounts.js'

export type {
  AghContext,
  AghTool,
  AghToolExecution,
  AghToolService,
  MountInput,
  SurfaceMountErrorCode,
  SurfaceMountRecord,
  SurfacesMountService,
  UnmountInput,
  UpdateInput,
} from './mounts.js'
