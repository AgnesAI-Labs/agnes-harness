import { defaultToolPolicy, type ProviderPluginContext, toolPolicyKind } from '@agnes/extension-api'
import { sandboxToolPolicies } from '../../sandbox/src/tool-policies.js'
import { createAutoReviewPolicy } from './auto-review.js'
import { selectAutoReviewSettings } from './settings.js'

export const toolPolicy = { ...defaultToolPolicy, settings: selectAutoReviewSettings }
export const toolPolicyPlugin = {
  inject: ['providers'],
  apply(ctx: ProviderPluginContext) {
    ctx.providers.register(toolPolicyKind, toolPolicy)
    ctx.providers.register(toolPolicyKind, createAutoReviewPolicy(toolPolicy))
    for (const policy of sandboxToolPolicies) ctx.providers.register(toolPolicyKind, policy)
  },
}
