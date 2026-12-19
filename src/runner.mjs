// THE RUNNER: one tick fills free session slots from the jobs that are due, and one report per
// session frees its slot. Everything that touches the machine is passed in, so the runner is the
// same whether a launchd agent, cron, a CI job or a test calls it.
//
//   const r = createRunner({ inflightFile, jobs, start, message, attempts, ... })
//   r.tick({ now })            starts up to maxSessions sessions in all
//   r.tick({ now, only: id })  starts that one job now, whatever its time (still never twice)
//   r.done({ id, status })     the session's report: ok | deferred | failed
//
// A job is { id, kind, name, gate?, on?, booked?, at?, stamp?, ... } and the host's own fields. `jobs({ now })`
// returns { due, all }: what should run now, and every job (for `only` and `done` to find).
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, win32 } from "node:path";
import { spawnSync } from "node:child_process";

export const MAX_SESSIONS = 3;
export const STALE_MS = 6 * 60 * 60 * 1000;
export const REPORT_STATUSES = ["ok", "deferred", "failed"];
/** How long a writer waits for the in-flight list's lock, and how old a lock is before its holder counts as dead. */
export const LIST_LOCK_WAIT_MS = 5000;
export const LIST_LOCK_STALE_MS = 10000;

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

/**
 * How long a gate may run. It was a minute until 2026-10-25, and a triage gate reading 23 repos
 * took 64 seconds, so it was killed on tick after tick and passed only when the network was quick
 * (supersuit-dev#1052). A tick comes every few minutes and the runner holds its lock meanwhile,
 * so five minutes is room for a slow scan without letting one wedge the queue for long.
 */
export const GATE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * A gate run through /bin/sh from `cwd`. { code, out, err, timedOut?, timeoutMs? }
 *
 * The directory of the node running this is put first on the gate's PATH, so `node` in a gate is
 * the same node, under a scheduler's minimal PATH (launchd, cron) as at a terminal.
 *
 * A gate killed at its limit has no exit status. That used to be reported as 127, "command not
 * found", which sent the reader looking for a missing binary when the gate was only slow. It is
 * now 124 (what timeout(1) exits) with `timedOut: true`; a spawn that could not start at all
 * (no /bin/sh) is still 127.
 */
/**
 * Git for Windows' sh.exe. Its installer puts only Git\cmd on PATH by default, so under the PATH Task Scheduler gives a
 * job a bare "sh" is not found (measured on a Windows 11 PC, 2026-11-18: exit 127, spawnSync sh ENOENT). Looked for on
 * PATH first, then beside a git.exe on PATH (Git\cmd -> Git\bin), then in Git's install folders; "sh" when none.
 */
export function windowsSh({ env = process.env, exists = existsSync } = {}) {
  const dirs = String(env.PATH || env.Path || "").split(";").filter(Boolean);
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")]
    .filter(Boolean).map((r) => win32.join(r, "Git"));
  const gitRoots = dirs.filter((d) => exists(win32.join(d, "git.exe"))).map((d) => win32.dirname(d));
  const candidates = [
    ...dirs.map((d) => win32.join(d, "sh.exe")),
    ...[...gitRoots, ...roots].flatMap((g) => [win32.join(g, "bin", "sh.exe"), win32.join(g, "usr", "bin", "sh.exe")]),
  ];
  return candidates.find((p) => exists(p)) ?? "sh";
}

export function shellGate({ command, cwd, env = process.env, timeoutMs = GATE_TIMEOUT_MS, platform = process.platform, spawn = spawnSync, exists = existsSync }) {
  const PATH = [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter);
  // Windows has no /bin/sh that node can start; Git for Windows' sh.exe is found, on PATH or where Git installs it.
  // Where Git is installed is the machine's, not the job's: its folders come from this process when the job's env lacks them.
  const r = spawn(platform === "win32" ? windowsSh({ env: { ...process.env, ...env }, exists }) : "/bin/sh", ["-c", command], { cwd, encoding: "utf8", timeout: timeoutMs, env: { ...env, PATH } });
  const out = String(r.stdout || ""), err = String(r.stderr || "");
  if (r.error?.code === "ETIMEDOUT" || (r.status === null && r.signal && r.error)) return { code: 124, out, err, timedOut: true, timeoutMs };
  return { code: r.status ?? (r.error ? 127 : 1), out, err: err || (r.error ? String(r.error.message || r.error) : "") };
}

