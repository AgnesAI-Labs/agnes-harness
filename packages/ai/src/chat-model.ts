/**
 * Known generation and side-model IDs are never conversation models, including relay-qualified IDs.
 * Unknown IDs remain usable for custom chat deployments; image input does not imply image output.
 */
export function isChatModelId(id: string): boolean {
  return !/(?:^|[/:])(?:agnes-(?:image|video)(?:[-.]|$)|agnes-sys1|jev(?:[._-]|$)|(?:sensevoicesmall|cosyvoice2-0\.5b|gpt-4o-mini-(?:transcribe|tts)|stepaudio-3-(?:asr-max|tts))$|dall-e(?:[-.]|$)|gpt-image(?:[-.]|$)|text-embedding(?:[-.]|$)|whisper(?:[-.]|$)|tts-\d|omni-moderation(?:[-.]|$)|text-moderation(?:[-.]|$))/i.test(
    id,
  )
}
