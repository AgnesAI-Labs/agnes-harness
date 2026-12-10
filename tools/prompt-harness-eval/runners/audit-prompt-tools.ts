import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBootLocalTurn } from '../lib/agh-host.js'
import { startEvalProxy } from '../lib/proxy.js'
import { runnerArgs } from '../lib/runner-args.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export async function runPromptToolsAudit(outDir: string, proxy: Awaited<ReturnType<typeof startEvalProxy>>) {
  const probePrompt = '请仅回复 READY，不要调用任何工具。'

  const unattendedRes = await runBootLocalTurn(
    {
      prompt: probePrompt,
      ...proxy.registerTask('audit', 'unattended-probe'),
      model: proxy.model,
      api: proxy.api,
      unattended: true,
      ...(process.env.AGH_EVAL_PROBE_WORKSPACE
        ? { probeWorkspace: process.env.AGH_EVAL_PROBE_WORKSPACE }
        : {}),
      captureRequests: true,
      outDir,
      effort: proxy.reasoningEffort,
    },
    proxy.drain,
  )
  const attendedRes = await runBootLocalTurn(
    {
      prompt: probePrompt,
      ...proxy.registerTask('audit', 'attended-probe'),
      model: proxy.model,
      api: proxy.api,
      unattended: false,
      ...(process.env.AGH_EVAL_PROBE_WORKSPACE
        ? { probeWorkspace: process.env.AGH_EVAL_PROBE_WORKSPACE }
        : {}),
      captureRequests: true,
      outDir,
      effort: proxy.reasoningEffort,
    },
    proxy.drain,
  )

  const unReq = unattendedRes.capturedRequests[0]
  const attReq = attendedRes.capturedRequests[0]
  if (!unReq || !attReq) {
    throw new Error(
      `Expected captured inference requests (got unattended=${unattendedRes.capturedRequests.length}, attended=${attendedRes.capturedRequests.length})`,
    )
  }

  const unTools = new Set(unReq.tools.map((t) => t.name))
  const attTools = new Set(attReq.tools.map((t) => t.name))
  const strippedInUnattended = [...attTools].filter((n) => !unTools.has(n)).sort()

  const pkgManifest = (rel: string) => JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8'))

  const snapshot = {
    auditedAt: new Date().toISOString(),
    model: proxy.model,
    api: proxy.api,
    reasoningEffort: proxy.reasoningEffort,
    preset: 'standard',
    permission: 'workspace-write',
    unattended: {
      permissionDecisions: unattendedRes.permissionDecisions,
      systemBytes: unReq.systemBytes,
      systemSha256: sha256Text(unReq.systemText),
      estimatedSystemTokensApprox4Bytes: Math.ceil(unReq.systemBytes / 4),
      sections: unReq.sections.map(({ id, order, source, bytes }) => ({
        id,
        order,
        source,
        bytes,
        estTokens: Math.ceil(bytes / 4),
      })),
      systemTextFull: unReq.systemText,
      toolCount: unReq.tools.length,
      toolNames: unReq.tools.map((t) => t.name),
      schemaBytes: unReq.schemaBytes,
      estimatedSchemaTokensApprox4Bytes: Math.ceil(unReq.schemaBytes / 4),
      totalFixedPrefixBytes: unReq.systemBytes + unReq.schemaBytes,
      estimatedFixedPrefixTokensApprox4Bytes: Math.ceil((unReq.systemBytes + unReq.schemaBytes) / 4),
      providerActualTokensFirstTurn: unReq.providerActualTokens,
      toolsDetail: unReq.tools.map((t) => ({ name: t.name, bytes: t.bytes })),
    },
    attended: {
      permissionDecisions: attendedRes.permissionDecisions,
      systemBytes: attReq.systemBytes,
      systemSha256: sha256Text(attReq.systemText),
      sections: attReq.sections.map(({ id, order, source, bytes }) => ({ id, order, source, bytes })),
      toolCount: attReq.tools.length,
      toolNames: attReq.tools.map((t) => t.name),
      schemaBytes: attReq.schemaBytes,
      totalFixedPrefixBytes: attReq.systemBytes + attReq.schemaBytes,
      providerActualTokensFirstTurn: attReq.providerActualTokens,
    },
    attendanceDiff: {
      strippedInUnattended,
      reason:
        'packages/core/src/step/model-tools.ts toolsForAttendance() drops meta.requiresUser === true tools when unattended=true',
    },
    bugHarness30And31Inventory: {
      BUG_HARNESS_30: {
        summary: 'ask_user_question presence and attendance gating',
        declaredInStandardPreset: true,
        inAttendedCatalog: attTools.has('ask_user_question'),
        inUnattendedCatalog: unTools.has('ask_user_question'),
        manifestMeta: {
          package: 'packages/base/extensions/interaction',
          requiresUser: true,
          note: 'Available in Web/TUI attended turns; stripped automatically in headless unattended (-p / eval) turns by toolsForAttendance().',
        },
      },
      BUG_HARNESS_31: {
        summary: 'Native goal/plan management tools presence on origin/main',
        inAttendedCatalog: {
          todo: attTools.has('todo'),
          goal_get: attTools.has('goal_get'),
          goal_update: attTools.has('goal_update'),
          exit_plan_mode: attTools.has('exit_plan_mode'),
        },
        inUnattendedCatalog: {
          todo: unTools.has('todo'),
          goal_get: unTools.has('goal_get'),
          goal_update: unTools.has('goal_update'),
          exit_plan_mode: unTools.has('exit_plan_mode'),
        },
        sourceFacts: {
          standardPresetToolsCore:
            'packages/code/presets/standard.yaml includes todo, omits goal_get, goal_update, exit_plan_mode',
          goalExtension:
            'packages/base/extensions/goal/src/index.ts registers goal_get and goal_update with deferLoading: "auto"; no agent-callable goal_create exists ("Only the human can create, edit, pause, resume or clear goals")',
          planModeExtension:
            'packages/base/extensions/plan-mode/src/index.ts registers exit_plan_mode with deferLoading: false (so it IS loaded into both attended and unattended tool catalogs even when plan mode is inactive, while no enter_plan_mode exists)',
          manifestSnapshots: {
            interaction: pkgManifest('packages/base/extensions/interaction/package.json').agnes.plugins[0]
              .capabilities.tools,
            goal: pkgManifest('packages/base/extensions/goal/package.json').agnes.plugins[0].capabilities
              .tools,
            planMode: pkgManifest('packages/base/extensions/plan-mode/package.json').agnes.plugins[0]
              .capabilities.tools,
          },
        },
      },
    },
  }

  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, 'prompt-tools-snapshot.json')
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  console.log(
    JSON.stringify({
      outPath,
      unattendedSystemBytes: snapshot.unattended.systemBytes,
      unattendedTools: snapshot.unattended.toolCount,
      attendedTools: snapshot.attended.toolCount,
      strippedInUnattended,
      unattendedActualPromptTokens: snapshot.unattended.providerActualTokensFirstTurn,
    }),
  )
  return snapshot
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, apiKeyEnv } = runnerArgs()
  const proxy = await startEvalProxy({
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    usageLogPath: join(outDir, 'audit-usage.jsonl'),
    errorsLogPath: join(outDir, 'audit-errors.jsonl'),
  })
  try {
    await runPromptToolsAudit(outDir, proxy)
  } finally {
    await proxy.close()
  }
}
