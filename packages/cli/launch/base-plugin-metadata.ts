import type { AgnesPluginManifestEntry } from '@agnes/package-manager'

// Static SEA metadata; packaged-host.test.ts checks equality with the normalized author manifest.
export const AGNES_BASE_PLUGIN_METADATA: Readonly<
  Record<string, NonNullable<AgnesPluginManifestEntry['metadata']>>
> = {
  'tool-policy:default': {
    displayName: 'Approval rules',
    summary: 'Decides which tool actions need approval under the selected session policy.',
    description: 'Decides which tool actions need approval under the selected session policy.',
    locales: {
      'zh-CN': {
        displayName: '审批规则',
        summary: '按会话策略判断哪些工具操作需要先获得批准。',
        description: '按会话策略判断哪些工具操作需要先获得批准。',
      },
    },
  },
  'observability:otel': {
    displayName: 'Task telemetry',
    summary: 'Exports configured task telemetry to help operators diagnose execution and usage.',
    description: 'Exports configured task telemetry to help operators diagnose execution and usage.',
    locales: {
      'zh-CN': {
        displayName: '任务遥测',
        summary: '导出已配置的任务遥测，帮助运维人员诊断执行与用量。',
        description: '导出已配置的任务遥测，帮助运维人员诊断执行与用量。',
      },
    },
  },
  'seam-providers:default': {
    displayName: 'Core runtime services',
    summary:
      'Provides the default approval prompts, identity, usage accounting, checkpoints, artifact storage and progress checks.',
    description:
      'Provides the default approval prompts, identity, usage accounting, checkpoints, artifact storage and progress checks.',
    locales: {
      'zh-CN': {
        displayName: '核心运行服务',
        summary: '提供默认的审批提示、身份、用量记录、文件检查点、产物存储和进度检查。',
        description: '提供默认的审批提示、身份、用量记录、文件检查点、产物存储和进度检查。',
      },
    },
  },
  'loop:agnes.default': {
    displayName: 'Default Agent Loop',
    summary: 'Runs the default agent workflow through model calls, tools, approvals and continuation.',
    description: 'Runs the default agent workflow through model calls, tools, approvals and continuation.',
    locales: {
      'zh-CN': {
        displayName: '默认 Agent Loop',
        summary: '通过模型调用、工具、审批与续接执行默认 Agent 工作流。',
        description: '通过模型调用、工具、审批与续接执行默认 Agent 工作流。',
      },
    },
  },
  'reference-resolvers:default': {
    displayName: 'Conversation references',
    summary: 'Resolves supported file and session references attached to a conversation.',
    description: 'Resolves supported file and session references attached to a conversation.',
    locales: {
      'zh-CN': {
        displayName: '对话引用',
        summary: '解析对话中附带的受支持文件与会话引用。',
        description: '解析对话中附带的受支持文件与会话引用。',
      },
    },
  },
}
