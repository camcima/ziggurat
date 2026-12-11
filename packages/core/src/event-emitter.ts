/**
 * An event listener. Listeners are fire-and-forget: emit() never awaits them,
 * and neither a throw nor a rejected promise from one reaches the emitter or
 * the cache operation that emitted the event.
 *
 * The return type is `unknown`, not `void | Promise<void>`: TypeScript lets a
 * value-returning function stand in for `() => void` but not for that union,
 * which rejected listeners like `(e) => events.push(e)`.
 */
export type Listener<T> = (event: T) => unknown;

/**
 * One registration. Wrapping the function gives each on() call its own
 * identity, so registering the same function twice yields two independent
 * registrations — each disposer removes only its own, as with Node's
 * EventEmitter.
 */
interface Registration {
  readonly listener: Listener<never>;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export class TypedEventEmitter<TEventMap extends Record<string, unknown>> {
  private listeners = new Map<keyof TEventMap, Set<Registration>>();

  on<K extends keyof TEventMap>(event: K, listener: Listener<TEventMap[K]>): () => void {
    const registration: Registration = { listener };
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(registration);
    return () => {
      // Look the set up at call time: after removeAllListeners() a later
      // on() creates a new set, and a disposer holding the old one would
      // remove nothing. Idempotent — a second call finds nothing to delete.
      const current = this.listeners.get(event);
      if (current?.delete(registration) && current.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  emit<K extends keyof TEventMap>(event: K, data: TEventMap[K]): void {
    const set = this.listeners.get(event);
    if (set === undefined || set.size === 0) return;
    // Iterate a snapshot: a Set iterator visits entries added during
    // iteration, so a listener that subscribes to this same event would
    // otherwise receive the in-progress event (or loop forever if it
    // subscribes unconditionally). Matches Node's EventEmitter.
    for (const { listener } of Array.from(set)) {
      try {
        const result = (listener as Listener<TEventMap[K]>)(data);
        // An async listener returns a promise instead of throwing; without
        // a handler its rejection would be unhandled and, under Node's
        // default --unhandled-rejections=throw, crash the process.
        if (isThenable(result)) {
          result.then(undefined, () => {
            // Listener errors must not affect cache operations
          });
        }
      } catch {
        // Listener errors must not affect cache operations
      }
    }
  }

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- K narrows `event` to the event names, like on() and emit()
  hasListeners<K extends keyof TEventMap>(event: K): boolean {
    const set = this.listeners.get(event);
    return set !== undefined && set.size > 0;
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
