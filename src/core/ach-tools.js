// Auto-fix and CSV-to-ACH generator utilities.
// Pure ES module, zero dependencies.

import {
  RECORD_LENGTH, BLOCKING_FACTOR,
  FILE_HEADER, BATCH_HEADER, ENTRY_DETAIL, ENTRY_DETAIL_CTX,
  BATCH_CONTROL, FILE_CONTROL, extract,
} from './layouts.js';
import { TRANSACTION_CODES, RETURN_REASON_CODES } from './codes.js';
import { splitRecords, analyzeAch, abaCheckDigit, isValidRouting, formatMoney, maskAccount, parseYYMMDD, getFederalReserveHoliday } from './ach.js';

const HASH_MOD = 10_000_000_000;
const pad = (s, n) => String(s ?? '').padEnd(n, ' ').slice(0, n);
const zp = (v, n) => String(Math.max(0, Math.round(Number(v) || 0))).padStart(n, '0').slice(-n);

/**
 * Convert accented/non-ASCII text (e.g. Müller, Snabbköp, replacement chars) to 7-bit printable ASCII.
 * @param {string} s
 */
export function toAsciiSafe(s) {
  return String(s ?? '')
    .replace(/ß/g, 'ss')
    .replace(/ẞ/g, 'SS')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, ' ');
}

/** Replace characters at 1-based inclusive positions. */
function setSlice(line, start, end, value) {
  const len = end - start + 1;
  const v = String(value ?? '').padEnd(len, ' ').slice(0, len);
  return line.slice(0, start - 1) + v + line.slice(end);
}

/** Uppercase alphanumeric fields (excluding account numbers) inside a 94-char record. */
function uppercaseLayoutFields(line, layout, skip = []) {
  let out = line;
  let changed = false;
  for (const fd of layout) {
    if (fd.type !== 'AN' || skip.includes(fd.key)) continue;
    const raw = out.slice(fd.start - 1, fd.end);
    const up = raw.toUpperCase();
    if (up !== raw) {
      out = setSlice(out, fd.start, fd.end, up);
      changed = true;
    }
  }
  return { line: out, changed };
}

/**
 * Repair mechanical formatting, control totals, entry hashes, and 10-record blocking.
 * Does not alter routing numbers, account numbers, or entry amounts.
 * @param {string} text
 * @returns {{text: string, fixes: string[], changed: boolean}}
 */
export function autoFixAch(text) {
  const fixes = [];
  let changed = false;
  if (text.charCodeAt(0) === 0xfeff) {
    fixes.push('Removed UTF-8 BOM');
    changed = true;
  }

  const { lines: rawLines, lineEnding } = splitRecords(text);
  if (rawLines.length === 0) return { text, fixes: [], changed: false };
  if (lineEnding !== 'CRLF' && rawLines.length > 1) {
    fixes.push('Normalized line endings to CRLF');
    changed = true;
  }

  let fixedLenCount = 0;
  let upperCount = 0;
  let asciiFixedCount = 0;
  let removedEarlyPadding = 0;
  let existingTrailingPad = 0;

  // Normalize length to 94 and drop any premature 999... padding before File Control
  const body = [];
  let sawFileControl = false;
  let currentSec = '';

  for (const raw of rawLines) {
    if (sawFileControl) {
      if (/^9+$/.test(raw)) {
        existingTrailingPad++;
        continue; // rebuild padding cleanly at end
      }
      // keep unexpected trailing lines as-is padded to 94
    }
    let line = raw;
    const safeLine = toAsciiSafe(line);
    if (safeLine !== line) {
      line = safeLine;
      asciiFixedCount++;
      changed = true;
    }
    if (line.length !== RECORD_LENGTH) {
      line = line.length > RECORD_LENGTH ? line.slice(0, RECORD_LENGTH) : line.padEnd(RECORD_LENGTH, ' ');
      fixedLenCount++;
      changed = true;
    }
    const rt = line[0];
    if (rt === '5') currentSec = line.slice(50, 53).trim();
    if (rt === '9' && /^9{94}$/.test(line)) {
      if (!sawFileControl) {
        removedEarlyPadding++;
        changed = true;
      }
      continue;
    }
    if (rt === '9') sawFileControl = true;

    const layout = rt === '1' ? FILE_HEADER
      : rt === '5' ? BATCH_HEADER
      : rt === '6' ? (currentSec === 'CTX' ? ENTRY_DETAIL_CTX : ENTRY_DETAIL)
      : null;
    if (layout) {
      const up = uppercaseLayoutFields(line, layout, rt === '6' ? ['dfiAccountNumber'] : []);
      if (up.changed) { line = up.line; upperCount++; changed = true; }
    }
    body.push(line);
  }

  if (asciiFixedCount) fixes.push(`Converted non-ASCII characters to ASCII in ${asciiFixedCount} record(s)`);
  if (fixedLenCount) fixes.push(`Padded/trimmed ${fixedLenCount} record(s) to 94 characters`);
  if (upperCount) fixes.push(`Uppercased alphanumeric text in ${upperCount} record(s)`);
  if (removedEarlyPadding) fixes.push(`Removed ${removedEarlyPadding} misplaced padding line(s)`);

  // Recompute batch control totals (8) and file control totals (9)
  const { body: fixedBody, batchFixed, fileControlFixed, padAdded } = recalcControlsAndPad(body, false);

  if (batchFixed) fixes.push(`Recalculated ${batchFixed} Batch Control record(s)`);
  if (fileControlFixed) fixes.push('Recalculated File Control totals and block count');
  if (padAdded !== existingTrailingPad) {
    fixes.push(`Adjusted block-padding lines (${existingTrailingPad} → ${padAdded}) to reach a multiple of 10`);
    changed = true;
  }
  if (batchFixed || fileControlFixed) changed = true;

  return {
    text: fixedBody.join('\r\n') + '\r\n',
    fixes,
    changed,
  };
}

/**
 * Recompute Batch Control (8), File Control (9), and trailing 9-padding on normalized 94-char lines
 * without modifying entry casing or unrelated lines.
 */
