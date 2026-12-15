// A gated job's check needs no session slot (supersuit-dev#6764).
//
// A 15-minute gated schedule went unchecked for an hour while three long sessions held every slot:
// the tick returned "every session slot is in use" before any gate ran, and a tick whose slots
// filled part-way stopped the loop, so a late-sorting cheap check lost to every earlier job.
// Only a gate that FINDS work needs a slot, and only then does it wait, still due, first in line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner, MAX_SESSIONS } from "../src/index.mjs";

const NOW = new Date("2026-12-14T15:06:00Z");

function setup({ held = 0, due, gateCode = 1 }) {
  const dir = mkdtempSync(join(tmpdir(), "supersessions-full-"));
  const inflightFile = join(dir, "inflight.json");
  const sessions = Array.from({ length: held }, (_, i) => ({
    id: `long-${i}`, kind: "schedule", name: `Long ${i}`, session: `s-long-${i}`, startedAt: new Date(NOW - 30 * 60000).toISOString(),
  }));
  writeFileSync(inflightFile, JSON.stringify({ sessions }));
  const gates = [], marks = [], lines = [];
  let n = 0;
  const r = createRunner({
    inflightFile,
    jobs: () => ({ due, all: due }),
    start: () => ({ ok: true, id: `s${++n}` }),
    message: () => ({ name: "n", message: "m" }),
    gate: ({ job }) => { gates.push(job.id); return { code: gateCode, out: "" }; },
    attempts: { mark: (job, _now, status) => marks.push(`${job.id}:${status}`) },
    log: (l) => lines.push(l),
  });
  return { r, gates, marks, lines };
}

const watcher = { id: "zz-watcher", kind: "schedule", name: "Watcher", gate: "check" };

test("every slot in use: a gated job's check still runs, and an empty check is recorded as nothing", () => {
  assert.equal(MAX_SESSIONS, 3);
  const { r, gates, marks } = setup({ held: MAX_SESSIONS, due: [watcher], gateCode: 1 });
  const out = r.tick({ now: NOW });
  assert.deepEqual(gates, ["zz-watcher"], "the gate ran with no slot free");
  assert.equal(out.runs.length, 1);
  assert.equal(out.runs[0].status, "nothing");
  assert.deepEqual(marks, ["zz-watcher:nothing"]);
});

test("every slot in use: a check that finds work starts nothing, stays due, and logs waiting", () => {
  const { r, gates, marks, lines } = setup({ held: MAX_SESSIONS, due: [watcher], gateCode: 0 });
  const out = r.tick({ now: NOW });
  assert.deepEqual(gates, ["zz-watcher"]);
  assert.equal(out.runs.length, 1);
  assert.equal(out.runs[0].status, "waiting");
  assert.deepEqual(marks, [], "a waiting job is not marked, so it stays due and is first next tick");
  assert.equal(r.inflight().length, MAX_SESSIONS, "no fourth session started");
  assert.ok(lines.some((l) => /slug=zz-watcher status=waiting gate=work why=every session slot is in use/.test(l)), lines.join("\n"));
});

test("slots filling part-way through a tick still run the later gated job's check", () => {
  const ungated = [0, 1, 2].map((i) => ({ id: `a-${i}`, kind: "schedule", name: `A ${i}` }));
  const { r, gates, marks } = setup({ held: 0, due: [...ungated, watcher], gateCode: 1 });
  const out = r.tick({ now: NOW });
  assert.equal(out.runs.filter((x) => x.status === "started").length, 3);
  assert.deepEqual(gates, ["zz-watcher"], "the check ran after the slots filled");
  assert.ok(marks.includes("zz-watcher:nothing"));
});

test("every slot in use and no due job has a gate: the tick still skips without starting anything", () => {
  const ungated = { id: "a-0", kind: "schedule", name: "A 0" };
  const { r, gates } = setup({ held: MAX_SESSIONS, due: [ungated] });
  const out = r.tick({ now: NOW });
  assert.equal(out.skipped, "every session slot is in use");
  assert.deepEqual(out.runs, []);
  assert.deepEqual(gates, []);
});
