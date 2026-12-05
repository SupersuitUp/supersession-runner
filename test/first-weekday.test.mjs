// The first weekday of the month (supersuit-dev#5724): a monthly job tied to the working calendar could not be
// scheduled, and an agent scheduled "on the 1st" instead, which lands on weekends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEvery, nextOccurrence, lastOccurrence, describeEvery } from "../src/index.mjs";

const at = (day, hh, mm = 0) => { const d = new Date(`${day}T00:00:00`); d.setHours(hh, mm, 0, 0); return d; };

test("first weekday parses, and so does first workday", () => {
  assert.deepEqual(parseEvery("first weekday 07:00"), { kind: "monthly", firstWeekday: true, hh: 7, mm: 0 });
  assert.deepEqual(parseEvery("the first weekday of the month 07:00"), { kind: "monthly", firstWeekday: true, hh: 7, mm: 0 });
  assert.deepEqual(parseEvery("first workday 07:00"), { kind: "monthly", firstWeekday: true, hh: 7, mm: 0 });
  assert.throws(() => parseEvery("by first weekday 07:00"), /Every/);
  assert.throws(() => parseEvery("second weekday 07:00"), /Every/);
});

test("the next run is the month's first Monday to Friday", () => {
  const r = parseEvery("first weekday 07:00");
  assert.equal(nextOccurrence(r, at("2026-12-31", 12)).getTime(), at("2027-01-01", 7).getTime(), "January 1 2027 is a Friday");
  assert.equal(nextOccurrence(r, at("2027-04-30", 12)).getTime(), at("2027-05-03", 7).getTime(), "May 1 2027 is a Saturday");
  assert.equal(nextOccurrence(r, at("2026-07-31", 12)).getTime(), at("2026-08-03", 7).getTime(), "August 1 2026 is a Saturday");
  assert.equal(nextOccurrence(r, at("2026-10-31", 12)).getTime(), at("2026-11-02", 7).getTime(), "November 1 2026 is a Sunday");
  assert.equal(lastOccurrence(r, at("2027-05-10", 9)).getTime(), at("2027-05-03", 7).getTime());
  assert.match(describeEvery(r), /first weekday \(Monday to Friday\) of every month at 07:00/);
});
