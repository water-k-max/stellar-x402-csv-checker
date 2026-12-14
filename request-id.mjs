// Step 4: the idempotency wire contract, shared by the payer and the server.
// Both sides import THIS module so the definition of "the same job" cannot
// drift apart (same trick as payment-gate.mjs's expectedAmount for decimals).
// Dependency-free: node:crypto only.
import { createHash } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';
// The server must recognize a payment-bearing request WITHOUT importing
// payment-gate.mjs (which pulls in the @x402 packages). The header name is
// part of the same wire contract, so it lives here. Lowercase, as node:http
// normalizes incoming header names.
export const PAYMENT_SIGNATURE_HEADER = 'payment-signature';

// A request ID is a sha256 digest printed as 64 lowercase hex chars.
export const REQUEST_ID_PATTERN = /^[0-9a-f]{64}$/;

export const sha256hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

// Digest of the submitted content. The server stores THIS instead of the CSV
// itself: it proves "the paid job was about exactly these bytes" without the
// server retaining user data after the response is delivered.
export const csvDigest = (csv) => sha256hex(csv);

// Canonicalization (documented, because it decides what counts as one job):
//   1. Fixed field order, joined by a single '|':
//        payerAddress | network | asset | payTo | amount | sha256(csv)
//   2. The CSV is reduced to its sha256 hex digest BEFORE joining, so
//      arbitrary user content (including '|' or newlines) can never shift the
//      field boundaries. The remaining five fields are constrained formats
//      (Stellar G-addresses, a CAIP-2 network id, a contract address, a decimal
//      string of base units) that cannot contain '|', so the join is injective.
//   3. sha256 over that string, hex-encoded.
// Consequences, stated plainly:
//   same payer + same terms + same bytes  => same ID  => paid once
//   any change (one CSV byte, price, recipient, payer) => different ID => new job
// The ID is NOT a secret and NOT a bearer token. That is safe here because the
// server re-checks the binding on every recovery call: presenting a known ID is
// only useful if you also present the exact bytes whose digest is stored under
// it (otherwise 409). So the ID identifies a job; the content authenticates the
// caller's claim to that job's answer. A production system would still add a
// per-caller secret, because "anyone holding the same file gets the cached
// verdict for free" is a policy choice, not a law of nature.
export function computeRequestId({ payerAddress, network, asset, payTo, amount, csv }) {
  const canonical = [payerAddress, network, asset, payTo, String(amount), csvDigest(csv)].join('|');
  return sha256hex(canonical);
}
