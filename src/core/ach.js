// ACH Preflight – parsing + validation engine.
// Pure ES module, zero dependencies: runs in the Tauri webview and in Node tests.

import {
  RECORD_LENGTH, BLOCKING_FACTOR,
  FILE_HEADER, BATCH_HEADER, ENTRY_DETAIL, ENTRY_DETAIL_CTX,
  ADDENDA_05, ADDENDA_RETURN, ADDENDA_GENERIC, BATCH_CONTROL, FILE_CONTROL,
  extract, fieldDef,
} from './layouts.js';
import {
  TRANSACTION_CODES, SERVICE_CLASS_CODES, SEC_CODES, SINGLE_ADDENDA_SEC, DEBIT_ONLY_SEC,
} from './codes.js';

/** @typedef {'error'|'warning'|'info'} Severity */
/** @typedef {{severity:Severity, code:string, message:string, line?:number, start?:number, end?:number, field?:string}} Issue */

const HASH_MOD = 10_000_000_000; // entry hash keeps the rightmost 10 digits

// ---------- small helpers ----------

/** ABA routing check digit for an 8-digit prefix. @param {string} d8 */
export function abaCheckDigit(d8) {
  const w = [3, 7, 1, 3, 7, 1, 3, 7];
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(d8[i]) * w[i];
  return (10 - (sum % 10)) % 10;
}

/** @param {string} r9 */
export function isValidRouting(r9) {
  return /^\d{9}$/.test(r9) && abaCheckDigit(r9.slice(0, 8)) === Number(r9[8]);
}

const isDigits = (s) => /^\d+$/.test(s);
const toInt = (s) => (isDigits(s) ? Number(s) : NaN);

/** @param {string} yymmdd @returns {Date|null} */
export function parseYYMMDD(yymmdd) {
  if (!/^\d{6}$/.test(yymmdd)) return null;
  const yy = Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4));
  const dd = Number(yymmdd.slice(4, 6));
  const year = 2000 + yy;
  const d = new Date(Date.UTC(year, mm - 1, dd));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== mm - 1 || d.getUTCDate() !== dd) return null;
  return d;
}

/**
 * Return the US Federal Reserve banking holiday name if `d` (UTC Date) is a holiday, else null.
 * @param {Date} d
 * @returns {string|null}
 */
export function getFederalReserveHoliday(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const dow = d.getUTCDay();
  const ymd = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const fixedObserved = (month, date, label) => {
    const raw = new Date(Date.UTC(y, month - 1, date));
    const wd = raw.getUTCDay();
    if (wd === 6) raw.setUTCDate(date - 1);
    else if (wd === 0) raw.setUTCDate(date + 1);
    return raw.toISOString().slice(0, 10) === ymd ? label : null;
  };
  const nthWeekday = (month, weekday, nth, label) => {
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    const target = 1 + ((weekday - first + 7) % 7) + (nth - 1) * 7;
    return m === month && day === target ? label : null;
  };
  const lastMonday = (month, label) => {
    const lastDay = new Date(Date.UTC(y, month, 0));
    const offset = (lastDay.getUTCDay() - 1 + 7) % 7;
    return m === month && day === lastDay.getUTCDate() - offset ? label : null;
  };

  return (
    fixedObserved(1, 1, "New Year's Day") ||
    nthWeekday(1, 1, 3, 'Martin Luther King Jr. Day') ||
    nthWeekday(2, 1, 3, "Washington's Birthday") ||
    lastMonday(5, 'Memorial Day') ||
    fixedObserved(6, 19, 'Juneteenth National Independence Day') ||
    fixedObserved(7, 4, 'Independence Day') ||
    nthWeekday(9, 1, 1, 'Labor Day') ||
    nthWeekday(10, 1, 2, 'Columbus Day') ||
    fixedObserved(11, 11, 'Veterans Day') ||
    (m === 11 && dow === 4 && day >= 22 && day <= 28 ? 'Thanksgiving Day' : null) ||
    fixedObserved(12, 25, 'Christmas Day')
  );
}

/** @param {number} cents */
export function formatMoney(cents) {
  if (!Number.isFinite(cents)) return '—';
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const c = String(abs % 100).padStart(2, '0');
  return `${neg ? '-' : ''}$${dollars}.${c}`;
}

/** @param {string} s */
export function maskAccount(s) {
  const t = s.trim();
  if (t.length <= 4) return t;
  return '•'.repeat(Math.min(t.length - 4, 8)) + t.slice(-4);
}

const trimAll = (/** @type {Record<string,string>} */ o) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.trim()]));

// ---------- line splitting ----------

/**
 * Split raw text into records. Supports CRLF, LF, CR, and unbroken 94-char streams.
 * @param {string} text
 */
