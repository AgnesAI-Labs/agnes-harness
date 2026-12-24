import { randomUUID } from 'node:crypto'

// IPC stays in the isolated preload. Neither the page nor the Host knows the
// presentation ID. Every new revision replaces it, including after extension.
export function bindHandoffs(ipc, window, local, visible, css) {
  const pending = new Map()
  ipc.on('agh:handoff:answer', (event, answer) => {
    const entry = pending.get(answer?.id)
    if (!entry || !local(event) || event.sender !== entry.contents) return
    const { card, finish } = entry
    if (answer.revision !== card.revision || !visible(card.session, true)) return
    if (answer.choice !== 'cancel' && !window()?.isFocused()) return finish('cancel')
    finish(answer.choice)
  })
  return (card, signal) => {
    signal.throwIfAborted()
    if (!visible(card.session, true)) throw Error('STALE_HANDOFF')
    const contents = window().webContents
    const id = randomUUID()
    return new Promise((resolve) => {
      const cancel = () => finish('cancel')
      const finish = (choice) => {
        if (!pending.delete(id)) return
        signal.removeEventListener('abort', cancel)
        clearTimeout(timer)
        if (!contents.isDestroyed()) contents.send('agh:handoff:card', { id, closed: true })
        resolve(choice)
      }
      const timer = setTimeout(
        cancel,
        Math.max(1, Math.min(2147483647, Date.parse(card.expiresAt) - Date.now())),
      )
      pending.set(id, { card, contents, finish })
      signal.addEventListener('abort', cancel, { once: true })
      contents.send('agh:handoff:card', { ...card, id, css })
    })
  }
}
