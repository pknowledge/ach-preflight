// ACH (NACHA-formatted) fixed-width record layouts.
// Positions are 1-based and inclusive, matching how bank implementation guides
// describe the 94-character records. Field layouts are factual data formats,
// written from scratch here (no rulebook text is reproduced).

/** @typedef {{key:string,label:string,start:number,end:number,type:'N'|'AN'|'ID'|'DATE'|'TIME'|'AMOUNT'|'TTTTAAAA'}} FieldDef */

/** @param {string} key @param {string} label @param {number} start @param {number} end @param {FieldDef['type']} type */
const f = (key, label, start, end, type) => ({ key, label, start, end, type });

export const RECORD_LENGTH = 94;
export const BLOCKING_FACTOR = 10;

/** @type {FieldDef[]} */
export const FILE_HEADER = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('priorityCode', 'Priority Code', 2, 3, 'N'),
  f('immediateDestination', 'Immediate Destination', 4, 13, 'ID'),
  f('immediateOrigin', 'Immediate Origin', 14, 23, 'ID'),
  f('fileCreationDate', 'File Creation Date', 24, 29, 'DATE'),
  f('fileCreationTime', 'File Creation Time', 30, 33, 'TIME'),
  f('fileIdModifier', 'File ID Modifier', 34, 34, 'AN'),
  f('recordSize', 'Record Size', 35, 37, 'N'),
  f('blockingFactor', 'Blocking Factor', 38, 39, 'N'),
  f('formatCode', 'Format Code', 40, 40, 'N'),
  f('immediateDestinationName', 'Immediate Destination Name', 41, 63, 'AN'),
  f('immediateOriginName', 'Immediate Origin Name', 64, 86, 'AN'),
  f('referenceCode', 'Reference Code', 87, 94, 'AN'),
];

/** @type {FieldDef[]} */
export const BATCH_HEADER = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('serviceClassCode', 'Service Class Code', 2, 4, 'N'),
  f('companyName', 'Company Name', 5, 20, 'AN'),
  f('companyDiscretionaryData', 'Company Discretionary Data', 21, 40, 'AN'),
  f('companyIdentification', 'Company Identification', 41, 50, 'AN'),
  f('secCode', 'Standard Entry Class Code', 51, 53, 'AN'),
  f('companyEntryDescription', 'Company Entry Description', 54, 63, 'AN'),
  f('companyDescriptiveDate', 'Company Descriptive Date', 64, 69, 'AN'),
  f('effectiveEntryDate', 'Effective Entry Date', 70, 75, 'DATE'),
  f('settlementDate', 'Settlement Date (Julian)', 76, 78, 'AN'),
  f('originatorStatusCode', 'Originator Status Code', 79, 79, 'AN'),
  f('originatingDfi', 'Originating DFI Identification', 80, 87, 'TTTTAAAA'),
  f('batchNumber', 'Batch Number', 88, 94, 'N'),
];

/** Standard entry detail (PPD, CCD, WEB, TEL, and most others). @type {FieldDef[]} */
export const ENTRY_DETAIL = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('transactionCode', 'Transaction Code', 2, 3, 'N'),
  f('rdfiId', 'Receiving DFI Identification', 4, 11, 'TTTTAAAA'),
  f('checkDigit', 'Check Digit', 12, 12, 'N'),
  f('dfiAccountNumber', 'DFI Account Number', 13, 29, 'AN'),
  f('amount', 'Amount', 30, 39, 'AMOUNT'),
  f('identificationNumber', 'Identification Number', 40, 54, 'AN'),
  f('receiverName', 'Receiver Name', 55, 76, 'AN'),
  f('discretionaryData', 'Discretionary Data', 77, 78, 'AN'),
  f('addendaIndicator', 'Addenda Record Indicator', 79, 79, 'N'),
  f('traceNumber', 'Trace Number', 80, 94, 'N'),
];

/** CTX entry detail: name field is split to carry an addenda count. @type {FieldDef[]} */
export const ENTRY_DETAIL_CTX = [
  ...ENTRY_DETAIL.slice(0, 7),
  f('numberOfAddenda', 'Number of Addenda Records', 55, 58, 'N'),
  f('receiverName', 'Receiving Company Name', 59, 74, 'AN'),
  f('reserved', 'Reserved', 75, 76, 'AN'),
  ...ENTRY_DETAIL.slice(8),
];

