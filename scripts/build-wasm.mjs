// Builds noise-wasm/pkg with machine-specific paths remapped so the
// published binary does not embed local directory names.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const rustupHome = process.env.RUSTUP_HOME ?? join(homedir(), ".rustup");
const remaps = [
  [join(cargoHome, "registry", "src"), "/cargo/registry/src"],
  [join(cargoHome, "git", "checkouts"), "/cargo/git"],
  [rustupHome, "/rustup"],
  [root, "/mistlib-mcp"],
  [homedir(), "/home"],
];
const flags = remaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`).join(" ");
const env = { ...process.env, RUSTFLAGS: [process.env.RUSTFLAGS, flags].filter(Boolean).join(" ") };
const args = ["build", "noise-wasm", "--release", "--target", "web", "--out-dir", "pkg", "--out-name", "noise_wasm", "--no-pack"];
const result = spawnSync("wasm-pack", args, { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" });
if (result.status !== 0) process.exit(result.status ?? 1);
rmSync(join(root, "noise-wasm", "pkg", ".gitignore"), { force: true });
