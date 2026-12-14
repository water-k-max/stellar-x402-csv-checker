// Step 4: persistent job store — the server's memory of "who already paid".
// Dependency-free (node:fs / node:path only) and deliberately tiny: a single
// JSON file, one process writing it, atomic replace on every mutation.
//
// WHY THIS EXISTS. The double-charge failure mode is not hypothetical:
//   client signs payment -> server verifies+settles on testnet -> server sends
//   200 -> the response is lost (timeout, crash, RST). The client retries. If
//   the retry carries a payment payload, the facilitator happily settles AGAIN:
//   same job, two charges. The fix is to separate two facts that a naive server
//   conflates:
//     PAYMENT state  — "money moved for this job" (irreversible, on-chain)
//     DELIVERY state — "the answer reached the caller" (cheap, recomputable)
//   Persisting the first the instant it happens is what makes the second
//   replayable for free.
//
// State machine per request ID:
//   (absent) -> 'unpaid'   -> 'paid'      -> 'delivered'
//               402 issued    settled on    verdict cached
//                             testnet       and returned
//   'paid' is the crash window: settled but never answered. It is recovered by
//   re-running the (pure, deterministic) checker — no second payment.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const STORE_VERSION = 1;
// Entries older than this are dropped on load. A payment authorization is only
// valid for maxTimeoutSeconds (60s), so 24h is far beyond any legitimate retry
// window; the TTL is what keeps the file from growing forever.
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
// A flood of unpaid requests would otherwise let any caller grow this file
// without bound (each 402 records an 'unpaid' job). The cap evicts oldest-first.
export const DEFAULT_MAX_JOBS = 500;

export function createJobStore({
  file,
  ttlMs = DEFAULT_TTL_MS,
  maxJobs = DEFAULT_MAX_JOBS,
  now = () => Date.now(),
} = {}) {
  if (!file) throw new Error('createJobStore requires a file path');
  let jobs = new Map();

  // Atomic write: serialize to a temp file in the SAME directory (rename across
  // filesystems is not atomic), then rename over the target. A crash mid-write
  // leaves the previous good file intact — we never observe a half-written store.
  const save = () => {
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${basename(file)}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify({
      version: STORE_VERSION,
      savedAt: now(),
      jobs: Object.fromEntries(jobs),
    }, null, 2));
    renameSync(tmp, file); // replaces the target on POSIX and on Windows
  };

  const evictOldest = () => {
    if (jobs.size <= maxJobs) return 0;
    const ordered = [...jobs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    let dropped = 0;
    for (const [id] of ordered.slice(0, jobs.size - maxJobs)) {
      jobs.delete(id);
      dropped += 1;
    }
    return dropped;
  };

  // Read-on-start. A missing, unreadable or foreign-version file is NOT fatal:
  // we start empty and report it, because losing the store degrades to the
  // pre-step-4 behaviour (charge every request) rather than refusing to serve.
  const load = () => {
    jobs = new Map();
    const result = { loaded: 0, pruned: 0, corrupt: false, dropped: 0 };
    if (!existsSync(file)) return result;
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return { ...result, corrupt: true };
    }
    if (raw?.version !== STORE_VERSION || typeof raw.jobs !== 'object' || raw.jobs === null) {
      return { ...result, corrupt: true };
    }
    const cutoff = now() - ttlMs;
    for (const [id, job] of Object.entries(raw.jobs)) {
      // TTL pruning happens on load only: simple, and load is when a restart
      // (the only moment the file could have aged) has just happened.
      if (!job || typeof job.updatedAt !== 'number' || job.updatedAt < cutoff) {
        result.pruned += 1;
        continue;
      }
      jobs.set(id, job);
    }
    result.loaded = jobs.size;
    result.dropped = evictOldest();
    save(); // persist the pruned view so the file does not keep dead entries
    return result;
  };

  const stats = load();

  const touch = (id, patch) => {
    const prev = jobs.get(id);
    const next = {
      requestId: id,
      createdAt: prev?.createdAt ?? now(),
      ...prev,
      ...patch,
      updatedAt: now(),
    };
    jobs.set(id, next);
    evictOldest();
    save();
    return next;
  };

  return {
    file,
    stats,
    size: () => jobs.size,
    get: (id) => jobs.get(id),
    // 'unpaid': a 402 was issued for this ID. Recorded so the state machine is
    // complete on disk and so an operator can see challenges that never paid.
    recordUnpaid: (id, csvHash) => touch(id, { state: 'unpaid', csvHash }),
    // 'paid': the facilitator settled. The tx hash is written BEFORE any verdict
    // is computed or response sent — this write is the whole point of the step.
    markPaid: (id, csvHash, settlement) => touch(id, { state: 'paid', csvHash, settlement, verdict: null }),
    // 'delivered': verdict cached for cheap replay.
    markDelivered: (id, csvHash, verdict) => touch(id, { state: 'delivered', csvHash, verdict }),
    save,
  };
}
