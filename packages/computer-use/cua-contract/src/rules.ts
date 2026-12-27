export type Rule = (value: unknown) => boolean
export type Fields = Record<string, Rule>
export type Obj = Record<string, unknown>
export const object = (x: unknown): x is Obj =>
  !!x &&
  typeof x === 'object' &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null)
export const shape =
  (required: Fields, optional: Fields = {}): Rule =>
  (x) =>
    object(x) &&
    Reflect.ownKeys(x).every(
      (k) =>
        typeof k === 'string' &&
        (Object.hasOwn(required, k) || Object.hasOwn(optional, k)) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(x, k) ?? {}, 'value'),
    ) &&
    Object.entries(required).every(([k, r]) => Object.hasOwn(x, k) && r(x[k])) &&
    Object.entries(optional).every(([k, r]) => !Object.hasOwn(x, k) || r(x[k]))
export const one =
  (...values: unknown[]): Rule =>
  (x) =>
    values.includes(x)
export const either =
  (...rules: Rule[]): Rule =>
  (x) =>
    rules.some((r) => r(x))
export const array =
  (rule: Rule, max = 4096): Rule =>
  (x) =>
    Array.isArray(x) &&
    x.length <= max &&
    Reflect.ownKeys(x).length === x.length + 1 &&
    Array.from(x).every(rule)
export const int =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Rule =>
  (x) =>
    typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max
export const str: Rule = (x) => typeof x === 'string'
export const ref: Rule = (x) =>
  typeof x === 'string' && x.length > 0 && x.length <= 1024 && !/[\p{Cc}]/u.test(x)
export const bool = one(true, false)
export const uint = int()
export const positive = int(1)
export const numeric: Rule = (x) => typeof x === 'number' && Math.abs(x) <= Number.MAX_SAFE_INTEGER
export const label: Rule = (x) => typeof x === 'string' && [...x].length <= 120
