import { Type } from '@sinclair/typebox'
import { PromptRequest } from '../gen/ts/acp.js'

export const ScopedPromptRequest = Type.Intersect([
  PromptRequest,
  Type.Object({
    _meta: Type.Object({
      'ai.agnes.harness': Type.Object({ permissionReceipt: Type.String({ minLength: 36, maxLength: 36 }) }),
    }),
  }),
])