export function splitRecords(text) {
  /** @type {Issue[]} */
  const issues = [];
  let t = text;
  if (t.charCodeAt(0) === 0xfeff) {
    t = t.slice(1);
    issues.push({ severity: 'warning', code: 'BOM', message: 'File starts with a Unicode byte-order mark (BOM). Many banks reject this; save the file as plain ASCII.', line: 1 });
  }
  let lineEnding = 'none';
  if (t.includes('\r\n')) lineEnding = 'CRLF';
  else if (t.includes('\n')) lineEnding = 'LF';
  else if (t.includes('\r')) lineEnding = 'CR';

  /** @type {string[]} */
  let lines;
  if (lineEnding === 'none') {
    lines = [];
    for (let i = 0; i < t.length; i += RECORD_LENGTH) lines.push(t.slice(i, i + RECORD_LENGTH));
    if (t.length > RECORD_LENGTH) {
      issues.push({ severity: 'info', code: 'NO_LINE_BREAKS', message: 'File has no line breaks; records were split every 94 characters.' });
    }
  } else {
    lines = t.split(/\r\n|\n|\r/);
  }
  // drop trailing empty lines (final newline)
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return { lines, lineEnding, issues };
}

// ---------- main entry point ----------

/**
 * Parse and validate an ACH file.
 * @param {string} text  raw file contents
 * @param {{today?: Date}} [opts]
 */
