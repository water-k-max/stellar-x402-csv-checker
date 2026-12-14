// Step 2/3 tests: exercise the HTTP layer end to end over real sockets.
// The server binds port 0 (OS-assigned), tests fetch the actual address,
// and the server is closed afterwards so the runner exits cleanly.
// Step 3: POST /validate-csv is payment-gated. The step-2 verdict tests run
// with X402_GATE=off (documented free mode) so they stay offline; dedicated
// tests below cover the 402 challenge shape and a mocked facilitator gate.
process.env.X402_GATE ??= 'off';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './server.mjs';
import { MAX_INPUT_LENGTH } from './checker.mjs';
import { createPaymentGate, b64encode, b64decode, PAYMENT_SIGNATURE_HEADER, expectedAmount } from './payment-gate.mjs';

const GATE_ENV = {
  NETWORK: 'stellar:testnet',
  PRICE: '0.01',
  // Sample address from the official exact-scheme spec (not a real recipient).
  RECIPIENT: 'GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE',
  FACILITATOR_URL: 'http://127.0.0.1:1/facilitator', // unreachable on purpose
};
const mockFacilitator = ({ valid = true, settled = true } = {}) => ({
  getSupported: async () => ({
    kinds: [{ x402Version: 2, scheme: 'exact', network: 'stellar:testnet', extra: { areFeesSponsored: true } }],
  }),
  verify: async () => (valid ? { isValid: true } : { isValid: false, invalidReason: 'mock_invalid' }),
  settle: async () => (settled
    ? { success: true, transaction: 'a'.repeat(64), network: 'stellar:testnet', payer: 'G'.repeat(56) }
    : { success: false, error: 'mock_settle_failed' }),
});

const EXPECTED_AMOUNT = expectedAmount(GATE_ENV.PRICE); // '100000': 0.01 USDC at Stellar's 7 decimals

const server = createServer();
let base;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));

const VALID = 'name,age\nAda,30\nLin,40';

test('GET /health returns 200 {"ok":true}', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { ok: true });
});

test('valid CSV returns 200 with valid:true and dataRowCount 2', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: VALID,
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.valid, true);
  assert.equal(json.dataRowCount, 2);
  assert.deepEqual(json.errors, []);
});

test('field-count errors return 200 with valid:false and errors array', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: 'a,b\nx\nx,y,z',
  });
  assert.equal(res.status, 200, 'HTTP success is separate from CSV validity');
  const json = await res.json();
  assert.equal(json.valid, false);
  assert.equal(json.dataRowCount, 2);
  assert.deepEqual(json.errors.map((e) => e.code), ['FIELD_COUNT', 'FIELD_COUNT']);
  assert.deepEqual(json.errors.map((e) => e.record), [2, 3]);
});

test('malformed CSV returns 200 with parse-phase error and null row count', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'name,note\nAda,"unfinished',
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.valid, false);
  assert.equal(json.dataRowCount, null);
  assert.deepEqual(json.errors, [
    { phase: 'parse', code: 'UNCLOSED_QUOTE', record: 2 },
  ]);
});

test('JSON envelope {"csv": "..."} works', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ csv: VALID }),
  });
  assert.equal(res.status, 200);
  // Step 3 adds `settlement` to the verdict body; in free mode it is null.
  assert.deepEqual(await res.json(), { valid: true, dataRowCount: 2, errors: [], settlement: null });
});

test('empty body returns 400', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: '',
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Empty body');
});

test('unsupported content type returns 400', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml' },
    body: '<csv/>',
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Unsupported content type/);
});

test('malformed JSON envelope returns 400', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"csv":',
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /not valid JSON|must contain/);
});

test('body over the cap returns 413 without buffering it all', async () => {
  // 'é' is 2 bytes in UTF-8, so this body is ~2x the cap in bytes.
  const oversized = 'é'.repeat(MAX_INPUT_LENGTH);
  let status;
  try {
    const res = await fetch(`${base}/validate-csv`, {
      method: 'POST',
      headers: { 'content-type': 'text/csv' },
      body: oversized,
    });
    status = res.status;
    await res.text().catch(() => {}); // drain or ignore a destroyed stream
  } catch (err) {
    // The server destroys the socket once the cap is crossed; some clients
    // surface that as a connection error instead of the 413 response.
    status = 413;
    assert.ok(err instanceof TypeError || err.message.length > 0);
  }
  assert.equal(status, 413);
});

