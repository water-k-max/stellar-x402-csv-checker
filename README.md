# stellar-x402-csv-checker

An educational **x402 (HTTP 402) payment-gated CSV validation service** running on
**Stellar testnet only**. A client POSTs a CSV; the server replies `402 Payment
Required` with machine-readable terms; the client signs a USDC transfer
authorization; a facilitator verifies and settles it on testnet; only then does the
server run the validator and return the verdict together with the settlement receipt.

Built incrementally in four steps, each with its own suite:

| step | files | what it added |
| --- | --- | --- |
| 1 | `checker.mjs`, `demo.mjs` | Pure, dependency-free CSV parser/validator: RFC 4180-style state machine (quoted commas, doubled-quote escapes, embedded newlines, CRLF/LF, optional BOM), header and row-shape checks, 100 000-unit input cap |
| 2 | `server.mjs` | `node:http` API — `GET /health`, `POST /validate-csv`, streaming body cap (413 before buffering past the cap), 400/404/405 semantics |
| 3 | `payment-gate.mjs`, `paid-request.mjs`, `scripts/setup-testnet-accounts.mjs` | x402 v2 `exact` scheme on `stellar:testnet`, 0.01 testnet USDC, facilitator verify+settle, buyer-side policy check before signing |
| 4 | `request-id.mjs`, `job-store.mjs` | Deterministic request ID + persistent job store: a client that pays and loses the response never pays twice |

**Scope: Stellar testnet only.** Disposable throwaway accounts, friendbot funds, no
real user funds, no mainnet, no deployment, **not production**. `createPaymentGate`
refuses to start with any `NETWORK` other than `stellar:testnet`.

## Architecture and flow

```text
POST /validate-csv (no payment)   -> 402 + PAYMENT-REQUIRED: base64url(JSON) terms
client policy check               -> refuse to sign if network/asset/recipient/amount differ
POST + PAYMENT-SIGNATURE          -> facilitator /verify then /settle (fee-sponsored)
                                  -> 200 + verdict + PAYMENT-RESPONSE receipt (testnet tx hash)
```

Facilitator: the public `https://www.x402.org/facilitator`, which sponsors fees on
testnet (settlement transactions are submitted by the facilitator, not the payer).
`/health` is free; request-shape errors (413/400/405/404) are answered before any
payment logic runs.

**Idempotency (step 4).** The request ID is
`sha256( payerAddress | network | asset | payTo | amount | sha256(csv) )` — the CSV
enters as a digest so user content can never shift field boundaries. The same job
therefore always produces the same ID, and one changed byte produces a new job.
The server keeps a JSON job store (`data/jobs.json`, gitignored) with the state
machine `unpaid -> paid (settlement tx hash) -> delivered (cached verdict)`,
written atomically (temp file + rename), pruned on load with a 24 h TTL and capped
at 500 entries.

The design point worth copying: **payment state and delivery state are separate
facts**. "Money moved" is irreversible and on-chain; "the answer arrived" is cheap
and recomputable. Persisting the first the instant it happens is what lets the
second be replayed for free — including the crash window where settlement succeeded
but the response never left the server (`state: paid`, verdict re-derived, no charge).
The store keeps `sha256(csv)`, never the CSV itself.

## Verified evidence

Real settlements of **0.01 testnet USDC** each, verified on Horizon:

