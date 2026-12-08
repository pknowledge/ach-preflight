import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeAch, abaCheckDigit, isValidRouting, entriesToCsv, formatMoney, maskAccount, getFederalReserveHoliday } from '../src/core/ach.js';
import { autoFixAch, parseCsv, csvToAch, mergeAchFiles, reverseAchFile, checkReversalEligibility, assessBatchRisk, reconcileAchFiles, remapCsvRows, updateAchEntry, addAchEntry, updateAchRawLine, deleteAchEntry, buildPrenoteBatch, pain001ToAch, achToPain001, extractReturnsAndNocs, exceptionsToCsv, buildReturnOrNocFile, toAsciiSafe, SAMPLE_CSV } from '../src/core/ach-tools.js';
import { lookupAbaDirectory, parseFedAchDir, validateBankAccount } from '../src/core/fedach.js';
import { appendAuditEvent, verifyAuditChain, auditToCsv } from '../src/core/audit.js';
import { summarizeReleases } from '../scripts/download-stats.mjs';
import { verifyLicenseKey, getTierEntitlements, hasEntitlement, toBase64Url } from '../src/core/license.js';
import { RETURN_REASON_CODES } from '../src/core/codes.js';
import { encryptVault, decryptVault, DEMO_PAYEES } from '../src/core/vault.js';
import { buildAch, validPayrollSpec, brokenFileLines } from '../scripts/sample-builder.js';

const codes = (r, sev) => r.issues.filter((i) => !sev || i.severity === sev).map((i) => i.code);

test('ABA check digit', () => {
  assert.equal(abaCheckDigit('02100002'), 1);
  assert.ok(isValidRouting('021000021'));
  assert.ok(isValidRouting('011000015'));
  assert.ok(!isValidRouting('021000022'));
});

