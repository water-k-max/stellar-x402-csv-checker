// Step 3 helper: create THROWAWAY Stellar TESTNET accounts for the x402 demo.
//   1. generate seller + payer keypairs locally (secrets never printed)
//   2. fund both with testnet XLM via friendbot
//   3. open USDC trustlines (testnet USDC issuer per official docs)
//   4. buy a few testnet USDC for the payer via PathPaymentStrictReceive
//      against the public testnet DEX order book (fully programmatic; the
//      docs' Circle faucet is a web form and cannot be scripted headlessly)
//   5. write keys/config into .env (local only, gitignored)
// Prints ONLY public addresses, balances and tx hashes. TESTNET ONLY.
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  Keypair, Networks, Horizon, Asset, TransactionBuilder, Operation,
} from '@stellar/stellar-sdk';

const HORIZON = 'https://horizon-testnet.stellar.org';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = new Asset('USDC', USDC_ISSUER);
const MAX_FEE = 100_000; // stroops cap, per official trustline example
const ENV_PATH = fileURLToPath(new URL('../.env', import.meta.url));

const server = new Horizon.Server(HORIZON);
const fee = async () => {
  const { fee_charged } = await server.feeStats();
  return String(Math.min(Number(fee_charged.p90), MAX_FEE));
};

async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${HORIZON}/friendbot?addr=${publicKey}`);
  const json = await res.json();
  if (!res.ok) throw new Error(`friendbot failed for ${publicKey}: ${json.detail ?? res.status}`);
  return json.hash;
}

async function ensureTrustline(keypair, label) {
  const account = await server.loadAccount(keypair.publicKey());
  const has = account.balances.some(
    (b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER,
  );
  if (has) return { label, skipped: true };
  const tx = new TransactionBuilder(account, { fee: await fee(), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: USDC }))
    .setTimeout(30)
    .build();
  tx.sign(keypair);
  const result = await server.submitTransaction(tx);
  return { label, txHash: result.hash };
}

async function buyUsdc(payer, amount) {
  // PathPaymentStrictReceive: spend at most `sendMax` XLM to receive exactly
  // `amount` USDC, letting the testnet DEX find the path (XLM -> USDC).
  const account = await server.loadAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, { fee: await fee(), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: '10',          // generous cap; testnet XLM is free
      destination: payer.publicKey(),
      destAsset: USDC,
      destAmount: amount,
    }))
    .setTimeout(30)
    .build();
  tx.sign(payer);
  const result = await server.submitTransaction(tx);
  return result.hash;
}

async function balances(publicKey) {
  const account = await server.loadAccount(publicKey);
  return account.balances
    .filter((b) => b.asset_code === 'USDC' || b.balance === undefined || b.asset_type === 'native')
    .map((b) => (b.asset_type === 'native' ? `XLM ${b.balance}` : `USDC ${b.balance}`))
    .join(', ');
}

const main = async () => {
  console.log('Network: STELLAR TESTNET only (friendbot-funded, throwaway keys).');
  const seller = Keypair.random();
  const payer = Keypair.random();
  console.log('Seller (recipient) address:', seller.publicKey());
  console.log('Payer address:            ', payer.publicKey());

  console.log('friendbot seller tx:', await fundWithFriendbot(seller.publicKey()));
  console.log('friendbot payer tx: ', await fundWithFriendbot(payer.publicKey()));

  console.log('trustline seller:', JSON.stringify(await ensureTrustline(seller, 'seller')));
  console.log('trustline payer: ', JSON.stringify(await ensureTrustline(payer, 'payer')));

  console.log('path-payment USDC buy tx:', await buyUsdc(payer, '5'));

  console.log('seller balances:', await balances(seller.publicKey()));
  console.log('payer balances: ', await balances(payer.publicKey()));

  // Merge into .env without clobbering unrelated keys; secrets stay local.
  const existing = existsSync(ENV_PATH)
    ? Object.fromEntries(readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)
        .filter((l) => l && !l.startsWith('#') && l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    : {};
  const env = {
    ...existing,
    NETWORK: 'stellar:testnet',
    PRICE: existing.PRICE || '0.01',
    ASSET: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', // testnet USDC contract
    RECIPIENT: seller.publicKey(),
    FACILITATOR_URL: existing.FACILITATOR_URL || 'https://www.x402.org/facilitator',
    PAYER_SECRET: payer.secret(),
    STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  };
  writeFileSync(ENV_PATH, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log('.env written (secrets local only — never print or paste it).');
};

main().catch((err) => {
  console.error('Setup failed:', err.response?.data?.title ?? err.message);
  process.exit(1);
});
