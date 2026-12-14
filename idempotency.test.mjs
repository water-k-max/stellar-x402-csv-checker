// Step 4 tests: idempotency and retry recovery, fully OFFLINE.
// Same technique as server.test.mjs — a mocked facilitator (so no testnet
// settlement happens here) plus a real job store on a temp file (so persistence,
// atomic writes and restart recovery ARE really exercised).
// The decisive assertions are call counters: a recovery must never reach
// verify/settle, because "never asked" is the only proof of "never charged".
// Free mode for the one legacy-semantics test below; gated tests inject a gate.
process.env.X402_GATE ??= 'off';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from './server.mjs';
import { createPaymentGate, b64encode, PAYMENT_SIGNATURE_HEADER, expectedAmount } from './payment-gate.mjs';
import { createJobStore, DEFAULT_TTL_MS } from './job-store.mjs';
import { REQUEST_ID_HEADER, computeRequestId, csvDigest, sha256hex } from './request-id.mjs';

const GATE_ENV = {
  NETWORK: 'stellar:testnet',
  PRICE: '0.01',
  RECIPIENT: 'GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE',
  FACILITATOR_URL: 'http://127.0.0.1:1/facilitator', // unreachable on purpose
};
const AMOUNT = expectedAmount(GATE_ENV.PRICE); // '100000' (Stellar USDC = 7 decimals)
const ASSET = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

// Facilitator stub with call counters. TX hashes are distinct per settle so a
// second settlement would be visibly different from the cached one.
function countingFacilitator({ valid = true, settled = true } = {}) {
  const calls = { supported: 0, verify: 0, settle: 0 };
  const client = {
    getSupported: async () => {
      calls.supported += 1;
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: 'stellar:testnet', extra: { areFeesSponsored: true } }] };
    },
    verify: async () => {
      calls.verify += 1;
      return valid ? { isValid: true } : { isValid: false, invalidReason: 'mock_invalid' };
    },
    settle: async () => {
      calls.settle += 1;
      return settled
        ? {
          success: true,
          transaction: String(calls.settle).padStart(64, 'a'), // unique per settle
          network: 'stellar:testnet',
          payer: 'G'.repeat(56),
        }
        : { success: false, error: 'mock_settle_failed' };
    },
  };
  return { client, calls };
}

const tmp = mkdtempSync(join(tmpdir(), 'csv-jobs-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

// Boots a gated server backed by its own store file. Returns everything a test
// needs to reason about both the HTTP surface and the persisted state.
async function boot({ file, facilitator } = {}) {
  const fac = facilitator ?? countingFacilitator();
  const storeFile = file ?? join(tmp, `jobs-${Math.random().toString(36).slice(2)}.json`);
  const store = createJobStore({ file: storeFile });
  const gate = await createPaymentGate({ env: GATE_ENV, facilitator: fac.client });
  const srv = createServer({ gate, store });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return {
    base, store, storeFile, calls: fac.calls, facilitator: fac.client, server: srv,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

// A payment payload the mock facilitator accepts (it validates nothing).
const signature = (tx = 'AAAA') => b64encode({
  x402Version: 2,
  accepted: {
    scheme: 'exact', network: 'stellar:testnet', amount: AMOUNT,
    asset: ASSET, payTo: GATE_ENV.RECIPIENT, maxTimeoutSeconds: 60,
  },
  payload: { transaction: tx },
});

const PAYER = 'GD62TUZJILAGWICZ5Y53P36YKJO72LNW4YEGMFIXAGYWCYVNUHMMMUH6';
const idFor = (csv) => computeRequestId({
  payerAddress: PAYER, network: 'stellar:testnet', asset: ASSET,
  payTo: GATE_ENV.RECIPIENT, amount: AMOUNT, csv,
});

const post = (base, { csv, id, sig, contentType = 'text/csv' }) =>
  fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      // `id !== undefined` (not truthiness) so an EMPTY header value is really
      // sent and tested as malformed rather than silently becoming "no header".
      ...(id !== undefined ? { [REQUEST_ID_HEADER]: id } : {}),
      ...(sig ? { [PAYMENT_SIGNATURE_HEADER]: sig } : {}),
    },
    body: csv,
  });

const CSV = 'name,amount\nAda,10\nLin,20';

test('request ID is deterministic and content-sensitive (canonicalization)', () => {
  assert.equal(idFor(CSV), idFor(CSV), 'same inputs => same ID');
  assert.match(idFor(CSV), /^[0-9a-f]{64}$/);
  assert.notEqual(idFor(CSV), idFor(`${CSV}\nBob,30`), 'one extra byte => new job');
  assert.notEqual(idFor(CSV), idFor(CSV.replace('Ada', 'Ada ')), 'whitespace is content');
  // A '|' inside the CSV cannot shift field boundaries, because the CSV enters
  // the canonical string as a fixed-length digest, never raw.
  assert.equal(csvDigest('a|b'), sha256hex('a|b'));
});

test('first paid request with X-Request-ID settles once, alreadyPaid:false', async () => {
  const s = await boot();
  try {
    const id = idFor(CSV);
    // Unpaid probe first: proves the challenge path records 'unpaid'.
    const unpaid = await post(s.base, { csv: CSV, id });
    assert.equal(unpaid.status, 402);
    assert.equal(s.store.get(id).state, 'unpaid');
    assert.equal(s.calls.settle, 0);

    const paid = await post(s.base, { csv: CSV, id, sig: signature() });
    assert.equal(paid.status, 200);
    const json = await paid.json();
    assert.equal(json.valid, true);
    assert.equal(json.dataRowCount, 2);
    assert.deepEqual(json.idempotency, { requestId: id, alreadyPaid: false });
    assert.equal(json.settlement.success, true);
    assert.equal(s.calls.settle, 1);
    const job = s.store.get(id);
    assert.equal(job.state, 'delivered');
    assert.equal(job.settlement.transaction, json.settlement.transaction);
    // The store keeps a DIGEST, never the submitted CSV.
    assert.equal(job.csvHash, csvDigest(CSV));
    assert.ok(!JSON.stringify(job).includes('Ada'), 'raw CSV must not be persisted');
  } finally {
    await s.close();
  }
});

test('retry with same ID and NO payment replays the cached verdict, no facilitator call', async () => {
  const s = await boot();
  try {
    const id = idFor(CSV);
    const first = await (await post(s.base, { csv: CSV, id, sig: signature() })).json();
    assert.equal(s.calls.settle, 1);
    const { verify: verifyAfterFirst } = s.calls;

    const retry = await post(s.base, { csv: CSV, id });
    assert.equal(retry.status, 200, 'recovery is a success, not a 402');
    const json = await retry.json();
    assert.deepEqual(json.idempotency, { requestId: id, alreadyPaid: true });
    assert.equal(json.settlement.transaction, first.settlement.transaction, 'ORIGINAL tx hash replayed');
    assert.deepEqual(
      { valid: json.valid, dataRowCount: json.dataRowCount, errors: json.errors },
      { valid: first.valid, dataRowCount: first.dataRowCount, errors: first.errors },
    );
    assert.equal(s.calls.settle, 1, 'no second settlement');
    assert.equal(s.calls.verify, verifyAfterFirst, 'no re-verification either');

    // Recovery is repeatable (a third attempt is still free).
    const again = await post(s.base, { csv: CSV, id });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).idempotency.alreadyPaid, true);
    assert.equal(s.calls.settle, 1);
  } finally {
    await s.close();
  }
});

