// Tool payloads are data, not protocol envelopes. Transform their string
// values (including a scalar root) without modifying the caller's objects.
export function mapTextValues(value, transform, seen = new WeakMap()) {
  if (typeof value === "string") return transform(value)
  if (value === null || typeof value !== "object") return value
  const array = Array.isArray(value)
  const proto = Object.getPrototypeOf(value)
  if (!array && proto !== Object.prototype && proto !== null) return value
  if (seen.has(value)) return seen.get(value)

  const copy = array ? value.slice() : { __proto__: proto, ...value }
  seen.set(value, copy)
  for (const key of Object.keys(value)) copy[key] = mapTextValues(value[key], transform, seen)
  return copy
}
