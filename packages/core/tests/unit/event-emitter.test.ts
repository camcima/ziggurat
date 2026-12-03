import { describe, it, expect, vi } from "vitest";
import { TypedEventEmitter } from "../../src/event-emitter.js";

type TestEvents = {
  ping: { message: string };
  pong: { count: number };
};

describe("TypedEventEmitter", () => {
  it("should call listener when event is emitted", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    emitter.on("ping", listener);

    emitter.emit("ping", { message: "hello" });

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({ message: "hello" });
  });

  it("should support multiple listeners on the same event", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener1 = vi.fn();
    const listener2 = vi.fn();
    emitter.on("ping", listener1);
    emitter.on("ping", listener2);

    emitter.emit("ping", { message: "hello" });

    expect(listener1).toHaveBeenCalledOnce();
    expect(listener2).toHaveBeenCalledOnce();
  });

  it("should not call listeners for different events", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const pingListener = vi.fn();
    const pongListener = vi.fn();
    emitter.on("ping", pingListener);
    emitter.on("pong", pongListener);

    emitter.emit("ping", { message: "hello" });

    expect(pingListener).toHaveBeenCalledOnce();
    expect(pongListener).not.toHaveBeenCalled();
  });

  it("should return an unsubscribe function", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener = vi.fn();
    const unsub = emitter.on("ping", listener);

    emitter.emit("ping", { message: "first" });
    unsub();
    emitter.emit("ping", { message: "second" });

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({ message: "first" });
  });

  it("should not throw when emitting with no listeners", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    expect(() => emitter.emit("ping", { message: "hello" })).not.toThrow();
  });

  it("should report hasListeners correctly", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    expect(emitter.hasListeners("ping")).toBe(false);

    const unsub = emitter.on("ping", vi.fn());
    expect(emitter.hasListeners("ping")).toBe(true);
    expect(emitter.hasListeners("pong")).toBe(false);

    unsub();
    expect(emitter.hasListeners("ping")).toBe(false);
  });

  it("should not break when a listener throws", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener1 = vi.fn();
    const throwingListener = vi.fn(() => {
      throw new Error("listener error");
    });
    const listener2 = vi.fn();
    emitter.on("ping", listener1);
    emitter.on("ping", throwingListener);
    emitter.on("ping", listener2);

    expect(() => emitter.emit("ping", { message: "hello" })).not.toThrow();

    expect(listener1).toHaveBeenCalledOnce();
    expect(throwingListener).toHaveBeenCalledOnce();
    expect(listener2).toHaveBeenCalledOnce();
  });

  it("should remove all listeners", () => {
    const emitter = new TypedEventEmitter<TestEvents>();
    const listener1 = vi.fn();
    const listener2 = vi.fn();
    emitter.on("ping", listener1);
    emitter.on("pong", listener2);

    emitter.removeAllListeners();

    emitter.emit("ping", { message: "hello" });
    emitter.emit("pong", { count: 1 });

    expect(listener1).not.toHaveBeenCalled();
    expect(listener2).not.toHaveBeenCalled();
    expect(emitter.hasListeners("ping")).toBe(false);
    expect(emitter.hasListeners("pong")).toBe(false);
  });

  describe("registration lifecycle", () => {
    it("treats the same function registered twice as two registrations", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const shared = vi.fn();
      const unsubA = emitter.on("ping", shared);
      emitter.on("ping", shared);

      emitter.emit("ping", { message: "both" });
      expect(shared).toHaveBeenCalledTimes(2);

      // One owner's teardown must not detach the other owner's registration.
      unsubA();
      emitter.emit("ping", { message: "one left" });
      expect(shared).toHaveBeenCalledTimes(3);
      expect(emitter.hasListeners("ping")).toBe(true);
    });

    it("unsubscribe is idempotent", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const shared = vi.fn();
      const unsubA = emitter.on("ping", shared);
      emitter.on("ping", shared);

      unsubA();
      unsubA();
      emitter.emit("ping", { message: "hello" });
      expect(shared).toHaveBeenCalledOnce();
    });

    it("an old disposer cannot touch registrations made after removeAllListeners()", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const listener = vi.fn();
      const staleUnsub = emitter.on("ping", listener);
      emitter.removeAllListeners();

      const freshUnsub = emitter.on("ping", listener);
      staleUnsub();
      emitter.emit("ping", { message: "still subscribed" });
      expect(listener).toHaveBeenCalledOnce();

      freshUnsub();
      emitter.emit("ping", { message: "now detached" });
      expect(listener).toHaveBeenCalledOnce();
      expect(emitter.hasListeners("ping")).toBe(false);
    });
  });

  describe("re-entrancy", () => {
    it("does not deliver the in-progress event to a listener added during dispatch", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const late = vi.fn();
      // Unconditional self-registration: with a live Set iterator this loops
      // forever; with a snapshot it adds exactly one listener per emit.
      emitter.on("ping", () => {
        emitter.on("ping", late);
      });

      emitter.emit("ping", { message: "first" });
      expect(late).not.toHaveBeenCalled();

      emitter.emit("ping", { message: "second" });
      expect(late).toHaveBeenCalledOnce();
    });

    it("a listener removed during dispatch still gets the in-progress event, then no more", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const second = vi.fn();
      let unsubSecond = () => {};
      emitter.on("ping", () => {
        unsubSecond();
      });
      unsubSecond = emitter.on("ping", second);

      emitter.emit("ping", { message: "hello" });
      // A snapshot would still call it this once, as Node's EventEmitter does.
      expect(second).toHaveBeenCalledOnce();
      emitter.emit("ping", { message: "again" });
      expect(second).toHaveBeenCalledOnce();
    });
  });

  describe("async listeners", () => {
    it("swallows a rejection from an async listener", async () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const after = vi.fn();
        emitter.on("ping", async () => {
          await Promise.resolve();
          throw new Error("transport down");
        });
        emitter.on("ping", after);

        expect(() => emitter.emit("ping", { message: "hello" })).not.toThrow();
        expect(after).toHaveBeenCalledOnce();

        // Give the rejection time to surface as unhandled if it would.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it("does not await async listeners", () => {
      const emitter = new TypedEventEmitter<TestEvents>();
      let settled = false;
      emitter.on("ping", async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        settled = true;
      });
      emitter.emit("ping", { message: "hello" });
      expect(settled).toBe(false);
    });
  });
});