export function analyzeAch(text, opts = {}) {
  /** @type {Issue[]} */
  const issues = [];
  /** @param {Severity} severity @param {string} code @param {string} message @param {number} [line] @param {import('./layouts.js').FieldDef} [fd] */
  const add = (severity, code, message, line, fd) => {
    /** @type {Issue} */
    const is = { severity, code, message };
    if (line !== undefined) is.line = line;
    if (fd) { is.start = fd.start; is.end = fd.end; is.field = fd.label; }
    issues.push(is);
  };

  const split = splitRecords(text);
  issues.push(...split.issues);
  const rawLines = split.lines;

  /** @type {any} */
  const result = {
    lineEnding: split.lineEnding,
    lines: rawLines,
    lineCount: rawLines.length,
    fileHeader: null,
    batches: [],
    fileControl: null,
    paddingLines: 0,
    issues,
  };

  if (rawLines.length === 0) {
    add('error', 'EMPTY', 'The file is empty.');
    return finalize(result);
  }

  // Normalise each line to 94 chars and check characters.
  /** @type {string[]} */
  const lines = rawLines.map((raw, i) => {
    const ln = i + 1;
    if (raw.length !== RECORD_LENGTH) {
      const hint = raw.length < RECORD_LENGTH && raw.length > 0 ? ' Trailing spaces may have been stripped by a text editor or spreadsheet.' : '';
      add('error', 'LINE_LENGTH', `Record is ${raw.length} characters long; every record must be exactly 94.${hint}`, ln);
    }
    for (let c = 0; c < raw.length; c++) {
      const code = raw.charCodeAt(c);
      if (code < 0x20 || code > 0x7e) {
        add('error', 'BAD_CHAR', `Invalid character (code ${code}${code === 9 ? ', tab' : ''}) at position ${c + 1}. Only printable ASCII is allowed.`, ln);
        break;
      }
    }
    return raw.length >= RECORD_LENGTH ? raw.slice(0, RECORD_LENGTH) : raw.padEnd(RECORD_LENGTH, ' ');
  });

  let i = 0;
  let sawFileControl = false;
  /** @type {any} */
  let batch = null;
  /** @type {any} */
  let lastEntry = null;
  const traceSeen = new Map();

  for (; i < lines.length; i++) {
    const line = lines[i];
    const ln = i + 1;
    const type = line[0];

    if (sawFileControl) {
      if (/^9{94}$/.test(line)) { result.paddingLines++; continue; }
      add('error', 'AFTER_FILE_CONTROL', 'Unexpected record after the File Control record (only 9-filled padding lines may follow).', ln);
      continue;
    }

    if (i === 0 && type !== '1') {
      add('error', 'NO_FILE_HEADER', 'The first record must be a File Header (record type 1).', ln);
    }

    switch (type) {
      case '1': {
        if (result.fileHeader) { add('error', 'DUP_FILE_HEADER', 'Duplicate File Header record.', ln); break; }
        result.fileHeader = { line: ln, ...trimAll(extract(line, FILE_HEADER)), raw: extract(line, FILE_HEADER) };
        validateFileHeader(result.fileHeader, ln, add);
        break;
      }
      case '5': {
        if (batch) add('error', 'MISSING_BATCH_CONTROL', `Batch starting on line ${batch.line} has no Batch Control record before the next Batch Header.`, ln);
        const h = trimAll(extract(line, BATCH_HEADER));
        batch = { line: ln, header: { ...h, raw: extract(line, BATCH_HEADER) }, entries: [], control: null };
        result.batches.push(batch);
        lastEntry = null;
        validateBatchHeader(batch, ln, add, result, opts);
        break;
      }
      case '6': {
        if (!batch) { add('error', 'ENTRY_OUTSIDE_BATCH', 'Entry Detail record is not inside a batch.', ln); break; }
        const sec = batch.header.secCode;
        const layout = sec === 'CTX' ? ENTRY_DETAIL_CTX : ENTRY_DETAIL;
        const raw = extract(line, layout);
        const e = { line: ln, ...trimAll(raw), raw, addenda: [] };
        batch.entries.push(e);
        lastEntry = e;
        validateEntry(e, batch, ln, add, layout, traceSeen);
        break;
      }
      case '7': {
        if (!lastEntry) { add('error', 'ADDENDA_ORPHAN', 'Addenda record does not follow an Entry Detail record.', ln); break; }
        const typeCode = line.slice(1, 3);
        const layout = typeCode === '05' ? ADDENDA_05 : (typeCode === '98' || typeCode === '99') ? ADDENDA_RETURN : ADDENDA_GENERIC;
        const raw = extract(line, layout);
        const a = { line: ln, ...trimAll(raw), raw };
        lastEntry.addenda.push(a);
        validateAddenda(a, lastEntry, batch, ln, add, layout);
        break;
      }
      case '8': {
        if (!batch) { add('error', 'CONTROL_OUTSIDE_BATCH', 'Batch Control record without a matching Batch Header.', ln); break; }
        batch.control = { line: ln, ...trimAll(extract(line, BATCH_CONTROL)), raw: extract(line, BATCH_CONTROL) };
        validateBatchControl(batch, ln, add);
        batch = null;
        lastEntry = null;
        break;
      }
      case '9': {
        if (/^9{94}$/.test(line)) {
          add('error', 'PADDING_BEFORE_CONTROL', 'Padding line (all 9s) appears before the File Control record.', ln);
          result.paddingLines++;
          break;
        }
        if (batch) add('error', 'MISSING_BATCH_CONTROL', `Batch starting on line ${batch.line} has no Batch Control record.`, ln);
        batch = null;
        result.fileControl = { line: ln, ...trimAll(extract(line, FILE_CONTROL)), raw: extract(line, FILE_CONTROL) };
        sawFileControl = true;
        break;
      }
      default:
        add('error', 'UNKNOWN_RECORD', `Unknown record type "${type}". Records must start with 1, 5, 6, 7, 8 or 9.`, ln);
    }

    // entries that promised addenda but next record isn't one
    if (type === '6' || type === '7') {
      const next = lines[i + 1];
      if (lastEntry && lastEntry.addendaIndicator === '1' && lastEntry.addenda.length === 0 && type === '6' && next && next[0] !== '7') {
        add('error', 'ADDENDA_MISSING', 'Addenda Record Indicator is 1 but no addenda record follows this entry.', ln, fieldDef(ENTRY_DETAIL, 'addendaIndicator'));
      }
    }
  }

  if (batch) add('error', 'MISSING_BATCH_CONTROL', `Batch starting on line ${batch.line} has no Batch Control record.`, batch.line);
  if (!result.fileHeader) add('error', 'NO_FILE_HEADER', 'No File Header (record type 1) found.');
  if (!result.fileControl) add('error', 'NO_FILE_CONTROL', 'No File Control (record type 9) found.');
  else validateFileControl(result, add);

  // batch number ordering
  let prev = -1;
  for (const b of result.batches) {
    const n = toInt(b.header.batchNumber);
    if (Number.isFinite(n) && n <= prev) {
      add('warning', 'BATCH_ORDER', `Batch number ${b.header.batchNumber} is not greater than the previous batch number; batch numbers should ascend.`, b.line, fieldDef(BATCH_HEADER, 'batchNumber'));
    }
    if (Number.isFinite(n)) prev = n;
  }

  // possible duplicate payments
  /** @type {Map<string, number[]>} */
  const dupes = new Map();
  for (const b of result.batches) for (const e of b.entries) {
    if (!e.amountCents) continue;
    const k = `${e.rdfiId}${e.checkDigit}|${e.dfiAccountNumber}|${e.amountCents}|${e.transactionCode}`;
    const arr = dupes.get(k) || []; arr.push(e.line); dupes.set(k, arr);
  }
  for (const [, arr] of dupes) if (arr.length > 1) {
    add('warning', 'POSSIBLE_DUPLICATE', `Possible duplicate payment: same routing, account, amount and transaction code on lines ${arr.join(', ')}.`, arr[1]);
  }

  return finalize(result);
}

// ---------- record validators ----------

