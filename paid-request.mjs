// Step 3/4 payer: deterministic (no LLM) x402 client for POST /validate-csv.
// Flow: probe with X-Request-ID -> either 200 (already paid: recover for free)
//       or 402 + PAYMENT-REQUIRED -> policy-check the requirements -> sign the
//       transfer authorization -> retry with PAYMENT-SIGNATURE -> 200 + verdict
//       + settlement receipt (testnet tx hash).
// Step 4 adds the retry-recovery half: the request ID is computed from the job
// itself, so every retry of the same job carries the SAME ID and the server can
// replay the paid answer instead of settling a second time.
// Usage: node paid-request.mjs [path-to-csv-file] [--abort-after-send]
//                              [--request-id <64-hex>]
//   --abort-after-send  destroy our socket right after the signed request is
//                       flushed, so the response is lost on purpose. Used to
//                       demonstrate live recovery (exits 2: "no answer received").
// Reads PAYER_SECRET etc. from .env. TESTNET ONLY — refuses anything else.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import dotenv from 'dotenv';
import { Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { x402Client, x402HTTPClient } from '@x402/fetch';
import { createEd25519Signer, getNetworkPassphrase, USDC_TESTNET_ADDRESS } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { expectedAmount } from './payment-gate.mjs';
import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN, computeRequestId } from './request-id.mjs';

dotenv.config({ path: new URL('./.env', import.meta.url), quiet: true });

const SERVER_URL = process.env.SERVER_URL ?? 'http://127.0.0.1:3210';
const ENDPOINT = '/validate-csv';
const NETWORK = 'stellar:testnet';
const EXPECTED = {
  scheme: 'exact',
  network: NETWORK,
  asset: process.env.ASSET ?? USDC_TESTNET_ADDRESS,
  payTo: process.env.RECIPIENT,
  // Expected base units derived from the SAME helper the seller gate uses:
  // Stellar USDC has 7 decimals, so 0.01 USDC == "100000" (not 10000).
  amount: expectedAmount(process.env.PRICE ?? '0.01'),
};

// ---- CLI args (tiny parser; no dependencies) ----
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const csvArg = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--request-id');
const ABORT_AFTER_SEND = hasFlag('--abort-after-send');
// Long enough for the server to have read our (small) body, short enough that
// the facilitator round-trip (~1s) is still in flight: a genuine lost response.
const ABORT_DELAY_MS = Number(process.env.ABORT_DELAY_MS ?? 250);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS ?? 90_000);
const MAX_ATTEMPTS = 3;

// Client-side policy check BEFORE signing anything: an agent must never sign
// a payment whose terms differ from what it agreed to (wrong network, asset,
// recipient, or price). This is the buyer's mirror of the server's gate.
function assertPolicy(accepts) {
  const problems = [];
  if (accepts.scheme !== EXPECTED.scheme) problems.push(`scheme ${accepts.scheme}`);
  if (accepts.network !== EXPECTED.network) problems.push(`network ${accepts.network}`);
  if (accepts.asset !== EXPECTED.asset) problems.push('asset mismatch');
  if (accepts.payTo !== EXPECTED.payTo) problems.push('recipient mismatch');
  if (String(accepts.amount) !== EXPECTED.amount) problems.push(`amount ${accepts.amount} != ${EXPECTED.amount}`);
  if (problems.length) throw new Error(`Refusing to sign — payment terms differ from policy: ${problems.join('; ')}`);
}

const csv = csvArg
  ? readFileSync(csvArg, 'utf8')
  : 'name,amount\nAda,10\nLin,20';

const signer = createEd25519Signer(process.env.PAYER_SECRET, NETWORK);
const client = new x402Client().register('stellar:*', new ExactStellarScheme(signer, {
  url: process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
}));
const httpClient = new x402HTTPClient(client);
const url = `${SERVER_URL}${ENDPOINT}`;

// The request ID identifies THIS JOB, not this HTTP attempt: same payer, same
// payment terms, same CSV bytes => same ID. It is overridable (--request-id or
// REQUEST_ID) so tests and demos can force a collision or a fresh job.
const requestId = (flagValue('--request-id') ?? process.env.REQUEST_ID
  ?? computeRequestId({
    payerAddress: signer.address,
    network: NETWORK,
    asset: EXPECTED.asset,
    payTo: EXPECTED.payTo,
    amount: EXPECTED.amount,
    csv,
  })).toLowerCase();
if (!REQUEST_ID_PATTERN.test(requestId)) {
  console.error('X-Request-ID must be 64 lowercase hex characters (a sha256 digest).');
  process.exit(1);
}

console.log(`Target: ${url}\nPayer address: ${signer.address}`);
console.log(`Request ID: ${requestId}${ABORT_AFTER_SEND ? '  (--abort-after-send)' : ''}`);

const headersWithId = (extra = {}) => ({
  'content-type': 'text/csv',
  [REQUEST_ID_HEADER]: requestId,
  ...extra,
});

function printVerdict(label, json) {
  console.log(`${label}:`, JSON.stringify({
    valid: json.valid, dataRowCount: json.dataRowCount, errors: json.errors,
  }));
}

// --abort-after-send: flush the signed request, then destroy our own socket so
// the response is never read. The server still verifies, settles and persists —
// that asymmetry is precisely the double-charge trap Step 4 closes.
function sendPaidAndAbort(headers, bodyText) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname,
      method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(bodyText) },
    }, (res) => {
      res.destroy(); // answer arrived first: discard it unread anyway
      resolve('aborted (response arrived, discarded unread by the client)');
    });
    req.on('error', () => resolve('aborted (socket destroyed before any response was read)'));
    req.write(bodyText);
    req.end();
    req.on('finish', () => {
      setTimeout(() => req.destroy(new Error('simulated lost response')), ABORT_DELAY_MS);
    });
  });
}

