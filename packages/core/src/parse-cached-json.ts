/**
 * JSON.parse turns a `"__proto__"` key into an own data property rather than
 * setting the prototype, and a consumer that later merges the value
 * (Object.assign, a recursive deep-merge) can then replace a prototype. Code
 * cannot create such a property through ordinary assignment, so no value
 * ziggurat itself writes contains one; dropping it loses nothing.
 */
function dropProtoKeys(key: string, value: unknown): unknown {
  return key === "__proto__" ? undefined : value;
}

/**
 * `JSON.parse` for cached payloads: identical, except that any `"__proto__"`
 * key, at any depth, is dropped so the result cannot carry a
 * prototype-pollution gadget. Throws on invalid JSON, like `JSON.parse`.
 *
 * Use it in custom adapters for anything read back from storage.
 */
export function parseCachedJson(raw: string): unknown {
  // The reviver costs a call per key, so only pay it when the payload could
  // spell the key: literally, or through a \u escape (JSON.stringify only
  // emits those for control characters and lone surrogates).
  return raw.includes("__proto__") || raw.includes("\\u")
    ? JSON.parse(raw, dropProtoKeys)
    : JSON.parse(raw);
}
