// Offline Ed25519 License Key Generator CLI (run in Node 22+).
// Usage:
//   node scripts/keygen.js --init
//   node scripts/keygen.js --email buyer@company.com --tier pro --seats 1 --priv <pkcs8-b64u>

import { toBase64Url, fromBase64Url } from '../src/core/license.js';

const subtle = globalThis.crypto.subtle;
const args = process.argv.slice(2);
const arg = (flag, fb = '') => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fb;
};

if (args.includes('--init')) {
  const kp = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = toBase64Url(new Uint8Array(await subtle.exportKey('spki', kp.publicKey)));
  const priv = toBase64Url(new Uint8Array(await subtle.exportKey('pkcs8', kp.privateKey)));
  console.log('PUBLIC KEY (paste into src/core/license.js DEFAULT_PUBLIC_KEY_B64U):\n', pub);
  console.log('\nPRIVATE KEY (keep secret! store in Paddle/LemonSqueezy webhook env):\n', priv);
  process.exit(0);
}

const email = arg('--email');
const tier = arg('--tier', 'pro');
const seats = Number(arg('--seats', '1'));
const privB64 = arg('--priv', process.env.ACHP_PRIV_KEY || '');

if (!email || !privB64) {
  console.error('Usage: node scripts/keygen.js --email buyer@company.com --tier pro --seats 1 --priv <PRIVATE_KEY_B64U>');
  console.error('Or run: node scripts/keygen.js --init');
  process.exit(1);
}

const payload = { email, tier, seats, issuedAt: new Date().toISOString().slice(0, 10) };
const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
const privKey = await subtle.importKey('pkcs8', fromBase64Url(privB64), { name: 'Ed25519' }, false, ['sign']);
const sig = new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privKey, new TextEncoder().encode(payloadB64)));
console.log(`ACHP-${payloadB64}.${toBase64Url(sig)}`);
