import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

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

test.each(["README.md", "README.ja.md", "README.zh.md"])("%s contains the quick-start snippet", (file) => {
  expect(readFileSync(root + file, "utf8")).toContain("```ts\n" + snippet + "```\n");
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
