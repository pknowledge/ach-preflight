// Writes demo ACH files into /samples.
import { writeFileSync, mkdirSync } from 'node:fs';
import { buildAch, validPayrollSpec, brokenFileLines } from './sample-builder.js';

for (const rel of ['../samples/', '../src/samples/']) {
  const dir = new URL(rel, import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('valid-payroll.ach', dir), buildAch(validPayrollSpec()).join('\r\n') + '\r\n');
  writeFileSync(new URL('broken-payroll.ach', dir), brokenFileLines().join('\r\n') + '\r\n');
}

// Large 5,000-row stress-test files in /samples
const largeDir = new URL('../samples/', import.meta.url);
const baseSpec = validPayrollSpec();
const largeEntries = Array.from({ length: 5000 }, (_, i) => ({
  tc: '22',
  routing8: i % 2 === 0 ? '02100002' : '11100061',
  account: String(100000000 + i),
  cents: 10000 + (i % 500) * 100,
  id: `EMP${String(i + 1).padStart(5, '0')}`,
  name: `EMPLOYEE ${String(i + 1).padStart(5, '0')}`,
}));
writeFileSync(
  new URL('large-5000.ach', largeDir),
  buildAch({ ...baseSpec, batches: [{ ...baseSpec.batches[0], entries: largeEntries }] }).join('\r\n') + '\r\n',
);
const csvLines = ['Name,Routing,Account,Amount,Type,ID'];
for (let i = 0; i < 5000; i++) {
  const r9 = i % 2 === 0 ? '021000021' : '111000614';
  const amt = ((10000 + (i % 500) * 100) / 100).toFixed(2);
  csvLines.push(`EMPLOYEE ${String(i + 1).padStart(5, '0')},${r9},${100000000 + i},${amt},credit,EMP${String(i + 1).padStart(5, '0')}`);
}
writeFileSync(new URL('large-5000.csv', largeDir), csvLines.join('\r\n') + '\r\n');
console.log('Wrote samples/ (valid-payroll.ach, broken-payroll.ach, large-5000.ach, large-5000.csv)');
