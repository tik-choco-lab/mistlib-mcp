import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";

const html = readFileSync(new URL("./pairing.html", import.meta.url), "utf8");
const [, script] = html.match(/<script>([\s\S]*?)<\/script>/);

afterEach(() => vi.useRealTimers());

test.each([
  ["completeConnection", "connected", 30_000, undefined],
  ["unpair", "unpaired", 500, 500],
])("shows the stall hint and clears it on %s", async (action, state, wait, delay) => {
  vi.useFakeTimers();
  const { createFakeProvider, watchConnectionHint } = runInNewContext(
    script + "\n({ createFakeProvider, watchConnectionHint })",
    { setTimeout, clearTimeout },
  );
  const provider = createFakeProvider();
  const showHint = vi.fn();
  watchConnectionHint(provider, showHint, delay);
  await provider.pair("DEMO-STALL");

  vi.advanceTimersByTime(wait - 1);
  expect(showHint).toHaveBeenLastCalledWith("");
  vi.advanceTimersByTime(1);
  expect(showHint).toHaveBeenLastCalledWith(expect.stringMatching(/^Still connecting\./));
  expect(provider.status.state).toBe("connecting");

  provider[action]();
  vi.advanceTimersByTime(wait);
  expect(provider.status.state).toBe(state);
  expect(showHint).toHaveBeenLastCalledWith("");
});