function recalcControlsAndPad(rawBody, stripTrailingPadFirst = false) {
  const body = [];
  let sawFileControl = false;
  let existingTrailingPad = 0;
  for (const r of rawBody) {
    const l = r.length >= RECORD_LENGTH ? r.slice(0, RECORD_LENGTH) : r.padEnd(RECORD_LENGTH, ' ');
    if (stripTrailingPadFirst && sawFileControl && /^9{94}$/.test(l)) {
      existingTrailingPad++;
      continue;
    }
    if (l[0] === '9' && !/^9{94}$/.test(l)) sawFileControl = true;
    body.push(l);
  }

  let activeBatch = null;
  let fileBatchCount = 0;
  let fileEntryAddenda = 0;
  let fileHash = 0;
  let fileDebit = 0;
  let fileCredit = 0;
  let batchFixed = 0;
  let fileControlFixed = false;

  for (let i = 0; i < body.length; i++) {
    const line = body[i];
    const rt = line[0];
    if (rt === '5') {
      const h = extract(line, BATCH_HEADER);
      activeBatch = {
        serviceClassCode: h.serviceClassCode,
        companyIdentification: h.companyIdentification,
        originatingDfi: h.originatingDfi,
        batchNumber: h.batchNumber,
        count: 0,
        hash: 0,
        debit: 0,
        credit: 0,
      };
    } else if (rt === '6' && activeBatch) {
      activeBatch.count += 1;
      const rdfi = line.slice(3, 11);
      if (/^\d{8}$/.test(rdfi)) activeBatch.hash += Number(rdfi);
      const tc = TRANSACTION_CODES[line.slice(1, 3)];
      const amtStr = line.slice(29, 39);
      if (tc && /^\d{10}$/.test(amtStr)) {
        const cents = Number(amtStr);
        if (tc.direction === 'debit') activeBatch.debit += cents;
        else activeBatch.credit += cents;
      }
    } else if (rt === '7' && activeBatch) {
      activeBatch.count += 1;
    } else if (rt === '8' && activeBatch) {
      const hashMod = activeBatch.hash % HASH_MOD;
      let updated = line;
      updated = setSlice(updated, 2, 4, activeBatch.serviceClassCode);
      updated = setSlice(updated, 5, 10, zp(activeBatch.count, 6));
      updated = setSlice(updated, 11, 20, zp(hashMod, 10));
      updated = setSlice(updated, 21, 32, zp(activeBatch.debit, 12));
      updated = setSlice(updated, 33, 44, zp(activeBatch.credit, 12));
      updated = setSlice(updated, 45, 54, activeBatch.companyIdentification);
      updated = setSlice(updated, 80, 87, activeBatch.originatingDfi);
      updated = setSlice(updated, 88, 94, activeBatch.batchNumber);
      if (updated !== line) { body[i] = updated; batchFixed++; }
      fileBatchCount += 1;
      fileEntryAddenda += activeBatch.count;
      fileHash += hashMod;
      fileDebit += activeBatch.debit;
      fileCredit += activeBatch.credit;
      activeBatch = null;
    } else if (rt === '9') {
      const blocks = Math.ceil((i + 1) / BLOCKING_FACTOR);
      let updated = line;
      updated = setSlice(updated, 2, 7, zp(fileBatchCount, 6));
      updated = setSlice(updated, 8, 13, zp(blocks, 6));
      updated = setSlice(updated, 14, 21, zp(fileEntryAddenda, 8));
      updated = setSlice(updated, 22, 31, zp(fileHash % HASH_MOD, 10));
      updated = setSlice(updated, 32, 43, zp(fileDebit, 12));
      updated = setSlice(updated, 44, 55, zp(fileCredit, 12));
      updated = setSlice(updated, 56, 94, '');
      if (updated !== line) { body[i] = updated; fileControlFixed = true; }
    }
  }

  let padAdded = 0;
  while (body.length % BLOCKING_FACTOR !== 0) {
    body.push('9'.repeat(RECORD_LENGTH));
    padAdded++;
  }
  return { body, batchFixed, fileControlFixed, padAdded, existingTrailingPad };
}

// ---------- CSV Parser & Generator ----------

/**
 * Parse RFC 4180 CSV text into header + data rows.
 * @param {string} text
 * @returns {{headers: string[], rows: string[][]}}
 */
export function parseCsv(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(cell.trim()); cell = ''; }
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && clean[i + 1] === '\n') i++;
        row.push(cell.trim());
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  if (!rows.length) return { headers: [], rows: [] };
  return { headers: rows[0], rows: rows.slice(1) };
}

/** Parse dollar string like "$1,234.56" or "1234.56" into integer cents. */
function parseCents(raw) {
  const s = String(raw ?? '').replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return NaN;
  const num = Number(s);
  if (!Number.isFinite(num) || num < 0) return NaN;
  return Math.round(num * 100);
}

/** Resolve transaction code from a CSV cell (accepts 22/27/23/32/37 or words like credit/debit/prenote). */
function resolveTxCode(rawType, defaultTc) {
  const t = String(rawType ?? '').trim().toLowerCase();
  if (!t) return defaultTc;
  if (TRANSACTION_CODES[t]) return t;
  if (t.includes('prenote')) return t.includes('sav') ? '33' : t.includes('deb') ? '28' : '23';
  if (t.includes('sav')) return t.includes('deb') ? '37' : '32';
  if (t.includes('deb') || t === 'dr') return '27';
  if (t.includes('cred') || t === 'cr') return '22';
  return null;
}

export const BANK_PRESETS = {
  standard: {
    label: 'Standard Unbalanced (Most Banks / Gusto / Mercury)',
    destRouting: '021000021',
    destName: 'JPMORGAN CHASE',
    balancedOffset: false,
  },
  chase_balanced: {
    label: 'JPMorgan Chase (Balanced Offset)',
    destRouting: '021000021',
    destName: 'JPMORGAN CHASE',
    balancedOffset: true,
  },
  wells_balanced: {
    label: 'Wells Fargo (Balanced Offset)',
    destRouting: '121000248',
    destName: 'WELLS FARGO BANK',
    balancedOffset: true,
  },
  bofa: {
    label: 'Bank of America (Unbalanced)',
    destRouting: '026009593',
    destName: 'BANK OF AMERICA',
    balancedOffset: false,
  },
};

/**
 * Generate a valid 94-char NACHA-formatted ACH file from parsed CSV rows.
 * @param {string[][]} rows
 * @param {{nameCol:number, routingCol:number, accountCol:number, amountCol:number, typeCol:number, idCol:number, addendaCol:number}} map
 * @param {{
 *   destRouting: string, destName: string, originId: string, originName: string,
 *   companyName: string, companyId: string, secCode: string, entryDesc: string,
 *   effectiveDate: string, odfi8?: string, defaultTxCode?: string,
 *   balancedOffset?: boolean, offsetAccount?: string, offsetRouting?: string,
 *   createdDate?: string, createdTime?: string
 * }} cfg
 */
