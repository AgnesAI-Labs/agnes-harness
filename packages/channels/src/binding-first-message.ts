import type { ChannelAuthFirstMessage, OwnedStore } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import type { Target } from './binding-discovery.js'
import { bindingFirstMessageKey } from './binding-migration.js'
import { type Binding, effectiveMode } from './binding-options.js'
import type { Runner } from './runner/runner.js'

export function createBindingFirstMessages(store: OwnedStore, bindingKey: string, save: () => void) {
  const key = bindingFirstMessageKey(bindingKey)
  const clear = (binding: Binding) => {
    delete binding.firstMessage
    store.delete(key)
    save()
  }
  return {
    activate(binding: Binding, message?: ChannelAuthFirstMessage) {
      binding.state = 'active'
      if (!message) {
        save()
        return
      }
      store.transaction(() => {
        store.set(key, message as unknown as JsonValue)
        binding.firstMessage = true
        save()
      })
    },
    remove(binding: Binding) {
      if (binding.firstMessage) store.transaction(() => clear(binding))
      else save()
    },
    async submit(binding: Binding, target: Target, runner: Runner | undefined) {
      if (
        !binding.firstMessage ||
        effectiveMode(binding) !== 'sync' ||
        !target.accountId ||
        !runner?.bindingReady(target.key, binding.sessionId)
      )
        return
      const message = store.get(key) as ChannelAuthFirstMessage | undefined
      if (message?.chatId !== target.chatId) return
      if (await runner.inbound.submitBindingMessage(target.key, binding.sessionId, target.accountId, message))
        store.transaction(() => clear(binding))
    },
  }
}