test('valid payroll file passes with no errors or warnings', () => {
  const text = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const r = analyzeAch(text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.deepEqual(codes(r, 'warning'), []);
  assert.equal(r.summary.status, 'pass');
  assert.equal(r.summary.batchCount, 2);
  assert.equal(r.summary.entryCount, 7);
  assert.equal(r.summary.addendaCount, 1);
  assert.equal(r.summary.totalCreditCents, 245075 + 198320 + 312500 + 87645 + 1250000);
  assert.equal(r.summary.totalDebitCents, 1250000);
  assert.equal(r.lines.length % 10, 0);
});

test('LF-only and unbroken files parse identically', () => {
  const lines = buildAch(validPayrollSpec());
  for (const text of [lines.join('\n'), lines.join('')]) {
    const r = analyzeAch(text);
    assert.equal(r.summary.errors, 0, JSON.stringify(r.issues));
    assert.equal(r.summary.entryCount, 7);
  }
});

test('broken file reports the expected problems', () => {
  const r = analyzeAch(brokenFileLines().join('\r\n'));
  const e = codes(r, 'error');
  assert.ok(e.includes('ROUTING_CHECK_DIGIT'), 'routing check digit');
  assert.ok(e.includes('PRENOTE_AMOUNT'), 'prenote amount');
  assert.ok(e.includes('LINE_LENGTH'), 'stripped trailing spaces');
  assert.ok(e.includes('BC_CREDIT'), 'batch credit total mismatch');
  assert.ok(e.includes('FC_CREDIT'), 'file credit total mismatch');
  assert.ok(codes(r, 'warning').includes('LOWERCASE'));
  assert.equal(r.summary.status, 'fail');
  // the routing error points at the right line and columns
  const rt = r.issues.find((i) => i.code === 'ROUTING_CHECK_DIGIT');
  assert.equal(rt.line, 4);
  assert.equal(rt.start, 4);
  assert.equal(rt.end, 12);
});

test('structural errors', () => {
  const lines = buildAch(validPayrollSpec());
  // remove the first batch control record
  const idx = lines.findIndex((l) => l[0] === '8');
  const r = analyzeAch(lines.filter((_, i) => i !== idx).join('\n'));
  assert.ok(codes(r, 'error').includes('MISSING_BATCH_CONTROL'));

  const r2 = analyzeAch('hello world');
  assert.ok(codes(r2, 'error').includes('NO_FILE_HEADER'));
  assert.ok(codes(r2, 'error').includes('NO_FILE_CONTROL'));

  const r3 = analyzeAch('');
  assert.ok(codes(r3, 'error').includes('EMPTY'));
});

test('debit inside a credits-only batch, duplicate trace and service class mismatch', () => {
  const spec = validPayrollSpec();
  spec.batches[0].entries[1].tc = '27';
  const lines = buildAch(spec);
  // duplicate trace: copy trace of entry 1 into entry 2
  lines[3] = lines[3].slice(0, 79) + lines[2].slice(79);
  const r = analyzeAch(lines.join('\n'));
  const e = codes(r, 'error');
  assert.ok(e.includes('DEBIT_IN_CREDIT_BATCH'));
  assert.ok(e.includes('TRACE_DUPLICATE'));
  assert.ok(e.includes('TRACE_ORDER'));
});

test('missing addenda and addenda sequence checks', () => {
  const lines = buildAch(validPayrollSpec());
  const ai = lines.findIndex((l) => l[0] === '7');
  const bad = [...lines];
  bad[ai] = bad[ai].slice(0, 83) + '0002' + bad[ai].slice(87);
  const r = analyzeAch(bad.join('\n'));
  assert.ok(codes(r, 'error').includes('ADDENDA_SEQUENCE'));

  const removed = lines.filter((_, i) => i !== ai);
  const r2 = analyzeAch(removed.join('\n'));
  assert.ok(codes(r2, 'error').includes('ADDENDA_MISSING'));
});

test('weekend effective date and BOM warnings', () => {
  const spec = validPayrollSpec();
  spec.batches[0].effective = '261128'; // Saturday 2026-11-28
  const r = analyzeAch('\uFEFF' + buildAch(spec).join('\n'));
  const w = codes(r, 'warning');
  assert.ok(w.includes('EFFECTIVE_WEEKEND'));
  assert.ok(w.includes('BOM'));
});

test('possible duplicate payments are flagged', () => {
  const spec = validPayrollSpec();
  spec.batches[0].entries.push({ ...spec.batches[0].entries[0] });
  const r = analyzeAch(buildAch(spec).join('\n'));
  assert.ok(codes(r, 'warning').includes('POSSIBLE_DUPLICATE'));
});

test('CSV export masks accounts and blocks formula injection', () => {
  const spec = validPayrollSpec();
  spec.batches[0].entries[0].name = '=HYPERLINK(X)';
  const r = analyzeAch(buildAch(spec).join('\n'));
  const csv = entriesToCsv(r, { maskAccounts: true });
  assert.ok(csv.includes("'=HYPERLINK(X)"));
  assert.ok(!csv.includes('000123456789'));
  assert.ok(csv.includes('6789'));
});

test('helpers', () => {
  assert.equal(formatMoney(123456789), '$1,234,567.89');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(maskAccount('000123456789'), '••••••••6789');
});

test('large file performance (50,000 entries under 1.5s)', () => {
  const spec = validPayrollSpec();
  const base = spec.batches[0].entries[0];
  spec.batches = [{ ...spec.batches[0], entries: Array.from({ length: 50_000 }, (_, i) => ({ ...base, account: String(100000 + i), cents: 1000 + i })) }];
  const text = buildAch(spec).join('\n');
  const t0 = performance.now();
  const r = analyzeAch(text);
  const ms = performance.now() - t0;
  assert.equal(r.summary.errors, 0);
  assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms`);
});

test('autoFixAch repairs lengths, lowercase, control totals, and padding while leaving bad routing/prenote for human review', () => {
  const broken = '\uFEFF' + brokenFileLines().join('\n');
  const fixed = autoFixAch(broken);
  assert.ok(fixed.changed);
  assert.ok(fixed.fixes.length >= 4);
  const r = analyzeAch(fixed.text);
  const errs = codes(r, 'error');
  const warns = codes(r, 'warning');
  assert.ok(!errs.includes('LINE_LENGTH'));
  assert.ok(!errs.includes('BC_CREDIT'));
  assert.ok(!errs.includes('FC_CREDIT'));
  assert.ok(!warns.includes('LOWERCASE'));
  assert.ok(!warns.includes('BOM'));
  // Human-review errors must NOT be silently altered
  assert.ok(errs.includes('ROUTING_CHECK_DIGIT'));
  assert.ok(errs.includes('PRENOTE_AMOUNT'));
  assert.equal(r.lines.length % 10, 0);

  // Already-clean file should report changed === false
  const clean = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  assert.equal(autoFixAch(clean).changed, false);
});

test('csvToAch generates a clean valid ACH file (unbalanced and balanced)', () => {
  const { headers, rows } = parseCsv(SAMPLE_CSV);
  assert.equal(headers.length, 7);
  assert.equal(rows.length, 5);
  const map = { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: 4, idCol: 5, addendaCol: 6 };
  const baseCfg = {
    destRouting: '021000021',
    destName: 'JPMORGAN CHASE',
    originId: '1234567890',
    originName: 'ACME WIDGETS INC',
    companyName: 'ACME WIDGETS INC',
    companyId: '1234567890',
    secCode: 'PPD',
    entryDesc: 'PAYROLL',
    createdDate: '261127',
    effectiveDate: '2026-12-15',
  };

  const unbalanced = csvToAch(rows, map, baseCfg);
  assert.deepEqual(unbalanced.errors, []);
  const r1 = analyzeAch(unbalanced.text);
  assert.deepEqual(codes(r1, 'error'), []);
  assert.deepEqual(codes(r1, 'warning'), []);
  assert.equal(r1.summary.entryCount, 5);
  assert.equal(r1.summary.addendaCount, 1);

  const balanced = csvToAch(rows, map, { ...baseCfg, balancedOffset: true, offsetAccount: '000999888777' });
  assert.deepEqual(balanced.errors, []);
  const r2 = analyzeAch(balanced.text);
  assert.deepEqual(codes(r2, 'error'), []);
  assert.equal(r2.summary.entryCount, 6);
  assert.equal(r2.summary.totalCreditCents, r2.summary.totalDebitCents);
});

test('csvToAch catches bad routing check digits', () => {
  const { rows } = parseCsv('Name,Routing,Account,Amount\nBOB,021000022,12345,50.00');
  const res = csvToAch(rows, { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: -1, idCol: -1, addendaCol: -1 }, {
    destRouting: '021000021',
    destName: 'CHASE',
    originId: '1234567890',
    originName: 'ACME',
    companyName: 'ACME',
    companyId: '1234567890',
    secCode: 'PPD',
    entryDesc: 'PAYROLL',
    effectiveDate: '2026-12-01',
  });
  assert.ok(res.errors.some((e) => e.includes('Invalid routing number')));
});

test('vault encrypts and decrypts payees with AES-256-GCM and rejects wrong passphrase', async () => {
  const payload = { payees: DEMO_PAYEES, updatedAt: '2026-12-01T00:00:00Z' };
  const encrypted = await encryptVault(payload, 'correct-horse-battery');
  assert.ok(!encrypted.includes('000123456789'));
  assert.ok(!encrypted.includes('JANE DOE'));

  const decrypted = await decryptVault(encrypted, 'correct-horse-battery');
  assert.equal(decrypted.payees.length, DEMO_PAYEES.length);
  assert.equal(decrypted.payees[0].account, '000123456789');

  await assert.rejects(() => decryptVault(encrypted, 'wrong-passphrase'), /Incorrect passphrase/);
  assert.equal(JSON.parse(encrypted).v, 2);
  assert.equal(JSON.parse(encrypted).iter, 600_000);
});

test('project envelopes are purpose-bound and require a strong passphrase', async () => {
  const payload = { activeId: 'p1', projects: [{ id: 'p1', recipients: [{ account: '123456789' }] }] };
  const encrypted = await encryptVault(payload, 'correct-horse-battery', { purpose: 'projects' });
  assert.deepEqual(await decryptVault(encrypted, 'correct-horse-battery', { purpose: 'projects' }), payload);
  await assert.rejects(() => decryptVault(encrypted, 'correct-horse-battery', { purpose: 'vault' }), /different purpose/);
  await assert.rejects(() => encryptVault(payload, 'short-pass', { purpose: 'projects', allowLegacyPassphrase: true }), /at least 12 characters/);
});

test('legacy v1 vault envelopes remain decryptable for migration', async () => {
  const passphrase = 'old-pass';
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const base = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 200_000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt'],
  );
  const bytesToB64 = (bytes) => Buffer.from(bytes).toString('base64');
  const payload = { payees: [{ id: 'legacy', account: '123456789' }] };
  const cipher = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload))));
  const legacy = JSON.stringify({ v: 1, alg: 'PBKDF2-SHA256-AES-256-GCM', iter: 200_000, salt: bytesToB64(salt), iv: bytesToB64(iv), ct: bytesToB64(cipher) });
  assert.deepEqual(await decryptVault(legacy, passphrase), payload);
});

test('mergeAchFiles combines two valid files and renumbers batches cleanly', () => {
  const f1 = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const spec2 = validPayrollSpec();
  // give spec2 unique trace prefix so there are no duplicate traces
  spec2.odfi8 = '12100035';
  const f2 = buildAch(spec2).join('\r\n') + '\r\n';

  const merged = mergeAchFiles([f1, f2]);
  assert.deepEqual(merged.errors, []);
  assert.equal(merged.batchCount, 4);
  const r = analyzeAch(merged.text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.equal(r.summary.batchCount, 4);
  assert.equal(r.summary.entryCount, 14);
});

test('reverseAchFile flips credits and debits and sets REVERSAL description', () => {
  const f1 = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const rev = reverseAchFile(f1);
  assert.equal(rev.flippedCount, 7);
  const r = analyzeAch(rev.text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.equal(r.batches[0].header.companyEntryDescription, 'REVERSAL');
  assert.equal(r.batches[0].header.serviceClassCode, '225');
  assert.equal(r.summary.totalDebitCents, 245075 + 198320 + 312500 + 87645 + 1250000);
  assert.equal(r.summary.totalCreditCents, 1250000);
  assert.equal(RETURN_REASON_CODES.R01, 'Insufficient funds');
  assert.equal(RETURN_REASON_CODES.C01, 'NOC: Incorrect DFI account number');
});

test('updateAchEntry fixes broken routing & prenote and deleteAchEntry removes duplicates cleanly', () => {
  const fixed1 = autoFixAch(brokenFileLines().join('\r\n'));
  // Line 4 has bad routing 111000615 -> fix to 111000614; Line 7 has prenote $1.00 -> fix to 0
  const u1 = updateAchEntry(fixed1.text, 4, { routing: '111000614' });
  assert.equal(u1.error, undefined);
  const u2 = updateAchEntry(u1.text, 7, { amountCents: 0 });
  assert.equal(u2.error, undefined);
  const r1 = analyzeAch(u2.text);
  assert.deepEqual(codes(r1, 'error'), []);
  assert.equal(r1.summary.status, 'pass');

  // Delete entry on line 10 (which also has an addenda on line 11)
  const del = deleteAchEntry(u2.text, 10);
  const r2 = analyzeAch(del.text);
  assert.deepEqual(codes(r2, 'error'), []);
  assert.equal(r2.summary.entryCount, 6);
  assert.equal(r2.summary.addendaCount, 0);

  // deleteAchEntry must not silently alter unrelated lowercase warnings on other lines
  const withLower = deleteAchEntry(brokenFileLines().join('\r\n'), 3);
  const r3 = analyzeAch(withLower.text);
  assert.ok(codes(r3, 'warning').includes('LOWERCASE'));
});

test('buildPrenoteBatch generates $0.00 prenote verification entries', () => {
  const rows = [
    ['JANE DOE', '021000021', '000123456789', '2450.75', 'credit', 'EMP1', ''],
    ['MARIA GARCIA', '321070780', '55500011', '3125.00', 'savings credit', 'EMP2', ''],
  ];
  const res = buildPrenoteBatch(rows, {
    destRouting: '021000021', destName: 'CHASE', originId: '1234567890', originName: 'ACME',
    companyName: 'ACME', companyId: '1234567890', secCode: 'PPD', effectiveDate: '2026-12-02',
  });
  assert.deepEqual(res.errors, []);
  const r = analyzeAch(res.text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.equal(r.summary.prenotes, 2);
  assert.equal(r.summary.totalCreditCents, 0);
  assert.equal(r.batches[0].header.companyEntryDescription, 'PRENOTE');
});

test('verifyLicenseKey validates Ed25519 offline keys and rejects tampered keys', async () => {
  const kp = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubB64 = toBase64Url(new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', kp.publicKey)));
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify({ email: 'cfo@acme.com', tier: 'pro', seats: 1, issuedAt: '2026-12-01' })));
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(payloadB64)));
  const validKey = `ACHP-${payloadB64}.${toBase64Url(sig)}`;

  const ok = await verifyLicenseKey(validKey, pubB64);
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.email, 'cfo@acme.com');

  const tamperedSig = new Uint8Array(sig);
  tamperedSig[0] ^= 0xff;
  const bad = await verifyLicenseKey(`ACHP-${payloadB64}.${toBase64Url(tamperedSig)}`, pubB64);
  assert.equal(bad.valid, false);
});

test('toAsciiSafe and autoFixAch sanitize German/European accents to valid 7-bit ASCII', () => {
  assert.equal(toAsciiSafe('Berglunds Snabbköp & Müller Straße'), 'Berglunds Snabbkop & Muller Strasse');
  const { rows } = parseCsv('Name,Routing,Account,Amount\nMüller GmbH,021000021,123456,100.00');
  const gen = csvToAch(rows, { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: -1, idCol: -1, addendaCol: -1 }, {
    destRouting: '021000021', destName: 'CHASE', originId: '1234567890', originName: 'ACME',
    companyName: 'ACME', companyId: '1234567890', secCode: 'CCD', entryDesc: 'PURCHASE',
    createdDate: '261127', effectiveDate: '2026-12-15',
  });
  assert.deepEqual(gen.errors, []);
  const r = analyzeAch(gen.text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.equal(r.batches[0].entries[0].receiverName, 'MULLER GMBH');
});

test('pain001ToAch and achToPain001 convert ISO 20022 US ACH XML cleanly', () => {
  const sampleXml = `<?xml version="1.0" encoding="UTF-8" ?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>MSG-001</MsgId>
      <CreDtTm>2026-12-06T12:00:00Z</CreDtTm>
      <NbOfTxs>1</NbOfTxs>
      <CtrlSum>510.24</CtrlSum>
      <InitgPty><Id><OrgId><Othr><Id>1234567890</Id></Othr></OrgId></Id></InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>BATCH-1</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <PmtTpInf>
        <LclInstrm><Cd>CCD</Cd></LclInstrm>
        <CtgyPurp><Prtry>BILLPYMENT</Prtry></CtgyPurp>
      </PmtTpInf>
      <ReqdExctnDt>2026-12-15</ReqdExctnDt>
      <Dbtr>
        <Nm>ACME CORP</Nm>
        <Id><OrgId><Othr><Id>1234567890</Id></Othr></OrgId></Id>
      </Dbtr>
      <DbtrAgt><FinInstnId><ClrSysMmbId><ClrSysId><Cd>USABA</Cd></ClrSysId><MmbId>021000021</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>
      <CdtTrfTxInf>
        <PmtId><EndToEndId>E2E-1001</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="USD">510.24</InstdAmt></Amt>
        <CdtrAgt><FinInstnId><ClrSysMmbId><ClrSysId><Cd>USABA</Cd></ClrSysId><MmbId>011000015</MmbId></ClrSysMmbId></FinInstnId></CdtrAgt>
        <Cdtr><Nm>SUPPLIER CO</Nm></Cdtr>
        <CdtrAcct><Id><Othr><Id>987654321</Id></Othr></Id><Tp><Cd>CACC</Cd></Tp></CdtrAcct>
      </CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;

  const conv = pain001ToAch(sampleXml);
  assert.deepEqual(conv.errors, []);
  const r = analyzeAch(conv.text);
  assert.deepEqual(codes(r, 'error'), []);
  assert.equal(r.batches[0].header.secCode, 'CCD');
  assert.equal(r.batches[0].header.companyEntryDescription, 'BILLPYMENT');
  assert.equal(r.batches[0].entries[0].amountCents, 51024);
  assert.equal(r.batches[0].entries[0].receiverName, 'SUPPLIER CO');

  const xmlOut = achToPain001(r, { fileName: 'txb-batch.ach', maskAccounts: false });
  assert.match(xmlOut, /urn:iso:std:iso:20022:tech:xsd:pain\.001\.001\.03/);
  assert.match(xmlOut, /<Cd>USABA<\/Cd>/);
  assert.match(xmlOut, /<InstdAmt Ccy="USD">510\.24<\/InstdAmt>/);
  const roundTrip = pain001ToAch(xmlOut);
  assert.deepEqual(roundTrip.errors, []);
});

test('addAchEntry appends a new entry and updates batch & file totals', () => {
  const valid = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const before = analyzeAch(valid);
  const res = addAchEntry(valid, {
    transactionCode: '22',
    routing: '021000021',
    account: '555666777',
    amountCents: 25000,
    receiverName: 'JANE NEW',
    identificationNumber: 'EMP99',
  });
  assert.equal(res.error, undefined);
  const after = analyzeAch(res.text);
  assert.deepEqual(codes(after, 'error'), []);
  assert.equal(after.batches[0].entries.length, before.batches[0].entries.length + 1);
  assert.equal(after.batches[0].entries.at(-1).receiverName, 'JANE NEW');
  assert.equal(after.batches[0].entries.at(-1).amountCents, 25000);
});

test('updateAchRawLine updates fields on any line and recalculates totals', () => {
  const valid = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const res = updateAchRawLine(valid, 3, [
    { start: 13, end: 29, value: '9988776655', padChar: ' ', align: 'left' },
    { start: 30, end: 39, value: '12345', padChar: '0', align: 'right' },
  ]);
  assert.equal(res.error, undefined);
  const after = analyzeAch(res.text);
  assert.deepEqual(codes(after, 'error'), []);
  assert.equal(after.batches[0].entries[0].dfiAccountNumber, '9988776655');
  assert.equal(after.batches[0].entries[0].amountCents, 12345);
});

test('RETURN_REASON_CODES covers R01-R85 & C01-C13 and license entitlements enforce expiration & tiers', async () => {
  assert.ok(RETURN_REASON_CODES.R18);
  assert.ok(RETURN_REASON_CODES.R85);
  assert.ok(RETURN_REASON_CODES.C04);
  assert.ok(RETURN_REASON_CODES.C13);

  assert.equal(hasEntitlement('basic', 'vault'), false);
  assert.equal(hasEntitlement('pro', 'vault'), true);
  assert.equal(getTierEntitlements('basic').maxBatchEntries, 500);

  const kp = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubB64 = toBase64Url(new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', kp.publicKey)));
  const signPayload = async (obj) => {
    const pB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
    const sig = new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(pB64)));
    return `ACHP-${pB64}.${toBase64Url(sig)}`;
  };

  const expiredKey = await signPayload({ email: 'a@b.com', tier: 'pro', seats: 1, issuedAt: '2025-01-01', expiresAt: '2025-12-31' });
  const expRes = await verifyLicenseKey(expiredKey, pubB64, new Date('2026-12-06T00:00:00Z'));
  assert.equal(expRes.valid, false);
  assert.equal(expRes.expired, true);

  const validBasic = await signPayload({ email: 'a@b.com', tier: 'basic', seats: 2, issuedAt: '2026-12-01', expiresAt: '2027-12-31' });
  const okRes = await verifyLicenseKey(validBasic, pubB64, new Date('2026-12-06T00:00:00Z'));
  assert.equal(okRes.valid, true);
  assert.equal(okRes.entitlements.maxBatchEntries, 500);
});