export function csvToAch(rows, map, cfg) {
  const errors = [];
  const destRouting = String(cfg.destRouting ?? '').replace(/\D/g, '');
  if (!isValidRouting(destRouting)) errors.push('Destination bank routing number must be a valid 9-digit ABA routing number.');
  const odfi8 = (cfg.odfi8 && /^\d{8}$/.test(cfg.odfi8)) ? cfg.odfi8 : destRouting.slice(0, 8);
  const originId = toAsciiSafe(String(cfg.originId ?? '').trim()).toUpperCase();
  const companyId = toAsciiSafe(String(cfg.companyId || originId).trim()).toUpperCase();
  if (!originId) errors.push('Originator ID / Tax ID is required.');
  if (!String(cfg.companyName ?? '').trim()) errors.push('Company Name is required.');

  const eff = String(cfg.effectiveDate ?? '').replace(/\D/g, '');
  const effYYMMDD = eff.length === 8 ? eff.slice(2) : eff;
  if (!/^\d{6}$/.test(effYYMMDD)) errors.push('Effective date must be YYMMDD or YYYY-MM-DD.');

  const now = new Date();
  const created = cfg.createdDate || `${String(now.getFullYear()).slice(-2)}${zp(now.getMonth() + 1, 2)}${zp(now.getDate(), 2)}`;
  const createdTime = cfg.createdTime || `${zp(now.getHours(), 2)}${zp(now.getMinutes(), 2)}`;
  const sec = (cfg.secCode || 'PPD').toUpperCase().slice(0, 3);
  const defaultTc = cfg.defaultTxCode || '22';

  const entries = [];
  let totalCredit = 0;
  let totalDebit = 0;

  rows.forEach((r, idx) => {
    const rowNo = idx + 2;
    const name = toAsciiSafe(String(r[map.nameCol] ?? '').trim()).toUpperCase();
    const routing = String(r[map.routingCol] ?? '').replace(/\D/g, '');
    const account = toAsciiSafe(String(r[map.accountCol] ?? '').trim());
    const cents = parseCents(r[map.amountCol]);
    const tc = resolveTxCode(map.typeCol >= 0 ? r[map.typeCol] : '', defaultTc);
    const id = map.idCol >= 0 ? toAsciiSafe(String(r[map.idCol] ?? '').trim()).toUpperCase() : '';
    const addendaText = map.addendaCol >= 0 ? toAsciiSafe(String(r[map.addendaCol] ?? '').trim()).toUpperCase() : '';

    if (!name) errors.push(`CSV row ${rowNo}: Receiver Name is blank.`);
    if (!isValidRouting(routing)) errors.push(`CSV row ${rowNo}: Invalid routing number "${r[map.routingCol] ?? ''}".`);
    if (!account) errors.push(`CSV row ${rowNo}: Account number is blank.`);
    if (!Number.isFinite(cents)) errors.push(`CSV row ${rowNo}: Invalid amount "${r[map.amountCol] ?? ''}".`);
    if (!tc) errors.push(`CSV row ${rowNo}: Unrecognized transaction type "${r[map.typeCol] ?? ''}".`);

    if (tc && Number.isFinite(cents)) {
      const info = TRANSACTION_CODES[tc];
      if ((info.kind === 'prenote' || info.kind === 'zero') && cents !== 0) {
        errors.push(`CSV row ${rowNo}: Prenote/zero-dollar transaction code ${tc} must have $0.00 amount.`);
      }
      if (info.direction === 'debit') totalDebit += cents;
      else totalCredit += cents;
    }

    entries.push({ tc: tc || defaultTc, routing, account, cents: Number.isFinite(cents) ? cents : 0, id, name, addendaText });
  });

  if (entries.length === 0) errors.push('CSV contains no data rows.');

  // Optional balancing offset entry
  if (cfg.balancedOffset && totalCredit !== totalDebit) {
    const diff = totalCredit - totalDebit;
    const offRouting = String(cfg.offsetRouting || destRouting).replace(/\D/g, '');
    const offAcct = String(cfg.offsetAccount || '').trim();
    if (!isValidRouting(offRouting)) errors.push('Balancing offset routing number must be a valid 9-digit routing number.');
    if (!offAcct) errors.push('Balancing offset account number is required when "Add balancing offset" is enabled.');
    const tc = diff > 0 ? '27' : '22';
    const amt = Math.abs(diff);
    if (diff > 0) totalDebit += amt; else totalCredit += amt;
    entries.push({
      tc,
      routing: offRouting.length === 9 ? offRouting : destRouting,
      account: offAcct || '000000000',
      cents: amt,
      id: 'OFFSET',
      name: String(cfg.companyName || 'OFFSET').toUpperCase(),
      addendaText: '',
    });
  }

  if (errors.length) {
    return { text: '', errors, entryCount: entries.length, totalCreditCents: totalCredit, totalDebitCents: totalDebit };
  }

  const serviceClass = totalCredit > 0 && totalDebit > 0 ? '200' : totalDebit > 0 ? '225' : '220';
  const out = [];
  out.push(
    '1' + '01' + ' ' + destRouting + pad(originId, 10) + created + createdTime +
    'A' + '094' + '10' + '1' + pad(toAsciiSafe(cfg.destName).toUpperCase(), 23) + pad(toAsciiSafe(cfg.originName || cfg.companyName).toUpperCase(), 23) + pad('', 8),
  );
  const batchNo = '0000001';
  out.push(
    '5' + serviceClass + pad(toAsciiSafe(cfg.companyName).toUpperCase(), 16) + pad('', 20) + pad(companyId, 10) + sec +
    pad(toAsciiSafe(cfg.entryDesc || 'PAYROLL').toUpperCase(), 10) + pad('', 6) + effYYMMDD + '   ' + '1' + odfi8 + batchNo,
  );

  let count = 0;
  let hash = 0;
  let seq = 0;
  for (const e of entries) {
    seq++;
    const trace = odfi8 + zp(seq, 7);
    const hasAdd = e.addendaText.length > 0;
    out.push(
      '6' + e.tc + e.routing.slice(0, 8) + e.routing[8] + pad(e.account, 17) + zp(e.cents, 10) +
      pad(e.id, 15) + pad(e.name, 22) + '  ' + (hasAdd ? '1' : '0') + trace,
    );
    count++;
    hash += Number(e.routing.slice(0, 8));
    if (hasAdd) {
      out.push('7' + '05' + pad(e.addendaText, 80) + '0001' + zp(seq, 7));
      count++;
    }
  }
  hash %= HASH_MOD;

  out.push(
    '8' + serviceClass + zp(count, 6) + zp(hash, 10) + zp(totalDebit, 12) + zp(totalCredit, 12) +
    pad(companyId, 10) + pad('', 19) + pad('', 6) + odfi8 + batchNo,
  );
  const blocks = Math.ceil((out.length + 1) / BLOCKING_FACTOR);
  out.push(
    '9' + zp(1, 6) + zp(blocks, 6) + zp(count, 8) + zp(hash, 10) +
    zp(totalDebit, 12) + zp(totalCredit, 12) + pad('', 39),
  );
  while (out.length % BLOCKING_FACTOR !== 0) out.push('9'.repeat(RECORD_LENGTH));

  return {
    text: out.join('\r\n') + '\r\n',
    errors: [],
    entryCount: entries.length,
    totalCreditCents: totalCredit,
    totalDebitCents: totalDebit,
    summaryLabel: `${entries.length} entries · CR ${formatMoney(totalCredit)} · DR ${formatMoney(totalDebit)}`,
  };
}

export const SAMPLE_CSV = `Name,Routing,Account,Amount,Type,ID,Addenda
JANE DOE,021000021,000123456789,2450.75,credit,EMP0001,
JOHN SMITH,111000614,9876543210,1983.20,credit,EMP0002,
MARIA GARCIA,321070780,55500011,3125.00,savings credit,EMP0003,
AISHA KHAN,121000358,33300077,0.00,prenote,EMP0004,
GLOBEX SUPPLY CO,026009593,7788990011,1250.00,credit,INV-20931,INV 20931 NET30`;

/**
 * Merge two or more ACH files into a single file, renumbering batches sequentially
 * and recalculating File Control totals and block padding.
 * @param {string[]} texts
 * @returns {{text: string, batchCount: number, errors: string[]}}
 */
export function mergeAchFiles(texts) {
  const errors = [];
  if (!texts || texts.length < 2) {
    return { text: '', batchCount: 0, errors: ['Select at least 2 ACH files to merge.'] };
  }
  let fileHeader = '';
  let fileControlTemplate = '';
  const mergedBatches = [];
  let batchNo = 0;

  texts.forEach((rawText, fileIdx) => {
    const { lines } = splitRecords(rawText);
    const norm = lines.map((l) => (l.length >= RECORD_LENGTH ? l.slice(0, RECORD_LENGTH) : l.padEnd(RECORD_LENGTH, ' ')));
    const fh = norm.find((l) => l[0] === '1');
    const fc = norm.find((l) => l[0] === '9' && !/^9{94}$/.test(l));
    if (!fh || !fc) {
      errors.push(`File #${fileIdx + 1} is missing a File Header or File Control record.`);
      return;
    }
    if (!fileHeader) fileHeader = fh;
    if (!fileControlTemplate) fileControlTemplate = fc;

    let inBatch = false;
    for (const line of norm) {
      const rt = line[0];
      if (rt === '5') {
        batchNo++;
        inBatch = true;
        mergedBatches.push(setSlice(line, 88, 94, zp(batchNo, 7)));
      } else if ((rt === '6' || rt === '7') && inBatch) {
        mergedBatches.push(line);
      } else if (rt === '8' && inBatch) {
        mergedBatches.push(setSlice(line, 88, 94, zp(batchNo, 7)));
        inBatch = false;
      }
    }
  });

  if (errors.length) return { text: '', batchCount: 0, errors };
  if (batchNo === 0) return { text: '', batchCount: 0, errors: ['No batches found in the selected files.'] };

  const rawCombined = [fileHeader, ...mergedBatches, fileControlTemplate].join('\r\n') + '\r\n';
  const fixed = autoFixAch(rawCombined);
  return { text: fixed.text, batchCount: batchNo, errors: [] };
}

const REVERSAL_TX_MAP = {
  '22': '27', '27': '22', '23': '28', '28': '23',
  '32': '37', '37': '32', '33': '38', '38': '33',
  '42': '47', '47': '42', '43': '48', '48': '43',
  '52': '55', '55': '52',
};

