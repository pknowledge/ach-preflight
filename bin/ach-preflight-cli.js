#!/usr/bin/env node
/**
 * ACH Preflight CLI — 100% offline command-line NACHA validator & batch utility.
 *
 * Usage:
 *   ach-preflight validate <file...> [--json | -j] [--strict] [--fedach <FedACHdir.txt>]
 *   ach-preflight fix <file> --out <out.ach> [--json | -j]
 *   ach-preflight bulk <file> --config <updates.json> --out <out.ach> [--json | -j]
 *   ach-preflight aba <routing9> [--fedach <FedACHdir.txt>] [--json | -j]
 *   ach-preflight audit <audit.json> [--json | -j]
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyzeAch } from '../src/core/ach.js';
import { autoFixAch, updateAchRawLine } from '../src/core/ach-tools.js';
import { lookupAbaDirectory, parseFedAchDir } from '../src/core/fedach.js';
import { verifyAuditChain } from '../src/core/audit.js';

const args = process.argv.slice(2);
const hasFlag = (f, alias) => args.includes(f) || (alias ? args.includes(alias) : false);
const getOpt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

const jsonMode = hasFlag('--json', '-j');
const strictMode = hasFlag('--strict');

function out(obj, textLines) {
  if (jsonMode) {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  } else {
    process.stdout.write((Array.isArray(textLines) ? textLines.join('\n') : String(textLines)) + '\n');
  }
}

function usage() {
  process.stderr.write(
    'ACH Preflight CLI\n' +
    '  validate <file...> [--json|-j] [--strict] [--fedach <FedACHdir.txt>]\n' +
    '  fix <file> --out <out.ach> [--json|-j]\n' +
    '  bulk <file> --config <updates.json> --out <out.ach> [--json|-j]\n' +
    '  aba <routing9> [--fedach <FedACHdir.txt>] [--json|-j]\n' +
    '  audit <audit.json> [--json|-j]\n'
  );
  process.exit(2);
}

const cmd = args[0];
if (!cmd || hasFlag('--help', '-h')) usage();

// Collect positional arguments (excluding flags and their values)
const valueFlags = new Set(['--out', '--config', '--fedach']);
const positionals = [];
for (let i = 1; i < args.length; i++) {
  if (valueFlags.has(args[i])) { i++; continue; }
  if (args[i].startsWith('-')) continue;
  positionals.push(args[i]);
}

let customFedAch = null;
const fedAchPath = getOpt('--fedach');
if (fedAchPath) {
  if (!fs.existsSync(fedAchPath)) {
    process.stderr.write(`FedACH file not found: ${fedAchPath}\n`);
    process.exit(2);
  }
  customFedAch = parseFedAchDir(fs.readFileSync(fedAchPath, 'utf8'));
}

async function main() {
  if (cmd === 'validate') {
    if (!positionals.length) usage();
    const results = [];
    let anyFail = false;

    for (const filePath of positionals) {
      if (!fs.existsSync(filePath)) {
        results.push({ file: filePath, ok: false, error: 'File not found' });
        anyFail = true;
        continue;
      }
      const text = fs.readFileSync(filePath, 'utf8');
      const res = analyzeAch(text);
      const errCount = res.summary.errors;
      const warnCount = res.summary.warnings;
      const ok = errCount === 0 && (!strictMode || warnCount === 0);
      if (!ok) anyFail = true;

      // Enrich unique routings with FedACH directory lookup
      const routings = [...new Set(res.batches.flatMap((b) => b.entries.map((e) => e.routing)).filter(Boolean))];
      const banks = routings.map((r) => lookupAbaDirectory(r, customFedAch));

      results.push({
        file: path.resolve(filePath),
        ok,
        summary: res.summary,
        banks,
        issues: res.issues,
      });
    }

    const lines = results.map((r) => {
      if (r.error) return `FAIL ${r.file}: ${r.error}`;
      const status = r.ok ? 'PASS' : 'FAIL';
      const head = `${status} ${r.file} — ${r.summary.entries} entries, ${r.summary.errors} errors, ${r.summary.warnings} warnings`;
      const details = (r.issues || []).slice(0, 20).map((i) => `  [${i.severity.toUpperCase()}] line ${i.line}: ${i.message}`);
      return [head, ...details].join('\n');
    });
    out({ ok: !anyFail, files: results }, lines);
    process.exit(anyFail ? 1 : 0);
  }

  if (cmd === 'fix') {
    const filePath = positionals[0];
    const outPath = getOpt('--out');
    if (!filePath || !outPath || !fs.existsSync(filePath)) usage();
    const text = fs.readFileSync(filePath, 'utf8');
    const fixed = autoFixAch(text);
    fs.writeFileSync(outPath, fixed.text, 'utf8');
    const check = analyzeAch(fixed.text);
    const ok = check.summary.errors === 0;
    out(
      { ok, outFile: path.resolve(outPath), changes: fixed.changes, remainingErrors: check.summary.errors },
      `FIXED ${outPath} (${fixed.changes.length} changes, ${check.summary.errors} remaining errors)`
    );
    process.exit(ok ? 0 : 1);
  }

  if (cmd === 'bulk') {
    const filePath = positionals[0];
    const cfgPath = getOpt('--config');
    const outPath = getOpt('--out');
    if (!filePath || !cfgPath || !outPath || !fs.existsSync(filePath) || !fs.existsSync(cfgPath)) usage();
    let text = fs.readFileSync(filePath, 'utf8');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const lines = text.replace(/\r\n?/g, '\n').split('\n').filter(Boolean);
    let updatedCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const recType = lines[i][0];
      if (recType === '5' && cfg.batchHeader && typeof cfg.batchHeader === 'object') {
        const res = updateAchRawLine(text, i + 1, cfg.batchHeader);
        text = res.text;
        updatedCount++;
      } else if (recType === '1' && cfg.fileHeader && typeof cfg.fileHeader === 'object') {
        const res = updateAchRawLine(text, i + 1, cfg.fileHeader);
        text = res.text;
        updatedCount++;
      }
    }
    fs.writeFileSync(outPath, text, 'utf8');
    const check = analyzeAch(text);
    out(
      { ok: check.summary.errors === 0, outFile: path.resolve(outPath), updatedLines: updatedCount, summary: check.summary },
      `BULK UPDATED ${outPath} (${updatedCount} header records updated, ${check.summary.errors} errors)`
    );
    process.exit(check.summary.errors === 0 ? 0 : 1);
  }

  if (cmd === 'aba') {
    const routing = positionals[0];
    if (!routing) usage();
    const info = lookupAbaDirectory(routing, customFedAch);
    out(
      info,
      info.found
        ? `VALID ${info.routing} — ${info.name} (${info.city}, ${info.state}) [${info.source}]`
        : `${info.validCheckDigit ? 'CHECK-DIGIT OK (Not in local directory)' : 'INVALID ABA'} ${info.routing}`
    );
    process.exit(info.validCheckDigit ? 0 : 1);
  }

  if (cmd === 'audit') {
    const logPath = positionals[0];
    if (!logPath || !fs.existsSync(logPath)) usage();
    const log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const res = await verifyAuditChain(log);
    out(
      res,
      res.valid
        ? `AUDIT CHAIN VERIFIED (${res.count} entries)`
        : `AUDIT CHAIN BROKEN at entry #${res.brokenAt} (of ${res.count})`
    );
    process.exit(res.valid ? 0 : 1);
  }

  usage();
}

main().catch((err) => {
  process.stderr.write((err?.message || String(err)) + '\n');
  process.exit(2);
});