test('body exactly at the cap is accepted', async () => {
  const res = await fetch(`${base}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv' },
    body: 'a'.repeat(MAX_INPUT_LENGTH),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { valid: true, dataRowCount: 0, errors: [], settlement: null });
});

test('unknown path returns 404 JSON', async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.match((await res.json()).error, /Unknown path/);
});

test('GET on /validate-csv returns 405 with Allow: POST', async () => {
  const res = await fetch(`${base}/validate-csv`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.equal((await res.json()).error, 'Use POST');
});

// ---- Step 3: payment gate (offline; no live settlement in unit tests) ----

test('gate refuses non-testnet NETWORK at startup', async () => {
  await assert.rejects(
    createPaymentGate({ env: { ...GATE_ENV, NETWORK: 'stellar:pubnet' }, facilitator: mockFacilitator() }),
    /mainnet is refused by design/,
  );
});

test('price->amount uses Stellar 7-decimal precision (seller and payer agree)', async () => {
  // Regression pin for the decimals bug: USDC on Stellar is NOT 6-decimal
  // like USDC on EVM chains. On-chain measurement of the testnet USDC token
  // contract's decimals() returned 7, so 0.01 USDC == 100000 base units.
  assert.equal(expectedAmount('0.01'), '100000');
  assert.equal(expectedAmount('1'), '10000000');
  assert.equal(EXPECTED_AMOUNT, '100000');
});

const gatedBase = await (async () => {
  const gate = await createPaymentGate({ env: GATE_ENV, facilitator: mockFacilitator() });
  const gated = createServer({ gate });
  await new Promise((resolve) => gated.listen(0, '127.0.0.1', resolve));
  test.after(() => new Promise((resolve) => gated.close(resolve)));
  return `http://127.0.0.1:${gated.address().port}`;
})();

test('unpaid POST gets 402 with a well-formed PAYMENT-REQUIRED challenge', async () => {
  const res = await fetch(`${gatedBase}/validate-csv`, {
    method: 'POST', headers: { 'content-type': 'text/csv' }, body: VALID,
  });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const header = res.headers.get('payment-required');
  assert.ok(header, 'PAYMENT-REQUIRED header present');
  const required = b64decode(header);
  assert.equal(required.x402Version, 2);
  assert.equal(required.error, 'Payment required');
  assert.equal(required.accepts.length, 1);
  const accepts = required.accepts[0];
  assert.equal(accepts.scheme, 'exact');
  assert.equal(accepts.network, 'stellar:testnet');
  // Stellar USDC uses 7 decimals (verified on-chain via the token contract's
  // decimals()), so 0.01 USDC is "100000" base units — NOT "10000".
  assert.equal(accepts.amount, EXPECTED_AMOUNT);
  assert.equal(accepts.asset, 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA');
  assert.equal(accepts.payTo, GATE_ENV.RECIPIENT);
  assert.equal(accepts.maxTimeoutSeconds, 60);
  const body = await res.json();
  assert.deepEqual(body.accepts, [accepts]);
});

test('garbage PAYMENT-SIGNATURE gets 402, validation never runs', async () => {
  const res = await fetch(`${gatedBase}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv', [PAYMENT_SIGNATURE_HEADER]: 'not-base64-json!!' },
    body: VALID,
  });
  assert.equal(res.status, 402);
  assert.match((await res.json()).error, /Invalid payment signature header/);
});

test('payload signed for different terms gets 402 (wrong price/recipient)', async () => {
  const tampered = b64encode({
    x402Version: 2,
    payload: { transaction: 'AAAA' },
    accepted: {
      scheme: 'exact', network: 'stellar:testnet', amount: '1', // wrong price
      asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
      payTo: GATE_ENV.RECIPIENT, maxTimeoutSeconds: 60,
    },
  });
  const res = await fetch(`${gatedBase}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv', [PAYMENT_SIGNATURE_HEADER]: tampered },
    body: VALID,
  });
  assert.equal(res.status, 402);
  assert.match((await res.json()).error, /does not match requirements/);
});

test('facilitator-verified payment settles and unlocks the unchanged verdict', async () => {
  const payload = {
    x402Version: 2,
    resource: { url: `${gatedBase}/validate-csv` },
    accepted: {
      scheme: 'exact', network: 'stellar:testnet', amount: EXPECTED_AMOUNT,
      asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
      payTo: GATE_ENV.RECIPIENT, maxTimeoutSeconds: 60,
    },
    payload: { transaction: 'AAAA' }, // mock facilitator accepts anything
  };
  const res = await fetch(`${gatedBase}/validate-csv`, {
    method: 'POST',
    headers: { 'content-type': 'text/csv', [PAYMENT_SIGNATURE_HEADER]: b64encode(payload) },
    body: 'a,b\nx,y',
  });
  assert.equal(res.status, 200);
  const receipt = b64decode(res.headers.get('payment-response'));
  assert.equal(receipt.transaction, 'a'.repeat(64));
  const json = await res.json();
  assert.deepEqual(json, {
    valid: true, dataRowCount: 1, errors: [],
    settlement: { success: true, transaction: 'a'.repeat(64), network: 'stellar:testnet', payer: 'G'.repeat(56) },
  });
});

test('failed facilitator verification returns 402 without settling', async () => {
  const gate = await createPaymentGate({ env: GATE_ENV, facilitator: mockFacilitator({ valid: false }) });
  const srv = createServer({ gate });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const payload = {
      x402Version: 2,
      accepted: {
        scheme: 'exact', network: 'stellar:testnet', amount: EXPECTED_AMOUNT,
        asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
        payTo: GATE_ENV.RECIPIENT, maxTimeoutSeconds: 60,
      },
      payload: { transaction: 'AAAA' },
    };
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/validate-csv`, {
      method: 'POST',
      headers: { 'content-type': 'text/csv', [PAYMENT_SIGNATURE_HEADER]: b64encode(payload) },
      body: VALID,
    });
    assert.equal(res.status, 402);
    assert.match((await res.json()).error, /mock_invalid|verification failed/i);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('413 cap still applies to unpaid gated requests', async () => {
  const oversized = 'é'.repeat(MAX_INPUT_LENGTH);
  let status;
  try {
    const res = await fetch(`${gatedBase}/validate-csv`, {
      method: 'POST', headers: { 'content-type': 'text/csv' }, body: oversized,
    });
    status = res.status;
    await res.text().catch(() => {});
  } catch {
    status = 413; // socket destroyed mid-upload
  }
  assert.equal(status, 413);
});
