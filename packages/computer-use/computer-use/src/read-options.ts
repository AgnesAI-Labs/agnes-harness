import type { ActionOptions } from '@agnes/cua/tool'

// Static syntax only. The runtime still intersects the selected provider with
// the live device before admitting either an expanded read or a continuation.
export function readOptions(platform: string): ActionOptions | undefined {
  if (platform === 'darwin')
    return {
      platform,
      expandedState: true,
      statePages: true,
      html: false,
      systemInput: ['mouseMove', 'pressKey'],
    }
  if (platform === 'win32')
    return {
      platform,
      systemInput: ['mouseMove', 'pressKey', 'click', 'toggleMouse', 'drag', 'sendKeyEvent', 'scroll'],
    }
}
