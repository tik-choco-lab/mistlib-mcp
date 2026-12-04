import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";

import { watchConnectionHint } from "../src/provider/connection-hint.js";
import { pairingErrorMessage, WIRE_CODES } from "../src/wire/errors.js";
import { statusMessage } from "../src/provider/status-message.js";

const html = readFileSync(new URL("./pairing.html", import.meta.url), "utf8");
const [, script] = html.match(/<script>([\s\S]*?)<\/script>/);

afterEach(() => vi.useRealTimers());

test.each([
  ["completeConnection", "connected", 30_000, undefined],
  ["unpair", "unpaired", 500, 500],
])("shows the stall hint and clears it on %s", async (action, state, wait, delay) => {
  vi.useFakeTimers();
  const createFakeProvider = runInNewContext(
    script + "\ncreateFakeProvider",
    { setTimeout, clearTimeout },
  );
  const provider = createFakeProvider();
  const showHint = vi.fn();
  watchConnectionHint(provider, { onHint: showHint, delayMs: delay });
  await provider.pair("DEMO-STALL");

  vi.advanceTimersByTime(wait - 1);
  expect(showHint).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(showHint).toHaveBeenLastCalledWith(expect.stringMatching(/^Still connecting\./));
  expect(provider.status.state).toBe("connecting");

  provider[action]();
  vi.advanceTimersByTime(wait);
  expect(provider.status.state).toBe(state);
  expect(showHint).toHaveBeenLastCalledWith("");
});

test.each([
  ["ja", "en-US", "ja", "オフラインで試せるペアリング例"],
  ["zh", "en-US", "zh", "离线配对示例"],
  [null, "en-US", "en", "Offline pairing example"],
  ["fr", "fr-FR", "en", "Offline pairing example"],
])("sets html lang and title for ?lang=%s", (requested, browser, lang, title) => {
  expect(html).toMatch(/<html lang="en">/);
  expect(html).toContain("<title>Offline pairing example</title>");

  const doc = {
    documentElement: { lang: "en" },
    title: "",
    querySelector: () => ({}),
    querySelectorAll: () => [],
  };
  const { pickLanguage, localizePage } = runInNewContext(
    script + "\n({ pickLanguage, localizePage })",
  );
  localizePage(doc, pickLanguage(requested, browser));
  expect(doc.documentElement.lang).toBe(lang);
  expect(doc.title).toBe(title);
});

test.each(["en", "ja", "zh"])("contains no copies of SDK messages for %s", (lang) => {
  vi.useFakeTimers();
  for (const code of [WIRE_CODES.INVALID_PAIRING_CODE, WIRE_CODES.EXPIRED]) {
    expect(html).not.toContain(pairingErrorMessage({ code }, lang));
  }
  for (const state of ["unpaired", "connecting", "connected"]) {
    expect(html).not.toContain(statusMessage({ state }, lang));
  }
  expect(html).toContain('from "../dist/provider/status-message.js"');
  expect(html).toContain("statusMessage(status, language)");

  const onHint = vi.fn();
  const stop = watchConnectionHint(
    { status: { state: "connecting" }, onStatus: () => () => {} },
    { lang, delayMs: 1, onHint },
  );
  vi.advanceTimersByTime(1);
  expect(onHint).toHaveBeenCalledOnce();
  expect(html).not.toContain(onHint.mock.calls[0][0]);
  stop();
});
