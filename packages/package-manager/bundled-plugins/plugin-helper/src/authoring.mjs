import { authorReference } from './reference.generated.mjs'

/** Keep the same actionable correction in initial guides and failed-test receipts. */
export const toolSafetyGuidance = `Tool metadata: replay 'safe' requires isReadOnly: true. A file-writing/archive tool uses isReadOnly: false and replay: 'never'; do not mark an append or timestamped write 'idempotent' without tested deduplication. requiresApproval accepts only 'never' | 'destructive' | 'always' (or omit it); 'default' is invalid. Use 'always' to request write approval; approval and replay are independent. Shared-file read/modify/write is not concurrency safe. / 写文件不能声明 safe，审批值不能填 default；审批和重放是两个独立配置。
I/O tests: import ONLY { createPluginTestHost } from '@agnes/host/author-testkit'. Define your OWN statefulFs fixture inside the test; statefulFs is NOT an SDK export. Then createPluginTestHost(main, { context: { fs: statefulFs } }); implement the used public fs ports. fs.write replaces bytes, not appends. Archive tests must write two different summaries through one Host/fs, then read/list and assert BOTH survive; include refused I/O and cancellation. Host fixture tests do not prove installation or real filesystem effects. / 测试显式提供有状态 fs，write 是覆盖；连续归档两次后验证两条均保留，不把 mock 通过当成真实安装。`

/** Short reminders for the always-on session context; keep full reference material in guide tools. */
export const authoringContextGuidance = `AGH plugin authoring: use only tools in the current catalog. Recommended path: plugin_helper_guide → create ONE initial candidate → plugin_candidate_read/write on the SAME candidateId → plugin_test(expectedHash) on the final candidateHash → plugin_install_local(expectedHash) to submit publication (automatic under full access, human review otherwise). plugin_scaffold is an alternative INITIAL template step, never recovery. Compatibility plugin_helper_install test/commit/status uses candidateId as proposalId; commit publishes automatically under full access; otherwise it only submits review.
Choose tool for backend operations, tool-with-panel for a tool with its own UI panel, skill for reusable instructions, skin for CSS/tokens. Decide workspace versus plugin/app data ownership. Add missing capabilities to the SAME candidate; do not scaffold a duplicate.
For a NEW executable tool, prefer plugin_scaffold(template: "tool" or "tool-with-panel", name) ONCE to save the COMPLETE canonical template. Never scaffold as recovery or reconstruct previewFiles. files must be an array of {path,content}, never a JSON string. Then read and incrementally merge edits into the SAME candidate.
Edit contract: read the current candidate; use plugin_candidate_write({candidateId, expectedHash: currentHash, mode: "merge", files: [{path, content}], remove: []}) with ONLY changed files. Untouched files stay. remove deletes existing paths; never put one path in both files and remove. Default mode "replace" rewrites the complete tree; reserve it for whole rewrites. Every edit invalidates tests/review. Keep new text <=8 KiB per reply. After OUTPUT_LIMIT, read and continue the SAME candidate. Use public author APIs/reference and authorized workspace files only; never search Host/installed source, environment variables or credentials. Never write drafts to discovery roots; existing sessions retain their pinned generation.
Report the receipt's actual operation, stage and candidateId. Successful create stays successful when write/test/submit fails. Keep the draft, read its current hash and distinguish unavailable capability, permission denial, stale hash and validation failure. Never invent admin switches or bypass refusal with shell/config edits. Report draft, structure validation, exact-hash tests, installation, browser appearance and publication separately; mocks/strings/backend status do not prove installation or appearance. Full access automatically publishes a tested submission; other presets require human publication.
Tool metadata: writes use isReadOnly: false, replay: 'never'; 'safe' is read-only only, 'idempotent' needs tested deduplication. requiresApproval: 'never'|'destructive'|'always' or omit; 'default' is invalid. Test I/O with options.context.fs; fs.write replaces bytes, so verify two archives both survive.
Call plugin_helper_guide(kind: tool|tool-with-panel|skill|skin) or plugin_creator_guide for the FULL version-matched author reference, API/storage contracts, token/region lists, real-Host tests and delivery instructions before authoring.
中文：按需调用指南取完整参考；工具加面板选 tool-with-panel。保留同一候选，读取后用 mode: merge 只写改动文件，remove 显式删除；最终摘要重测。按实际回执分阶段报告，失败不编造权限开关、不绕过拒绝；完全访问下自动发布，其他预设须人工审阅。`

