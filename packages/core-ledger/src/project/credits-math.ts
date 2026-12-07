// Most wire amounts round-trip as a number. Keep the exact decimal string when
// they do not, so intermediate folds and serialized checkpoints retain the remainder.
export type CreditTotal = string | number
function decimal(value: CreditTotal) {
  const [mantissa, exponent] = String(value).toLowerCase().split('e')
  const [whole, fraction = ''] = mantissa!.split('.')
  return { units: BigInt(whole! + fraction), power: Number(exponent ?? 0) - fraction.length }
}
export function addCredits(total: CreditTotal, amount: number): CreditTotal {
  if (!Number.isFinite(amount)) throw new RangeError('non-finite credit amount')
  if (!amount) return total
  if (!total) return amount
  const left = decimal(total),
    right = decimal(amount)
  const power = Math.min(left.power, right.power)
  const units =
    left.units * 10n ** BigInt(left.power - power) + right.units * 10n ** BigInt(right.power - power)
  if (!units) return 0
  const text = String(units) + 'e' + power
  const value = Number(text)
  if (Number.isFinite(value)) {
    const parsed = decimal(value)
    const common = Math.min(parsed.power, power)
    if (parsed.units * 10n ** BigInt(parsed.power - common) === units * 10n ** BigInt(power - common))
      return value
  }
  return text
}
