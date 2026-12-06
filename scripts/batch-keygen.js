// Batch Offline License Key Generator (for Gumroad / manual license lists, Node 22+).
// Usage:
//   node scripts/batch-keygen.js --count 50 --tier pro --seats 1 --priv <PRIVATE_KEY_B64U>
//   node scripts/batch-keygen.js --count 25 --tier basic --expires 2027-12-31 --priv <PRIVATE_KEY_B64U>

import { toBase64Url, fromBase64Url } from '../src/core/license.js';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const args = process.argv.slice(2);
const arg = (flag, fb = '') => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fb;
};

const count = Math.max(1, Number(arg('--count', '10')));
const tier = arg('--tier', 'pro').toLowerCase();
const seats = Math.max(1, Number(arg('--seats', '1')));
const expiresAt = arg('--expires', '');
const prefix = arg('--prefix', `customer-${tier}`);
const privB64 = arg('--priv', process.env.ACHP_PRIV_KEY || '');

if (!privB64 || !['basic', 'pro', 'business'].includes(tier)) {
  console.error('Usage: node scripts/batch-keygen.js --count 50 --tier pro --seats 1 [--expires YYYY-MM-DD] --priv <PRIVATE_KEY_B64U>');
  process.exit(1);
}

const privKey = await subtle.importKey('pkcs8', fromBase64Url(privB64), { name: 'Ed25519' }, false, ['sign']);
const issuedAt = new Date().toISOString().slice(0, 10);

for (let i = 1; i <= count; i++) {
  const tag = String(i).padStart(4, '0');
  const payload = {
    email: `${prefix}-${tag}@licensed.achpreflight.com`,
    tier,
    seats,
    issuedAt,
    ...(expiresAt ? { expiresAt } : {}),
  };
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privKey, enc.encode(payloadB64)));
  console.log(`ACHP-${payloadB64}.${toBase64Url(sig)}`);
}