/**
 * Create a NACHA-compliant REVERSAL file from an existing ACH file:
 * flips Credits <-> Debits, sets Entry Description to REVERSAL, and recalculates totals.
 * @param {string} text
 * @returns {{text: string, flippedCount: number}}
 */
export const REVERSAL_REASONS = {
  DUPLICATE_FILE: 'Duplicate file transmitted',
  DUPLICATE_ENTRY: 'Duplicate entry transmitted',
  INCORRECT_RECEIVER: 'Incorrect receiver / wrong payee',
  INCORRECT_ACCOUNT: 'Incorrect account number',
  INCORRECT_AMOUNT: 'Incorrect dollar amount',
  INCORRECT_DATE: 'Earlier than intended effective date',
};

function countBankingDaysBetween(fromDate, toDate) {
  if (!(fromDate instanceof Date) || !(toDate instanceof Date)) return 0;
  const start = Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate());
  const end = Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate());
  if (end <= start) return 0;
  let days = 0;
  const cur = new Date(start);
  while (cur.getTime() < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6 && !getFederalReserveHoliday(cur)) days++;
  }
  return days;
}

/**
 * Evaluate NACHA reversal eligibility (5-banking-day window + permitted reason).
 * @param {string} text
 * @param {{ reason?: string, today?: Date }} [opts]
 */
export function checkReversalEligibility(text, opts = {}) {
  const res = analyzeAch(text);
  const today = opts.today || new Date();
  const reason = opts.reason || '';
  /** @type {string[]} */
  const warnings = [];
  if (reason && !REVERSAL_REASONS[reason]) {
    warnings.push(`"${reason}" is not a standard NACHA-permitted reversal reason.`);
  }
  let maxBankingDays = 0;
  for (const b of res.batches) {
    const eff = parseYYMMDD(b.header?.raw?.effectiveEntryDate || '');
    if (!eff) {
      warnings.push(`Batch ${b.header?.batchNumber || ''}: missing or invalid original Effective Entry Date.`);
      continue;
    }
    const bd = countBankingDaysBetween(eff, today);
    if (bd > maxBankingDays) maxBankingDays = bd;
    if (bd > 5) {
      warnings.push(`Batch ${b.header?.batchNumber || ''}: ${bd} banking days have elapsed since ${eff.toISOString().slice(0, 10)} (NACHA reversals must generally be available within 5 banking days).`);
    }
  }
  return {
    eligible: warnings.length === 0,
    maxBankingDays,
    warnings,
    batchCount: res.batches.length,
    entryCount: res.summary.entries,
  };
}

export function reverseAchFile(text, opts = {}) {
  const eligibility = checkReversalEligibility(text, opts);
  const { lines } = splitRecords(text);
  const out = [];
  let flippedCount = 0;

  for (const raw of lines) {
    let line = raw.length >= RECORD_LENGTH ? raw.slice(0, RECORD_LENGTH) : raw.padEnd(RECORD_LENGTH, ' ');
    const rt = line[0];
    if (rt === '9' && /^9{94}$/.test(line)) continue;

    if (rt === '5') {
      const sc = line.slice(1, 4);
      if (sc === '220') line = setSlice(line, 2, 4, '225');
      else if (sc === '225') line = setSlice(line, 2, 4, '220');
      line = setSlice(line, 54, 63, 'REVERSAL');
    } else if (rt === '6') {
      const tc = line.slice(1, 3);
      if (REVERSAL_TX_MAP[tc]) {
        line = setSlice(line, 2, 3, REVERSAL_TX_MAP[tc]);
        flippedCount++;
      }
    } else if (rt === '8') {
      const sc = line.slice(1, 4);
      if (sc === '220') line = setSlice(line, 2, 4, '225');
      else if (sc === '225') line = setSlice(line, 2, 4, '220');
    }
    out.push(line);
  }

  const fixed = autoFixAch(out.join('\r\n') + '\r\n');
  return { text: fixed.text, flippedCount, reason: opts.reason || 'DUPLICATE_ENTRY', eligibility };
}

/**
 * Update a single Entry Detail (record type 6) at 1-based lineNumber and recalculate all totals.
 * @param {string} text
 * @param {number} lineNumber
 * @param {{transactionCode?:string, routing?:string, account?:string, amountCents?:number, receiverName?:string, identificationNumber?:string}} patch
 * @returns {{text: string, error?: string}}
 */
export function updateAchEntry(text, lineNumber, patch) {
  const { lines } = splitRecords(text);
  const idx = lineNumber - 1;
  if (idx < 0 || idx >= lines.length || lines[idx][0] !== '6') {
    return { text, error: 'Target line is not an Entry Detail record.' };
  }
  let line = lines[idx].length >= RECORD_LENGTH ? lines[idx].slice(0, RECORD_LENGTH) : lines[idx].padEnd(RECORD_LENGTH, ' ');

  if (patch.transactionCode !== undefined) {
    if (!TRANSACTION_CODES[patch.transactionCode]) return { text, error: `Invalid transaction code "${patch.transactionCode}".` };
    line = setSlice(line, 2, 3, patch.transactionCode);
  }
  if (patch.routing !== undefined) {
    const r = String(patch.routing).replace(/\D/g, '');
    if (!isValidRouting(r)) return { text, error: `Routing number "${patch.routing}" fails the ABA check digit.` };
    line = setSlice(line, 4, 12, r);
  }
  if (patch.account !== undefined) {
    const a = String(patch.account).trim();
    if (!a) return { text, error: 'Account number cannot be blank.' };
    line = setSlice(line, 13, 29, a);
  }
  if (patch.amountCents !== undefined) {
    if (!Number.isFinite(patch.amountCents) || patch.amountCents < 0) return { text, error: 'Amount must be zero or positive.' };
    line = setSlice(line, 30, 39, zp(patch.amountCents, 10));
  }
  if (patch.identificationNumber !== undefined) {
    line = setSlice(line, 40, 54, String(patch.identificationNumber).toUpperCase());
  }
  if (patch.receiverName !== undefined) {
    line = setSlice(line, 55, 76, String(patch.receiverName).toUpperCase());
  }

  lines[idx] = line;
  const { body } = recalcControlsAndPad(lines, true);
  return { text: body.join('\r\n') + '\r\n' };
}

/**
 * Append a new Entry Detail (record type 6) to the first batch (or specified 1-based batchIndex) and recalculate totals.
 * @param {string} text
 * @param {{transactionCode:string, routing:string, account:string, amountCents:number, receiverName:string, identificationNumber?:string}} entry
 * @param {number} [batchIndex=1]
 * @returns {{text: string, error?: string}}
 */
export function addAchEntry(text, entry, batchIndex = 1) {
  const { lines } = splitRecords(text);
  if (!TRANSACTION_CODES[entry.transactionCode]) {
    return { text, error: `Invalid transaction code "${entry.transactionCode}".` };
  }
  const r = String(entry.routing ?? '').replace(/\D/g, '');
  if (!isValidRouting(r)) {
    return { text, error: `Routing number "${entry.routing}" fails the ABA check digit.` };
  }
  const acct = toAsciiSafe(String(entry.account ?? '').trim());
  if (!acct) {
    return { text, error: 'Account number cannot be blank.' };
  }
  if (!Number.isFinite(entry.amountCents) || entry.amountCents < 0) {
    return { text, error: 'Amount must be zero or positive.' };
  }
  const name = toAsciiSafe(String(entry.receiverName ?? '').trim()).toUpperCase();
  if (!name) {
    return { text, error: 'Receiver name cannot be blank.' };
  }

  let seenBatches = 0;
  let odfi8 = '02100002';
  let insertIdx = -1;
  let maxSeq = 0;
  for (let i = 0; i < lines.length; i++) {
    const type = lines[i][0];
    if (type === '5') {
      seenBatches++;
      if (seenBatches === batchIndex) {
        odfi8 = lines[i].slice(79, 87).trim() || '02100002';
      }
    } else if (type === '6') {
      const s = Number(lines[i].slice(87, 94));
      if (Number.isFinite(s) && s > maxSeq) maxSeq = s;
    } else if (type === '8' && seenBatches === batchIndex && insertIdx < 0) {
      insertIdx = i;
    }
  }
  const seq = maxSeq + 1;
  if (insertIdx < 0) {
    return { text, error: 'Could not find a valid batch (5/8 records) to add the entry to.' };
  }

  const line =
    '6' +
    entry.transactionCode +
    r.slice(0, 8) +
    r[8] +
    pad(acct, 17) +
    zp(entry.amountCents, 10) +
    pad(toAsciiSafe(String(entry.identificationNumber ?? '')).toUpperCase(), 15) +
    pad(name, 22) +
    '  ' +
    '0' +
    pad(odfi8, 8) +
    zp(seq, 7);

  lines.splice(insertIdx, 0, line);
  const { body } = recalcControlsAndPad(lines, true);
  return { text: body.join('\r\n') + '\r\n' };
}

