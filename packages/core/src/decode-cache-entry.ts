import { parseCachedJson } from './parse-cached-json.js';
import type { CacheEntry } from './types.js';

/**
 * Serializes a value and its expiry into the envelope decodeCacheEntry()
 * reads. Returns `undefined` when JSON cannot represent the value at all
 * (undefined, a function, a symbol, an object whose toJSON() returns
 * undefined): the caller should then skip the write, because an envelope
 * without a value would replace a good entry with one that reads as a miss.
 * Throws on circular values and BigInt, like JSON.stringify.
 */
export function encodeCacheEntry(value: unknown, expiresAt: number | null): string | undefined {
  const raw = JSON.stringify({ value, expiresAt });
  // JSON.stringify omits a property it cannot represent, and `value` comes first.
  return raw.startsWith('{"value":') ? raw : undefined;
}

/**
 * Parses a JSON-serialized `{ value, expiresAt }` envelope, as stored by the
 * Redis and Memcache adapters, and checks its shape. Returns `null` — a miss —
 * for invalid JSON or any payload that is not a non-null object with an own
 * `value` property and an `expiresAt` that is `null` or a finite number.
 *
 * Only the envelope is checked. `value` is whatever the payload holds; the
 * caller's `T` is not verified at runtime. Any `"__proto__"` key, at any
 * depth, is dropped (see parseCachedJson).
 */
export function decodeCacheEntry<T>(raw: string): CacheEntry<T> | null {
  let parsed: unknown;
  try {
    parsed = parseCachedJson(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.hasOwn(parsed, 'value') ||
    !Object.hasOwn(parsed, 'expiresAt')
  ) {
    return null;
  }
  const { value, expiresAt } = parsed as { value: T; expiresAt: unknown };
  if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) {
    return null;
  }
  return { value, expiresAt };
}