function validateFileHeader(h, ln, add) {
  const F = (k) => fieldDef(FILE_HEADER, k);
  if (h.priorityCode !== '01') add('warning', 'PRIORITY_CODE', `Priority Code is "${h.raw.priorityCode}"; it is normally "01".`, ln, F('priorityCode'));
  const dest = h.raw.immediateDestination;
  const destDigits = dest.trim();
  if (!/^\d{9}$/.test(destDigits) && !/^\d{10}$/.test(destDigits)) {
    add('error', 'IMMEDIATE_DESTINATION', `Immediate Destination "${dest}" must be a 9-digit routing number (usually preceded by a space).`, ln, F('immediateDestination'));
  } else if (destDigits.length === 9 && !isValidRouting(destDigits)) {
    add('warning', 'IMMEDIATE_DESTINATION_CHECK', `Immediate Destination ${destDigits} fails the ABA routing check digit. Confirm it with your bank.`, ln, F('immediateDestination'));
  } else if (destDigits.length === 9 && dest[0] !== ' ') {
    add('warning', 'IMMEDIATE_DESTINATION_PAD', 'Immediate Destination is normally a space followed by the 9-digit routing number.', ln, F('immediateDestination'));
  }
  if (!h.immediateOrigin) add('error', 'IMMEDIATE_ORIGIN', 'Immediate Origin is blank.', ln, F('immediateOrigin'));
  if (!parseYYMMDD(h.raw.fileCreationDate)) add('error', 'FILE_DATE', `File Creation Date "${h.raw.fileCreationDate}" is not a valid YYMMDD date.`, ln, F('fileCreationDate'));
  const tm = h.raw.fileCreationTime;
  if (tm.trim() && !(/^\d{4}$/.test(tm) && Number(tm.slice(0, 2)) < 24 && Number(tm.slice(2)) < 60)) {
    add('error', 'FILE_TIME', `File Creation Time "${tm}" is not a valid HHMM time.`, ln, F('fileCreationTime'));
  }
  if (!/^[A-Z0-9]$/.test(h.raw.fileIdModifier)) add('error', 'FILE_ID_MODIFIER', `File ID Modifier "${h.raw.fileIdModifier}" must be an uppercase letter A–Z or digit 0–9.`, ln, F('fileIdModifier'));
  if (h.raw.recordSize !== '094') add('error', 'RECORD_SIZE', `Record Size must be "094" (found "${h.raw.recordSize}").`, ln, F('recordSize'));
  if (h.raw.blockingFactor !== '10') add('error', 'BLOCKING_FACTOR', `Blocking Factor must be "10" (found "${h.raw.blockingFactor}").`, ln, F('blockingFactor'));
  if (h.raw.formatCode !== '1') add('error', 'FORMAT_CODE', `Format Code must be "1" (found "${h.raw.formatCode}").`, ln, F('formatCode'));
  checkLowercase(h.raw, FILE_HEADER, ln, add);
}

function validateBatchHeader(batch, ln, add, result, opts) {
  const h = batch.header;
  const F = (k) => fieldDef(BATCH_HEADER, k);
  if (!SERVICE_CLASS_CODES[h.serviceClassCode]) add('error', 'SERVICE_CLASS', `Service Class Code "${h.raw.serviceClassCode}" is invalid (expected 200, 220, 225 or 280).`, ln, F('serviceClassCode'));
  if (!h.companyName) add('error', 'COMPANY_NAME', 'Company Name is blank.', ln, F('companyName'));
  if (!h.companyIdentification) add('error', 'COMPANY_ID', 'Company Identification is blank.', ln, F('companyIdentification'));
  if (!SEC_CODES[h.secCode]) add('error', 'SEC_CODE', `Standard Entry Class code "${h.raw.secCode}" is not recognised.`, ln, F('secCode'));
  else if (h.secCode === 'IAT') add('info', 'IAT_LIMITED', 'IAT (international) batches use different record layouts; only structural checks and control totals are validated for this batch.', ln, F('secCode'));
  if (!h.companyEntryDescription) add('error', 'ENTRY_DESCRIPTION', 'Company Entry Description is blank (e.g. PAYROLL, VENDOR PMT).', ln, F('companyEntryDescription'));

  const eff = parseYYMMDD(h.raw.effectiveEntryDate);
  if (!eff) {
    add('error', 'EFFECTIVE_DATE', `Effective Entry Date "${h.raw.effectiveEntryDate}" is not a valid YYMMDD date.`, ln, F('effectiveEntryDate'));
  } else {
    batch.effectiveDate = eff;
    const dow = eff.getUTCDay();
    if (dow === 0 || dow === 6) add('warning', 'EFFECTIVE_WEEKEND', `Effective Entry Date ${eff.toISOString().slice(0, 10)} falls on a weekend; it will settle on the next banking day.`, ln, F('effectiveEntryDate'));
    const fedHoliday = getFederalReserveHoliday(eff);
    if (fedHoliday) add('warning', 'EFFECTIVE_HOLIDAY', `Effective Entry Date ${eff.toISOString().slice(0, 10)} is a Federal Reserve banking holiday (${fedHoliday}); settlement will shift to the next banking day.`, ln, F('effectiveEntryDate'));
    const created = result.fileHeader ? parseYYMMDD(result.fileHeader.raw.fileCreationDate) : null;
    if (created && eff < created) add('warning', 'EFFECTIVE_PAST', `Effective Entry Date ${eff.toISOString().slice(0, 10)} is before the file creation date; the bank will treat it as stale-dated.`, ln, F('effectiveEntryDate'));
    const today = opts.today;
    if (today) {
      const t0 = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
      if (eff.getTime() < t0) add('warning', 'EFFECTIVE_BEFORE_TODAY', `Effective Entry Date ${eff.toISOString().slice(0, 10)} is in the past.`, ln, F('effectiveEntryDate'));
    }
  }
  if (h.raw.settlementDate.trim()) add('info', 'SETTLEMENT_DATE_SET', 'Settlement Date is filled in. It is normally left blank for the ACH operator to insert.', ln, F('settlementDate'));
  if (!/^[012]$/.test(h.raw.originatorStatusCode)) add('error', 'ORIGINATOR_STATUS', `Originator Status Code "${h.raw.originatorStatusCode}" must be 0, 1 or 2.`, ln, F('originatorStatusCode'));
  if (!/^\d{8}$/.test(h.raw.originatingDfi)) add('error', 'ODFI_ID', `Originating DFI Identification "${h.raw.originatingDfi}" must be 8 digits.`, ln, F('originatingDfi'));
  if (!/^\d{7}$/.test(h.raw.batchNumber)) add('error', 'BATCH_NUMBER', `Batch Number "${h.raw.batchNumber}" must be 7 digits.`, ln, F('batchNumber'));
  checkLowercase(h.raw, BATCH_HEADER, ln, add);
}

