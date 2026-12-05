// Two reports at the same instant never restore each other's slot (supersuit-dev#5668). done() loaded the in-flight list,
// dropped its own slot and wrote the list back with no lock, so the last writer put back every slot it had loaded: on
// 0.3.2, 10 of 12 slots came back after 12 processes reported at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.mjs");
const N = 12;

const child = (file, id, go) => new Promise((resolve) => {
  const code = `import { createRunner } from ${JSON.stringify(SRC)};
const ids = ${JSON.stringify(Array.from({ length: N }, (_, i) => `job-${i}`))};
const r = createRunner({ inflightFile: ${JSON.stringify(file)}, jobs: () => ({ due: [], all: ids.map((id) => ({ id, kind: "recurrent", name: id })) }), start: () => ({ ok: false }) });
while (Date.now() < ${go}) {}
r.done({ id: ${JSON.stringify(id)}, status: "ok" });`;
  const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  p.on("exit", (c) => resolve(c));
});

test("twelve reports at the same instant leave no slot behind, five rounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "concurrent-done-"));
  try {
    for (let round = 0; round < 5; round++) {
      const file = join(dir, `inflight-${round}.json`);
      const started = new Date().toISOString();
      writeFileSync(file, JSON.stringify({ sessions: Array.from({ length: N }, (_, i) => ({ id: `job-${i}`, kind: "recurrent", name: `job-${i}`, session: `s-${i}`, startedAt: started })) }));
      const go = Date.now() + 700;
      const codes = await Promise.all(Array.from({ length: N }, (_, i) => child(file, `job-${i}`, go)));
      assert.deepEqual(codes, Array(N).fill(0), "every report exited 0");
      const left = JSON.parse(readFileSync(file, "utf8")).sessions.map((x) => x.id);
      assert.deepEqual(left, [], `round ${round}: slots of finished runs came back (${left.length} of ${N})`);
      assert.equal(existsSync(`${file}.lock`), false, "no lock is left behind");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