test('same ID carrying a DIFFERENT payment payload gets 409 and never reaches the facilitator', async () => {
  const s = await boot();
  try {
    const id = idFor(CSV);
    const first = await (await post(s.base, { csv: CSV, id, sig: signature('BBBB') })).json();
    assert.equal(s.calls.settle, 1);
    const { verify: v1, settle: st1 } = s.calls;

    // A retry that (wrongly) signs a fresh payment for the same job.
    const res = await post(s.base, { csv: CSV, id, sig: signature('CCCC') });
    assert.equal(res.status, 409);
    const json = await res.json();
    assert.equal(json.error, 'request already paid; new payment refused');
    assert.equal(json.idempotency.alreadyPaid, true);
    assert.equal(json.settlement.transaction, first.settlement.transaction, 'told which tx already paid');
    // The decisive assertion: the new payload was never verified or settled.
    assert.equal(s.calls.verify, v1, 'no verify call for the refused payload');
    assert.equal(s.calls.settle, st1, 'no settle call => no double charge');
  } finally {
    await s.close();
  }
});

test("state 'paid' (crash between settle and response) re-delivers without paying again", async () => {
  const s = await boot();
  try {
    const id = idFor(CSV);
    const settlement = { success: true, transaction: 'd'.repeat(64), network: 'stellar:testnet', payer: PAYER };
    // Simulate the crash window directly: money moved, verdict never delivered.
    s.store.markPaid(id, csvDigest(CSV), settlement);
    assert.equal(s.store.get(id).state, 'paid');
    assert.equal(s.store.get(id).verdict, null);

    const res = await post(s.base, { csv: CSV, id });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.idempotency.alreadyPaid, true);
    assert.equal(json.settlement.transaction, 'd'.repeat(64), 'the stored tx is the source of truth');
    assert.deepEqual({ valid: json.valid, dataRowCount: json.dataRowCount }, { valid: true, dataRowCount: 2 });
    assert.equal(s.calls.settle, 0, 'nothing settled');
    assert.equal(s.calls.verify, 0, 'nothing verified');
    assert.equal(s.store.get(id).state, 'delivered', 'the window closes once answered');
    assert.deepEqual(s.store.get(id).verdict, { valid: true, dataRowCount: 2, errors: [] });
  } finally {
    await s.close();
  }
});