function validateEntry(e, batch, ln, add, layout, traceSeen) {
  const F = (k) => fieldDef(layout, k);
  const sec = batch.header.secCode;
  const tc = TRANSACTION_CODES[e.raw.transactionCode];
  e.tx = tc || null;
  if (!tc) {
    add('error', 'TRANSACTION_CODE', `Transaction Code "${e.raw.transactionCode}" is not valid.`, ln, F('transactionCode'));
  } else {
    if (batch.header.serviceClassCode === '220' && tc.direction === 'debit') add('error', 'DEBIT_IN_CREDIT_BATCH', `Debit entry (code ${e.transactionCode}) in a credits-only batch (service class 220).`, ln, F('transactionCode'));
    if (batch.header.serviceClassCode === '225' && tc.direction === 'credit') add('error', 'CREDIT_IN_DEBIT_BATCH', `Credit entry (code ${e.transactionCode}) in a debits-only batch (service class 225).`, ln, F('transactionCode'));
    if (DEBIT_ONLY_SEC.has(sec) && tc.direction === 'credit') add('error', 'CREDIT_NOT_ALLOWED', `${sec} entries must be debits, but transaction code ${e.transactionCode} is a credit.`, ln, F('transactionCode'));
    if (tc.kind === 'return') add('info', 'RETURN_CODE', `Transaction code ${e.transactionCode} is a return/NOC code, which is normally created by a receiving bank, not an originator.`, ln, F('transactionCode'));
  }

  const rdfi = e.raw.rdfiId;
  const cd = e.raw.checkDigit;
  if (!/^\d{8}$/.test(rdfi) || !/^\d$/.test(cd)) {
    add('error', 'RDFI_ID', `Receiving routing number "${rdfi}${cd}" must be 9 digits.`, ln, { ...F('rdfiId'), end: 12 });
  } else if (abaCheckDigit(rdfi) !== Number(cd)) {
    add('error', 'ROUTING_CHECK_DIGIT', `Routing number ${rdfi}${cd} fails the ABA check digit (expected ${abaCheckDigit(rdfi)}). This entry will be rejected.`, ln, { ...F('rdfiId'), end: 12, label: 'Routing Number' });
  }
  e.routing = `${rdfi}${cd}`;

  if (!e.dfiAccountNumber) add('error', 'ACCOUNT_BLANK', 'DFI Account Number is blank.', ln, F('dfiAccountNumber'));
  else if (/[^A-Za-z0-9 -]/.test(e.raw.dfiAccountNumber)) add('warning', 'ACCOUNT_CHARS', 'Account number contains unusual characters.', ln, F('dfiAccountNumber'));
  else if (/^\s/.test(e.raw.dfiAccountNumber)) add('warning', 'ACCOUNT_ALIGN', 'Account number should be left-justified.', ln, F('dfiAccountNumber'));

  if (!/^\d{10}$/.test(e.raw.amount)) {
    add('error', 'AMOUNT_FORMAT', `Amount "${e.raw.amount}" must be 10 digits (cents, zero-padded, no decimal point).`, ln, F('amount'));
    e.amountCents = NaN;
  } else {
    e.amountCents = Number(e.raw.amount);
    if (tc && (tc.kind === 'prenote' || tc.kind === 'zero') && e.amountCents !== 0) {
      add('error', 'PRENOTE_AMOUNT', `Transaction code ${e.transactionCode} (${tc.label}) must have a zero amount.`, ln, F('amount'));
    }
    if (tc && tc.kind === 'live' && e.amountCents === 0) add('warning', 'ZERO_AMOUNT', 'Live entry has a $0.00 amount.', ln, F('amount'));
  }

  if (!e.receiverName && sec !== 'IAT') add('warning', 'RECEIVER_NAME', 'Receiver name is blank.', ln, F('receiverName'));

  // SEC-specific field & compliance checks
  const disc = (e.raw.discretionaryData || '').trim().toUpperCase();
  if (sec === 'WEB' && disc !== 'R' && disc !== 'S') {
    add('warning', 'WEB_PAYMENT_TYPE', `WEB entries must set Payment Type Code "R" (recurring) or "S" (single) in Discretionary Data (found "${disc || 'blank'}").`, ln, F('discretionaryData'));
  } else if (sec === 'TEL' && disc !== 'R' && disc !== 'S') {
    add('warning', 'TEL_PAYMENT_TYPE', `TEL entries must set Payment Type Code "R" (recurring) or "S" (single) in Discretionary Data (found "${disc || 'blank'}").`, ln, F('discretionaryData'));
  } else if ((sec === 'POP' || sec === 'ARC' || sec === 'BOC') && !(e.identificationNumber || '').trim()) {
    add('warning', 'CHECK_SERIAL_MISSING', `${sec} entries require a Check Serial Number in the Identification field.`, ln, F('identificationNumber'));
  }

  if (!/^[01]$/.test(e.raw.addendaIndicator)) add('error', 'ADDENDA_INDICATOR', `Addenda Record Indicator "${e.raw.addendaIndicator}" must be 0 or 1.`, ln, F('addendaIndicator'));
  if (tc && tc.kind === 'zero' && e.raw.addendaIndicator !== '1') add('error', 'ZERO_NEEDS_ADDENDA', 'Zero-dollar remittance entries must carry an addenda record.', ln, F('addendaIndicator'));

  const trace = e.raw.traceNumber;
  if (!/^\d{15}$/.test(trace)) {
    add('error', 'TRACE_FORMAT', `Trace Number "${trace}" must be 15 digits.`, ln, F('traceNumber'));
  } else {
    if (/^\d{8}$/.test(batch.header.raw.originatingDfi) && trace.slice(0, 8) !== batch.header.raw.originatingDfi) {
      add('error', 'TRACE_ODFI', `Trace Number should start with the Originating DFI ID ${batch.header.raw.originatingDfi} (found ${trace.slice(0, 8)}).`, ln, F('traceNumber'));
    }
    const prevEntry = batch.entries[batch.entries.length - 2];
    if (prevEntry && /^\d{15}$/.test(prevEntry.raw.traceNumber) && trace <= prevEntry.raw.traceNumber) {
      add('error', 'TRACE_ORDER', 'Trace numbers must be in ascending order within a batch.', ln, F('traceNumber'));
    }
    if (traceSeen.has(trace)) add('error', 'TRACE_DUPLICATE', `Duplicate trace number ${trace} (also on line ${traceSeen.get(trace)}).`, ln, F('traceNumber'));
    else traceSeen.set(trace, ln);
  }
  checkLowercase(e.raw, layout, ln, add, ['dfiAccountNumber']);
}