test('extractReturnsAndNocs parses NOC (98) and Return (99), matches Payee Vault, and exports safe CSV', () => {
  const pad = (s, n) => String(s ?? '').padEnd(n, ' ').slice(0, n);
  const n9 = '9'.repeat(94);
  const sampleRet = [
    '101 021000021 1234567892612071200A094101' + pad('JPMORGAN CHASE', 23) + pad('ACME WIDGETS INC', 23) + pad('', 8),
    '5220' + pad('ACME WIDGETS INC', 16) + pad('', 20) + pad('1234567890', 10) + 'COR' + pad('RET/NOC', 10) + '261207261207   1021000020000001',
    '621021000021' + pad('000123456789', 17) + '0000000000' + pad('EMP0001', 15) + pad('JANE DOE', 22) + '  1021000020000001',
    '798C01021000020000001' + pad('', 6) + '02100002' + pad('NEW ACCT 000999888777', 44) + '021000020000001',
    '626111000614' + pad('9876543210', 17) + '0001983200' + pad('EMP0002', 15) + pad('JOHN SMITH', 22) + '  1021000020000002',
    '799R01021000020000002' + pad('', 6) + '02100002' + pad('INSUFFICIENT FUNDS', 44) + '021000020000002',
    '82200000040013200063000001983200000000000000' + pad('1234567890', 10) + pad('', 19) + pad('', 6) + '021000020000001',
    '9000001000001000000040013200063000001983200000000000000' + pad('', 39),
    n9, n9,
  ].join('\r\n') + '\r\n';

  const { items } = extractReturnsAndNocs(sampleRet, DEMO_PAYEES);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'NOC');
  assert.equal(items[0].reasonCode, 'C01');
  assert.equal(items[0].matchedPayeeId, 'p1');
  assert.equal(items[1].kind, 'Return');
  assert.equal(items[1].reasonCode, 'R01');
  assert.equal(items[1].matchedPayeeId, 'p2');

  const csv = exceptionsToCsv(items, { maskAccounts: true });
  assert.match(csv, /"NOC","C01"/);
  assert.match(csv, /"Return","R01"/);
  assert.match(csv, /•{4,}/);
});

