// Cloudflare Worker ($0/month free tier) for Paddle Billing `transaction.completed` webhook.
// Environment secrets required:
//   PADDLE_WEBHOOK_SECRET  - Paddle Billing webhook signing secret (pdl_ntfset_...)
//   ACHP_PRIV_KEY          - Ed25519 PKCS8 private key (base64url from `node scripts/keygen.js --init`)
//   PADDLE_PRICE_BASIC     - Paddle Price ID for ACH Preflight Basic ($99)
//   PADDLE_PRICE_PRO       - Paddle Price ID for ACH Preflight Pro ($249)
//   RESEND_API_KEY         - Resend.com API key (free tier: 3,000 emails/mo)
//   FROM_EMAIL             - e.g. "ACH Preflight <support@achpreflight.com>"

const enc = new TextEncoder();

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verifyPaddleSignature(header, rawBody, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(';').map((p) => p.split('=')));
  if (!parts.ts || !parts.h1) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${parts.ts}:${rawBody}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex === parts.h1.toLowerCase();
}

async function signLicenseKey({ email, tier, seats, privB64 }) {
  const payload = { email, tier, seats, issuedAt: new Date().toISOString().slice(0, 10) };
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
  const privKey = await crypto.subtle.importKey('pkcs8', fromBase64Url(privB64), { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privKey, enc.encode(payloadB64)));
  return `ACHP-${payloadB64}.${toBase64Url(sig)}`;
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const rawBody = await request.text();
    const okSig = await verifyPaddleSignature(request.headers.get('Paddle-Signature'), rawBody, env.PADDLE_WEBHOOK_SECRET);
    if (!okSig) return new Response('Invalid signature', { status: 401 });

    const event = JSON.parse(rawBody);
    if (event.event_type !== 'transaction.completed') {
      return new Response('Ignored event', { status: 200 });
    }

    const tx = event.data || {};
    const email = tx.customer?.email || tx.custom_data?.email;
    const item = tx.items?.[0];
    const priceId = item?.price?.id;
    const seats = Number(item?.quantity || 1);
    const tier = priceId === env.PADDLE_PRICE_PRO ? 'pro' : 'basic';

    if (!email) return new Response('Missing customer email', { status: 400 });

    const licenseKey = await signLicenseKey({ email, tier, seats, privB64: env.ACHP_PRIV_KEY });

    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'ACH Preflight <onboarding@resend.dev>',
        to: [email],
        subject: `Your ACH Preflight ${tier.toUpperCase()} License Key`,
        text: `Thank you for purchasing ACH Preflight ${tier.toUpperCase()} (${seats} seat(s)).\n\nOffline License Key:\n${licenseKey}\n\nHow to activate:\n1. Open ACH Preflight\n2. Click "License Key..." in the bottom-left corner\n3. Paste your key and click Activate\n\nDownload: https://achpreflight.com/downloads.html`,
      }),
    });

    return Response.json({ ok: true, tier, seats });
  },
};