/**
 * Update arbitrary 1-based field slices on any NACHA record line and recalculate control totals.
 * @param {string} text
 * @param {number} lineNumber
 * @param {Array<{start:number, end:number, value:string, padChar?:string, align?:'left'|'right'}>} patches
 * @returns {{text: string, error?: string}}
 */
export function updateAchRawLine(text, lineNumber, patches) {
  const { lines } = splitRecords(text);
  const idx = lineNumber - 1;
  if (idx < 0 || idx >= lines.length) {
    return { text, error: `Line ${lineNumber} does not exist.` };
  }
  let line = lines[idx].length >= RECORD_LENGTH ? lines[idx].slice(0, RECORD_LENGTH) : lines[idx].padEnd(RECORD_LENGTH, ' ');
  for (const p of patches) {
    const len = p.end - p.start + 1;
    if (len <= 0 || p.start < 1 || p.end > RECORD_LENGTH) continue;
    const clean = toAsciiSafe(String(p.value ?? ''));
    const ch = p.padChar ?? ' ';
    const formatted = p.align === 'right'
      ? clean.slice(-len).padStart(len, ch)
      : clean.slice(0, len).padEnd(len, ch);
    line = setSlice(line, p.start, p.end, formatted);
  }
  lines[idx] = line;
  const { body } = recalcControlsAndPad(lines, true);
  return { text: body.join('\r\n') + '\r\n' };
}

/**
 * Remove an Entry Detail (and any immediately following type-7 addenda) and recalculate totals.
 * @param {string} text
 * @param {number} lineNumber
 * @returns {{text: string}}
 */
export function deleteAchEntry(text, lineNumber) {
  const { lines } = splitRecords(text);
  const idx = lineNumber - 1;
  if (idx < 0 || idx >= lines.length || lines[idx][0] !== '6') return { text };
  let removeCount = 1;
  while (idx + removeCount < lines.length && lines[idx + removeCount][0] === '7') {
    removeCount++;
  }
  lines.splice(idx, removeCount);
  const { body } = recalcControlsAndPad(lines, true);
  return { text: body.join('\r\n') + '\r\n' };
}

/**
 * Generate a $0.00 Prenote verification ACH file from payee rows (for testing bank accounts before payday).
 * @param {string[][]} rows  [name, routing, account, amount, type, id, addenda]
 * @param {any} cfg          same config object as csvToAch
 */
export function buildPrenoteBatch(rows, cfg) {
  const prenoteRows = rows.map((r) => {
    const t = String(r[4] ?? '').toLowerCase();
    let preType = '23'; // Checking credit prenote
    if (t.includes('sav') && t.includes('deb')) preType = '38';
    else if (t.includes('sav')) preType = '33';
    else if (t.includes('deb') || t === '27' || t === '28') preType = '28';
    return [r[0], r[1], r[2], '0.00', preType, r[5] || '', ''];
  });
  return csvToAch(
    prenoteRows,
    { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: 4, idCol: 5, addendaCol: 6 },
    { ...cfg, entryDesc: 'PRENOTE', balancedOffset: false },
  );
}

// ---------- ISO 20022 pain.001.001.03 (US ACH XML) ----------

function xmlDecode(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function xmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlTag(block, tag) {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, 'i').exec(block);
  return m ? xmlDecode(m[1]) : '';
}

function xmlBlocks(block, tag) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(block)) !== null) out.push(m[1]);
  return out;
}

/**
 * Convert an ISO 20022 pain.001.001.03 US ACH XML string into NACHA .ach format.
 * @param {string} xmlText
 * @returns {{ text: string, errors: string[], warnings: string[], meta: { batches: number, entries: number } }}
 */
export function pain001ToAch(xmlText) {
  const src = String(xmlText ?? '');
  if (!/<(?:\w+:)?CstmrCdtTrfInitn\b/i.test(src)) {
    return { text: '', errors: ['Not a valid ISO 20022 pain.001 XML document (missing CstmrCdtTrfInitn).'], warnings: [], meta: { batches: 0, entries: 0 } };
  }

  const grpHdr = xmlTag(src, 'GrpHdr');
  const defaultCoId = toAsciiSafe(xmlTag(xmlTag(grpHdr, 'Othr'), 'Id') || '1234567890').toUpperCase().slice(0, 10);

  const pmtInfs = xmlBlocks(src, 'PmtInf');
  if (!pmtInfs.length) {
    return { text: '', errors: ['No <PmtInf> payment batch blocks found in pain.001 XML.'], warnings: [], meta: { batches: 0, entries: 0 } };
  }

  const batchTexts = [];
  const allErrors = [];
  const allWarnings = [];
  let totalEntries = 0;

  for (let bIdx = 0; bIdx < pmtInfs.length; bIdx++) {
    const pmt = pmtInfs[bIdx];
    const pmtTpInf = xmlTag(pmt, 'PmtTpInf');
    const rawSec = toAsciiSafe(xmlTag(xmlTag(pmtTpInf, 'LclInstrm'), 'Cd')).toUpperCase().trim();
    const secCode = /^(PPD|CCD|WEB|TEL|CTX|IAT)$/.test(rawSec) ? rawSec : 'PPD';
    if (rawSec && secCode !== rawSec) {
      allWarnings.push(`Batch ${bIdx + 1}: "${rawSec}" is not a standard 3-letter SEC code; defaulted to PPD.`);
    }

    const rawDesc = toAsciiSafe(xmlTag(xmlTag(pmtTpInf, 'CtgyPurp'), 'Prtry')).toUpperCase().trim();
    const entryDesc = (rawDesc || 'PAYMENT').slice(0, 10);

    const rawDate = xmlTag(pmt, 'ReqdExctnDt').trim();
    const dm = /^(\d{4})-(\d{2})-(\d{2})/.exec(rawDate);
    let effectiveDate;
    if (dm) {
      effectiveDate = `${dm[1].slice(2)}${dm[2]}${dm[3]}`;
    } else {
      const d = new Date();
      effectiveDate = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      if (rawDate) allWarnings.push(`Batch ${bIdx + 1}: ReqdExctnDt "${rawDate}" is not YYYY-MM-DD; defaulted to ${effectiveDate}.`);
    }

    const dbtr = xmlTag(pmt, 'Dbtr');
    const companyName = toAsciiSafe(xmlTag(dbtr, 'Nm') || 'COMPANY').toUpperCase().slice(0, 16);
    const dbtrId = toAsciiSafe(xmlTag(xmlTag(dbtr, 'Othr'), 'Id') || defaultCoId).toUpperCase().slice(0, 10);
    const dbtrRoutingRaw = xmlTag(xmlTag(xmlTag(pmt, 'DbtrAgt'), 'ClrSysMmbId'), 'MmbId').replace(/\D/g, '');
    const destRouting = /^\d{9}$/.test(dbtrRoutingRaw) ? dbtrRoutingRaw : '021000021';
    if (dbtrRoutingRaw !== destRouting) {
      allWarnings.push(`Batch ${bIdx + 1}: DbtrAgt MmbId is missing or not 9 digits; used placeholder 021000021.`);
    }

    const txs = xmlBlocks(pmt, 'CdtTrfTxInf');
    if (!txs.length) {
      allErrors.push(`Batch ${bIdx + 1}: No <CdtTrfTxInf> transactions found.`);
      continue;
    }

    const rows = txs.map((tx) => {
      const endToEnd = toAsciiSafe(xmlTag(xmlTag(tx, 'PmtId'), 'EndToEndId')).slice(0, 15);
      const amtStr = xmlTag(xmlTag(tx, 'Amt'), 'InstdAmt');
      const cdtrRouting = xmlTag(xmlTag(xmlTag(tx, 'CdtrAgt'), 'ClrSysMmbId'), 'MmbId').replace(/\D/g, '');
      const cdtrName = toAsciiSafe(xmlTag(xmlTag(tx, 'Cdtr'), 'Nm') || 'RECIPIENT');
      const cdtrAcctBlock = xmlTag(tx, 'CdtrAcct');
      const cdtrAcct = toAsciiSafe(xmlTag(xmlTag(cdtrAcctBlock, 'Othr'), 'Id'));
      const acctTp = xmlTag(xmlTag(cdtrAcctBlock, 'Tp'), 'Cd').toUpperCase();
      const txCode = acctTp === 'SVGS' ? '32' : '22';
      const addenda = toAsciiSafe(xmlTag(xmlTag(tx, 'RmtInf'), 'Ustrd'));
      return [cdtrName, cdtrRouting, cdtrAcct, amtStr, txCode, endToEnd, addenda];
    });

    totalEntries += rows.length;
    const res = csvToAch(
      rows,
      { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: 4, idCol: 5, addendaCol: 6 },
      {
        destRouting,
        destName: companyName,
        originId: dbtrId,
        originName: companyName,
        companyName,
        companyId: dbtrId,
        secCode,
        entryDesc,
        effectiveDate,
        balancedOffset: false,
      },
    );
    allErrors.push(...(res.errors || []).map((e) => `Batch ${bIdx + 1}: ${e}`));
    allWarnings.push(...(res.warnings || []).map((w) => `Batch ${bIdx + 1}: ${w}`));
    if (res.text) batchTexts.push(res.text);
  }

  let text = '';
  if (batchTexts.length === 1) text = batchTexts[0];
  else if (batchTexts.length > 1) text = mergeAchFiles(batchTexts).text;

  return {
    text,
    errors: allErrors,
    warnings: allWarnings,
    meta: { batches: pmtInfs.length, entries: totalEntries },
  };
}

