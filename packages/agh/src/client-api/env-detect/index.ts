/**
 * capability: client_api:envDetect
 *
 * 能力名：envDetect
 * 它做什么：探测本机 Node / pnpm / 运行时的安装形态、可执行路径与可升级事实，为控制台状态卡片和一键安装提供决策输入。
 * 源码里的调用形态：env-detect.js 的 detectEnv() 汇总 node（ok / missing / too-old、version、path、source）、
 *   pnpm、dsh 安装形态，以及 nodeUpgrade = { mode: 'msi', from: '22.23.2', targetMajor: 24 }；
 *   控制台据此渲染“已就绪 / 需安装 / 可升级”三种卡片，升级卡片只认 nodeUpgrade 这一个来源。
 * 为什么现有插件面替代不了：插件跑在宿主进程里，没有读取桌面机注册表、机器 PATH、MSI 安装痕迹的能力；
 *   ctx.tools 只能返回工具调用结果，无法在安装动作发生前拿到本机环境事实。
 *
 * 中文 summary：让客户端读到本机 Node、pnpm 与运行时的安装事实和升级信息，解决插件侧拿不到注册表、PATH 与 MSI 安装痕迹的问题。
 */

export const name = 'client-api-env-detect'

export const inject = { optional: ['clientApi'] }

export type NodeStatus = 'ok' | 'missing' | 'too-old'
export type NodeSource = 'system' | 'managed-node' | 'manual' | 'unknown'
export type CheckStatus = 'ok' | 'missing'

export interface NodeFacts {
  status: NodeStatus
  version: string | null
  path: string | null
  source: NodeSource
}

export interface PnpmFacts {
  status: CheckStatus
  version: string | null
}

export interface DshFacts {
  status: CheckStatus
  version: string | null
  installForm: 'global-npm' | 'source' | 'unknown'
}

export interface NodeUpgradeFacts {
  mode: 'msi' | 'zip'
  from: string
  targetMajor: number
}

export interface EnvProbeInput {
  node: NodeFacts
  pnpm: PnpmFacts
  dsh: DshFacts
  nodeUpgrade: NodeUpgradeFacts | null
}

export interface EnvSummary extends EnvProbeInput {
  ready: boolean
  blockers: string[]
}

export function summarizeEnv(input: EnvProbeInput): EnvSummary {
  const blockers: string[] = []
  if (input.node.status !== 'ok') blockers.push('node')
  if (input.pnpm.status !== 'ok') blockers.push('pnpm')
  if (input.dsh.status !== 'ok') blockers.push('dsh')
  return { ...input, ready: blockers.length === 0, blockers }
}

export interface EnvDetectHost {
  probe(): Promise<EnvProbeInput>
}

export interface EnvDetectApi {
  readonly name: 'envDetect'
  detect(): Promise<EnvSummary>
  last(): EnvSummary | null
  subscribe(listener: (summary: EnvSummary) => void): () => void
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function createEnvDetectApi(host: EnvDetectHost): EnvDetectApi {
  const listeners = new Set<(summary: EnvSummary) => void>()
  let cached: EnvSummary | null = null
  let inflight: Promise<EnvSummary> | null = null

  const detect = (): Promise<EnvSummary> => {
    if (inflight) return inflight
    const task = host.probe().then(
      (input) => {
        const summary = summarizeEnv(input)
        cached = summary
        inflight = null
        for (const listener of listeners) listener(summary)
        return summary
      },
      (error) => {
        inflight = null
        throw error
      },
    )
    inflight = task
    return task
  }

  return {
    name: 'envDetect',
    detect,
    last: () => cached,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function apply(ctx: ClientApiContext, host: EnvDetectHost): EnvDetectApi {
  const api = createEnvDetectApi(host)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
