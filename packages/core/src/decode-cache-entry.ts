import type { CacheEntry } from "./types.js";

/**
 * JSON.parse turns a `"__proto__"` key into an own data property rather than
 * setting the prototype, and a consumer that later merges the value
 * (Object.assign, a recursive deep-merge) can then replace a prototype. Code
 * cannot create such a property through ordinary assignment, so no entry
 * ziggurat itself writes contains one; dropping it loses nothing.
 */
function dropProtoKeys(key: string, value: unknown): unknown {
  return key === "__proto__" ? undefined : value;
}

/**
 * Parses a JSON-serialized `{ value, expiresAt }` envelope, as stored by the
 * Redis and Memcache adapters, and checks its shape. Returns `null` — a miss —
 * for invalid JSON or any payload that is not a non-null object with an own
 * `value` property and an `expiresAt` that is `null` or a finite number.
 *
 * Only the envelope is checked. `value` is whatever the payload holds; the
 * caller's `T` is not verified at runtime. Any `"__proto__"` key, at any
 * depth, is dropped so the decoded value cannot carry a prototype-pollution
 * gadget.
 */
export function decodeCacheEntry<T>(raw: string): CacheEntry<T> | null {
  let parsed: unknown;
  try {
    // The reviver costs a call per key, so only pay it when the payload could
    // spell the key: literally, or through a \u escape (JSON.stringify only
    // emits those for control characters and lone surrogates).
    parsed =
      raw.includes("__proto__") || raw.includes("\\u")
        ? JSON.parse(raw, dropProtoKeys)
        : JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.hasOwn(parsed, "value") ||
    !Object.hasOwn(parsed, "expiresAt")
  ) {
    return null;
  }
  const { value, expiresAt } = parsed as { value: T; expiresAt: unknown };
  if (
    expiresAt !== null &&
    (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))
  ) {
    return null;
  }
  return { value, expiresAt };
}
