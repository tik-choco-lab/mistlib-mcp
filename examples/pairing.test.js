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

// Runs the page's classic (non-module) scripts the way a browser would on first load.
const classicScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

function memoryStorage(entries = {}) {
  const data = new Map(Object.entries(entries));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
  };
}

function loadPage({ search = "", languages = [], language, localStorage = memoryStorage() } = {}) {
  const doc = {
    documentElement: { lang: "en" },
    title: "",
    querySelector: () => ({}),
    querySelectorAll: () => [],
  };
  const context = {
    document: doc,
    location: { search },
    navigator: { languages, language },
    localStorage,
    URLSearchParams,
  };
  for (const code of classicScripts) runInNewContext(code, context);
  return { doc, context };
}

test.each([
  [["ja-JP", "en-US"], "ja", "オフラインで試せるペアリング例"],
  [["zh-CN"], "zh", "离线配对示例"],
  [["fr-FR"], "en", "Offline pairing example"],
  [["fr-FR", "zh-TW", "ja"], "zh", "离线配对示例"],
  [[], "en", "Offline pairing example"],
])("first load with navigator.languages %j opens in %s", (languages, lang, title) => {
  expect(html).toMatch(/<html lang="en">/);
  expect(html).toContain("<title>Offline pairing example</title>");

  const { doc } = loadPage({ languages });
  expect(doc.documentElement.lang).toBe(lang);
  expect(doc.title).toBe(title);
});

test("falls back to navigator.language when navigator.languages is unavailable", () => {
  const { doc } = loadPage({ languages: undefined, language: "ja-JP" });
  expect(doc.documentElement.lang).toBe("ja");
});

test("a saved choice survives reload and beats the browser language", () => {
  const localStorage = memoryStorage();
  const { context } = loadPage({ languages: ["ja-JP"], localStorage });
  runInNewContext('saveLanguage(browserStorage(), "zh")', context);

  const { doc } = loadPage({ languages: ["ja-JP"], localStorage });
  expect(doc.documentElement.lang).toBe("zh");
  expect(doc.title).toBe("离线配对示例");
});

test("?lang= overrides a saved choice; unknown values fall through", () => {
  const localStorage = memoryStorage({ "mistlib-mcp:pairing-language": "zh" });
  expect(loadPage({ search: "?lang=ja", localStorage }).doc.documentElement.lang).toBe("ja");
  expect(loadPage({ search: "?lang=fr", localStorage }).doc.documentElement.lang).toBe("zh");
  expect(loadPage({ search: "?lang=fr", languages: ["fr-FR"] }).doc.documentElement.lang).toBe("en");
});

test("works when localStorage throws", () => {
  const localStorage = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("SecurityError"); },
  };
  const { doc, context } = loadPage({ languages: ["zh-CN"], localStorage });
  expect(doc.documentElement.lang).toBe("zh");
  expect(() => runInNewContext('saveLanguage(browserStorage(), "ja")', context)).not.toThrow();
});

test("the language selector saves the explicit choice", () => {
  expect(html).toMatch(/addEventListener\("change", \(\) => \{\s*saveLanguage\(browserStorage\(\), languageSelect\.value\);/);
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
