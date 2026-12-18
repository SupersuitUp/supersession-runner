// A schedule file saved with Windows (CRLF) line endings read as an empty header: it left the list, `remove` said it did
// not exist, and it never ran again (supersuit-dev#7190).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readSchedules, readLabels, setLabel, setScheduleStatus } from "../src/index.mjs";

const BIN = fileURLToPath(new URL("../bin/supersessions.mjs", import.meta.url));
const crlf = (s) => s.replace(/\n/g, "\r\n");
const TEXT = "# Watch\n\n**Every:** weekdays 10:00\n**Status:** active\n\n## Briefing\n\nLine one.\nLine two.\n\n## Notes\n\n**Status:** not a label\n";
const dir = (t) => { const d = mkdtempSync(join(tmpdir(), "supersessions-crlf-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test("a CRLF schedule reads exactly as its LF twin", (t) => {
  const d = dir(t);
  writeFileSync(join(d, "a.md"), TEXT);
  writeFileSync(join(d, "b.md"), crlf(TEXT));
  const list = readSchedules(d);
  assert.deepEqual(list.problems, []);
  assert.deepEqual(list.map((s) => s.slug), ["a", "b"]);
  const same = ({ name, every, everyText, method, prompt, status }) => ({ name, every, everyText, method, prompt, status });
  assert.deepEqual(same(list[1]), same(list[0]));
  assert.equal(list[1].prompt, "Line one.\nLine two.");
  assert.deepEqual(readLabels(crlf(TEXT)), { every: "weekdays 10:00", status: "active" });
});

test("a label set in a CRLF file keeps every line ending, in place and added", (t) => {
  const d = dir(t);
  writeFileSync(join(d, "b.md"), crlf(TEXT));
  setScheduleStatus(readSchedules(d)[0], "paused");
  assert.equal(readFileSync(join(d, "b.md"), "utf8"), crlf(TEXT.replace("**Status:** active", "**Status:** paused")));
  assert.equal(setLabel(crlf(TEXT), "Model", "opus"), crlf(setLabel(TEXT, "Model", "opus")));
  assert.equal(setLabel(crlf("# No labels\n\nBody\n"), "Status", "done"), crlf(setLabel("# No labels\n\nBody\n", "Status", "done")));
  assert.equal(setLabel(crlf("# T\n\n**Every:** 3h"), "Status", "done"), crlf("# T\n\n**Every:** 3h\n**Status:** done"), "no newline at the end");
  assert.equal(setLabel("# T\n\n**Status:** a\n\nkept\r\n", "Status", "b"), "# T\n\n**Status:** b\n\nkept\r\n", "a line it does not set is untouched");
});

test("remove and pause say an unreadable schedule is there, and why, never that it does not exist", (t) => {
  const d = dir(t);
  writeFileSync(join(d, "broken.md"), "# Broken\n\n**Every:** whenever\n**Method:** x\n");
  const r = spawnSync(process.execPath, [BIN, "remove", "broken", "--dir", d], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /broken\.md cannot be read/);
  assert.match(r.stderr, /whenever/);
  assert.doesNotMatch(r.stderr, /no schedule named/);
  const none = spawnSync(process.execPath, [BIN, "remove", "nope", "--dir", d], { encoding: "utf8" });
  assert.match(none.stderr, /no schedule named nope/);
});