/** Shared through gen-assets.mjs; leave room for template previews in the panel guide's 32 KiB JSON. */
export const authoringGuidance = `Recommended path: plugin_helper_guide(kind: tool|tool-with-panel|skill|skin) → create ONE candidate → plugin_candidate_read/write on the SAME candidateId → plugin_test(expectedHash) → plugin_install_local(expectedHash). Use only current-catalog tools. plugin_creator_guide adds delivery guidance. Compatibility plugin_helper_install test/commit/status uses candidateId as proposalId; commit submits the exact candidate. Full access automatically installs/trusts/enables and publishes a tested submission; other presets require human publication. Missing tool/Host capability: report it and keep the draft.
Choose tool for backend operations, tool-with-panel for a tool with its own React profile page, query/effect services and owner-store tests, skill for instructions, skin for CSS/tokens. Decide workspace versus plugin/app data ownership using the reference below. Add missing client/descriptor/manifest/tests to the SAME candidate; never scaffold a duplicate. / 后台用 tool，自带面板用 tool-with-panel，指引用 skill，外观用 skin；先定数据归属，在同一候选补能力。
Initial template: prefer plugin_scaffold({template:"tool",name:"my-agh-plugin"}) ONCE, or template:"tool-with-panel" for UI. This saves the complete manifest/client/tests instead of plugin_helper_create. Never use scaffold for recovery or reconstruct previewFiles: they omit manifest/tests. Otherwise create once from structured.files; the panel guide's initialCandidate example requires run_code to be offered. Read the saved template with plugin_candidate_read before adapting it; read README.md and the complete test files there for usage, interaction and restart examples. / 完整模板只保存一次；用 plugin_candidate_read 读取 README 与完整测试，不从预览重建。
Edit contract: read candidate → mode: "merge" with changed files and optional remove: [existing paths] → use the returned full-tree hash. Example: plugin_candidate_write({candidateId, expectedHash: currentHash, mode:"merge", files:[{path:"client/index.js",content:newSource}], remove:[]}). files is an array of {path,content}, never JSON.stringify(files); do not double-escape source. Untouched files stay. Nonexistent removal paths or paths in both files/remove are refused with path diagnostics. Limits: 64 files/128 KiB per file/256 KiB text. Default "replace" requires EVERY file. plugin_helper_write is the same alias, requiring candidateId/expectedHash. Assemble same-hash read pages for large files; never copy the whole tree to edit one file. Edits invalidate tests/review; retest the FINAL candidateHash. / 读取后用 merge 仅传改动，remove 显式删除；replace 须传全树，最终摘要重测。
Tests: read complete template tests with plugin_candidate_read. Use createPluginTestHost from '@agnes/host/author-testkit', host.invoke(toolName, args) and finally host.dispose(). Host reads inject from package.json. Supply options.context for used I/O ports; never invent PluginContext APIs or omit execute's invocation context. Use plugin_test; never pipe node --test into tail and hide its exit status. Mocks and Host registration/invocation tests do not prove installation/browser effects. / 使用公共 testkit 与受控 plugin_test；不得用管道隐藏退出码，mock 或登记测试不证明安装与外观。
${toolSafetyGuidance}
${authorReference}
Report receipt operation, stage and candidateId. Continue the same draft after write/test/submit failure; read its current hash first. Successful create stays successful. Duplicate only on explicit human request. Distinguish unavailable-host-capability, permission-denied, stale-hash and validation-failure; never invent settings/switches, infer “admin disabled” or bypass refusal with shell/config edits.
Report separately: draft generated; structure validated (explicit evidence); candidate test passed (exact hash, at least one executed test); install verified (installed/runtime evidence); browser/appearance verified; published (published receipt only). JSON/path/CSS assertions and backend status do not prove installation or appearance. If browser checks are unavailable, report “browser/appearance not verified” and ask the human to check light/dark mode, disable and default restoration.
Before install instructions, verify CLI executable/version/help, effective home/profile and daemon startup workspace via supported CLI/status output, never environment variables or credentials. Supported: agh dev <plugin-folder>, agh plugins add, agh plugins pack. dev requires a folder below the daemon startup workspace. Do not claim only update/uninstall exist or server stop is required without runtime evidence.
Download: assemble every same-hash sourceFiles page with plugin_candidate_read. Copy all relative paths through authorized workspace writes into a new staging folder OUTSIDE plugin/Skill discovery roots and private AGH home; never execute entry/lifecycle scripts. Use the verified CLI's agh plugins pack <staging-folder> <new-output.tgz>, never a hand-made archive. Include package.json, entry, descriptor and relative assets. After successful packing, call present with the workspace .tgz filesystem path (max 32 MiB), never artifact://. Offer ONE complete archive; loose CSS/JSON cards or candidate-source.json are previews. If workspace/pack/present is unavailable, report delivery incomplete and retain the candidate. Packing/download proves no installation, trust, browser appearance or publication.
中文：完全访问自动安装、信任、启用和发布，其他预设人工发布。按回执分阶段报告；后续失败保留原草稿并读当前摘要，不编造开关或绕过拒绝。无浏览器证据须明确未验证，请人工检查亮暗模式、禁用和默认恢复。安装指导前核实 CLI、home、profile 和启动工作区。下载须完整读取同摘要候选，保留相对路径，暂存于发现目录和私有 home 之外，不执行脚本；用已核实的 pack 生成完整包，再以工作区路径 present。无法交付则说明并保留候选；下载不等于安装或发布。`

