// Step 2: local HTTP layer around the Step-1 checker.
// Step 4 adds the idempotency layer: a request-ID-keyed job store that makes a
// lost-response retry recover the paid answer instead of paying twice.
// Still dependency-free: only node built-ins, the checker's exports, and our own
// request-id.mjs / job-store.mjs (both node built-ins only). The @x402 packages
// remain lazily imported so free mode never loads them.
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { checkCsv, MAX_INPUT_LENGTH } from './checker.mjs';
import { REQUEST_ID_HEADER, PAYMENT_SIGNATURE_HEADER, REQUEST_ID_PATTERN, csvDigest } from './request-id.mjs';

// Body cap = the checker's own input cap. The cap is enforced while the body
// streams in: as soon as received bytes exceed it we destroy the socket, so a
// hostile or accidental huge upload can never exhaust server memory.
const MAX_BODY_BYTES = MAX_INPUT_LENGTH;
const DEFAULT_PORT = Number(process.env.PORT) || 3000;

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// Reads the request body as a string, enforcing MAX_BODY_BYTES.
// Resolves: { status: 200, text } | { status: 400|413, error }
function readBodyCapped(req) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      // Reject from the header alone, before buffering any bytes.
      req.destroy();
      return resolve({ status: 413, error: `Body exceeds ${MAX_BODY_BYTES} byte cap` });
    }
    const chunks = [];
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        // Chunked requests have no content-length, so count bytes as they
        // arrive and abort the moment the cap is crossed.
        resolve({ status: 413, error: `Body exceeds ${MAX_BODY_BYTES} byte cap` });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve({ status: 200, text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => resolve({ status: 400, error: 'Request stream error' }));
  });
}

// Extracts the CSV string from the body per content type:
//   text/csv, text/plain, absent/empty -> body is the raw CSV
//   application/json                   -> {"csv":"..."} envelope
// Returns { status: 200, csv } or { status: 400, error }.
function extractCsv(req, text) {
  const declared = String(req.headers['content-type'] ?? 'text/csv').split(';')[0].trim().toLowerCase();
  if (declared === 'application/json') {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 400, error: 'Body is not valid JSON' };
    }
    if (typeof parsed?.csv !== 'string') {
      return { status: 400, error: 'JSON body must contain a string field "csv"' };
    }
    return { status: 200, csv: parsed.csv };
  }
  if (declared === 'text/csv' || declared === 'text/plain' || declared === '') {
    return { status: 200, csv: text };
  }
  return { status: 400, error: `Unsupported content type: ${declared}` };
}

// Layered HTTP semantics (important teaching point):
//   4xx = the REQUEST was wrong (method, path, content type, oversized body,
//         missing/invalid payment, malformed or conflicting request ID)
//   200 = the request was well-formed AND (since Step 3) paid, so we ran the
//         checker and return its verdict verbatim — even when valid:false.
//         "CSV is invalid" is a successful validation run, not a transport
//         failure. 402 joins the request layer: "pay first, then I'll check".
//   409 = the request is well-formed but CONFLICTS with state we already hold:
//         this job was paid, so we refuse a second payment for it.
// The gate runs AFTER request-shape checks (413/400 keep working unpaid) and
// BEFORE checkCsv: an unpaid or badly-paid request never runs validation.
// Step 4: the idempotency check runs BEFORE the gate — a known-paid job never
// reaches the facilitator at all, which is what makes double-charging impossible.
function handleValidateCsv(req, res, getGate, getStore) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
  }
  return (async () => {
    const body = await readBodyCapped(req);
    if (body.status !== 200) return sendJson(res, body.status, { error: body.error });
    if (body.text.length === 0) return sendJson(res, 400, { error: 'Empty body' });
    const extracted = extractCsv(req, body.text);
    if (extracted.status !== 200) return sendJson(res, 400, { error: extracted.error });

    let settlement = null;
    let receiptHeader = {};
    const gate = getGate ? await getGate().catch(() => undefined) : undefined;
    // Idempotency exists only where payments do. In free mode (X402_GATE=off)
    // there is no charge to duplicate, so the header is ignored entirely and
    // step-2 response bodies stay byte-identical.
    const store = gate && getStore ? await getStore().catch(() => undefined) : undefined;
    const headerId = req.headers[REQUEST_ID_HEADER];
    let requestId;
    if (store && headerId !== undefined) {
      requestId = String(headerId).toLowerCase();
      if (!REQUEST_ID_PATTERN.test(requestId)) {
        return sendJson(res, 400, {
          error: 'X-Request-ID must be 64 lowercase hex characters (a sha256 digest)',
        });
      }
    }
    const hasPaymentHeader = Boolean(req.headers[PAYMENT_SIGNATURE_HEADER]);

    if (requestId) {
      const job = store.get(requestId);
      const digest = csvDigest(extracted.csv);
      if (job && (job.state === 'paid' || job.state === 'delivered')) {
        // Binding check: the ID commits to specific bytes. Same ID + different
        // content is a conflict, not a replay — refuse rather than hand back an
        // answer that was paid for something else.
        if (job.csvHash !== digest) {
          return sendJson(res, 409, {
            error: 'X-Request-ID was already paid for different content',
            idempotency: { requestId, alreadyPaid: true },
          });
        }
        // Refuse a SECOND payment before the facilitator ever sees it: no
        // verify, no settle, therefore no second on-chain transfer.
        if (hasPaymentHeader) {
          return sendJson(res, 409, {
            error: 'request already paid; new payment refused',
            settlement: job.settlement,
            idempotency: { requestId, alreadyPaid: true },
          });
        }
        // Recovery path (covers BOTH 'delivered' and the 'paid'-but-crashed
        // window). The store is the source of truth for "this job was settled",
        // backed by the facilitator's tx hash; we deliberately do NOT re-verify
        // with the facilitator, because re-verification can only say "the
        // payment payload is valid", and that payload is gone — the client is
        // (correctly) retrying with no payment. The verdict itself is pure and
        // deterministic, so re-deriving it from the bytes we just matched is
        // free and cannot produce a different answer than the one we owe.
        const verdict = checkCsv(extracted.csv);
        store.markDelivered(requestId, digest, verdict);
        return sendJson(res, 200, {
          ...verdict,
          settlement: job.settlement,
          idempotency: { requestId, alreadyPaid: true },
        });
      }
    }

    if (gate) {
      const requestUrl = `http://${req.headers.host ?? 'localhost'}${req.url}`;
      try {
        const result = await gate.gate(req, requestUrl);
        settlement = result.settlement;
        receiptHeader = result.receiptHeader ?? {};
      } catch (err) {
        if (err?.name === 'PaymentRequiredError') {
          // Record the challenge so 'unpaid' is a real state on disk.
          if (requestId) store.recordUnpaid(requestId, csvDigest(extracted.csv));
          // 402: challenge (or rejection) with the payment requirements header.
          return sendJson(res, 402, {
            error: err.message,
            x402Version: 2,
            accepts: err.paymentRequired?.accepts ?? [],
          }, err.headers);
        }
        throw err;
      }
    }
    // Validation core is UNCHANGED from Step 2; the settlement receipt is
    // appended so the client learns which testnet tx paid for this answer.
    const verdict = checkCsv(extracted.csv);
    if (requestId && settlement) {
      // Write order is the crash-safety contract: persist 'paid' (+ tx hash)
      // FIRST, then 'delivered'. A crash between these two writes — or between
      // the second write and the socket flush — leaves a record that the
      // recovery path above can replay without charging again.
      store.markPaid(requestId, csvDigest(extracted.csv), settlement);
      store.markDelivered(requestId, csvDigest(extracted.csv), verdict);
    }
    sendJson(res, 200, {
      ...verdict,
      settlement,
      // Only requests that opted into idempotency carry the field, so headerless
      // (inherently non-idempotent) calls keep the step-3 body shape exactly.
      ...(requestId ? { idempotency: { requestId, alreadyPaid: false } } : {}),
    }, receiptHeader);
  })().catch(() => {
    // Never leak stack traces; if headers were already sent, just tear down.
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.destroy();
  });
}