// One attempt. Returns 'paid' | 'recovered' | 'aborted' | 'retry' | 'failed'.
async function attempt(n) {
  // 1) Probe WITHOUT a payment payload. Two jobs in one request: if the server
  //    already settled this ID we get the cached answer back for free, and if
  //    not we get the 402 challenge we need in order to pay.
  const probe = await fetch(url, {
    method: 'POST',
    headers: headersWithId(),
    body: csv,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (probe.status === 200) {
    const json = await probe.json();
    if (!json.idempotency) {
      // X402_GATE=off: the server ignored the ID and answered for free. Say so
      // plainly instead of claiming a recovery that never involved a payment.
      console.log('Server is in free mode (X402_GATE=off): no payment gate, nothing paid or recovered.');
    } else {
      console.log('recovered — no new payment signed');
      console.log('Idempotency:', JSON.stringify(json.idempotency));
    }
    console.log('Original settlement:', JSON.stringify(json.settlement));
    if (json.settlement?.transaction) {
      console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${json.settlement.transaction}`);
    }
    printVerdict('Validation verdict', json);
    return 'recovered';
  }
  if (probe.status === 409) {
    console.error('Server reports this request ID is already paid:', (await probe.json()).error);
    console.error('No payment was signed or sent.');
    return 'failed';
  }
  if (probe.status !== 402) {
    console.error('Expected 402 from the payment gate; got', probe.status, await probe.text());
    return 'failed';
  }
  console.log(`Attempt ${n}: unpaid probe status 402 (job not paid yet)`);

  const paymentRequired = httpClient.getPaymentRequiredResponse((name) => probe.headers.get(name));
  const accepts = paymentRequired.accepts[0];
  try {
    assertPolicy(accepts);
  } catch (err) {
    // Buyer-side safety gate: print the reason and stop BEFORE signing anything.
    console.error(err.message);
    console.error('No payment was signed or sent.');
    return 'failed';
  }
  console.log(`Policy OK: pay ${accepts.amount} units of ${accepts.asset.slice(0, 8)}… to ${accepts.payTo} on ${accepts.network}`);

  // 2) Build + sign the payment payload (Soroban transfer auth entries).
  let paymentPayload = await client.createPaymentPayload(paymentRequired);

  // 3) Fee fix from the official quickstart: rebuild with fee=1 stroop so the
  //    testnet facilitator's fee ceiling is never hit (fees are sponsored).
  const networkPassphrase = getNetworkPassphrase(NETWORK);
  const tx = new Transaction(paymentPayload.payload.transaction, networkPassphrase);
  const envelope = tx.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx') throw new Error('Expected a v1 transaction envelope');
  const txExt = envelope.value.tx.ext;
  const sorobanData = txExt.type === 'sorobanData' ? txExt.value : undefined;
  if (sorobanData) {
    paymentPayload = {
      ...paymentPayload,
      payload: {
        ...paymentPayload.payload,
        transaction: TransactionBuilder.cloneFrom(tx, { fee: '1', sorobanData, networkPassphrase })
          .build()
          .toXDR(),
      },
    };
  }

  const paidHeaders = headersWithId(httpClient.encodePaymentSignatureHeader(paymentPayload));

  if (ABORT_AFTER_SEND) {
    console.log('Sending signed payment, then destroying our socket on purpose…');
    const note = await sendPaidAndAbort(paidHeaders, csv);
    console.log(`Client ${note}.`);
    console.log('The server keeps the settlement. Re-run the same command to recover it.');
    return 'aborted';
  }

  // 4) Paid retry with the PAYMENT-SIGNATURE header (and the same request ID).
  const paid = await fetch(url, {
    method: 'POST',
    headers: paidHeaders,
    body: csv,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const bodyText = await paid.text();
  console.log(`Paid request status: ${paid.status}`);
  if (paid.status === 200) {
    const json = JSON.parse(bodyText);
    const receipt = httpClient.getPaymentSettleResponse((name) => paid.headers.get(name));
    console.log('Settlement receipt:', JSON.stringify(receipt));
    console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${receipt.transaction}`);
    console.log('Idempotency:', JSON.stringify(json.idempotency));
    printVerdict('Validation verdict', json);
    return 'paid';
  }
  if (paid.status === 409) {
    // We paid, the server says it was already paid (e.g. an earlier attempt
    // settled after we timed out). Nothing was charged twice; loop once more so
    // the recovery probe can hand us the cached answer.
    console.error('409:', bodyText, '— probing again for the cached answer.');
    return 'retry';
  }
  console.error('Payment rejected:', bodyText);
  return 'failed';
}

for (let n = 1; n <= MAX_ATTEMPTS; n += 1) {
  let outcome;
  try {
    outcome = await attempt(n);
  } catch (err) {
    // Network error / timeout: the request may or may not have been settled.
    // Retry with the SAME X-Request-ID — the next probe either recovers the
    // paid answer or shows the job is still unpaid. This is the whole point.
    console.error(`Attempt ${n}/${MAX_ATTEMPTS} failed: ${err.message}`);
    outcome = 'retry';
  }
  if (outcome === 'retry') {
    if (n === MAX_ATTEMPTS) {
      console.error('Out of attempts. Re-run the same command later: the request ID is');
      console.error('deterministic, so recovery works whenever the server is reachable.');
      process.exit(1);
    }
    console.error(`Retrying with the SAME X-Request-ID (${requestId.slice(0, 12)}…).`);
    continue;
  }
  // 2 = "we deliberately lost the response" (demo), 0 = answered, 1 = refused.
  process.exit(outcome === 'paid' || outcome === 'recovered' ? 0 : outcome === 'aborted' ? 2 : 1);
}
