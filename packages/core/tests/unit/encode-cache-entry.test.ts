import { describe, it, expect } from 'vitest';
import { decodeCacheEntry, encodeCacheEntry } from '../../src/decode-cache-entry.js';

describe('encodeCacheEntry', () => {
  it.each([null, 0, '', false, { a: [1] }])('round-trips %j', (value) => {
    const raw = encodeCacheEntry(value, 123);
    expect(raw).toBeTypeOf('string');
    expect(decodeCacheEntry(raw!)).toEqual({ value, expiresAt: 123 });
  });

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['an object whose toJSON() returns undefined', { toJSON: () => undefined }],
  ])('returns undefined for %s', (_name, value) => {
    expect(encodeCacheEntry(value, null)).toBeUndefined();
  });

  it('throws on a circular value, like JSON.stringify', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => encodeCacheEntry(circular, null)).toThrow(TypeError);
  });
});
