/**
 * Tamper-evident SHA-256 hash-chained Compliance Audit Log.
 * Works 100% offline in both browser (WebCrypto) and Node.js.
 */

/** @typedef {{ seq: number, timestamp: string, action: string, actor: string, target: string, summary: string, prevHash: string, hash: string }} AuditEntry */

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const buf = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function canonicalPayload(e) {
  return `${e.seq}|${e.timestamp}|${e.action}|${e.actor}|${e.target}|${e.summary}|${e.prevHash}`;
}

/**
 * Append a new hash-chained event to an audit log array.
 * @param {AuditEntry[]} log
 * @param {{ action: string, actor?: string, target?: string, summary: string, timestamp?: string }} event
 * @returns {Promise<AuditEntry[]>}
 */
export async function appendAuditEvent(log, event) {
  const list = Array.isArray(log) ? log.slice() : [];
  const prev = list.length ? list[list.length - 1] : null;
  const seq = prev ? prev.seq + 1 : 1;
  const prevHash = prev ? prev.hash : 'GENESIS';
  const entry = {
    seq,
    timestamp: event.timestamp || new Date().toISOString(),
    action: String(event.action || 'EVENT').toUpperCase(),
    actor: String(event.actor || 'desktop-user'),
    target: String(event.target || ''),
    summary: String(event.summary || ''),
    prevHash,
    hash: '',
  };
  entry.hash = await sha256Hex(canonicalPayload(entry));
  list.push(entry);
  return list;
}

/**
 * Verify that no audit log entry was modified, inserted, or deleted.
 * @param {AuditEntry[]} log
 * @returns {Promise<{ valid: boolean, count: number, brokenAt: number | null }>}
 */
export async function verifyAuditChain(log) {
  if (!Array.isArray(log) || log.length === 0) {
    return { valid: true, count: 0, brokenAt: null };
  }
  let expectedPrev = 'GENESIS';
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    if (e.seq !== i + 1 || e.prevHash !== expectedPrev) {
      return { valid: false, count: log.length, brokenAt: i + 1 };
    }
    const expectedHash = await sha256Hex(canonicalPayload(e));
    if (e.hash !== expectedHash) {
      return { valid: false, count: log.length, brokenAt: i + 1 };
    }
    expectedPrev = e.hash;
  }
  return { valid: true, count: log.length, brokenAt: null };
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Export audit log entries to formula-safe CSV.
 * @param {AuditEntry[]} log
 * @returns {string}
 */
export function auditToCsv(log) {
  const header = ['Seq', 'Timestamp (UTC)', 'Action', 'Actor', 'Target', 'Summary', 'Prev Hash', 'Hash'];
  const rows = [header.map(csvCell).join(',')];
  for (const e of log || []) {
    rows.push([
      e.seq,
      e.timestamp,
      e.action,
      e.actor,
      e.target,
      e.summary,
      e.prevHash,
      e.hash,
    ].map(csvCell).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}
