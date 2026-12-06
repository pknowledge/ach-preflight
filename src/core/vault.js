// Encrypted local Payee / Employee Vault and project payloads.
// Web Crypto only: offline-compatible in Tauri WebView and Node 22+.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const CURRENT_ITERATIONS = 600_000;
const LEGACY_ITERATIONS = 200_000;
const MIN_PASSPHRASE_LENGTH = 12;
const MAX_PASSPHRASE_LENGTH = 1024;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 1_000_000;

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(value, expectedLength, label) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`Invalid ${label} encoding.`);
  }
  let bin;
  try { bin = atob(value); } catch { throw new Error(`Invalid ${label} encoding.`); }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (expectedLength && out.length !== expectedLength) throw new Error(`Invalid ${label} length.`);
  return out;
}

function validatePassphrase(passphrase, { allowLegacyPassphrase = false } = {}) {
  if (typeof passphrase !== 'string' || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    throw new Error('Passphrase is invalid or too long.');
  }
  const minimum = allowLegacyPassphrase ? 4 : MIN_PASSPHRASE_LENGTH;
  if (passphrase.length < minimum) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
}

async function deriveKey(passphrase, salt, iterations) {
  const baseKey = await subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypt JSON data. New payloads use 600k PBKDF2 iterations and bind the
 * envelope to a purpose (`vault` or `projects`) with AES-GCM additional data.
 * allowLegacyPassphrase is only for re-saving existing v1 vaults whose owner
 * has not yet changed their old 4-11 character passphrase.
 */
export async function encryptVault(data, passphrase, options = {}) {
  const { purpose = 'vault', allowLegacyPassphrase = false } = options;
  validatePassphrase(passphrase, { allowLegacyPassphrase });
  if (!['vault', 'projects'].includes(purpose)) throw new Error('Invalid encryption purpose.');

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const isLegacyPassphrase = passphrase.length < MIN_PASSPHRASE_LENGTH;
  const iter = isLegacyPassphrase ? LEGACY_ITERATIONS : CURRENT_ITERATIONS;
  const key = await deriveKey(passphrase, salt, iter);
  const plain = enc.encode(JSON.stringify(data));

  if (isLegacyPassphrase && purpose === 'projects') {
    throw new Error('Project encryption requires a passphrase of at least 12 characters. Change the Payee Vault passphrase to enable encrypted project auto-save.');
  }

  if (isLegacyPassphrase) {
    // Preserve compatibility with an existing v1 vault until the user changes
    // its passphrase; never create a new weak-passphrase vault through the UI.
    const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    return JSON.stringify({ v: 1, alg: 'PBKDF2-SHA256-AES-256-GCM', iter, salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(cipher) });
  }

  const aad = enc.encode(`ACH-PREFLIGHT|v2|${purpose}|${iter}`);
  const cipher = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, plain));
  return JSON.stringify({
    v: 2,
    alg: 'PBKDF2-SHA256-AES-256-GCM',
    kdf: 'PBKDF2',
    hash: 'SHA-256',
    iter,
    purpose,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ct: toBase64(cipher),
  });
}

/** Decrypt v1 legacy and v2 purpose-bound envelopes. */
export async function decryptVault(envelopeJson, passphrase, options = {}) {
  const { purpose = 'vault' } = options;
  validatePassphrase(passphrase, { allowLegacyPassphrase: true });
  let env;
  try { env = JSON.parse(envelopeJson); } catch { throw new Error('Invalid encrypted file format.'); }
  if (!env || typeof env !== 'object' || ![1, 2].includes(env.v) || env.alg !== 'PBKDF2-SHA256-AES-256-GCM') {
    throw new Error('Invalid encrypted file format.');
  }

  const iter = env.iter;
  if (!Number.isSafeInteger(iter) || iter < MIN_ITERATIONS || iter > MAX_ITERATIONS) {
    throw new Error('Unsupported or unsafe encryption parameters.');
  }
  if (env.v === 1 && iter !== LEGACY_ITERATIONS) throw new Error('Unsupported legacy vault parameters.');
  if (env.v === 2 && (iter !== CURRENT_ITERATIONS || env.purpose !== purpose || !['vault', 'projects'].includes(env.purpose))) {
    throw new Error('Encrypted file is for a different purpose or uses unsupported parameters.');
  }

  const salt = fromBase64(env.salt, 16, 'salt');
  const iv = fromBase64(env.iv, 12, 'IV');
  const cipher = fromBase64(env.ct, undefined, 'ciphertext');
  if (cipher.length < 16) throw new Error('Encrypted data is truncated.');
  const key = await deriveKey(passphrase, salt, iter);
  try {
    const algorithm = env.v === 2
      ? { name: 'AES-GCM', iv, additionalData: enc.encode(`ACH-PREFLIGHT|v2|${purpose}|${iter}`), tagLength: 128 }
      : { name: 'AES-GCM', iv, tagLength: 128 };
    const plain = await subtle.decrypt(algorithm, key, cipher);
    return JSON.parse(dec.decode(plain));
  } catch {
    throw new Error('Incorrect passphrase or corrupted encrypted data.');
  }
}

export const DEMO_PAYEES = [
  { id: 'p1', group: 'Payroll', name: 'JANE DOE', routing: '021000021', account: '000123456789', amount: '2450.75', type: 'credit', receiverId: 'EMP0001', addenda: '' },
  { id: 'p2', group: 'Payroll', name: 'JOHN SMITH', routing: '111000614', account: '9876543210', amount: '1983.20', type: 'credit', receiverId: 'EMP0002', addenda: '' },
  { id: 'p3', group: 'Payroll', name: 'MARIA GARCIA', routing: '321070780', account: '55500011', amount: '3125.00', type: 'savings credit', receiverId: 'EMP0003', addenda: '' },
  { id: 'p4', group: 'Vendors', name: 'GLOBEX SUPPLY CO', routing: '026009593', account: '7788990011', amount: '1250.00', type: 'credit', receiverId: 'INV-20931', addenda: 'INV 20931 NET30' },
];

export const DEMO_ORIGINATORS = [
  { id: 'orig_chase', label: 'ACME Payroll (Chase Unbalanced)', destRouting: '021000021', destName: 'JPMORGAN CHASE', originId: '1234567890', originName: 'ACME WIDGETS INC', companyName: 'ACME WIDGETS INC', companyId: '1234567890', secCode: 'PPD', entryDesc: 'PAYROLL', balancedOffset: false, offsetRouting: '021000021', offsetAccount: '' },
  { id: 'orig_wf', label: 'ACME Vendors (Wells Fargo Balanced)', destRouting: '121000248', destName: 'WELLS FARGO BANK', originId: '1234567890', originName: 'ACME WIDGETS INC', companyName: 'ACME WIDGETS INC', companyId: '1234567890', secCode: 'CCD', entryDesc: 'PURCHASE', balancedOffset: true, offsetRouting: '121000248', offsetAccount: '000999888777' },
];
