import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'

export type TelemetryAddress = Readonly<{ address: string; family: 4 | 6 }>

function numeric(address: string): bigint | undefined {
  const family = isIP(address)
  if (address.includes('%') || !family) return undefined
  if (family === 4) return address.split('.').reduce((n, word) => (n << 8n) | BigInt(word), 0n)
  // Mapped and IPv4-embedded spellings are deliberately unsupported.
  if (address.includes('.')) return undefined
  const halves = address.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const words =
    halves.length === 2
      ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
      : left
  return words.reduce((n, word) => (n << 16n) | BigInt(`0x${word}`), 0n)
}

const v4Special = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
]
const v6Special = ['2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3ffe::/16', '3fff::/20']
function ranges(cidrs: string[], width: number) {
  return cidrs.map((cidr) => {
    const [address = '', prefix = ''] = cidr.split('/')
    return { base: numeric(address) as bigint, shift: BigInt(width - Number(prefix)) }
  })
}
const excluded4 = ranges(v4Special, 32)
const excluded6 = ranges(v6Special, 128)
// IANA Global Unicast registry, updated 2025-10-10. Unlisted space is reserved, even
// inside 2000::/3. New allocations require a reviewed policy update; never fetch at runtime.
// https://www.iana.org/assignments/ipv6-unicast-address-assignments/
const allocated6 = ranges(
  [
    '2001:200::/23',
    '2001:400::/23',
    '2001:600::/23',
    '2001:800::/22',
    '2001:c00::/23',
    '2001:e00::/23',
    '2001:1200::/23',
    '2001:1400::/22',
    '2001:1800::/23',
    '2001:1a00::/23',
    '2001:1c00::/22',
    '2001:2000::/19',
    '2001:4000::/23',
    '2001:4200::/23',
    '2001:4400::/23',
    '2001:4600::/23',
    '2001:4800::/23',
    '2001:4a00::/23',
    '2001:4c00::/23',
    '2001:5000::/20',
    '2001:8000::/19',
    '2001:a000::/20',
    '2001:b000::/20',
    '2003::/18',
    '2400::/12',
    '2410::/12',
    '2600::/12',
    '2610::/23',
    '2620::/23',
    '2630::/12',
    '2800::/12',
    '2a00::/12',
    '2a10::/12',
    '2c00::/12',
  ],
  128,
)

/** Conservative policy: exclude all IANA special-purpose blocks, including their public exceptions.
 * https://www.iana.org/assignments/iana-ipv4-special-registry/
 * https://www.iana.org/assignments/iana-ipv6-special-registry/
 */
export function publicTelemetryAddress(address: string, family: number): boolean {
  if (isIP(address) !== family || (family !== 4 && family !== 6)) return false
  const value = numeric(address)
  if (value === undefined || (family === 6 && value >> 125n !== 1n)) return false
  const matches = ({ base, shift }: { base: bigint; shift: bigint }) => value >> shift === base >> shift
  return !(family === 4 ? excluded4 : excluded6).some(matches) && (family === 4 || allocated6.some(matches))
}

/** An attempt owns its Resolver, so cancelling cannot affect unrelated process DNS work. */
export async function telemetryAddresses(hostname: string, signal: AbortSignal): Promise<TelemetryAddress[]> {
  if (signal.aborted) throw new Error('E_TELEMETRY_ABORTED')
  const literal = isIP(hostname)
  if (literal) {
    if (!publicTelemetryAddress(hostname, literal)) throw new Error('E_TELEMETRY_ADDRESS')
    return [{ address: hostname, family: literal as 4 | 6 }]
  }
  const resolver = new Resolver()
  const cancel = () => resolver.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  const query = async (family: 4 | 6): Promise<TelemetryAddress[]> => {
    try {
      const addresses = await (family === 4 ? resolver.resolve4(hostname) : resolver.resolve6(hostname))
      return addresses.map((address) => ({ address, family }))
    } catch (error) {
      // Only an absent record is harmless. Timeouts/SERVFAIL must not hide a private family.
      if (['ENODATA', 'ENOTFOUND'].includes((error as NodeJS.ErrnoException)?.code ?? '')) return []
      throw new Error('E_TELEMETRY_DNS')
    }
  }
  try {
    const results = await Promise.allSettled([query(4), query(6)])
    if (results.some((result) => result.status === 'rejected')) throw new Error('E_TELEMETRY_DNS')
    const addresses = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    if (addresses.length === 0 || addresses.length > 64) throw new Error('E_TELEMETRY_DNS')
    if (addresses.some(({ address, family }) => !publicTelemetryAddress(address, family)))
      throw new Error('E_TELEMETRY_ADDRESS')
    return addresses
  } finally {
    signal.removeEventListener('abort', cancel)
    resolver.cancel()
  }
}

export function sameTelemetryPeer(actual: string | undefined, pinned: TelemetryAddress): boolean {
  if (!actual || actual.includes('%')) return false
  // OS dual-stack peer notation is allowed only as an exact representation of the IPv4 pin.
  if (pinned.family === 4 && actual.toLowerCase().startsWith('::ffff:')) {
    const suffix = actual.slice(7)
    if (isIP(suffix) === 4) return suffix === pinned.address
    const value = numeric(actual)
    return (
      value !== undefined && value >> 32n === 0xffffn && (value & 0xffffffffn) === numeric(pinned.address)
    )
  }
  return isIP(actual) === pinned.family && numeric(actual) === numeric(pinned.address)
}
