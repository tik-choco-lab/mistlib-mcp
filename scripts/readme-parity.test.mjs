import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

function readmeStructure(filename) {
  const markdown = readFileSync(new URL(`../${filename}`, import.meta.url), "utf8");
  const structure = [];
  let openFence;

  for (const line of markdown.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openFence) {
      if (fence && fence[1][0] === openFence[0] &&
          fence[1].length >= openFence.length && !fence[2].trim()) {
        openFence = undefined;
      }
    } else if (fence) {
      openFence = fence[1];
      const language = fence[2].trim().split(/\s+/, 1)[0];
      structure.push(`code block (${language || "no language"})`);
    } else {
      const heading = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line);
      if (heading) structure.push(`heading level ${heading[1].length}`);
    }
  }

  expect(openFence, `Unclosed code fence in ${filename}`).toBeUndefined();
  return structure;
}

test.each(["README.ja.md", "README.zh.md"])("%s matches the English README structure", (filename) => {
  expect(readmeStructure(filename)).toEqual(readmeStructure("README.md"));
});
