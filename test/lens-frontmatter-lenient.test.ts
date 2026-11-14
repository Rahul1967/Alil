import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLensFile } from "../src/lens/manifest.ts";

const body = `---\nid: finance\ntitle: Personal CFO\ndescription: money\ntags: [financial]\n---\nStance text.\n`;

test("a lens whose opening --- is indented, or preceded by blank lines or a BOM, still loads", () => {
  for (const raw of [`    ${body}`, `\n\n${body}`, `﻿${body}`, `\t${body}`]) {
    assert.equal(parseLensFile(raw, "finance").id, "finance");
  }
});

test("a file with no frontmatter at all is still rejected", () => {
  assert.throws(() => parseLensFile("just text\n", "finance"), /frontmatter/);
});
