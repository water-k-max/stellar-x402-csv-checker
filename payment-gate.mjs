// Step 3: x402 payment gate for POST /validate-csv (Stellar TESTNET only).
// Wraps the @x402 resource-server primitives around raw node:http so that
// server.mjs's core stays dependency-free. The checker and route logic are
// untouched: the gate runs BEFORE validation and only lets settled requests
// through, adding a settlement receipt to the response.
//
// Wire protocol (x402 v2, exact scheme on stellar:testnet):
//   unpaid request  -> 402 + base64(JSON) PaymentRequired in PAYMENT-REQUIRED header
//   paid retry      -> client sends PAYMENT-SIGNATURE: base64(JSON PaymentPayload)
//   server          -> facilitator /verify then /settle, then 200 + PAYMENT-RESPONSE header
import { x402ResourceServer, HTTPFacilitatorClient } from '@x402/core/server';
// Use the same ESM subpath the official quickstart uses; importing
// ExactStellarScheme from the package root can load a second (CJS) copy of
// the class, which breaks scheme registration lookups.
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { USDC_TESTNET_ADDRESS, validateStellarDestinationAddress, convertToTokenAmount } from '@x402/stellar';

export const TESTNET_ONLY = 'stellar:testnet';
// Stellar USDC (SAC wrapper of a classic asset) uses Stellar's native 7-decimal
// precision — measured on testnet via the token contract's decimals(). Both the
// seller gate and the payer's policy check derive amounts from this constant so
// the two sides cannot drift apart. EVM USDC's 6 decimals do NOT apply here.
export const USDC_DECIMALS = 7;
// 0.01 -> "100000" base units at 7 decimals.
export const expectedAmount = (price) => convertToTokenAmount(String(price), USDC_DECIMALS);
const MAX_TIMEOUT_SECONDS = 60;
const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';

// Same encoding the SDK uses: base64(JSON), URL-safe alphabet, no padding.
const b64encode = (obj) =>
  Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
const b64decode = (value) => {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
};

// Thrown when a request has no (or an unusable) payment; carries the 402
// challenge so the caller can format the response.
export class PaymentRequiredError extends Error {
  constructor(paymentRequired, reason) {
    super(reason ?? 'Payment required');
    this.name = 'PaymentRequiredError';
    this.paymentRequired = paymentRequired;
    this.headers = { [PAYMENT_REQUIRED_HEADER]: b64encode(paymentRequired) };
  }
}

