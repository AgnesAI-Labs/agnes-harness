import browserFull from './screenshots/market-agnes-browser-full.webp'
import browserThumb from './screenshots/market-agnes-browser-thumb.webp'
import computerFull from './screenshots/market-agnes-computer-use-full.webp'
import computerThumb from './screenshots/market-agnes-computer-use-thumb.webp'

export const galleries = new Map<string, readonly { thumb: string; src: string }[]>([
  ['official:@agnes/browser', [{ thumb: browserThumb, src: browserFull }]],
  ['official:@agnes/computer-use', [{ thumb: computerThumb, src: computerFull }]],
])