test('FedACH directory lookup, FedACHdir.txt parsing, and offline bank account validation', () => {
  const chase = lookupAbaDirectory('021000021');
  assert.equal(chase.found, true);
  assert.match(chase.name, /JPMORGAN CHASE/i);

  const customTxt = '011000028O0110000150001010000000000' + 'CUSTOM BANK OF TEST'.padEnd(36, ' ') + 'BOSTON'.padEnd(20, ' ') + 'MA\n';
  const customDir = parseFedAchDir(customTxt);
  const custom = lookupAbaDirectory('011000028', customDir);
  assert.equal(custom.found, true);
  assert.equal(custom.name, 'CUSTOM BANK OF TEST');

  const okAcct = validateBankAccount({ routing: '021000021', account: '000999888777', txCode: '22' });
  assert.equal(okAcct.valid, true);
  assert.equal(okAcct.errors.length, 0);

  const badAcct = validateBankAccount({ routing: '021000029', account: '12', txCode: '99' });
  assert.equal(badAcct.valid, false);
  assert.ok(badAcct.errors.length >= 3);
});

test('hash-chained audit log detects tampering and exports safe CSV', async () => {
  let log = await appendAuditEvent([], { action: 'VALIDATE', target: 'payroll.ach', summary: '2 entries, 0 errors' });
  log = await appendAuditEvent(log, { action: 'EXPORT_ACH', target: 'payroll.ach', summary: 'Exported clean file' });

  const ok = await verifyAuditChain(log);
  assert.equal(ok.valid, true);
  assert.equal(ok.count, 2);

  const tampered = log.map((e, idx) => (idx === 0 ? { ...e, summary: '=HYPERLINK("evil")' } : { ...e }));
  const broken = await verifyAuditChain(tampered);
  assert.equal(broken.valid, false);
  assert.equal(broken.brokenAt, 1);

  const csv = auditToCsv(log);
  assert.match(csv, /"VALIDATE","desktop-user","payroll.ach"/);
});