/** The last non-empty lines of a gate's stderr, as one quotable line for a log. */
export function stderrTail(err, max = 240) {
  const lines = String(err || "").split("\n").map((l) => l.trim()).filter(Boolean);
  let tail = lines.slice(-3).join(" | ").replace(/"/g, "'");
  if (tail.length > max) tail = "..." + tail.slice(-(max - 3));
  return tail;
}

const noop = () => {};
const freeLock = { acquire: () => ({ acquired: true }), release: noop };

/**
 * @param {object} o
 * @param {string} o.inflightFile        where the sessions in flight are kept
 * @param {Function} o.jobs              ({ now }) => { due: Job[], all: Job[] }
 * @param {Function} o.start             ({ job, name, prompt }) => { ok, id } | { ok: false, reason }
 * @param {Function} o.message           (job, { extra }) => { name, message }
 * @param {object} [o.attempts]          { mark(job, now, status) }: what happened, for the job's own "is it due"
 * @param {object} [o.events]            createEvents(dir): for jobs with `on`
 * @param {Function} [o.gate]            ({ command, job }) => { code, out }
 * @param {Function} [o.notify]          (event) => void: one notice when a run fails or goes silent
 * @param {Function} [o.log]             (line) => void
 * @param {Function} [o.onNothing]       (job, now): its gate said there was nothing to do
 * @param {Function} [o.onReport]        (job, status, now): after a report is recorded
 * @param {Function} [o.migrate]         (sessions) => sessions: fold in an older in-flight record
 */
export function createRunner({
  inflightFile, jobs, start, message, attempts = { mark: noop }, events = null, gate = null,
  notify = noop, log = noop, onNothing = noop, onReport = noop, migrate = (s) => s,
  lock = freeLock, maxSessions = MAX_SESSIONS, staleMs = STALE_MS, noun = (job) => job.kind,
} = {}) {
  const load = () => {
    const cur = readJson(inflightFile);
    const before = Array.isArray(cur?.sessions) ? cur.sessions : [];
    const after = migrate(before.slice());
    if (after.length !== before.length) save(after);
    return after;
  };
  const save = (sessions) => {
    mkdirSync(dirname(inflightFile), { recursive: true });
    writeFileSync(inflightFile, JSON.stringify({ sessions }, null, 2) + "\n");
  };
  // Every write re-reads the list first. The tick holds its lock for seconds while a session starts,
  // and `done` takes no lock, so a list read at the top of the tick is stale by its end: saving it
  // would bring back the slot of a session that reported in between, and six hours later that
  // finished run was told as "never reported back" (2026-11-14, triage-my-signals).
  // ONE WRITER AT A TIME (supersuit-dev#5668). Re-reading before each write does not help when two writers overlap: two
  // sessions that reported 15 ms apart each loaded a list holding both slots, each dropped its own, and the last write put
  // the other's slot back, so a run that reported ok was called stale six hours later. Every read-change-write of the list
  // holds `<inflightFile>.lock`, made with O_EXCL. A lock older than LIST_LOCK_STALE_MS belonged to a writer that died
  // mid-write and is removed. Past LIST_LOCK_WAIT_MS the write goes ahead unlocked, so a report is never lost to a stuck
  // lock (that is the behavior before the lock). Nested calls run straight through.
  const lockFile = `${inflightFile}.lock`;
  let depth = 0;
  const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* spin once */ } };
  const locked = (fn) => {
    if (depth > 0) { depth++; try { return fn(); } finally { depth--; } }
    let mine = false;
    const until = Date.now() + LIST_LOCK_WAIT_MS;
    try { mkdirSync(dirname(lockFile), { recursive: true }); } catch { /* the open below says */ }
    while (!mine) {
      try { closeSync(openSync(lockFile, "wx")); mine = true; }
      catch (e) {
        if (e?.code !== "EEXIST") break;
        try { if (Date.now() - statSync(lockFile).mtimeMs > LIST_LOCK_STALE_MS) { rmSync(lockFile, { force: true }); continue; } } catch { continue; }
        if (Date.now() > until) break;
        pause(5);
      }
    }
    depth++;
    try { return fn(); } finally { depth--; if (mine) { try { rmSync(lockFile, { force: true }); } catch { /* aged out by the next writer */ } } }
  };
  const update = (fn) => locked(() => { const next = fn(load()); save(next); return next; });
  const tell = (ev) => { try { const p = notify(ev); if (p && typeof p.catch === "function") p.catch(noop); } catch { /* the log still has it */ } };

  // A gate needs no session slot: with every slot held, a gated job's check still runs, and only a
  // check that finds work waits, unmarked so it stays due and is first in line (supersuit-dev#6764).
  function startJob(job, now, { slotFree = true } = {}) {
    let extra = "";
    if (job.gate && gate) {
      let g;
      try { g = gate({ command: job.gate, job }) || { code: 1, out: "" }; } catch (e) { g = { code: 127, out: e?.message || "" }; }
      if (g.code === 1) {
        attempts.mark(job, now, "nothing");
        onNothing(job, now);
        log(`slug=${job.id} status=nothing gate=empty`);
        return { id: job.id, slug: job.slug, status: "nothing" };
      }
      if (g.code !== 0) {
        // Say what broke: a timeout is not a missing command, and the gate's own last words
        // (stderr) name the missing thing when one is missing (supersuit-dev#1052).
        const secs = g.timedOut ? `${Math.round((g.timeoutMs || GATE_TIMEOUT_MS) / 1000)}s` : "";
        const tail = stderrTail(g.err);
        log(`slug=${job.id} status=gate-error ${g.timedOut ? `exit=timeout after=${secs}` : `exit=${g.code}`}${tail ? ` stderr="${tail}"` : ""}`);
        const why = [g.timedOut ? `gate timed out after ${secs}` : `gate exit ${g.code}`, tail].filter(Boolean).join(": ");
        return { id: job.id, slug: job.slug, status: "gate-error", why };
      }
      if (!slotFree) {
        log(`slug=${job.id} status=waiting gate=work why=every session slot is in use`);
        return { id: job.id, slug: job.slug, status: "waiting", why: "every session slot is in use" };
      }
      const line = String(g.out || "").trim().split("\n")[0];
      if (line) extra = `The gate reported: ${line}`;
    }
    // An event-triggered job takes the OLDEST event waiting since it was booked (any waiting one, when it does not say),
    // consumed only once the session has started, so a refused start leaves it for the next tick.
    const ev = job.on && events ? events.pending(job.on, { since: job.booked })[0] || null : null;
    if (ev) extra = [extra, `The event: ${ev.name} at ${ev.at}, with ${JSON.stringify(ev.data ?? {})}`].filter(Boolean).join("\n\n");
    const { name, message: prompt } = message(job, { extra });
    let res;
    try { res = start({ job, name, prompt }) || { ok: false, reason: "no answer" }; }
    catch (e) { res = { ok: false, reason: e?.message || String(e) }; }
    if (!res.ok) {
      log(`slug=${job.id} status=not-started why=${String(res.reason).replace(/\s+/g, " ")}`);
      return { id: job.id, slug: job.slug, status: "not-started", why: res.reason };
    }
    if (ev) events.consume(ev);
    attempts.mark(job, now, "started");
    log(`slug=${job.id} status=started session=${res.id}`);
    return { id: job.id, slug: job.slug, status: "started", session: res.id };
  }

  function tick({ now = new Date(), only = null, pid = process.pid } = {}) {
    const got = lock.acquire({ pid });
    if (!got?.acquired) return { skipped: "locked", runs: [] };
    try {
      let inflight = locked(load);
      for (const x of inflight.filter((e) => now - new Date(e.startedAt) >= staleMs)) {
        attempts.mark(x, now, "failed");
        log(`slug=${x.id} status=stale session=${x.session}`);
        tell({
          kind: "job-failed", key: `recurrent-failed:${x.id}`,
          title: `The ${noun(x)} "${x.name}" never reported back`,
          body: `Its session (${x.session}) started ${x.startedAt} and did not finish within ${staleMs / 3600000} hours. Open it to see where it stopped. It tries again at its next turn.`,
        });
      }
      const isFresh = (e) => now - new Date(e.startedAt) < staleMs;
      inflight = inflight.every(isFresh) ? inflight : update((cur) => cur.filter(isFresh));
      const busy = new Set(inflight.map((e) => e.id));

      let set;
      try { set = jobs({ now }); } catch (e) { log(`BROKEN: could not read the jobs: ${e.message}`); return { skipped: "unreadable", runs: [] }; }
      let list;
      if (only) {
        const j = set.all.find((x) => x.id === only);
        if (!j) throw new Error(`no job named ${only}`);
        if (busy.has(j.id)) return { skipped: "that one is already running", runs: [] };
        list = [j];
      } else list = set.due.filter((j) => !busy.has(j.id));
      if (!list.length) return { runs: [] };
      const full = () => inflight.length >= maxSessions;
      const gated = (j) => Boolean(j.gate && gate);
      if (full() && !list.some(gated)) return { skipped: "every session slot is in use", runs: [], inflight };

      const runs = [];
      for (const j of list) {
        if (full() && !gated(j)) continue;
        const out = startJob(j, now, { slotFree: !full() });
        runs.push(out);
        if (out.status === "started") {
          const entry = { id: j.id, kind: j.kind, name: j.name, marker: j.marker ?? null, session: out.session, startedAt: now.toISOString() };
          inflight = update((cur) => [...cur.filter((x) => x.id !== j.id), entry]);
        }
      }
      return { runs };
    } finally {
      try { lock.release({ pid }); } catch { /* a dead holder's lock is stale on the next read */ }
    }
  }

  /** The session's report. Throws on an unknown status or job, so a mistyped report is found at once. */
  function done({ id, status, why = "", now = new Date() } = {}) {
    if (!REPORT_STATUSES.includes(status)) throw new Error(`--status must be ok, deferred or failed (got ${status ?? "nothing"})`);
    const job = jobs({ now }).all.find((x) => x.id === id);
    if (!job) throw new Error(`no job named ${id}`);
    attempts.mark(job, now, status);
    onReport(job, status, now);
    locked(() => {
      const inflight = load();
      if (inflight.some((x) => x.id === id)) save(inflight.filter((x) => x.id !== id));
    });
    log(`slug=${id} status=${status}${why ? ` why=${String(why).replace(/\s+/g, " ")}` : ""}`);
    if (status === "failed") {
      tell({
        kind: "job-failed", key: `recurrent-failed:${id}`,
        title: `The ${noun(job)} "${job.name}" failed`,
        body: `${why || "Its session could not get it green."} Open it for the whole run.${job.at ? "" : " It tries again at its next turn."}`,
      });
    }
    return { id, status };
  }

  return { tick, done, inflight: () => locked(load), clear: () => existsSync(inflightFile) && rmSync(inflightFile, { force: true }) };
}
