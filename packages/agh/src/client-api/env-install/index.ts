/**
 * capability: client_api:envInstall
 *
 * 能力名：envInstall
 * 它做什么：按探测结果生成幂等的安装计划并执行 —— 复用可用 Node、需要时升级（MSI major upgrade）或解包 zip、
 *   再装 pnpm 与全局运行时，全程按步骤汇报结果。
 * 源码里的调用形态：env-install.js 的安装引擎接收 decideNodeInstallPlan 的决策
 *   （reuse / upgrade-msi / install-msi / install-zip / refuse），依次执行 msiexec 静默安装、zip 落位、
 *   npm i -g pnpm、npm i -g 运行时，需要管理员时自动授权或退回免管理员路径，每步产出一条进度。
 * 为什么现有插件面替代不了：安装要写 Program Files、改机器 PATH、调 msiexec 并申请提权；
 *   插件沙箱内既没有提权通道也没有系统安装器调用面，ctx.tools 是模型工具，不能替用户改机器环境。
 *
 * 中文 summary：让客户端按幂等决策一键装好 Node、pnpm 与运行时并汇报进度，解决插件无法调用系统安装器、改机器 PATH 与申请提权的问题。
 */

export const name = 'client-api-env-install'

export const inject = { optional: ['clientApi'] }

export type NodeInstallDecision = 'reuse' | 'upgrade-msi' | 'install-msi' | 'install-zip' | 'refuse'

export interface InstallEnvFacts {
  nodeStatus: 'ok' | 'missing' | 'too-old'
  nodeVersion: string | null
  nodeSource: 'system' | 'managed-node' | 'manual' | 'unknown'
  nodeUpgrade: { mode: 'msi' | 'zip'; from: string; targetMajor: number } | null
  pnpmStatus: 'ok' | 'missing'
  pnpmVersion: string | null
  dshStatus: 'ok' | 'missing'
  dshVersion: string | null
}

export interface PlanOptions {
  nodeMajor: number
  pnpmVersion: string
  dshVersion: string
  forceUpgrade?: boolean
}

export interface InstallStep {
  kind: 'node' | 'pnpm' | 'dsh'
  action: 'reuse' | 'upgrade-msi' | 'install-msi' | 'install-zip' | 'install' | 'skip'
  version: string | null
  requiresElevation: boolean
}

export interface InstallPlan {
  decision: NodeInstallDecision
  steps: InstallStep[]
}

export function decideNodeInstall(env: InstallEnvFacts, options: PlanOptions): NodeInstallDecision {
  const upgrade = env.nodeUpgrade
  if (upgrade) {
    const wantsUpgrade = options.forceUpgrade === true || upgrade.targetMajor <= options.nodeMajor
    if (wantsUpgrade) return upgrade.mode === 'msi' ? 'upgrade-msi' : 'install-zip'
  }
  if (env.nodeStatus === 'ok') return 'reuse'
  if (env.nodeSource === 'manual') return 'refuse'
  return 'install-msi'
}

export function planInstall(env: InstallEnvFacts, options: PlanOptions): InstallPlan {
  const decision = decideNodeInstall(env, options)
  const steps: InstallStep[] = []
  if (decision === 'reuse') {
    steps.push({ kind: 'node', action: 'reuse', version: env.nodeVersion, requiresElevation: false })
  } else if (decision === 'upgrade-msi') {
    steps.push({ kind: 'node', action: 'upgrade-msi', version: 'v' + options.nodeMajor, requiresElevation: true })
  } else if (decision === 'install-msi') {
    steps.push({ kind: 'node', action: 'install-msi', version: 'v' + options.nodeMajor, requiresElevation: true })
  } else if (decision === 'install-zip') {
    steps.push({ kind: 'node', action: 'install-zip', version: 'v' + options.nodeMajor, requiresElevation: false })
  } else {
    steps.push({ kind: 'node', action: 'skip', version: env.nodeVersion, requiresElevation: false })
  }
  steps.push(
    env.pnpmStatus === 'ok'
      ? { kind: 'pnpm', action: 'reuse', version: env.pnpmVersion ?? options.pnpmVersion, requiresElevation: false }
      : { kind: 'pnpm', action: 'install', version: options.pnpmVersion, requiresElevation: false },
  )
  steps.push(
    env.dshStatus === 'ok'
      ? { kind: 'dsh', action: 'reuse', version: env.dshVersion ?? options.dshVersion, requiresElevation: false }
      : { kind: 'dsh', action: 'install', version: options.dshVersion, requiresElevation: false },
  )
  return { decision, steps }
}

export interface StepResult {
  kind: InstallStep['kind']
  action: InstallStep['action']
  ok: boolean
  message?: string
}

export interface InstallHost {
  installNodeMsi(major: number): Promise<void>
  installNodeZip(major: number): Promise<void>
  installPnpm(version: string): Promise<void>
  installDshGlobal(version: string): Promise<void>
}

export interface EnvInstallApi {
  readonly name: 'envInstall'
  plan(env: InstallEnvFacts, options: PlanOptions): InstallPlan
  run(plan: InstallPlan, listener?: (result: StepResult) => void): Promise<StepResult[]>
  cancel(): void
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function createEnvInstallApi(host: InstallHost, options: PlanOptions): EnvInstallApi {
  let cancelled = false

  const execute = async (step: InstallStep): Promise<void> => {
    if (step.kind === 'node') {
      if (step.action === 'upgrade-msi' || step.action === 'install-msi') {
        await host.installNodeMsi(options.nodeMajor)
      } else if (step.action === 'install-zip') {
        await host.installNodeZip(options.nodeMajor)
      }
      return
    }
    if (step.kind === 'pnpm') {
      if (step.action === 'install') await host.installPnpm(step.version ?? options.pnpmVersion)
      return
    }
    if (step.action === 'install') await host.installDshGlobal(step.version ?? options.dshVersion)
  }

  return {
    name: 'envInstall',
    plan: (env, planOptions) => planInstall(env, planOptions),
    cancel: () => {
      cancelled = true
    },
    async run(plan, listener) {
      cancelled = false
      const results: StepResult[] = []
      for (const step of plan.steps) {
        if (cancelled) {
          const skipped: StepResult = { kind: step.kind, action: step.action, ok: false, message: 'cancelled' }
          results.push(skipped)
          continue
        }
        try {
          await execute(step)
          const done: StepResult = { kind: step.kind, action: step.action, ok: true }
          results.push(done)
          if (listener) listener(done)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const failed: StepResult = { kind: step.kind, action: step.action, ok: false, message }
          results.push(failed)
          if (listener) listener(failed)
          break
        }
      }
      return results
    },
  }
}

export function apply(ctx: ClientApiContext, host: InstallHost, options: PlanOptions): EnvInstallApi {
  const api = createEnvInstallApi(host, options)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
