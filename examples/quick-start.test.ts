import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { statusMessage, watchConnectionHint, type ProviderStatus } from "../src/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = fileURLToPath(new URL("./quick-start.ts", import.meta.url));
const snippet = readFileSync(fixture, "utf8");

// Stands in for the real package, which is not a dependency of this SDK.
const mistseedStub = root + "examples/__mistseed-node-stub.d.ts";
const mistseedStubText = `declare module "@tik-choco/mistseed/node" {
  export function currentNodeId(): string;
  export function ensureNode(): Promise<{ sendMessage(to: string, bytes: Uint8Array, delivery: 0, room: string): void }>;
  export function acquireRoom(room: string): { ready: Promise<void> | null; release(): void };
  export function subscribeRoom(room: string, cb: (event: number, from: string, payload: unknown) => void): () => void;
}
`;

afterEach(() => vi.useRealTimers());

test.each([
  ["README.md", "en", /^Still connecting\./],
  ["README.ja.md", "ja", /^接続に時間がかかっています。/],
  ["README.zh.md", "zh", /^仍在连接。/],
])("%s shows a localized hint only during a stall", (file, lang, message) => {
  const localizedSnippet = snippet.replace('const lang = "en";', `const lang = "${lang}";`);
  expect(readFileSync(root + file, "utf8")).toContain("```ts\n" + localizedSnippet + "```\n");

  vi.useFakeTimers();
  const listeners = new Set<(status: ProviderStatus) => void>();
  const provider = {
    status: { state: "unpaired" } as ProviderStatus,
    onStatus(listener: (status: ProviderStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    registerTool() {},
  };
  function setStatus(state: ProviderStatus["state"]) {
    provider.status = { state };
    for (const listener of listeners) listener(provider.status);
  }

  const connectionHint = { textContent: "" };
  const body = localizedSnippet.slice(localizedSnippet.indexOf("const lang"));
  const disposePairingUI = runInNewContext(
    ts.transpile(body) + "\ndisposePairingUI",
    {
      createProvider: () => provider,
      fromMistseed: () => ({}),
      node: {},
      statusMessage,
      watchConnectionHint,
      document: { querySelector: (id: string) => id === "#mcp-connection-hint" ? connectionHint : {} },
    },
  );

  setStatus("connecting");
  vi.advanceTimersByTime(100);
  setStatus("connected");
  vi.advanceTimersByTime(30_000);
  expect(connectionHint.textContent).toBe("");

  setStatus("connecting");
  vi.advanceTimersByTime(29_999);
  expect(connectionHint.textContent).toBe("");
  vi.advanceTimersByTime(1);
  expect(connectionHint.textContent).toMatch(message);
  setStatus("connected");
  expect(connectionHint.textContent).toBe("");

  setStatus("connecting");
  vi.advanceTimersByTime(30_000);
  expect(connectionHint.textContent).toMatch(message);
  disposePairingUI();
  expect(connectionHint.textContent).toBe("");
  expect(listeners.size).toBe(0);
});

test("the quick-start snippet type-checks against the current exports", () => {
  const config = ts.readConfigFile(root + "tsconfig.json", ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  delete options.rootDir;
  delete options.outDir;
  Object.assign(options, {
    noEmit: true, declaration: false, declarationMap: false,
    paths: {
      "@tik-choco/mistlib-mcp": [root + "src/index.ts"],
      "@tik-choco/mistlib-mcp/mistseed": [root + "src/provider/mistseed.ts"],
    },
  });
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (name) => name === mistseedStub || fileExists.call(host, name);
  host.readFile = (name) => name === mistseedStub ? mistseedStubText : readFile.call(host, name);
  host.getSourceFile = (name, language, ...rest) => name === mistseedStub
    ? ts.createSourceFile(name, mistseedStubText, language)
    : getSourceFile.call(host, name, language, ...rest);
  const program = ts.createProgram([fixture, mistseedStub], options, host);
  const messages = ts.getPreEmitDiagnostics(program).map(d =>
    `${d.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
  expect(messages).toEqual([]);
}, 60_000);