test('buildReturnOrNocFile generates valid 94-char NOC and Return files', () => {
  const nocText = buildReturnOrNocFile({
    kind: 'NOC',
    reasonCode: 'C01',
    routing: '021000021',
    account: '000123456789',
    receiverName: 'JANE DOE',
    correctedData: 'NEW ACCT 000999888777',
  });
  const nocCheck = analyzeAch(nocText);
  assert.equal(nocCheck.summary.errors, 0);
  const parsedNoc = extractReturnsAndNocs(nocText, DEMO_PAYEES);
  assert.equal(parsedNoc.items.length, 1);
  assert.equal(parsedNoc.items[0].kind, 'NOC');
  assert.equal(parsedNoc.items[0].reasonCode, 'C01');

  const retText = buildReturnOrNocFile({
    kind: 'RETURN',
    reasonCode: 'R01',
    routing: '111000614',
    account: '9876543210',
    receiverName: 'JOHN SMITH',
    amountCents: 1983200,
    transactionCode: '26',
  });
  const retCheck = analyzeAch(retText);
  assert.equal(retCheck.summary.errors, 0);
  const parsedRet = extractReturnsAndNocs(retText, DEMO_PAYEES);
  assert.equal(parsedRet.items.length, 1);
  assert.equal(parsedRet.items[0].kind, 'Return');
  assert.equal(parsedRet.items[0].reasonCode, 'R01');
});