// `options.gate`: an already-built payment gate (used by tests with a stub
// facilitator). `options.loadGate`: async factory used by the CLI so the x402
// packages are only imported when the server actually runs gated.
// `options.store` / `options.loadStore`: same pair for the Step-4 job store
// (tests inject a store on a temp file; the CLI builds the default one lazily).
// X402_GATE=off restores the free Step-2 behavior (teaching/tests only) and also
// disables idempotency, since there is no payment to make idempotent.
export function createServer(options = {}) {
  const getGate = options.gate
    ? async () => options.gate
    : options.loadGate ?? (process.env.X402_GATE === 'off' ? undefined : defaultLoadGate);
  const getStore = options.store
    ? async () => options.store
    : options.loadStore ?? (process.env.X402_GATE === 'off' ? undefined : defaultLoadStore);
  return http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/health') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Use GET' }, { Allow: 'GET' });
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/validate-csv') return handleValidateCsv(req, res, getGate, getStore);
    return sendJson(res, 404, { error: `Unknown path: ${pathname}` });
  });
}

// Lazily build the real gate from environment config (CLI path).
let gatePromise;
function defaultLoadGate() {
  gatePromise ??= import('./payment-gate.mjs').then(({ createPaymentGate }) => createPaymentGate());
  return gatePromise;
}

// Lazily build the real job store (CLI path). JOBS_FILE overrides the location;
// the default keeps the runtime file out of the source tree's root.
let storePromise;
function defaultLoadStore() {
  storePromise ??= import('./job-store.mjs').then(({ createJobStore }) => {
    // `||` not `??`: an empty JOBS_FILE= in .env must fall back to the default.
    const file = process.env.JOBS_FILE
      || fileURLToPath(new URL('./data/jobs.json', import.meta.url));
    const store = createJobStore({ file });
    console.log(
      `Job store: ${file} (loaded ${store.stats.loaded}, pruned ${store.stats.pruned}` +
      `${store.stats.corrupt ? ', previous file unreadable — started empty' : ''})`,
    );
    return store;
  });
  return storePromise;
}

// CLI: `node server.mjs` starts the server on a fixed local port.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Load .env for RECIPIENT/PRICE/etc. NOTE: already-set shell env vars win
  // over .env values (dotenv never overrides), so an inherited PORT=... from
  // the environment still applies — set PORT explicitly when running.
  const { config: loadEnv } = await import('dotenv');
  loadEnv({ path: new URL('./.env', import.meta.url), quiet: true });
  const server = createServer();
  // Without this handler, any bind failure (busy port, no permission)
  // crashes Node with a raw 'error' event stack trace. We translate the two
  // common cases into a short human message instead.
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
      console.error(
        `Port ${DEFAULT_PORT} is already in use (possibly taken by another program, ` +
        `or set via the PORT environment variable).\n` +
        `Choose a free port, e.g. in PowerShell:  $env:PORT = 8787; node server.mjs\n` +
        `or in bash:                              PORT=8787 node server.mjs`,
      );
    } else {
      console.error(`Server failed to start: ${err.code ?? err.message}`);
    }
    process.exit(1);
  });
  server.listen(DEFAULT_PORT, '127.0.0.1', function started() {
    // Print the port we ACTUALLY bound, so an overridden PORT is visible.
    console.log(`CSV checker API listening on http://127.0.0.1:${this.address().port}`);
  });
}
