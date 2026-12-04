import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, expect, test } from "vitest";

// Type-checks every ```ts block in the READMEs against the current sources, so
// renamed exports or changed signatures cannot silently break copied code.
const root = fileURLToPath(new URL("..", import.meta.url));
const readmes = ["README.md", "README.ja.md", "README.zh.md"];
const dir = mkdtempSync(join(tmpdir(), "readme-snippets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Stand-ins for imports the snippets assume but this SDK does not provide.
const stubs = {
  // Snippets are ES modules, like an application that imports this package.
  "package.json": `{ "type": "module" }\n`,
  "mistseed-node.d.ts": `export function currentNodeId(): string;
export function ensureNode(): Promise<{ sendMessage(to: string, bytes: Uint8Array, delivery: 0, room: string): void }>;
export function acquireRoom(room: string): { ready: Promise<void> | null; release(): void };
export function subscribeRoom(room: string, cb: (event: number, from: string, payload: unknown) => void): () => void;
`,
  // The application's own module in the "First read-only check" snippet.
  "notes.d.ts": `export function listNotes(): Promise<{ id: string; title: string }[]>;
export function createNote(title: string, signal: AbortSignal): Promise<{ id: string; title: string }>;
`,
};
for (const [name, text] of Object.entries(stubs)) writeFileSync(join(dir, name), text);

function tsBlocks(filename) {
  const markdown = readFileSync(root + filename, "utf8");
  const blocks = [];
  let current;
  for (const line of markdown.split(/\r?\n/)) {
    if (current) {
      if (/^ {0,3}```\s*$/.test(line)) { blocks.push(current.join("\n") + "\n"); current = undefined; }
      else current.push(line);
    } else if (/^ {0,3}```(ts|typescript)\s*$/.test(line)) {
      current = [];
    }
  }
  return blocks;
}

const snippets = readmes.flatMap(file => tsBlocks(file).map((text, i) => {
  const path = join(dir, `${file.replace(/\W/g, "_")}_${i + 1}.ts`);
  writeFileSync(path, text);
  return { file, index: i + 1, path };
}));

test("every README has TypeScript snippets to check", () => {
  for (const file of readmes) expect(snippets.some(s => s.file === file), file).toBe(true);
});

test("README TypeScript snippets type-check against the current exports", () => {
  const config = ts.readConfigFile(root + "tsconfig.json", ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  delete options.rootDir;
  delete options.outDir;
  Object.assign(options, {
    noEmit: true, declaration: false, declarationMap: false,
    paths: {
      "@tik-choco/mistlib-mcp": [root + "src/index.ts"],
      "@tik-choco/mistlib-mcp/wire": [root + "src/wire/index.ts"],
      "@tik-choco/mistlib-mcp/mcp": [root + "src/mcp/index.ts"],
      "@tik-choco/mistlib-mcp/mistseed": [root + "src/provider/mistseed.ts"],
      "@tik-choco/mistseed/node": [join(dir, "mistseed-node.d.ts")],
    },
  });
  const program = ts.createProgram(snippets.map(s => s.path), options);
  const label = new Map(snippets.map(s => [s.path, `${s.file} TypeScript block ${s.index}`]));
  const messages = ts.getPreEmitDiagnostics(program).map(d => {
    const where = d.file ? (label.get(d.file.fileName) ?? d.file.fileName) : "";
    const line = d.file && d.start !== undefined ? `:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}` : "";
    return `${where}${line}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
  });
  expect(messages).toEqual([]);
}, 60_000);