test('ach-preflight CLI validates files with JSON output and ABA lookup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach-cli-'));
  const achFile = path.join(tmpDir, 'valid.ach');
  fs.writeFileSync(achFile, buildAch(validPayrollSpec()).join('\r\n') + '\r\n', 'utf8');

  const outJson = execFileSync(process.execPath, ['bin/ach-preflight-cli.js', 'validate', achFile, '--json'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(outJson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.files[0].summary.errors, 0);

  const abaOut = execFileSync(process.execPath, ['bin/ach-preflight-cli.js', 'aba', '021000021', '--json'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
  });
  const abaParsed = JSON.parse(abaOut);
  assert.equal(abaParsed.found, true);
  assert.match(abaParsed.name, /JPMORGAN CHASE/i);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Federal Reserve banking holidays and SEC-specific (WEB/TEL/POP) rules are flagged', () => {
  assert.equal(getFederalReserveHoliday(new Date(Date.UTC(2026, 11, 25))), 'Christmas Day');
  assert.equal(getFederalReserveHoliday(new Date(Date.UTC(2026, 6, 3))), 'Independence Day'); // July 4, 2026 is Saturday -> observed Fri July 3
  assert.equal(getFederalReserveHoliday(new Date(Date.UTC(2026, 6, 6))), null);

  const pad = (s, n) => String(s ?? '').padEnd(n, ' ').slice(0, n);
  const n9 = '9'.repeat(94);
  const webMissingType = [
    '101 021000021 1234567892612241200A094101' + pad('CHASE', 23) + pad('ACME', 23) + pad('', 8),
    '5225' + pad('ACME', 16) + pad('', 20) + pad('1234567890', 10) + 'WEB' + pad('ONLINE PMT', 10) + '261224261225   1021000020000001',
    '627021000021' + pad('000123456789', 17) + '0000010000' + pad('INV1', 15) + pad('JANE DOE', 22) + '  0021000020000001',
    '82250000010002100002000000010000000000000000' + pad('1234567890', 10) + pad('', 19) + pad('', 6) + '021000020000001',
    '9000001000001000000010002100002000000010000000000000000' + pad('', 39),
    n9, n9, n9, n9, n9,
  ].join('\r\n') + '\r\n';

  const res = analyzeAch(webMissingType);
  assert.ok(codes(res, 'warning').includes('EFFECTIVE_HOLIDAY'));
  assert.ok(codes(res, 'warning').includes('WEB_PAYMENT_TYPE'));
});

