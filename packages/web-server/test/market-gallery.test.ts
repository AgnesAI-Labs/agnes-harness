import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { marketImage } from '../src/market-gallery.js'

it('only loads the exact reviewed WebP, with bounded reads and no redirects', async () => {
  const webp = 'RIFF\x04\0\0\0WEBP'
  const hash = createHash('sha256').update(webp).digest('hex')
  const url = `/market-gallery/${hash}.webp`
  const load = vi.fn(async () => new Response(webp))
  for (const invalid of ['../', url + '?x', url + '.html', url.toUpperCase(), 'https://example.org' + url])
    expect(await marketImage(invalid, load)).toBeUndefined()
  expect(load).not.toHaveBeenCalled()
  expect(await marketImage(url, load)).toEqual(Buffer.from(webp))
  expect(load).toHaveBeenCalledWith(
    `https://raw.githubusercontent.com/AgnesAI-Labs/agh-plugin-market/main/docs/gallery/${hash}.webp`,
    expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
  )
  for (const bytes of ['not a webp', webp + 'x', 'x'.repeat(524289)])
    expect(await marketImage(url, async () => new Response(bytes))).toBeUndefined()
  expect(await marketImage(url.replace(hash, '0'.repeat(64)), load)).toBeUndefined()
})