function validateAddenda(a, entry, batch, ln, add, layout) {
  const F = (k) => fieldDef(layout, k);
  const sec = batch ? batch.header.secCode : '';
  const n = entry.addenda.length;
  if (entry.raw.addendaIndicator === '0') {
    add('error', 'UNEXPECTED_ADDENDA', 'Addenda record follows an entry whose Addenda Record Indicator is 0.', ln);
  }
  if (a.addendaTypeCode === '05') {
    if (n > 1 && SINGLE_ADDENDA_SEC.has(sec)) add('error', 'TOO_MANY_ADDENDA', `${sec} entries may carry only one addenda record.`, ln);
    if (toInt(a.addendaSequenceNumber) !== n) add('error', 'ADDENDA_SEQUENCE', `Addenda Sequence Number should be ${String(n).padStart(4, '0')} (found "${a.raw.addendaSequenceNumber}").`, ln, F('addendaSequenceNumber'));
    const expect = entry.raw.traceNumber.slice(8);
    if (a.raw.entryDetailSequenceNumber !== expect) add('error', 'ADDENDA_ENTRY_SEQ', `Entry Detail Sequence Number should be ${expect} (last 7 digits of the entry's trace number), found "${a.raw.entryDetailSequenceNumber}".`, ln, F('entryDetailSequenceNumber'));
  } else if (a.addendaTypeCode === '98' || a.addendaTypeCode === '99') {
    // returns / NOCs – keep checks light
  } else if (['02', '10', '11', '12', '13', '14', '15', '16', '17', '18'].includes(a.addendaTypeCode)) {
    if (sec !== 'IAT' && a.addendaTypeCode !== '02') add('warning', 'ADDENDA_TYPE_SEC', `Addenda type ${a.addendaTypeCode} is only used with IAT entries.`, ln);
  } else {
    add('error', 'ADDENDA_TYPE', `Addenda Type Code "${a.raw.addendaTypeCode}" is not recognised.`, ln, fieldDef(ADDENDA_GENERIC, 'addendaTypeCode'));
  }
  if (sec === 'CTX' && entry.numberOfAddenda && toInt(entry.numberOfAddenda) < n) {
    add('error', 'CTX_ADDENDA_COUNT', `CTX entry declares ${toInt(entry.numberOfAddenda)} addenda but more follow.`, ln);
  }
}