| tx | what it proves |
| --- | --- |
| [`2583980878bae235f11cecffd520a1e921ccb02230067f0e6d40dec5d722d243`](https://stellar.expert/explorer/testnet/tx/2583980878bae235f11cecffd520a1e921ccb02230067f0e6d40dec5d722d243) | first end-to-end gate demo: 402 → signed retry → 200 + verdict (step 3, ledger 6237120) |
| [`e085c71db159b6fab0bd1edb54aed0f252261832c4be405552ff2af4a115a78a`](https://stellar.expert/explorer/testnet/tx/e085c71db159b6fab0bd1edb54aed0f252261832c4be405552ff2af4a115a78a) | abort/recovery demo (step 4, ledger 6246589): client destroyed its own socket after sending, then **one settlement across four HTTP attempts** — two recovery retries returned the cached verdict with the same tx hash, and a fresh payment payload for the same ID was refused with 409 |
| [`c187eae528f0ab31db352fec1cd0c3260c2e44d2373bad577c6500e12c4d5e63`](https://stellar.expert/explorer/testnet/tx/c187eae528f0ab31db352fec1cd0c3260c2e44d2373bad577c6500e12c4d5e63) | independently reproduced recovery run (recorded in the local job store) |

Balances moved exactly 0.01 per settlement (seller `0.0000000 → 0.0100000 → …`,
payer debited the same amount), and every settlement's `source_account` is the
facilitator — direct evidence that fees were sponsored.

**Negative cases, all measured:** tampered price → `402` before settlement; garbage
`PAYMENT-SIGNATURE` → `402` with validation never running; replay of a paid ID with a
different payload → `409` with **zero** facilitator calls (asserted by mock call
counters); buyer-side policy guard refuses to sign on recipient/amount mismatch and
prints `No payment was signed or sent.`; `NETWORK=stellar:pubnet` → startup refusal.

**Test suites (run 2026-12-14, `npm test`, exit 0):** `checker.test.mjs` **25/25**,
`server.test.mjs` **20/20**, `idempotency.test.mjs` **12/12** — 57 tests. All
payment-gate tests use a **mocked facilitator**, so the suites are offline and never
settle; the live numbers above come from separate, explicitly authorized runs.

## Public disposable testnet accounts

- seller (recipient): `GAX5RIR5NVIEUD4MRHSRD5HLANZ624N5IQIEOUHN2BWL7Z65NI3EEYWY`
- payer: `GD62TUZJILAGWICZ5Y53P36YKJO72LNW4YEGMFIXAGYWCYVNUHMMMUH6`

Both are throwaway, friendbot-funded, and hold only testnet assets. Secret keys live
only in the local untracked `.env` and are never printed by any script.

## A bug worth knowing about: USDC decimals on Stellar

Stellar testnet USDC uses **7 decimals, not the 6 familiar from EVM chains** — it is
the Stellar Asset Contract wrapper of a classic asset, and Stellar's native precision
is 10^7. This was *measured*, not assumed: simulating the token contract's
`decimals()` on testnet returned 7. Forcing 6 decimals here would have advertised
0.001 USDC and silently undercharged every caller. `payment-gate.mjs` exports
`USDC_DECIMALS`/`expectedAmount` and the payer imports the same helper, so the two
sides cannot drift; `server.test.mjs` pins `expectedAmount('0.01') === '100000'`.

## Run it

Prerequisites: **Node 24** (built-in test runner, global `fetch`), and
`npm install` for the pinned deps (`@x402/core|fetch|stellar` 2.34.0,
`@stellar/stellar-sdk` 17.5.0, `dotenv`).

```powershell
cd "C:\path\to\csv-checker"
npm install
Copy-Item .env.example .env          # then either fill it in, or:
node scripts/setup-testnet-accounts.mjs   # friendbot + trustlines + DEX buy, writes .env
npm test                                  # 57 tests, fully offline
$env:PORT = 3211; node server.mjs         # shell A — set PORT explicitly
```

`PORT` is read from the environment and wins over `.env`; the author's machine has a
global `PORT=3100` already occupied, so always set it. In shell B:

```powershell
$env:SERVER_URL = "http://127.0.0.1:3211"
node paid-request.mjs sample.csv --abort-after-send   # pays, then kills its own socket (exit 2)
node paid-request.mjs sample.csv                      # "recovered — no new payment signed"
```

The first command costs exactly one 0.01 testnet USDC settlement; every later retry
of the same file is free. Never paste `.env` into chat, logs, or commits.

## Limitations (frozen scope)

No UI. No in-flight locking — two *concurrent* requests with the same brand-new ID
could both settle before either persists. No rate limiting and no auth beyond
payment. The 24 h TTL means a retry after expiry is treated as a new job and charges
again. The store is a single-writer JSON file, not a database: no multi-process
concurrency, no transactional guarantees beyond atomic rename. `X402_GATE=off`
restores the free step-2 behaviour and disables idempotency entirely — and a
headerless request (no `X-Request-ID`) is inherently non-idempotent: it charges
every time.

## What this is not

Not an audit, not production-ready, no security certification, and no license claim
beyond the repository defaults. It is a personal teaching build and measurement log.

- x402 on Stellar: https://developers.stellar.org/docs/build/agentic-payments/x402
- x402 quickstart and exact-scheme spec: https://www.x402.org
