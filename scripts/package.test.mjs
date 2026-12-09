import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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