// Builds the gate from environment config. `facilitator` is injectable so
// tests can run fully offline with a stub (no live settlement in unit tests).
export async function createPaymentGate({ env = process.env, facilitator } = {}) {
  const network = env.NETWORK ?? TESTNET_ONLY;
  // Hard-refuse anything but Stellar testnet at startup: this educational
  // project must never touch pubnet/mainnet or real funds.
  if (network !== TESTNET_ONLY) {
    throw new Error(`NETWORK must be "${TESTNET_ONLY}" (got "${network}"); mainnet is refused by design`);
  }
  const payTo = env.RECIPIENT;
  if (!validateStellarDestinationAddress(payTo ?? '')) {
    throw new Error('RECIPIENT must be a Stellar G-address (seller public key)');
  }
  const price = String(env.PRICE ?? '0.01');
  if (!/^\d+(\.\d{1,7})?$/.test(price) || Number(price) <= 0) {
    throw new Error('PRICE must be a positive decimal string in USDC, e.g. 0.01');
  }
  const asset = env.ASSET ?? USDC_TESTNET_ADDRESS;

  const facilitatorClient = facilitator ?? new HTTPFacilitatorClient({
    url: env.FACILITATOR_URL ?? 'https://www.x402.org/facilitator',
  });
  // Offline fallback: if the facilitator's /supported list is unreachable (or
  // a test stub omits it), seed the one kind this gate requires so 402
  // challenges can still be built locally. Verify/settle always hit the real
  // facilitator and will fail loudly if it disagrees.
  const LOCAL_KIND = { x402Version: 2, scheme: 'exact', network: TESTNET_ONLY, extra: { areFeesSponsored: true } };
  const baseGetSupported = facilitatorClient.getSupported?.bind(facilitatorClient);
  facilitatorClient.getSupported = async () => {
    try {
      const supported = baseGetSupported ? await baseGetSupported() : undefined;
      if (supported?.kinds?.some((k) => k.network === TESTNET_ONLY && k.scheme === 'exact')) return supported;
      return { kinds: [...(supported?.kinds ?? []), LOCAL_KIND] };
    } catch {
      return { kinds: [LOCAL_KIND] };
    }
  };
  const rs = new x402ResourceServer(facilitatorClient);
  rs.register(TESTNET_ONLY, new ExactStellarScheme());
  await rs.initialize(); // fetch (or locally fall back to) supported kinds

  // PaymentRequirements are deterministic config, so build them once lazily.
  let cachedAccepts;
  const getAccepts = async () => {
    if (!cachedAccepts) {
      const built = await rs.buildPaymentRequirements({
        scheme: 'exact',
        network: TESTNET_ONLY,
        price,
        asset,
        payTo,
        maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
        // DECIMALS NOTE (measured, not assumed): Stellar USDC is the Stellar
        // Asset Contract wrapper of a classic asset, and Stellar's native
        // precision is 7 decimals — NOT the 6 used by USDC on EVM chains.
        // Verified on testnet by simulating the token contract's decimals():
        //   on-chain USDC decimals = 7
        // So 0.01 USDC == 100000 base units. We therefore let the scheme's
        // parsePrice do the conversion (it uses DEFAULT_TOKEN_DECIMALS = 7)
        // instead of overriding `amount`; forcing 6 decimals here would have
        // advertised 0.001 USDC and silently undercharged every caller.
        description: 'Validate a CSV file (structure check)',
        mimeType: 'application/json',
        outputSchema: { type: 'object' },
      });
      cachedAccepts = Array.isArray(built) ? built : [built];
    }
    return cachedAccepts;
  };

  const publicConfig = { network: TESTNET_ONLY, price, asset, payTo, maxTimeoutSeconds: MAX_TIMEOUT_SECONDS };

  // Gate one protected request. Resolves { settlement } on success so the
  // caller can run validation and attach the receipt; throws
  // PaymentRequiredError when payment is missing/invalid (caller sends 402).
  return {
    config: publicConfig,
    async gate(req, requestUrl) {
      const accepts = await getAccepts();
      const resourceInfo = {
        url: requestUrl,
        description: 'Validate a CSV file (structure check)',
        mimeType: 'application/json',
      };
      const challenge = async (reason) =>
        new PaymentRequiredError(
          await rs.createPaymentRequiredResponse(accepts, resourceInfo, reason),
          reason,
        );

      const header = req.headers[PAYMENT_SIGNATURE_HEADER.toLowerCase()];
      if (!header) throw await challenge('Payment required');
      const paymentPayload = b64decode(header);
      if (!paymentPayload || paymentPayload.x402Version !== 2 || !paymentPayload.payload) {
        throw await challenge('Invalid payment signature header');
      }
      const requirements = paymentPayload.accepted ?? accepts[0];
      // Local sanity check before bothering the facilitator: the client must
      // have signed OUR requirements (network/asset/payTo/amount), not its own.
      const want = accepts[0];
      if (
        requirements.network !== want.network ||
        requirements.asset !== want.asset ||
        requirements.payTo !== want.payTo ||
        String(requirements.amount) !== String(want.amount)
      ) {
        throw await challenge('Payment payload does not match requirements');
      }

      const verified = await rs.verifyPayment(paymentPayload, requirements);
      if (!verified?.isValid) {
        throw await challenge(verified?.invalidReason ?? 'Payment verification failed');
      }
      const settlement = await rs.settlePayment(paymentPayload, requirements);
      if (!settlement?.success) {
        throw await challenge(settlement?.error ?? 'Settlement failed');
      }
      return {
        settlement: {
          success: true,
          transaction: settlement.transaction, // testnet tx hash
          network: settlement.network,
          payer: settlement.payer,
        },
        receiptHeader: { [PAYMENT_RESPONSE_HEADER]: b64encode(settlement) },
      };
    },
  };
}

export { PAYMENT_REQUIRED_HEADER, PAYMENT_SIGNATURE_HEADER, PAYMENT_RESPONSE_HEADER, b64encode, b64decode, convertToTokenAmount };