function validateBatchControl(batch, ln, add) {
  const c = batch.control;
  const h = batch.header;
  const F = (k) => fieldDef(BATCH_CONTROL, k);
  let count = 0, hash = 0, debit = 0, credit = 0;
  for (const e of batch.entries) {
    count += 1 + e.addenda.length;
    if (/^\d{8}$/.test(e.raw.rdfiId)) hash += Number(e.raw.rdfiId);
    if (Number.isFinite(e.amountCents) && e.tx) {
      if (e.tx.direction === 'debit') debit += e.amountCents; else credit += e.amountCents;
    }
    if (e.raw.addendaIndicator === '1' && e.addenda.length === 0) { /* reported elsewhere */ }
    if (h.secCode === 'CTX' && e.numberOfAddenda && toInt(e.numberOfAddenda) !== e.addenda.length) {
      add('error', 'CTX_ADDENDA_COUNT', `CTX entry declares ${toInt(e.numberOfAddenda)} addenda records but has ${e.addenda.length}.`, e.line, fieldDef(ENTRY_DETAIL_CTX, 'numberOfAddenda'));
    }
  }
  hash %= HASH_MOD;
  batch.computed = { entryAddendaCount: count, entryHash: hash, totalDebit: debit, totalCredit: credit, entryCount: batch.entries.length };

  if (batch.entries.length === 0) add('warning', 'EMPTY_BATCH', 'Batch contains no entries.', batch.line);
  if (c.serviceClassCode !== h.serviceClassCode) add('error', 'BC_SERVICE_CLASS', `Batch Control service class ${c.serviceClassCode} does not match the Batch Header (${h.serviceClassCode}).`, ln, F('serviceClassCode'));
  checkTotal(add, ln, F('entryAddendaCount'), c.raw.entryAddendaCount, count, 'BC_COUNT', 'Entry/Addenda Count', false);
  checkTotal(add, ln, F('entryHash'), c.raw.entryHash, hash, 'BC_HASH', 'Entry Hash', false);
  checkTotal(add, ln, F('totalDebit'), c.raw.totalDebit, debit, 'BC_DEBIT', 'Total Debit', true);
  checkTotal(add, ln, F('totalCredit'), c.raw.totalCredit, credit, 'BC_CREDIT', 'Total Credit', true);
  if (c.companyIdentification !== h.companyIdentification) add('error', 'BC_COMPANY_ID', `Batch Control Company Identification "${c.companyIdentification}" does not match the Batch Header ("${h.companyIdentification}").`, ln, F('companyIdentification'));
  if (c.raw.originatingDfi !== h.raw.originatingDfi) add('error', 'BC_ODFI', 'Batch Control Originating DFI does not match the Batch Header.', ln, F('originatingDfi'));
  if (c.raw.batchNumber !== h.raw.batchNumber) add('error', 'BC_BATCH_NUMBER', `Batch Control batch number ${c.raw.batchNumber} does not match the Batch Header (${h.raw.batchNumber}).`, ln, F('batchNumber'));
}

function validateFileControl(result, add) {
  const c = result.fileControl;
  const ln = c.line;
  const F = (k) => fieldDef(FILE_CONTROL, k);
  let count = 0, hash = 0, debit = 0, credit = 0;
  for (const b of result.batches) {
    if (!b.computed) continue;
    count += b.computed.entryAddendaCount;
    hash += b.computed.entryHash;
    debit += b.computed.totalDebit;
    credit += b.computed.totalCredit;
  }
  hash %= HASH_MOD;
  const recordLines = ln; // header..file control inclusive
  const totalLines = result.lineCount;
  const blocks = Math.ceil(recordLines / BLOCKING_FACTOR);
  result.computed = { batchCount: result.batches.length, blockCount: blocks, entryAddendaCount: count, entryHash: hash, totalDebit: debit, totalCredit: credit };

  checkTotal(add, ln, F('batchCount'), c.raw.batchCount, result.batches.length, 'FC_BATCH_COUNT', 'Batch Count', false);
  checkTotal(add, ln, F('blockCount'), c.raw.blockCount, blocks, 'FC_BLOCK_COUNT', 'Block Count', false);
  checkTotal(add, ln, F('entryAddendaCount'), c.raw.entryAddendaCount, count, 'FC_COUNT', 'Entry/Addenda Count', false);
  checkTotal(add, ln, F('entryHash'), c.raw.entryHash, hash, 'FC_HASH', 'Entry Hash', false);
  checkTotal(add, ln, F('totalDebit'), c.raw.totalDebit, debit, 'FC_DEBIT', 'Total Debit', true);
  checkTotal(add, ln, F('totalCredit'), c.raw.totalCredit, credit, 'FC_CREDIT', 'Total Credit', true);
  if (c.raw.reserved.trim()) add('warning', 'FC_RESERVED', 'Reserved area of the File Control record should be blank.', ln, F('reserved'));

  if (totalLines % BLOCKING_FACTOR !== 0) {
    add('warning', 'NOT_BLOCKED', `File has ${totalLines} records, which is not a multiple of 10. Many banks require padding with lines of 94 nines.`, ln);
  } else if (result.paddingLines >= BLOCKING_FACTOR) {
    add('warning', 'EXTRA_PADDING', 'File contains a full block or more of unnecessary padding lines.', ln);
  }
}