test('same ID with DIFFERENT content is refused (the ID commits to specific bytes)', async () => {
  const s = await boot();
  try {
    const id = idFor(CSV);
    await post(s.base, { csv: CSV, id, sig: signature() });
    const res = await post(s.base, { csv: 'other,columns\nx,y', id });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /already paid for different content/);
    assert.equal(s.calls.settle, 1);
  } finally {
    await s.close();
  }
});

test('malformed X-Request-ID gets 400 before any payment work', async () => {
  const s = await boot();
  try {
    for (const bad of ['nope', 'Z'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '']) {
      const res = await post(s.base, { csv: CSV, id: bad });
      assert.equal(res.status, 400, `rejected: ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /X-Request-ID must be 64 lowercase hex/);
    }
    assert.equal(s.calls.settle, 0);
    assert.equal(s.calls.verify, 0);
    // Uppercase hex is normalized rather than rejected (same digest, same job).
    const upper = await post(s.base, { csv: CSV, id: idFor(CSV).toUpperCase(), sig: signature() });
    assert.equal(upper.status, 200);
    assert.equal((await upper.json()).idempotency.requestId, idFor(CSV));
  } finally {
    await s.close();
  }
});

test('store survives a restart: a new process replays the paid job for free', async () => {
  const storeFile = join(tmp, 'restart.json');
  const first = await boot({ file: storeFile });
  let txHash;
  try {
    const id = idFor(CSV);
    txHash = (await (await post(first.base, { csv: CSV, id, sig: signature() })).json()).settlement.transaction;
    assert.equal(first.store.get(id).state, 'delivered');
  } finally {
    await first.close();
  }
  assert.ok(existsSync(storeFile), 'store file written to disk');

  // Fresh facilitator (zero counters) + fresh store reading the SAME file:
  // this is what a real restart looks like.
  const second = await boot({ file: storeFile });
  try {
    assert.equal(second.store.stats.loaded, 1, 'job reloaded from disk');
    const res = await post(second.base, { csv: CSV, id: idFor(CSV) });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.idempotency.alreadyPaid, true);
    assert.equal(json.settlement.transaction, txHash);
    assert.equal(second.calls.settle, 0, 'restart did not re-charge');
    assert.equal(second.calls.verify, 0);
  } finally {
    await second.close();
  }
});

test('atomic writes leave no temp files and produce parseable JSON', async () => {
  const storeFile = join(tmp, 'atomic.json');
  const s = await boot({ file: storeFile });
  try {
    await post(s.base, { csv: CSV, id: idFor(CSV), sig: signature() });
    const parsed = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(Object.keys(parsed.jobs).length, 1);
    assert.equal(parsed.jobs[idFor(CSV)].state, 'delivered');
    const leftovers = readdirSync(tmp).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'no temp files left behind');
  } finally {
    await s.close();
  }
});

test('TTL: entries older than the window are pruned on load and charge again', async () => {
  const storeFile = join(tmp, 'ttl.json');
  const id = idFor(CSV);
  const stale = {
    version: 1,
    savedAt: 1,
    jobs: {
      [id]: {
        requestId: id, state: 'delivered', csvHash: csvDigest(CSV),
        settlement: { success: true, transaction: 'e'.repeat(64), network: 'stellar:testnet', payer: PAYER },
        verdict: { valid: true, dataRowCount: 2, errors: [] },
        createdAt: 1, updatedAt: Date.now() - DEFAULT_TTL_MS - 1000,
      },
    },
  };
  writeFileSync(storeFile, JSON.stringify(stale));
  const reloaded = createJobStore({ file: storeFile });
  assert.equal(reloaded.stats.pruned, 1);
  assert.equal(reloaded.get(id), undefined, 'expired job forgotten');

  // With the record gone the job is new again, so it pays (documented trade-off:
  // the TTL bounds disk growth at the cost of very-late retries re-charging).
  const s = await boot({ file: storeFile });
  try {
    const res = await post(s.base, { csv: CSV, id, sig: signature() });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).idempotency.alreadyPaid, false);
    assert.equal(s.calls.settle, 1);
  } finally {
    await s.close();
  }
});

test('corrupt store file degrades to empty instead of refusing to serve', async () => {
  const storeFile = join(tmp, 'corrupt.json');
  writeFileSync(storeFile, '{"version":1,"jobs":{');
  const store = createJobStore({ file: storeFile });
  assert.equal(store.stats.corrupt, true);
  assert.equal(store.size(), 0);
});

test('X402_GATE=off free mode ignores X-Request-ID entirely (step-2 body shape)', async () => {
  const storeFile = join(tmp, 'freemode.json');
  const srv = createServer(); // X402_GATE=off => no gate, no store
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const res = await fetch(`${base}/validate-csv`, {
      method: 'POST',
      headers: { 'content-type': 'text/csv', [REQUEST_ID_HEADER]: 'not-even-hex' },
      body: CSV,
    });
    assert.equal(res.status, 200);
    // deepEqual (not subset): the body must be exactly the step-3 free-mode shape.
    assert.deepEqual(await res.json(), { valid: true, dataRowCount: 2, errors: [], settlement: null });
    assert.ok(!existsSync(storeFile), 'free mode never touches the job store');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