/**
 * Export a parsed ACH file result to ISO 20022 pain.001.001.03 US ACH XML.
 * @param {ReturnType<import('./ach.js').parseAch>} result
 * @param {{ maskAccounts?: boolean, fileName?: string }} [opts]
 * @returns {string}
 */
export function achToPain001(result, opts = {}) {
  const maskAccounts = Boolean(opts.maskAccounts);
  const batches = result?.batches || [];
  let totalTxs = 0;
  let totalCents = 0;
  for (const b of batches) {
    totalTxs += b.entries.length;
    for (const e of b.entries) totalCents += Number(e.amountCents || 0);
  }

  const fh = result?.fileHeader || {};
  const msgId = xmlEscape((opts.fileName || 'ACH-PREFLIGHT').replace(/\.[^.]+$/, '').slice(0, 35) || 'ACH-PREFLIGHT');
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const initgId = xmlEscape((fh.immediateOrigin || batches[0]?.header?.companyIdentification || '1234567890').trim());

  const pmtInfXml = batches.map((b, bIdx) => {
    const h = b.header || {};
    const eff = String(h.effectiveEntryDate || '');
    const reqDate = /^\d{6}$/.test(eff) ? `20${eff.slice(0, 2)}-${eff.slice(2, 4)}-${eff.slice(4, 6)}` : new Date().toISOString().slice(0, 10);
    const dest9 = String(fh.immediateDestination || '').replace(/\D/g, '');
    const od8 = String(h.originatingDfi || '').replace(/\D/g, '').slice(0, 8);
    const dbtrRouting = /^\d{9}$/.test(dest9)
      ? dest9
      : (/^\d{8}$/.test(od8) ? `${od8}${abaCheckDigit(od8)}` : '021000021');

    const txsXml = b.entries.map((e, eIdx) => {
      const routing9 = e.routing || `${e.rdfiId || ''}${e.checkDigit || ''}`;
      const acct = maskAccounts && e.dfiAccountNumber.length > 4
        ? `${'*'.repeat(e.dfiAccountNumber.length - 4)}${e.dfiAccountNumber.slice(-4)}`
        : e.dfiAccountNumber;
      const acctTp = TRANSACTION_CODES[e.transactionCode]?.account === 'Savings' ? 'SVGS' : 'CACC';
      const addendaText = (e.addenda || []).map((a) => a.paymentRelatedInformation || '').filter(Boolean).join(' ').trim();
      const rmtInf = addendaText ? `\n                <RmtInf><Ustrd>${xmlEscape(addendaText)}</Ustrd></RmtInf>` : '';
      return `            <CdtTrfTxInf>
                <PmtId>
                    <EndToEndId>${xmlEscape((e.identificationNumber || e.traceNumber || `TX-${bIdx + 1}-${eIdx + 1}`).trim())}</EndToEndId>
                </PmtId>
                <Amt>
                    <InstdAmt Ccy="USD">${(Number(e.amountCents || 0) / 100).toFixed(2)}</InstdAmt>
                </Amt>
                <CdtrAgt>
                    <FinInstnId>
                        <ClrSysMmbId>
                            <ClrSysId><Cd>USABA</Cd></ClrSysId>
                            <MmbId>${xmlEscape(routing9)}</MmbId>
                        </ClrSysMmbId>
                    </FinInstnId>
                </CdtrAgt>
                <Cdtr>
                    <Nm>${xmlEscape((e.receiverName || '').trim())}</Nm>
                </Cdtr>
                <CdtrAcct>
                    <Id><Othr><Id>${xmlEscape((acct || '').trim())}</Id></Othr></Id>
                    <Tp><Cd>${acctTp}</Cd></Tp>
                </CdtrAcct>${rmtInf}
            </CdtTrfTxInf>`;
    }).join('\n');

    return `        <PmtInf>
            <PmtInfId>${xmlEscape(`BATCH-${h.batchNumber || bIdx + 1}`)}</PmtInfId>
            <PmtMtd>TRF</PmtMtd>
            <PmtTpInf>
                <LclInstrm><Cd>${xmlEscape((h.secCode || 'PPD').trim())}</Cd></LclInstrm>
                <CtgyPurp><Prtry>${xmlEscape((h.companyEntryDescription || 'PAYMENT').trim())}</Prtry></CtgyPurp>
            </PmtTpInf>
            <ReqdExctnDt>${reqDate}</ReqdExctnDt>
            <Dbtr>
                <Nm>${xmlEscape((h.companyName || '').trim())}</Nm>
                <Id><OrgId><Othr><Id>${xmlEscape((h.companyIdentification || '').trim())}</Id></Othr></OrgId></Id>
            </Dbtr>
            <DbtrAgt>
                <FinInstnId>
                    <ClrSysMmbId>
                        <ClrSysId><Cd>USABA</Cd></ClrSysId>
                        <MmbId>${xmlEscape(dbtrRouting)}</MmbId>
                    </ClrSysMmbId>
                </FinInstnId>
            </DbtrAgt>
${txsXml}
        </PmtInf>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8" ?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03">
    <CstmrCdtTrfInitn>
        <GrpHdr>
            <MsgId>${msgId}</MsgId>
            <CreDtTm>${nowIso}</CreDtTm>
            <NbOfTxs>${totalTxs}</NbOfTxs>
            <CtrlSum>${(totalCents / 100).toFixed(2)}</CtrlSum>
            <InitgPty>
                <Id><OrgId><Othr><Id>${initgId}</Id></Othr></OrgId></Id>
            </InitgPty>
        </GrpHdr>
${pmtInfXml}
    </CstmrCdtTrfInitn>
</Document>
`;
}

// ---------- Returns & NOC Resolution Manager ----------

function suggestedReturnAction(code, kind) {
  if (kind === 'NOC' || String(code).startsWith('C')) {
    return 'Review corrected routing/account/code in NOC addenda and update Payee Vault within 6 banking days.';
  }
  if (['R01', 'R09'].includes(code)) return 'Insufficient/uncollected funds — confirm funds with payee before re-initiating.';
  if (['R02', 'R03', 'R04', 'R12', 'R13', 'R20'].includes(code)) return 'Hold future payments and obtain updated bank account authorization from payee.';
  if (['R05', 'R07', 'R08', 'R10', 'R11', 'R29'].includes(code)) return 'Authorization revoked/disputed — stop debits immediately and retain authorization records.';
  if (['R14', 'R15', 'R16'].includes(code)) return 'Account frozen/deceased/OFAC — do not re-initiate; contact payee or legal representative.';
  return 'Review reason code with your originating bank before taking any payment action.';
}

/**
 * Extract Return (Addenda 99) and Notification of Change (Addenda 98) exceptions from a NACHA file
 * and match affected entries against unlocked Payee Vault records (for human review).
 * @param {string} text
 * @param {Array<{id:string, name:string, routing:string, account:string, receiverId?:string}>} [payees]
 */
export function extractReturnsAndNocs(text, payees = []) {
  const res = analyzeAch(text);
  const items = [];
  const norm = (s) => String(s ?? '').trim().toUpperCase().replace(/\s+/g, ' ');

  for (const b of res.batches) {
    for (const e of b.entries) {
      const addendas = (e.addenda || []).filter((a) => a.addendaTypeCode === '98' || a.addendaTypeCode === '99' || a.reasonCode);
      const isReturnTx = TRANSACTION_CODES[e.transactionCode]?.kind === 'return';
      if (!addendas.length && !isReturnTx) continue;

      const list = addendas.length ? addendas : [{ addendaTypeCode: '99', reasonCode: '', detail: '' }];
      for (const a of list) {
        const kind = a.addendaTypeCode === '98' ? 'NOC' : 'Return';
        const code = String(a.reasonCode || '').trim().toUpperCase();
        const reasonText = RETURN_REASON_CODES[code] || (kind === 'NOC' ? 'Notification of Change' : 'ACH Return');
        const eName = norm(e.receiverName);
        const eAcct = String(e.dfiAccountNumber || '').trim();
        const eId = norm(e.identificationNumber);

        const match = payees.find((p) =>
          (p.routing === e.routing && String(p.account || '').trim() === eAcct) ||
          (eId && norm(p.receiverId) === eId) ||
          (eName && norm(p.name) === eName)
        );

        items.push({
          id: `${e.traceNumber || e.line}_${code || a.addendaTypeCode}_${items.length + 1}`,
          kind,
          addendaTypeCode: a.addendaTypeCode || (kind === 'NOC' ? '98' : '99'),
          reasonCode: code || '—',
          reasonText,
          suggestedAction: suggestedReturnAction(code, kind),
          receiverName: (e.receiverName || '').trim(),
          routing: e.routing || '',
          account: eAcct,
          amountCents: Number(e.amountCents || 0),
          traceNumber: (e.traceNumber || '').trim(),
          detail: String(a.detail || a.content || '').trim(),
          matchedPayeeId: match?.id || null,
          matchedPayeeName: match?.name || '',
          status: 'Open',
          note: '',
          importedAt: new Date().toISOString().slice(0, 10),
        });
      }
    }
  }
  return { items, summary: res.summary };
}

/**
 * Export Return & NOC exception records to an Excel-safe CSV.
 * @param {ReturnType<typeof extractReturnsAndNocs>['items']} items
 * @param {{ maskAccounts?: boolean }} [opts]
 */
export function exceptionsToCsv(items, opts = {}) {
  const maskAccounts = Boolean(opts.maskAccounts);
  const safeCell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = ['Type', 'Code', 'Reason', 'Status', 'Receiver', 'Matched Vault Payee', 'Routing', 'Account', 'Amount', 'Trace #', 'Suggested Action', 'Resolution Note'];
  const rows = items.map((x) => [
    x.kind,
    x.reasonCode,
    x.reasonText,
    x.status,
    x.receiverName,
    x.matchedPayeeName || 'Unmatched',
    x.routing,
    maskAccounts ? maskAccount(x.account) : x.account,
    (Number(x.amountCents || 0) / 100).toFixed(2),
    x.traceNumber,
    x.suggestedAction,
    x.note || '',
  ].map(safeCell).join(','));
  return [header.map(safeCell).join(','), ...rows].join('\r\n') + '\r\n';
}

/**
 * Generate a valid 94-character NACHA Return (799) or NOC (798 / COR) file.
 * @param {{
 *   kind: 'NOC'|'RETURN',
 *   reasonCode: string,
 *   routing: string,
 *   account: string,
 *   receiverName: string,
 *   receiverId?: string,
 *   amountCents?: number,
 *   transactionCode?: string,
 *   originalTrace?: string,
 *   correctedData?: string,
 *   companyName?: string,
 *   companyId?: string,
 *   originRouting?: string,
 *   bankName?: string,
 * }} opts
 */
export function buildReturnOrNocFile(opts) {
  const isNoc = String(opts?.kind || '').toUpperCase() === 'NOC';
  const reasonCode = toAsciiSafe(String(opts?.reasonCode || (isNoc ? 'C01' : 'R01')).toUpperCase()).slice(0, 3).padEnd(3, ' ');
  const routing = String(opts?.routing || '021000021').replace(/\D/g, '').padStart(9, '0').slice(0, 9);
  const rdfi8 = routing.slice(0, 8);
  const checkDigit = routing.slice(8, 9);
  const account = toAsciiSafe(opts?.account || '000123456789').trim();
  const receiverName = toAsciiSafe(opts?.receiverName || 'RECEIVER NAME').toUpperCase();
  const receiverId = toAsciiSafe(opts?.receiverId || 'ID0001').toUpperCase();
  const amountCents = isNoc ? 0 : Math.max(0, Math.round(Number(opts?.amountCents || 0)));
  const txCode = String(opts?.transactionCode || (isNoc ? '21' : '26')).padStart(2, '0').slice(0, 2);
  const originRouting = String(opts?.originRouting || '021000021').replace(/\D/g, '').padStart(9, '0').slice(0, 9);
  const odfi8 = originRouting.slice(0, 8);
  const trace = zp(opts?.originalTrace || `${odfi8}0000001`, 15);
  const companyName = toAsciiSafe(opts?.companyName || 'ACME WIDGETS INC').toUpperCase();
  const companyId = toAsciiSafe(opts?.companyId || '1234567890').toUpperCase();
  const bankName = toAsciiSafe(opts?.bankName || 'ORIGINATING BANK').toUpperCase();
  const addendaInfo = toAsciiSafe(
    opts?.correctedData || (isNoc ? 'NEW ACCT 000999888777' : (RETURN_REASON_CODES[reasonCode] || 'RETURNED ITEM'))
  ).toUpperCase();

  const now = new Date();
  const yymmdd = `${String(now.getFullYear()).slice(-2)}${zp(now.getMonth() + 1, 2)}${zp(now.getDate(), 2)}`;
  const hhmm = `${zp(now.getHours(), 2)}${zp(now.getMinutes(), 2)}`;

  const isDebitTx = ['26', '27', '28', '36', '37', '38'].includes(txCode);
  const totalDebit = isDebitTx ? amountCents : 0;
  const totalCredit = isDebitTx ? 0 : amountCents;
  const secCode = isNoc ? 'COR' : 'PPD';
  const entryDesc = isNoc ? 'NOC ADVICE' : 'RETURN';
  const addendaType = isNoc ? '98' : '99';
  const entryHash = Number(rdfi8) % HASH_MOD;

  const lines = [
    `101 ${pad(originRouting, 9)} ${pad(companyId, 9)}${yymmdd}${hhmm}A094101${pad(bankName, 23)}${pad(companyName, 23)}${pad('', 8)}`,
    `5200${pad(companyName, 16)}${pad('', 20)}${pad(companyId, 10)}${secCode}${pad(entryDesc, 10)}${yymmdd}${yymmdd}   1${odfi8}0000001`,
    `6${txCode}${rdfi8}${checkDigit}${pad(account, 17)}${zp(amountCents, 10)}${pad(receiverId, 15)}${pad(receiverName, 22)}  1${trace}`,
    `7${addendaType}${reasonCode}${trace}${pad('', 6)}${odfi8}${pad(addendaInfo, 44)}${trace}`,
    `8200000002${zp(entryHash, 10)}${zp(totalDebit, 12)}${zp(totalCredit, 12)}${pad(companyId, 10)}${pad('', 19)}${pad('', 6)}${odfi8}0000001`,
  ];

  // File control + blocking padding to multiple of 10
  const rawCount = lines.length + 1;
  const blockCount = Math.ceil(rawCount / BLOCKING_FACTOR);
  lines.push(`9000001${zp(blockCount, 6)}00000002${zp(entryHash, 10)}${zp(totalDebit, 12)}${zp(totalCredit, 12)}${pad('', 39)}`);
  while (lines.length % BLOCKING_FACTOR !== 0) {
    lines.push('9'.repeat(RECORD_LENGTH));
  }
  return lines.join('\r\n') + '\r\n';
}

/**
 * Local 2026 Phase 2 risk indicators (advisory warnings only — does not replace bank/fraud controls).
 * @param {string} text
 * @param {Array<{ id?: string, name?: string, routing?: string, account?: string, receiverId?: string }>} [payees]
 * @param {{ largeAmountCents?: number, newPayeeHighCents?: number }} [opts]
 */
export function assessBatchRisk(text, payees = [], opts = {}) {
  const largeAmountCents = opts.largeAmountCents ?? 2500000; // $25,000.00
  const newPayeeHighCents = opts.newPayeeHighCents ?? 500000; // $5,000.00
  const res = analyzeAch(text);
  const vaultUnlocked = Array.isArray(payees) && payees.length > 0;
  const norm = (s) => String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  /** @type {Array<{ code: string, severity: 'warning'|'info', line: number, receiverName: string, message: string }>} */
  const indicators = [];

  for (const b of res.batches) {
    for (const e of b.entries) {
      const amt = Number(e.amountCents || 0);
      const rName = (e.receiverName || '').trim();
      const rId = (e.identificationNumber || '').trim();
      const acct = (e.dfiAccountNumber || '').trim();
      const routing = e.routing || '';

      if (amt >= largeAmountCents) {
        indicators.push({
          code: 'RISK_LARGE_AMOUNT',
          severity: 'warning',
          line: e.line,
          receiverName: rName,
          message: `Unusually large entry (${formatMoney(amt)}) for ${rName || 'receiver'} — verify authorization before release.`,
        });
      }

      if (vaultUnlocked) {
        const byId = rId ? payees.find((p) => (p.receiverId || '').trim().toUpperCase() === rId.toUpperCase()) : null;
        const byName = !byId && rName ? payees.find((p) => norm(p.name) === norm(rName)) : null;
        const matched = byId || byName;

        if (matched) {
          if ((matched.routing && matched.routing !== routing) || (matched.account && matched.account.trim() !== acct)) {
            indicators.push({
              code: 'RISK_BANK_CHANGE',
              severity: 'warning',
              line: e.line,
              receiverName: rName,
              message: `Bank details for ${rName || matched.name} differ from Payee Vault — confirm out-of-band before sending.`,
            });
          }
        } else if (amt >= newPayeeHighCents) {
          indicators.push({
            code: 'RISK_NEW_PAYEE_HIGH_AMT',
            severity: 'warning',
            line: e.line,
            receiverName: rName,
            message: `New/unmatched payee "${rName || 'unknown'}" with ${formatMoney(amt)} — verify bank account ownership.`,
          });
        }
      }
    }
  }

  return {
    indicators,
    disclaimer: 'Advisory local risk indicators only; does not guarantee fraud detection or full NACHA compliance.',
  };
}

/**
 * Reconcile a submitted ACH file against imported Return/NOC exception items.
 * Matches by original trace number first, then routing + receiver name + amount.
 * @param {string} submittedText
 * @param {ReturnType<typeof extractReturnsAndNocs>['items']} exceptions
 */
export function reconcileAchFiles(submittedText, exceptions = []) {
  const res = analyzeAch(submittedText);
  const norm = (s) => String(s || '').trim().toUpperCase();
  /** @type {Array<{ line: number, receiverName: string, routing: string, amountCents: number, traceNumber: string, status: 'Settled'|'Returned'|'NOC', reasonCode: string }>} */
  const entries = [];
  const matchedExceptionIds = new Set();

  for (const b of res.batches) {
    for (const e of b.entries) {
      const trace = (e.traceNumber || '').trim();
      const routing = e.routing || '';
      const rName = norm(e.receiverName);
      const amt = Number(e.amountCents || 0);

      const ex = (exceptions || []).find((x) => {
        if (trace && x.traceNumber && trace === x.traceNumber.trim()) return true;
        return x.routing === routing && norm(x.receiverName) === rName && Number(x.amountCents || 0) === amt;
      });

      if (ex) {
        matchedExceptionIds.add(ex.id);
        entries.push({
          line: e.line,
          receiverName: (e.receiverName || '').trim(),
          routing,
          amountCents: amt,
          traceNumber: trace,
          status: ex.kind === 'NOC' ? 'NOC' : 'Returned',
          reasonCode: ex.reasonCode || '',
        });
      } else {
        entries.push({
          line: e.line,
          receiverName: (e.receiverName || '').trim(),
          routing,
          amountCents: amt,
          traceNumber: trace,
          status: 'Settled',
          reasonCode: '',
        });
      }
    }
  }

  const settledCount = entries.filter((x) => x.status === 'Settled').length;
  const returnedCount = entries.filter((x) => x.status === 'Returned').length;
  const nocCount = entries.filter((x) => x.status === 'NOC').length;
  const unmatchedExceptions = (exceptions || []).filter((x) => !matchedExceptionIds.has(x.id));

  return {
    totalSubmitted: entries.length,
    settledCount,
    returnedCount,
    nocCount,
    unmatchedExceptionCount: unmatchedExceptions.length,
    entries,
  };
}

/**
 * Remap parsed CSV rows using a saved column mapping template.
 * @param {Array<Record<string, string>>} rows
 * @param {Record<string, string>} mapping targetField -> sourceColumnHeader
 */
export function remapCsvRows(rows, mapping = {}) {
  return (rows || []).map((row) => {
    /** @type {Record<string, string>} */
    const out = { ...row };
    for (const [targetKey, srcCol] of Object.entries(mapping)) {
      if (srcCol && Object.prototype.hasOwnProperty.call(row, srcCol)) {
        out[targetKey] = row[srcCol];
      }
    }
    return out;
  });
}