/**
 * Compare a control-record total with the computed value.
 * @param {boolean} money
 */
function checkTotal(add, ln, fd, rawValue, computed, code, label, money) {
  if (!isDigits(rawValue)) {
    add('error', `${code}_FORMAT`, `${label} "${rawValue}" must be numeric and zero-padded.`, ln, fd);
    return;
  }
  const v = Number(rawValue);
  if (v !== computed) {
    const fmt = (x) => (money ? formatMoney(x) : String(x));
    add('error', code, `${label} is ${fmt(v)} but the records add up to ${fmt(computed)}.`, ln, fd);
  }
}

/** Warn about lowercase letters in alphanumeric fields (some banks reject them). */
function checkLowercase(raw, layout, ln, add, skip = []) {
  for (const fd of layout) {
    if (fd.type !== 'AN' || skip.includes(fd.key)) continue;
    if (/[a-z]/.test(raw[fd.key])) {
      add('warning', 'LOWERCASE', `${fd.label} contains lowercase letters; some banks only accept uppercase.`, ln, fd);
      return; // one per record is enough
    }
  }
}

// ---------- summary ----------

function finalize(result) {
  const order = { error: 0, warning: 1, info: 2 };
  result.issues.sort((a, b) => (order[a.severity] - order[b.severity]) || ((a.line ?? 0) - (b.line ?? 0)));
  const errors = result.issues.filter((x) => x.severity === 'error').length;
  const warnings = result.issues.filter((x) => x.severity === 'warning').length;
  const infos = result.issues.filter((x) => x.severity === 'info').length;
  let entryCount = 0, addendaCount = 0, credit = 0, debit = 0, creditCount = 0, debitCount = 0, prenotes = 0;
  for (const b of result.batches) for (const e of b.entries) {
    entryCount++;
    addendaCount += e.addenda.length;
    if (e.tx && Number.isFinite(e.amountCents)) {
      if (e.tx.kind === 'prenote') prenotes++;
      if (e.tx.direction === 'credit') { credit += e.amountCents; creditCount++; } else { debit += e.amountCents; debitCount++; }
    }
  }
  result.summary = {
    status: errors ? 'fail' : warnings ? 'warn' : 'pass',
    errors, warnings, infos,
    batchCount: result.batches.length,
    entryCount, addendaCount, creditCount, debitCount, prenotes,
    totalCreditCents: credit,
    totalDebitCents: debit,
    netCents: credit - debit,
  };
  return result;
}

// ---------- exports ----------

/** @param {string} v */
const csvCell = (v) => {
  const s = String(v ?? '');
  // guard against spreadsheet formula injection
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * Entries as CSV.
 * @param {any} result
 * @param {{maskAccounts?: boolean}} [opts]
 */
export function entriesToCsv(result, opts = {}) {
  const head = ['Batch', 'Company', 'SEC', 'Effective Date', 'Line', 'Transaction Code', 'Type', 'Direction', 'Routing', 'Account', 'Amount', 'Receiver Name', 'Identification', 'Trace Number', 'Addenda'];
  const rows = [head];
  for (const b of result.batches) for (const e of b.entries) {
    rows.push([
      b.header.batchNumber, b.header.companyName, b.header.secCode,
      b.effectiveDate ? b.effectiveDate.toISOString().slice(0, 10) : b.header.effectiveEntryDate,
      e.line, e.transactionCode, e.tx ? e.tx.label : 'Unknown', e.tx ? e.tx.direction : '',
      e.routing, opts.maskAccounts ? maskAccount(e.dfiAccountNumber) : e.dfiAccountNumber,
      Number.isFinite(e.amountCents) ? (e.amountCents / 100).toFixed(2) : '',
      e.receiverName, e.identificationNumber, e.traceNumber,
      e.addenda.map((a) => a.paymentRelatedInfo || a.content || '').join(' | '),
    ]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Issues as CSV. @param {any} result */
export function issuesToCsv(result) {
  const rows = [['Severity', 'Line', 'Field', 'Positions', 'Code', 'Message']];
  for (const i of result.issues) rows.push([i.severity, i.line ?? '', i.field ?? '', i.start ? `${i.start}-${i.end}` : '', i.code, i.message]);
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
