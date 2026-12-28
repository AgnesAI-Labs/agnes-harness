/** How pi-ai opens the message it puts tool images in on a chat-completions wire. */
const TOOL_IMAGES = 'Attached image(s) from tool result:'

type Part = { type?: unknown; text?: unknown }

/**
 * Text the final payload has and the request does not. A chat-completions tool message cannot carry a
 * picture, so pi-ai sends the pictures of a batch of tool results in a user message of their own, under
 * a line of its own. It is read from the payload rather than assumed, so a report always means sent.
 */
export function wireText(payload: unknown): string[] {
  const messages = (payload as { messages?: unknown } | null | undefined)?.messages
  if (!Array.isArray(messages)) return []
  const added = messages.some((message: { role?: unknown; content?: unknown } | null) => {
    if (message?.role !== 'user' || !Array.isArray(message.content)) return false
    const [line, picture] = message.content as Part[]
    return line?.text === TOOL_IMAGES && picture?.type === 'image_url'
  })
  return added ? [TOOL_IMAGES] : []
}
