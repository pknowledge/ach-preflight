// Builds realistic ACH sample files with correct control totals.
// Used by the tests and by `npm run samples` to write files into /samples.

import { abaCheckDigit } from '../src/core/ach.js';

const pad = (s, n) => String(s).padEnd(n, ' ').slice(0, n);
const zp = (v, n) => String(v).padStart(n, '0').slice(-n);

/**
 * @typedef {{tc:string, routing8:string, account:string, cents:number, id?:string, name:string, addenda?:string[]}} EntrySpec
 * @typedef {{serviceClass:string, company:string, companyId:string, sec:string, desc:string, effective:string, entries:EntrySpec[]}} BatchSpec
 */

/**
 * @param {{destRouting:string, originId:string, destName:string, originName:string, created:string, time?:string, odfi8:string, batches:BatchSpec[]}} spec
 * @returns {string[]} 94-char records (padded to a multiple of 10)
 */
export function buildAch(spec) {
  const out = [];
  out.push(
    '1' + '01' + ' ' + spec.destRouting + pad(spec.originId, 10) + spec.created + (spec.time ?? '0915') +
    'A' + '094' + '10' + '1' + pad(spec.destName, 23) + pad(spec.originName, 23) + pad('', 8),
  );
  let fileCount = 0, fileHash = 0, fileDebit = 0, fileCredit = 0, seq = 0;
  spec.batches.forEach((b, bi) => {
    const batchNo = zp(bi + 1, 7);
    out.push(
      '5' + b.serviceClass + pad(b.company, 16) + pad('', 20) + pad(b.companyId, 10) + b.sec + pad(b.desc, 10) +
      pad('', 6) + b.effective + '   ' + '1' + spec.odfi8 + batchNo,
    );
    let count = 0, hash = 0, debit = 0, credit = 0;
    for (const e of b.entries) {
      seq++;
      const trace = spec.odfi8 + zp(seq, 7);
      const addenda = e.addenda ?? [];
      out.push(
        '6' + e.tc + e.routing8 + abaCheckDigit(e.routing8) + pad(e.account, 17) + zp(e.cents, 10) +
        pad(e.id ?? '', 15) + pad(e.name, 22) + '  ' + (addenda.length ? '1' : '0') + trace,
      );
      count++;
      hash += Number(e.routing8);
      const d = Number(e.tc[1]);
      if (d >= 5) debit += e.cents; else credit += e.cents;
      addenda.forEach((text, ai) => {
        out.push('7' + '05' + pad(text, 80) + zp(ai + 1, 4) + zp(seq, 7));
        count++;
      });
    }
    hash %= 1e10;
    out.push(
      '8' + b.serviceClass + zp(count, 6) + zp(hash, 10) + zp(debit, 12) + zp(credit, 12) + pad(b.companyId, 10) +
      pad('', 19) + pad('', 6) + spec.odfi8 + batchNo,
    );
    fileCount += count; fileHash += hash; fileDebit += debit; fileCredit += credit;
  });
  const recs = out.length + 1;
  const blocks = Math.ceil(recs / 10);
  out.push(
    '9' + zp(spec.batches.length, 6) + zp(blocks, 6) + zp(fileCount, 8) + zp(fileHash % 1e10, 10) +
    zp(fileDebit, 12) + zp(fileCredit, 12) + pad('', 39),
  );
  while (out.length % 10 !== 0) out.push('9'.repeat(94));
  return out;
}

/** Clean payroll + vendor file that should pass with zero errors. */
export function validPayrollSpec() {
  return {
    destRouting: '021000021', // JPMorgan Chase (public routing number)
    originId: '1234567890',
    destName: 'JPMORGAN CHASE',
    originName: 'ACME WIDGETS INC',
    created: '261127',
    odfi8: '02100002',
    batches: [
      {
        serviceClass: '220', company: 'ACME WIDGETS INC', companyId: '1234567890', sec: 'PPD', desc: 'PAYROLL', effective: '261201',
        entries: [
          { tc: '22', routing8: '02100002', account: '000123456789', cents: 245075, id: 'EMP0001', name: 'JANE DOE' },
          { tc: '22', routing8: '11100061', account: '9876543210', cents: 198320, id: 'EMP0002', name: 'JOHN SMITH' },
          { tc: '32', routing8: '32107078', account: '55500011', cents: 312500, id: 'EMP0003', name: 'MARIA GARCIA' },
          { tc: '22', routing8: '07100001', account: '44400022', cents: 87645, id: 'EMP0004', name: 'WEI CHEN' },
          { tc: '23', routing8: '12100035', account: '33300077', cents: 0, id: 'EMP0005', name: 'AISHA KHAN' },
        ],
      },
      {
        serviceClass: '200', company: 'ACME WIDGETS INC', companyId: '1234567890', sec: 'CCD', desc: 'VENDOR PMT', effective: '261201',
        entries: [
          { tc: '22', routing8: '02600959', account: '7788990011', cents: 1250000, id: 'INV-20931', name: 'GLOBEX SUPPLY CO', addenda: ['INV 20931 NET30 PO 4471'] },
          { tc: '27', routing8: '02100002', account: '000999888777', cents: 1250000, id: 'OFFSET', name: 'ACME WIDGETS OPERATING' },
        ],
      },
    ],
  };
}

/** A file with a realistic mix of mistakes. */
export function brokenFileLines() {
  const lines = buildAch(validPayrollSpec());
  const set = (i, pos, text) => {
    const l = lines[i];
    lines[i] = l.slice(0, pos - 1) + text + l.slice(pos - 1 + text.length);
  };
  // line 4 (index 3): JOHN SMITH -> corrupt routing check digit
  set(3, 12, String((Number(lines[3][11]) + 1) % 10));
  // line 5 (index 4): MARIA GARCIA -> amount changed after totals were computed (control totals now wrong)
  set(4, 30, '0000312600');
  // line 7 (index 6): prenote with a non-zero amount
  set(6, 30, '0000000100');
  // trailing spaces stripped from a record (common Excel/Notepad issue)
  lines[0] = lines[0].replace(/\s+$/, '');
  // lowercase name
  set(5, 55, 'Wei Chen');
  return lines;
}