/** Addenda type 05 (payment related information). @type {FieldDef[]} */
export const ADDENDA_05 = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('addendaTypeCode', 'Addenda Type Code', 2, 3, 'N'),
  f('paymentRelatedInfo', 'Payment Related Information', 4, 83, 'AN'),
  f('addendaSequenceNumber', 'Addenda Sequence Number', 84, 87, 'N'),
  f('entryDetailSequenceNumber', 'Entry Detail Sequence Number', 88, 94, 'N'),
];

/** Addenda type 98 (notification of change) / 99 (return) – common fields only. @type {FieldDef[]} */
export const ADDENDA_RETURN = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('addendaTypeCode', 'Addenda Type Code', 2, 3, 'N'),
  f('reasonCode', 'Return / Change Reason Code', 4, 6, 'AN'),
  f('originalTraceNumber', 'Original Entry Trace Number', 7, 21, 'N'),
  f('detail', 'Detail', 22, 79, 'AN'),
  f('traceNumber', 'Trace Number', 80, 94, 'N'),
];

/** Fallback for unknown addenda types. @type {FieldDef[]} */
export const ADDENDA_GENERIC = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('addendaTypeCode', 'Addenda Type Code', 2, 3, 'N'),
  f('content', 'Addenda Content', 4, 94, 'AN'),
];

/** @type {FieldDef[]} */
export const BATCH_CONTROL = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('serviceClassCode', 'Service Class Code', 2, 4, 'N'),
  f('entryAddendaCount', 'Entry/Addenda Count', 5, 10, 'N'),
  f('entryHash', 'Entry Hash', 11, 20, 'N'),
  f('totalDebit', 'Total Debit Entry Dollar Amount', 21, 32, 'AMOUNT'),
  f('totalCredit', 'Total Credit Entry Dollar Amount', 33, 44, 'AMOUNT'),
  f('companyIdentification', 'Company Identification', 45, 54, 'AN'),
  f('messageAuthenticationCode', 'Message Authentication Code', 55, 73, 'AN'),
  f('reserved', 'Reserved', 74, 79, 'AN'),
  f('originatingDfi', 'Originating DFI Identification', 80, 87, 'TTTTAAAA'),
  f('batchNumber', 'Batch Number', 88, 94, 'N'),
];

/** @type {FieldDef[]} */
export const FILE_CONTROL = [
  f('recordType', 'Record Type Code', 1, 1, 'N'),
  f('batchCount', 'Batch Count', 2, 7, 'N'),
  f('blockCount', 'Block Count', 8, 13, 'N'),
  f('entryAddendaCount', 'Entry/Addenda Count', 14, 21, 'N'),
  f('entryHash', 'Entry Hash', 22, 31, 'N'),
  f('totalDebit', 'Total Debit Entry Dollar Amount', 32, 43, 'AMOUNT'),
  f('totalCredit', 'Total Credit Entry Dollar Amount', 44, 55, 'AMOUNT'),
  f('reserved', 'Reserved', 56, 94, 'AN'),
];

export const RECORD_NAMES = {
  '1': 'File Header',
  '5': 'Batch Header',
  '6': 'Entry Detail',
  '7': 'Addenda',
  '8': 'Batch Control',
  '9': 'File Control',
};

/**
 * Choose the layout used to describe a given raw line (for the raw viewer).
 * @param {string} line
 * @param {string} [secCode]
 * @returns {FieldDef[] | null}
 */
export function layoutForLine(line, secCode) {
  const t = line[0];
  if (t === '1') return FILE_HEADER;
  if (t === '5') return BATCH_HEADER;
  if (t === '6') return secCode === 'CTX' ? ENTRY_DETAIL_CTX : ENTRY_DETAIL;
  if (t === '7') {
    const at = line.slice(1, 3);
    if (at === '05') return ADDENDA_05;
    if (at === '98' || at === '99') return ADDENDA_RETURN;
    return ADDENDA_GENERIC;
  }
  if (t === '8') return BATCH_CONTROL;
  if (t === '9') return /^9+$/.test(line) ? null : FILE_CONTROL;
  return null;
}

/**
 * Slice fields out of a record.
 * @param {string} line
 * @param {FieldDef[]} layout
 * @returns {Record<string,string>} raw (untrimmed) field values
 */
export function extract(line, layout) {
  /** @type {Record<string,string>} */
  const out = {};
  for (const fd of layout) out[fd.key] = line.slice(fd.start - 1, fd.end);
  return out;
}

/** @param {FieldDef[]} layout @param {string} key */
export function fieldDef(layout, key) {
  return layout.find((x) => x.key === key);
}
