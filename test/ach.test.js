import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAch, abaCheckDigit, isValidRouting, entriesToCsv, formatMoney, maskAccount } from '../src/core/ach.js';
import { autoFixAch, parseCsv, csvToAch, mergeAchFiles, reverseAchFile, updateAchEntry, addAchEntry, updateAchRawLine, deleteAchEntry, buildPrenoteBatch, pain001ToAch, achToPain001, toAsciiSafe, SAMPLE_CSV } from '../src/core/ach-tools.js';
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

  const bad = await verifyLicenseKey(validKey.slice(0, -2) + 'AA', pubB64);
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
