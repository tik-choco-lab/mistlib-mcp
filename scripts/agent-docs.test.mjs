import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// Keeps llms.txt, AGENTS.md and the agent skills in step with the package:
// the version they name, the files they link and the API names they mention.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const pkg = JSON.parse(read("package.json"));
const skills = readdirSync(join(root, "skills"), { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => `skills/${entry.name}/SKILL.md`);
const docs = ["llms.txt", "AGENTS.md", ...skills];
const repoBlob = /^https:\/\/github\.com\/tik-choco-lab\/mistlib-mcp\/blob\/main\/([^#)]+)/;

test("there is at least one skill", () => {
  expect(skills.length).toBeGreaterThan(0);
});

test.each(skills)("%s has valid Agent Skills frontmatter", (path) => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(read(path));
  expect(match, "frontmatter").not.toBeNull();
  const fields = Object.fromEntries(match[1].split("\n").map(line => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
  expect(fields.name).toBe(path.split("/")[1]);
  expect(fields.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  expect(fields.name.length).toBeLessThanOrEqual(64);
  expect(fields.description.length).toBeGreaterThan(0);
  expect(fields.description.length).toBeLessThanOrEqual(1024);
});

test.each(docs)("%s names only the package.json version", (path) => {
  const text = read(path);
  for (const [, version] of text.matchAll(/@tik-choco\/mistlib-mcp@([0-9][^\s`]*)/g))
    expect(version, "pinned install").toBe(pkg.version);
  if (path !== "AGENTS.md") expect(text).toContain(pkg.version);
});

test.each(docs)("%s links only to files that exist", (path) => {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
  for (const [, target] of read(path).matchAll(/\]\(([^)\s]+)\)/g)) {
    const blob = repoBlob.exec(target);
    const local = blob ? blob[1] : /^[a-z]+:/.test(target) ? undefined : join(dir, target.split("#")[0]);
    if (local) expect(existsSync(join(root, local)), `${target} in ${path}`).toBe(true);
  }
});

test.each(docs)("%s names only exports and subpaths that exist", async (path) => {
  const text = read(path);
  for (const [, subpath] of text.matchAll(/@tik-choco\/mistlib-mcp(\/[a-z]+)/g))
    expect(Object.keys(pkg.exports), subpath).toContain(`.${subpath}`);

  const api = { ...(await import("../src/index.ts")), ...(await import("../src/provider/mistseed.ts")) };
  const providerMethods = /interface Provider \{([\s\S]*?)\n\}/.exec(read("src/provider/types.ts"))[1];
  for (const [, owner, name] of text.matchAll(/`(?:(provider)\.)?([A-Za-z]+)\(/g)) {
    if (owner) expect(providerMethods, `provider.${name}`).toMatch(new RegExp(`\\b${name}[(:]`));
    else expect(api, name).toHaveProperty(name);
  }
});

test("the package ships llms.txt and the skills", () => {
  expect(pkg.files).toEqual(expect.arrayContaining(["llms.txt", "skills"]));
});
