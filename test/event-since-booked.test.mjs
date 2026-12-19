import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner, createEvents, readSchedules, addSchedule } from "../src/index.mjs";

// supersuit-dev#7363: a schedule booked on December 12 was started by an event emitted on December 2.
const T = (hh, mm = 0) => new Date(Date.UTC(2026, 11, 12, hh, mm));
const dir = () => mkdtempSync(join(tmpdir(), "supersessions-booked-"));

function runner(d, events, due) {
  const started = [];
  const r = createRunner({
    inflightFile: join(d, "inflight.json"), events, jobs: () => ({ due, all: due }),
    start: ({ prompt }) => { started.push(prompt); return { ok: true, id: `s${started.length}` }; },
    message: (job, { extra }) => ({ name: job.id, message: extra }),
  });
  return { r, started };
}

test("a job takes the oldest event since it was booked, and an earlier one stays where it is", () => {
  const d = dir(), events = createEvents(join(d, "events"));
  events.emit("shipped", { n: 1 }, { now: T(9) });
  events.emit("shipped", { n: 2 }, { now: T(11) });
  events.emit("shipped", { n: 3 }, { now: T(12) });
  const h = runner(d, events, [{ id: "late", kind: "schedule", name: "Late", on: "shipped", booked: T(10) }]);
  h.r.tick({ now: T(13) });
  assert.match(h.started[0], /"n":2/);
  assert.deepEqual(events.pending("shipped").map((e) => e.data.n), [1, 3]);
});

test("pending takes a since, counts an event at that very moment, and one whose time cannot be read", () => {
  const d = dir(), events = createEvents(d);
  for (const h of [9, 10, 11]) events.emit("shipped", { h }, { now: T(h) });
  writeFileSync(join(d, "shipped", "zz.json"), '{"name":"shipped","data":{"h":"by hand"}}');
  assert.deepEqual(events.pending("shipped", { since: T(10) }).map((e) => e.data.h), [10, 11, "by hand"]);
  assert.equal(events.pending("shipped").length, 4, "with no since, every waiting event, as before");
  assert.equal(events.pending("shipped", { since: new Date("nonsense") }).length, 4);
});

test("an event schedule's file says when it was booked; a file without the line reads as before", () => {
  const d = dir();
  const f = addSchedule(d, { name: "Late", on: "shipped", method: "Do it.", booked: T(10) });
  assert.match(readFileSync(f, "utf8"), /^\*\*Booked:\*\* 2026-12-12T10:00:00\.000Z$/m);
  writeFileSync(join(d, "old.md"), "# Old\n\n**On:** shipped\n**Method:** Do it.\n");
  writeFileSync(join(d, "typo.md"), "# Typo\n\n**On:** shipped\n**Booked:** last week\n**Method:** Do it.\n");
  const [late, old, typo] = readSchedules(d);
  assert.equal(late.booked.getTime(), T(10).getTime());
  assert.equal(old.booked, null);
  assert.equal(typo.booked, null, "an unreadable time never stops the schedule");
  const clock = addSchedule(d, { name: "Clock", every: "3h", method: "Do it." });
  assert.doesNotMatch(readFileSync(clock, "utf8"), /Booked/, "only an event schedule needs it");
});

test("the command line calls an event schedule due only for an event since it was booked", () => {
  const d = dir(), ev = join(d, "ev"), s = join(d, "schedules"), events = createEvents(ev);
  addSchedule(s, { name: "Late", on: "shipped", method: "Do it.", booked: T(10) });
  const due = () => spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "supersessions.mjs"), "due", "--dir", s, "--events", ev], { encoding: "utf8" });
  events.emit("shipped", {}, { now: T(9) });
  assert.equal(due().status, 1);
  events.emit("shipped", {}, { now: T(11) });
  assert.equal(due().status, 0);
});
