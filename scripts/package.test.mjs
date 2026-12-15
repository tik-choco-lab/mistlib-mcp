import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { expect, test } from "vitest";

// Installs nothing: the tarball is unpacked under node_modules so that its
// runtime dependencies resolve from this checkout, as they would for a consumer.
const root = fileURLToPath(new URL("..", import.meta.url));
const work = join(root, "node_modules", ".cache", "mistlib-mcp-pack");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test("the packed tarball exposes every export and loads the Noise WASM", async () => {
  if (!existsSync(join(root, "dist", "index.js"))) throw new Error("dist is missing: run npm run build first");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const [{ filename, files }] = JSON.parse(execFileSync(npm,
    ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd: root, encoding: "utf8" }));
  const paths = files.map(file => file.path);
  expect(paths).toEqual(expect.arrayContaining(["LICENSE", "README.md", "noise-wasm/pkg/noise_wasm_bg.wasm"]));
  expect(paths.filter(path => /\.test\.|^src\//.test(path))).toEqual([]);
  execFileSync("tar", ["-xzf", join(work, filename), "-C", work]);
  const extracted = join(work, "package");

  const modules = {};
  for (const [subpath, entry] of Object.entries(pkg.exports)) {
    expect(existsSync(join(extracted, entry.types)), `${subpath} types`).toBe(true);
    modules[subpath] = await import(pathToFileURL(join(extracted, entry.default)).href);
  }
  for (const name of ["createProvider", "statusMessage", "watchConnectionHint", "pairingErrorMessage", "McpServer"])
    expect(typeof modules["."][name], name).toBe("function");
  expect(typeof modules["./mcp"].confirmSummary).toBe("function");
  expect(typeof modules["./mistseed"].fromMistseed).toBe("function");
  const keys = await modules["./wire"].generateStaticKeypair();
  expect(keys.publicKey).toHaveLength(32);
  expect(keys.privateKey).toHaveLength(32);
}, 60_000);

// A consumer type-checks the packed declarations with skipLibCheck off, so a declaration that pulls in
// generated files (e.g. noise-wasm/pkg/noise_wasm.d.ts, which needs esnext.disposable) breaks them.
// Runs after the test above, which packs the tarball into `work`.
test.each(["NodeNext", "Bundler"])("every export type-checks for a strict consumer (%s)", async resolution => {
  const { default: ts } = await import("typescript");
  const installed = join(work, "consumer", "node_modules", "@tik-choco", "mistlib-mcp");
  if (!existsSync(join(installed, "package.json"))) {
    const tarball = readdirSync(work).find(name => name.endsWith(".tgz"));
    if (!tarball) throw new Error(`no packed tarball in ${work}: the pack test must run first`);
    mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", join(work, tarball), "-C", installed, "--strip-components=1"]);
  }
  // Its own package.json: otherwise the name self-references this checkout instead of the tarball.
  writeFileSync(join(work, "consumer", "package.json"), '{ "private": true, "type": "module" }\n');
  const consumer = join(work, "consumer", `consumer-${resolution}.mts`);
  const specifiers = Object.keys(pkg.exports).map(subpath => pkg.name + subpath.slice(1));
  writeFileSync(consumer, specifiers.map((spec, i) => `import * as m${i} from "${spec}";\nvoid m${i};\n`).join("") + "export {};\n");
  const nodeNext = resolution === "NodeNext";
  const program = ts.createProgram([consumer], {
    strict: true, skipLibCheck: false, noEmit: true, types: [],
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    module: nodeNext ? ts.ModuleKind.NodeNext : ts.ModuleKind.ESNext,
    moduleResolution: nodeNext ? ts.ModuleResolutionKind.NodeNext : ts.ModuleResolutionKind.Bundler,
  });
  for (const entry of Object.values(pkg.exports))
    expect(program.getSourceFile(join(installed, entry.types)), `${entry.types} from the tarball`).toBeDefined();
  const host = { getCanonicalFileName: file => file, getCurrentDirectory: () => work, getNewLine: () => "\n" };
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => ts.formatDiagnostic(d, host).trim());
  expect(diagnostics, `consumer type errors (${resolution})`).toEqual([]);
}, 120_000);