test('checkReversalEligibility enforces 5-banking-day window and permitted reasons', () => {
  const achText = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const stale = checkReversalEligibility(achText, {
    reason: 'DUPLICATE_ENTRY',
    today: new Date(Date.UTC(2030, 0, 15)),
  });
  assert.equal(stale.eligible, false);
  assert.ok(stale.maxBankingDays > 5);
  assert.ok(stale.warnings.some((w) => /5 banking days/i.test(w)));

  const badReason = checkReversalEligibility(achText, {
    reason: 'NOT_ALLOWED',
    today: new Date(Date.UTC(2026, 0, 1)),
  });
  assert.equal(badReason.eligible, false);
  assert.ok(badReason.warnings.some((w) => /permitted reversal reason/i.test(w)));
});

test('assessBatchRisk flags large amounts, bank-detail changes vs Vault, and new high-amount payees', () => {
  const pad = (s, n) => String(s ?? '').padEnd(n, ' ').slice(0, n);
  const n9 = '9'.repeat(94);
  const riskyAch = [
    '101 021000021 1234567892612071200A094101' + pad('CHASE', 23) + pad('ACME', 23) + pad('', 8),
    '5220' + pad('ACME', 16) + pad('', 20) + pad('1234567890', 10) + 'PPD' + pad('PAYROLL', 10) + '261207261207   1021000020000001',
    // Matches DEMO_PAYEES p1 (JANE DOE, EMP0001) but with a CHANGED account number + $30,000.00 amount
    '622021000021' + pad('999888777666', 17) + '0003000000' + pad('EMP0001', 15) + pad('JANE DOE', 22) + '  0021000020000001',
    // New/unmatched payee with $6,000.00
    '622021000021' + pad('555444333222', 17) + '0000600000' + pad('NEW99', 15) + pad('BRAND NEW VENDOR', 22) + '  0021000020000002',
    '82200000020004200004000000000000000003600000' + pad('1234567890', 10) + pad('', 19) + pad('', 6) + '021000020000001',
    '9000001000001000000020004200004000000000000000003600000' + pad('', 39),
    n9, n9, n9, n9,
  ].join('\r\n') + '\r\n';

  const risk = assessBatchRisk(riskyAch, DEMO_PAYEES);
  const rCodes = risk.indicators.map((i) => i.code);
  assert.ok(rCodes.includes('RISK_LARGE_AMOUNT'));
  assert.ok(rCodes.includes('RISK_BANK_CHANGE'));
  assert.ok(rCodes.includes('RISK_NEW_PAYEE_HIGH_AMT'));
});

