import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchConnectionHint } from "../index.js";
import type { ProviderStatus } from "./types.js";

function createStatusSource(state: ProviderStatus["state"]) {
  let listener: ((status: ProviderStatus) => void) | undefined;
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const provider = {
    status: { state },
    onStatus(callback: (status: ProviderStatus) => void) {
      listener = callback;
      return unsubscribe;
    },
  };
  return {
    provider,
    unsubscribe,
    emit(status: ProviderStatus) {
      provider.status = status;
      listener?.(status);
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each(["connected", "unpaired"] as const)("clears a displayed hint on %s", (state) => {
  const { provider, emit } = createStatusSource("connecting");
  const onHint = vi.fn();
  const stop = watchConnectionHint(provider, { onHint });
  vi.advanceTimersByTime(29_999);
  expect(onHint).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onHint).toHaveBeenCalledOnce();
  expect(onHint).toHaveBeenLastCalledWith(expect.stringContaining("Still connecting."));
  emit({ state });
  expect(onHint).toHaveBeenCalledTimes(2);
  expect(onHint).toHaveBeenLastCalledWith("");
  stop();
});

it("measures continuous connecting and ignores repeated states", () => {
  const { provider, emit } = createStatusSource("unpaired");
  const onHint = vi.fn();
  const stop = watchConnectionHint(provider, { delayMs: 100, onHint });
  emit({ state: "connecting" });
  vi.advanceTimersByTime(50);
  emit({ state: "connected" });
  emit({ state: "connecting" });
  vi.advanceTimersByTime(50);
  emit({ state: "connecting", fingerprint: "updated" });
  vi.advanceTimersByTime(49);
  expect(onHint).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  emit({ state: "connecting" });
  vi.advanceTimersByTime(100);
  expect(onHint).toHaveBeenCalledOnce();
  stop();
});

it("cancels the timer and unsubscribes on stop", () => {
  const { provider, emit, unsubscribe } = createStatusSource("connecting");
  const onHint = vi.fn();
  const stop = watchConnectionHint(provider, { delayMs: 100, onHint });
  stop();
  stop();
  emit({ state: "unpaired" });
  emit({ state: "connecting" });
  vi.advanceTimersByTime(100);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(onHint).not.toHaveBeenCalled();
});