/** These are tool-output claims, not persisted candidate state or authorization. */
export function verification(value) {
  const tests = value.tests
  return {
    draftGenerated: value.candidateId ? 'verified' : 'not-verified',
    structureValidated: value.preview?.blockers?.length === 0 ? 'verified' : 'not-verified',
    candidateTestPassed:
      tests?.state === 'passed' && tests.hash === value.candidateHash && tests.count > 0
        ? 'verified'
        : 'not-verified',
    installVerified: value.state === 'published' ? 'verified' : 'not-verified',
    browserAppearanceVerified: 'not-verified',
    published: value.state === 'published' ? 'verified' : 'not-verified',
  }
}

/**
 * The panel guide's model-visible JSON must stay within the default 32 KiB tool output budget. Its
 * text leaves the skin token and region lists, the last section of the author reference, to the skin
 * guide; the structured receipt keeps the full guidance.
 */
const skinReferenceAt = authorReference.indexOf('\n\nSkin tokens / ')
export const panelAuthoringGuidance =
  skinReferenceAt < 0
    ? authoringGuidance
    : authoringGuidance.replace(
        authorReference,
        `${authorReference.slice(0, skinReferenceAt)}\n\nSkin tokens and region selectors: call plugin_helper_guide(kind: skin). / 皮肤 token 与区域选择器见 plugin_helper_guide(kind: skin)。`,
      )

// Non-panel templates need the complete files in the model's 32 KiB text budget.
export const templateAuthoringGuidance = authoringGuidance.replace(
  /\n\nApplication workbench \/ [\s\S]*?(?=\n\nSkin tokens \/ )/,
  '\n\nApplication workbench / 应用业务工作台: plugin_helper_guide(kind: tool-with-panel).',
)