test('reconcileAchFiles matches submitted entries against Return/NOC exceptions and remapCsvRows applies templates', () => {
  const submitted = buildAch(validPayrollSpec()).join('\r\n') + '\r\n';
  const parsedSub = analyzeAch(submitted);
  const firstEntry = parsedSub.batches[0].entries[0];

  const retText = buildReturnOrNocFile({
    kind: 'RETURN',
    reasonCode: 'R01',
    routing: firstEntry.routing,
    account: firstEntry.dfiAccountNumber,
    receiverName: firstEntry.receiverName,
    amountCents: firstEntry.amountCents,
    originalTrace: firstEntry.traceNumber,
  });
  const { items } = extractReturnsAndNocs(retText, DEMO_PAYEES);
  const rec = reconcileAchFiles(submitted, items);
  assert.equal(rec.totalSubmitted, parsedSub.summary.entryCount);
  assert.equal(rec.returnedCount, 1);
  assert.equal(rec.settledCount, parsedSub.summary.entryCount - 1);
  assert.equal(rec.unmatchedExceptionCount, 0);

  const remapped = remapCsvRows([{ 'Employee Name': 'Alice', 'Pay': '100.00' }], { name: 'Employee Name', amount: 'Pay' });
  assert.equal(remapped[0].name, 'Alice');
  assert.equal(remapped[0].amount, '100.00');
});

test('summarizeReleases counts only installer assets, per platform, across releases', () => {
  const releases = [
    { tag_name: 'v0.1.1', draft: false, assets: [
      { name: 'ACH.Preflight_0.1.1_x64-setup.exe', download_count: 12 },
      { name: 'ACH.Preflight_0.1.1_universal.dmg', download_count: 3 },
      { name: 'ACH.Preflight_0.1.1_amd64.deb', download_count: 1 },
      { name: 'latest.json', download_count: 999 },
      { name: 'ACH.Preflight_0.1.1_x64-setup.exe.sig', download_count: 500 },
    ] },
    { tag_name: 'v0.1.0', draft: true, assets: [{ name: 'ACH.Preflight_0.1.0_x64-setup.exe', download_count: 5 }] },
  ];
  const s = summarizeReleases(releases);
  assert.equal(s.total, 21);
  assert.deepEqual(s.byPlatform, { windows: 17, macos: 3, linux: 1, other: 0 });
  assert.equal(s.assets[0].file, 'ACH.Preflight_0.1.1_x64-setup.exe');
  assert.equal(s.assets.length, 4);
  assert.deepEqual(summarizeReleases(null), { total: 0, byPlatform: { windows: 0, macos: 0, linux: 0, other: 0 }, assets: [] });
});
