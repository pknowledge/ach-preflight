import { analyzeAch, abaCheckDigit, formatMoney, maskAccount, entriesToCsv, issuesToCsv, isValidRouting } from './core/ach.js';
import { autoFixAch, parseCsv, csvToAch, mergeAchFiles, reverseAchFile, checkReversalEligibility, assessBatchRisk, reconcileAchFiles, updateAchEntry, addAchEntry, updateAchRawLine, deleteAchEntry, buildPrenoteBatch, pain001ToAch, achToPain001, extractReturnsAndNocs, exceptionsToCsv, buildReturnOrNocFile, BANK_PRESETS, SAMPLE_CSV } from './core/ach-tools.js';
import { parseFedAchDir, lookupAbaDirectory, validateBankAccount } from './core/fedach.js';
import { appendAuditEvent, verifyAuditChain, auditToCsv } from './core/audit.js';
import { encryptVault, decryptVault, DEMO_PAYEES, DEMO_ORIGINATORS } from './core/vault.js';
import { verifyLicenseKey, getTierEntitlements } from './core/license.js';
import { layoutForLine, extract, RECORD_NAMES } from './core/layouts.js';
import { TRANSACTION_CODES, SERVICE_CLASS_CODES, SEC_CODES, RETURN_REASON_CODES } from './core/codes.js';

const $ = (sel) => /** @type {HTMLElement} */ (document.querySelector(sel));

// ---------- single navigation router ----------
// Every top-level screen is registered here. showView() hides all others,
// so adding a screen can never leave two screens visible at once.
const VIEW_IDS = ['empty', 'results', 'csvGen', 'payeeVault', 'createWizard', 'returnsView', 'auditView', 'authView', 'templatesView'];
let currentView = 'empty';
function showView(name) {
  if (!VIEW_IDS.includes(name)) throw new Error(`Unknown view: ${name}`);
  for (const id of VIEW_IDS) {
    const el = document.getElementById(id);
    if (el) el.hidden = id !== name;
  }
  currentView = name;
}
const ROW_H = 22;
const MAX_ENTRY_ROWS = 250;
const tauri = /** @type {any} */ (window).__TAURI__;

const state = {
  fileName: '',
  rawText: '',
  undoStack: /** @type {{name:string, text:string}[]} */ ([]),
  result: /** @type {any} */ (null),
  mask: true,
  selectedLine: 0,
  highlight: /** @type {{line:number,start?:number,end?:number}|null} */ (null),
  lineIssues: new Map(),
  lineSec: /** @type {string[]} */ ([]),
  search: '',
};

// ---------- utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (yymmdd) => (/^\d{6}$/.test(yymmdd) ? `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}` : yymmdd || '—');
const acct = (s) => (state.mask ? maskAccount(s) : s);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

let toastTimer = 0;
function toast(msg) {
  document.querySelectorAll('.toast').forEach((el) => el.remove());
  clearTimeout(toastTimer);
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  toastTimer = window.setTimeout(() => t.remove(), 2600);
}

// ---------- loading ----------
function setActiveNav(name) {
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', /** @type {HTMLElement} */ (b).dataset.nav === name);
  });
}

function updateStatusBar() {
  const el = document.getElementById('statusVault');
  if (!el) return;
  el.textContent = vaultState.unlocked
    ? `Vault: Unlocked (${vaultState.payees.length} payees)`
    : hasStoredVault() ? 'Vault: Locked' : 'Vault: Not created';
}

// ---------- unsaved-changes tracking ----------
// savedText = the text as last loaded fresh or saved as .ach. Undoing back to it clears the dirty flag.
let savedText = '';
// leaveAckText = the edited text the user already chose to leave without saving (don't nag again until it changes).
let leaveAckText = /** @type {string|null} */ (null);
const isDirty = () => Boolean(state.rawText) && state.rawText !== savedText;
const needsLeavePrompt = () => isDirty() && leaveAckText !== state.rawText;

function pushUndo() {
  if (!state.rawText) return;
  state.undoStack.push({ name: state.fileName, text: state.rawText });
  if (state.undoStack.length > 25) state.undoStack.shift();
  /** @type {HTMLButtonElement} */ ($('#undoBtn')).disabled = false;
}

function performUndo() {
  const prev = state.undoStack.pop();
  /** @type {HTMLButtonElement} */ ($('#undoBtn')).disabled = state.undoStack.length === 0;
  if (!prev) return;
  loadText(prev.name, prev.text, true);
  toast('Undid last change');
}

function loadText(name, text, keepUndo = false) {
  if (!keepUndo) {
    state.undoStack = [];
    savedText = text;
    leaveAckText = null;
    /** @type {HTMLButtonElement} */ ($('#undoBtn')).disabled = true;
  }
  const t0 = performance.now();
  const result = analyzeAch(text, { today: new Date() });
  const risk = assessBatchRisk(text, vaultState.unlocked ? vaultState.payees : []);
  for (const ind of risk.indicators) {
    result.issues.push({ severity: ind.severity, code: ind.code, message: ind.message, line: ind.line, field: null });
    result.summary.warnings++;
  }
  state.fileName = name;
  state.rawText = text;
  state.result = result;
  state.selectedLine = 0;
  state.highlight = null;
  state.search = '';
  /** @type {HTMLInputElement} */ ($('#entrySearch')).value = '';

  state.lineIssues = new Map();
  for (const is of result.issues) {
    if (!is.line) continue;
    const arr = state.lineIssues.get(is.line) || [];
    arr.push(is);
    state.lineIssues.set(is.line, arr);
  }
  state.lineSec = new Array(result.lines.length + 2).fill('');
  for (const b of result.batches) {
    const end = b.control ? b.control.line : (b.entries.at(-1)?.addenda.at(-1)?.line ?? b.entries.at(-1)?.line ?? b.line);
    for (let l = b.line; l <= end; l++) state.lineSec[l] = b.header.secCode;
  }

  $('#fileName').textContent = `${name} · ${plural(result.lineCount, 'record')} · checked in ${Math.max(1, Math.round(performance.now() - t0))} ms`;
  showView('results');
  /** @type {HTMLButtonElement} */ ($('#navInspector')).disabled = false;
  /** @type {HTMLButtonElement} */ ($('#reverseBtn')).disabled = false;
  /** @type {HTMLButtonElement} */ ($('#quickCsvBtn')).disabled = false;
  /** @type {HTMLButtonElement} */ ($('#editAsProjectBtn')).disabled = false;
  /** @type {HTMLButtonElement} */ ($('#approveBatchBtn')).disabled = false;
  setActiveNav('results');
  $('main').scrollTop = 0;
  /** @type {HTMLButtonElement} */ ($('#exportBtn')).disabled = false;
  render();
  switchTab(result.summary.errors || result.summary.warnings ? 'issues' : 'entries');
  recordFileHistory(name, text, result);
  logAudit('VALIDATE', name, `${result.summary.entries} entries, ${result.summary.errors} errors, ${result.summary.warnings} warnings`);
}

async function readFile(file) {
  if (file.size > 200 * 1024 * 1024) { toast('File is larger than 200 MB, which is too big for an ACH file.'); return; }
  const text = await file.text();
  if (file.name.toLowerCase().endsWith('.achproj')) {
    await importProjectFromJson(text);
    return;
  }
  if (file.name.toLowerCase().endsWith('.xml') || /^\s*<\?xml|^\s*<Document\b/i.test(text)) {
    const conv = pain001ToAch(text);
    if (!conv.text) {
      toast(conv.errors[0] || 'Could not convert ISO 20022 pain.001 XML.');
      return;
    }
    const outName = file.name.replace(/\.xml$/i, '') + '.ach';
    loadText(outName, conv.text);
    const note = conv.errors.length
      ? `Converted pain.001 XML with ${conv.errors.length} error(s) — check routing/amounts`
      : `Converted ISO 20022 pain.001 XML (${conv.meta.entries} entry/entries)`;
    toast(note);
    return;
  }
  loadText(file.name, text);
}

async function loadSample(name) {
  const res = await fetch(`samples/${name}`);
  loadText(name, await res.text());
}

// ---------- rendering ----------
let entriesDirty = false;
function render() {
  renderStatus();
  renderCards();
  renderIssues();
  entriesDirty = true;
  if (!$('#tab-entries').hidden) { renderEntries(); entriesDirty = false; }
  renderRaw();
}

function renderStatus() {
  const s = state.result.summary;
  const el = $('#status');
  el.className = `status ${s.status}`;
  const fixable = autoFixAch(state.rawText).changed;
  const fixBtn = fixable ? `<div class="status-actions"><button class="btn primary" id="autoFixBtn">Auto-fix formatting &amp; totals</button></div>` : '';
  if (s.status === 'fail') {
    el.innerHTML = `<span class="icon">✕</span><div><div class="big">Do not send: ${plural(s.errors, 'error')} must be fixed</div><div class="sub">The bank is likely to reject this file.${s.warnings ? ` Also ${plural(s.warnings, 'warning')} to review.` : ''}</div></div>${fixBtn}`;
  } else if (s.status === 'warn') {
    el.innerHTML = `<span class="icon">⚠</span><div><div class="big">No errors · ${plural(s.warnings, 'warning')} to review</div><div class="sub">The structure and totals are valid. Check the warnings before sending.</div></div>${fixBtn}`;
  } else {
    el.innerHTML = `<span class="icon">✓</span><div><div class="big">No problems found</div><div class="sub">Record structure, routing numbers, control totals and entry hash all check out.</div></div>${fixBtn}`;
  }
  const btn = document.getElementById('autoFixBtn');
  if (btn) {
    btn.addEventListener('click', () => {
      const fixed = autoFixAch(state.rawText);
      if (!fixed.changed) return;
      pushUndo();
      const outName = state.fileName.replace(/(\.[^.]+)?$/, '-fixed.ach');
      loadText(outName, fixed.text, true);
      logAudit('AUTO_FIX', outName, fixed.fixes.join('; '));
      toast(`Fixed: ${fixed.fixes.join(' · ')}`);
    });
  }
}

function renderCards() {
  const r = state.result;
  const s = r.summary;
  const h = r.fileHeader;
  const dates = [...new Set(r.batches.map((b) => fmtDate(b.header.effectiveEntryDate)))];
  const cards = [
    ['Total credits', formatMoney(s.totalCreditCents), plural(s.creditCount, 'entry').replace('entrys', 'entries')],
    ['Total debits', formatMoney(s.totalDebitCents), plural(s.debitCount, 'entry').replace('entrys', 'entries')],
    ['Entries', s.entryCount.toLocaleString(), `${plural(s.batchCount, 'batch').replace('batchs', 'batches')} · ${plural(s.addendaCount, 'addenda')}`.replace('addendas', 'addenda')],
    ['Effective date', dates.slice(0, 2).join(', ') || '—', dates.length > 2 ? `+${dates.length - 2} more` : (s.prenotes ? plural(s.prenotes, 'prenote') : '')],
    ['Destination bank', h?.immediateDestinationName || '—', h ? `Routing ${h.immediateDestination}` : ''],
    ['Originator', h?.immediateOriginName || '—', h ? `ID ${h.immediateOrigin}` : ''],
  ];
  $('#cards').innerHTML = cards.map(([l, v, hint]) => `<div class="card"><div class="label">${esc(l)}</div><div class="value">${esc(v)}</div><div class="hint">${esc(hint)}</div></div>`).join('');
}

function renderIssues() {
  const r = state.result;
  const s = r.summary;
  $('#issueCount').textContent = String(s.errors + s.warnings + s.infos);
  if (!r.issues.length) {
    $('#tab-issues').innerHTML = '<div class="all-clear">✓ No issues found.</div>';
    return;
  }
  const groups = [['error', 'Errors', '✕'], ['warning', 'Warnings', '⚠'], ['info', 'Notes', 'i']];
  let html = '';
  for (const [sev, title, icon] of groups) {
    const list = r.issues.filter((i) => i.severity === sev);
    if (!list.length) continue;
    html += `<div class="issue-group"><h3>${title} (${list.length})</h3>`;
    list.forEach((i) => {
      const idx = r.issues.indexOf(i);
      html += `<div class="issue ${sev}" data-issue="${idx}">
        <div class="sev">${icon}</div>
        <div class="where">${i.line ? `Line ${i.line}` : 'File'}${i.start ? `<br>col ${i.start}–${i.end}` : ''}</div>
        <div><div>${esc(i.message)}</div>${i.field ? `<div class="field">${esc(i.field)}</div>` : ''}</div>
        <div class="code">${esc(i.code)}</div>
      </div>`;
    });
    html += '</div>';
  }
  $('#tab-issues').innerHTML = html;
}

function entryMatches(e, b, q) {
  if (!q) return true;
  const hay = [e.receiverName, e.identificationNumber, e.routing, e.dfiAccountNumber, e.traceNumber, e.transactionCode,
    Number.isFinite(e.amountCents) ? (e.amountCents / 100).toFixed(2) : '', b.header.companyName, ...e.addenda.map((a) => a.paymentRelatedInfo || '')]
    .join(' ').toLowerCase();
  return hay.includes(q);
}

function renderEntries() {
  const r = state.result;
  const q = state.search.trim().toLowerCase();
  let shown = 0;
  let html = '';
  for (const b of r.batches) {
    const h = b.header;
    const c = b.computed;
    const batchIssueLines = new Set([b.line, b.control?.line]);
    const bErr = [...batchIssueLines].reduce((n, l) => n + (state.lineIssues.get(l)?.filter((i) => i.severity === 'error').length || 0), 0);
    const matches = b.entries.filter((e) => entryMatches(e, b, q));
    if (q && !matches.length) continue;
    html += `<div class="batch"><div class="batch-head">
      <span class="title">Batch ${esc(h.batchNumber)} · ${esc(h.companyName)}</span>
      <span class="pill" title="${esc(SEC_CODES[h.secCode] || '')}">${esc(h.secCode)}</span>
      <span class="meta">${esc(h.companyEntryDescription)} · ${esc(SERVICE_CLASS_CODES[h.serviceClassCode] || `Service class ${h.serviceClassCode}`)} · Effective ${esc(fmtDate(h.effectiveEntryDate))}</span>
      ${bErr ? `<span class="pill err">${bErr} batch-level error${bErr > 1 ? 's' : ''}</span>` : ''}
      <span class="totals">${c ? `<span class="credit">CR ${formatMoney(c.totalCredit)}</span> · <span class="debit">DR ${formatMoney(c.totalDebit)}</span> · ${plural(c.entryCount, 'entry').replace('entrys', 'entries')}` : ''}</span>
    </div>
    <table><thead><tr><th>Line</th><th>Type</th><th>Routing</th><th>Account</th><th class="num">Amount</th><th>Receiver</th><th>ID</th><th>Trace</th><th style="width:96px">Edit</th></tr></thead><tbody>`;
    for (const e of matches) {
      if (shown >= MAX_ENTRY_ROWS) break;
      shown++;
      const iss = [...(state.lineIssues.get(e.line) || []), ...e.addenda.flatMap((a) => state.lineIssues.get(a.line) || [])];
      const cls = iss.some((i) => i.severity === 'error') ? 'row-err' : iss.some((i) => i.severity === 'warning') ? 'row-warn' : '';
      const dir = e.tx?.direction;
      html += `<tr class="clickable ${cls}" data-line="${e.line}" title="${esc(iss.map((i) => i.message).join('\n'))}">
        <td class="mono">${e.line}</td>
        <td>${esc(e.tx ? e.tx.label : `Unknown (${e.transactionCode})`)}</td>
        <td class="mono">${esc(e.routing)}</td>
        <td class="mono">${esc(acct(e.dfiAccountNumber))}</td>
        <td class="num ${dir === 'debit' ? 'debit' : ''}">${dir === 'debit' ? '−' : ''}${esc(formatMoney(e.amountCents))}</td>
        <td>${esc(e.receiverName)}</td>
        <td class="mono">${esc(e.identificationNumber)}</td>
        <td class="mono">${esc(e.traceNumber)}</td>
        <td class="mono" style="white-space:nowrap">
          <button class="btn e-edit" data-edit-line="${e.line}" title="Edit entry" style="padding:2px 7px;font-size:12px">✎</button>
          <button class="btn e-del" data-del-line="${e.line}" title="Delete entry" style="padding:2px 7px;font-size:12px">✕</button>
        </td></tr>`;
      for (const a of e.addenda) {
        const reason = a.reasonCode && RETURN_REASON_CODES[a.reasonCode] ? ` (${RETURN_REASON_CODES[a.reasonCode]})` : '';
        const text = a.paymentRelatedInfo ?? (a.reasonCode ? `${a.reasonCode}${reason} · ${a.detail ?? ''}` : a.content ?? '');
        const kindLabel = a.addendaTypeCode === '98' ? 'NOC (Addenda 98)' : a.addendaTypeCode === '99' ? 'Return (Addenda 99)' : `Addenda ${a.addendaTypeCode}`;
        html += `<tr class="addenda-row"><td colspan="9">↳ ${esc(kindLabel)}: ${esc(text)}</td></tr>`;
      }
    }
    html += '</tbody></table></div>';
    if (shown >= MAX_ENTRY_ROWS) { html += `<div class="more">Showing the first ${MAX_ENTRY_ROWS.toLocaleString()} entries. Use search to narrow down, or export to CSV for the full list.</div>`; break; }
  }
  if (!html) html = '<div class="more">No entries match your search.</div>';
  $('#batches').innerHTML = html;
}

// ---------- raw view (virtualised) ----------
function rulerText() {
  let s = '';
  for (let n = 10; n <= 90; n += 10) s += String(n).padStart(10, ' ');
  return s + '94'.padStart(4, ' ');
}

function renderRaw() {
  $('#ruler').textContent = rulerText();
  $('#rawSpacer').style.height = `${state.result.lines.length * ROW_H}px`;
  drawRawRows();
  renderDetail();
}

function rowHtml(lineNo) {
  const raw = state.result.lines[lineNo - 1] ?? '';
  const iss = state.lineIssues.get(lineNo) || [];
  const cls = iss.some((i) => i.severity === 'error') ? 'has-err' : iss.some((i) => i.severity === 'warning') ? 'has-warn' : '';
  const layout = layoutForLine(raw.padEnd(94, ' '), state.lineSec[lineNo]);
  const hl = state.highlight && state.highlight.line === lineNo ? state.highlight : null;
  let txt;
  if (!layout) {
    txt = `<span class="${/^9+$/.test(raw) ? 'pad' : ''}" title="${/^9+$/.test(raw) ? 'Block padding' : 'Unrecognised record'}">${esc(raw)}</span>`;
  } else {
    txt = layout.map((fd) => {
      let v = raw.slice(fd.start - 1, fd.end);
      if (!v) return '';
      if (state.mask && fd.key === 'dfiAccountNumber' && raw[0] === '6') {
        const t = v.trimEnd();
        v = maskAccount(t).padEnd(v.length, ' ').slice(0, v.length);
      }
      const on = hl && hl.start && fd.end >= hl.start && fd.start <= hl.end;
      return `<span class="${on ? 'hl' : ''}" title="${esc(fd.label)} (${fd.start}–${fd.end})">${esc(v)}</span>`;
    }).join('');
  }
  return `<div class="raw-row ${cls} ${lineNo === state.selectedLine ? 'selected' : ''}" data-line="${lineNo}">
    <span class="ln">${lineNo}</span><span class="mark"></span><span class="txt">${txt}</span></div>`;
}

function drawRawRows() {
  if (!state.result) return;
  const sc = $('#rawScroll');
  const total = state.result.lines.length;
  const first = Math.max(0, Math.floor(sc.scrollTop / ROW_H) - 15);
  const count = Math.ceil((sc.clientHeight || 600) / ROW_H) + 30;
  const last = Math.min(total, first + count);
  let html = '';
  for (let i = first; i < last; i++) html += rowHtml(i + 1);
  const rows = $('#rawRows');
  rows.style.transform = `translateY(${first * ROW_H}px)`;
  rows.innerHTML = html;
}

function renderDetail() {
  const el = $('#rawDetail');
  const ln = state.selectedLine;
  if (!ln) { el.innerHTML = '<p class="muted">Click a line to see its fields.</p>'; return; }
  const raw = state.result.lines[ln - 1] ?? '';
  const padded = raw.padEnd(94, ' ');
  const layout = layoutForLine(padded, state.lineSec[ln]);
  const iss = state.lineIssues.get(ln) || [];
  const isPad9 = /^9+$/.test(raw);
  const typeName = isPad9 ? 'Block padding' : (RECORD_NAMES[raw[0]] || 'Unknown record');
  let html = `<div class="raw-detail-head"><h4>Line ${ln} · ${esc(typeName)}</h4>${layout && !isPad9 ? '<button type="button" class="btn primary" id="rawSaveBtn" style="padding:4px 10px;font-size:12px">Save &amp; Recalculate</button>' : ''}</div>`;
  html += iss.map((i) => `<div class="detail-issue ${i.severity}">${esc(i.message)}</div>`).join('');
  if (layout) {
    const vals = extract(padded, layout);
    html += '<table>';
    for (const fd of layout) {
      let v = vals[fd.key];
      const rawVal = padded.slice(fd.start - 1, fd.end);
      let note = '';
      let fixBtn = '';
      if (fd.key === 'transactionCode' && TRANSACTION_CODES[v]) note = TRANSACTION_CODES[v].label;
      if (fd.type === 'AMOUNT' && /^\d+$/.test(v)) note = formatMoney(Number(v));
      if (fd.type === 'DATE') note = fmtDate(v);
      if (fd.key === 'serviceClassCode') note = SERVICE_CLASS_CODES[v] || '';
      if (fd.key === 'secCode') note = SEC_CODES[v.trim()] || '';
      if (fd.key === 'reasonCode') note = RETURN_REASON_CODES[v.trim()] || '';
      if (fd.key === 'addendaTypeCode') {
        const at = v.trim();
        note = at === '98' ? 'Notification of Change (NOC)' : at === '99' ? 'Return / Dishonored Return' : at === '05' ? 'Payment-related addenda' : '';
      }
      if (fd.key === 'rdfiId') {
        const r9 = padded.slice(3, 12);
        const okR = isValidRouting(r9);
        note = okR ? `Routing ${r9} ✓` : `Routing ${r9} ✕ check digit`;
        if (!okR && /^\d{8}$/.test(r9.slice(0, 8))) {
          const cd = abaCheckDigit(r9.slice(0, 8));
          fixBtn = `<button type="button" class="btn raw-fix-cd" data-cd="${cd}" style="padding:2px 6px;font-size:11px;margin-top:3px">Fix check digit (${cd})</button>`;
        }
      }
      const fieldIss = iss.filter((i) => i.start && i.end && fd.start <= i.end && i.start <= fd.end);
      const rowCls = fieldIss.some((i) => i.severity === 'error') ? 'has-err' : fieldIss.some((i) => i.severity === 'warning') ? 'has-warn' : '';
      const maxLen = fd.end - fd.start + 1;
      let cellHtml;
      if (isPad9 || fd.key === 'recordType') {
        const shown = v.trim() === '' ? '<span class="muted">(blank)</span>' : esc(v.replace(/ /g, '·'));
        cellHtml = shown;
      } else if (fd.key === 'dfiAccountNumber' && raw[0] === '6' && state.mask) {
        cellHtml = `<input class="raw-edit-inp" data-start="${fd.start}" data-end="${fd.end}" data-type="${fd.type}" data-masked="1" maxlength="${maxLen}" value="" placeholder="${esc(acct(v.trim()))} (type to replace)" />`;
      } else {
        const editVal = (fd.type === 'AMOUNT' || fd.type === 'N' || fd.type === 'DIGIT') ? rawVal.trim() : rawVal.trimEnd();
        cellHtml = `<input class="raw-edit-inp" data-start="${fd.start}" data-end="${fd.end}" data-type="${fd.type}" maxlength="${maxLen}" value="${esc(editVal)}" data-orig="${esc(editVal)}" />`;
      }
      html += `<tr class="${rowCls}"><td class="pos">${fd.start}–${fd.end}</td><td>${esc(fd.label)}${note ? `<div class="muted">${esc(note)}</div>` : ''}${fixBtn}</td><td class="val">${cellHtml}</td></tr>`;
    }
    html += '</table>';
  }
  el.innerHTML = html;
}

function applyRawDetailEdits() {
  const ln = state.selectedLine;
  if (!ln) return;
  const inputs = [...document.querySelectorAll('#rawDetail .raw-edit-inp')];
  const patches = [];
  for (const inp of inputs) {
    const el = /** @type {HTMLInputElement} */ (inp);
    if (el.dataset.masked === '1' && el.value.trim() === '') continue;
    if (el.dataset.orig !== undefined && el.value === el.dataset.orig) continue;
    const start = Number(el.dataset.start);
    const end = Number(el.dataset.end);
    const type = el.dataset.type || '';
    const isNum = type === 'AMOUNT' || type === 'N' || type === 'DIGIT';
    patches.push({
      start,
      end,
      value: el.value,
      padChar: isNum ? '0' : ' ',
      align: isNum ? 'right' : 'left',
    });
  }
  if (!patches.length) {
    toast('No field changes to save on this line');
    return;
  }
  const res = updateAchRawLine(state.rawText, ln, patches);
  if (res.error) { toast(res.error); return; }
  pushUndo();
  loadText(state.fileName, res.text, true);
  goToLine(ln);
  toast(`Updated line ${ln} & recalculated totals`);
}

function goToLine(line, hl) {
  state.selectedLine = line;
  state.highlight = hl || { line };
  switchTab('raw');
  const sc = $('#rawScroll');
  sc.scrollTop = Math.max(0, (line - 1) * ROW_H - sc.clientHeight / 3);
  drawRawRows();
  renderDetail();
}

// ---------- tabs ----------
function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach((b) => {
    const active = /** @type {HTMLElement} */ (b).dataset.tab === name;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  for (const t of ['issues', 'entries', 'raw']) $(`#tab-${t}`).hidden = t !== name;
  if (name === 'entries' && entriesDirty && state.result) { renderEntries(); entriesDirty = false; }
  if (name === 'raw') requestAnimationFrame(drawRawRows);
}

// ---------- exports ----------
async function saveText(defaultName, contents, filterName, ext) {
  if (tauri?.dialog?.save && tauri?.core?.invoke) {
    const path = await tauri.dialog.save({ defaultPath: defaultName, filters: [{ name: filterName, extensions: [ext] }] });
    if (!path) return false;
    await tauri.core.invoke('save_text_file', { path, contents });
    if (ext === 'ach' && contents === state.rawText) savedText = contents;
    toast(`Saved ${path}`);
    return true;
  }
  const blob = new Blob([contents], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = defaultName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  if (ext === 'ach' && contents === state.rawText) savedText = contents;
  return true;
}

const baseName = () => state.fileName.replace(/\.[^.]+$/, '') || 'ach-file';

function buildReport() {
  const r = state.result;
  const s = r.summary;
  const h = r.fileHeader || {};
  const now = new Date();
  const statusText = s.status === 'fail' ? `FAILED: ${plural(s.errors, 'error')}` : s.status === 'warn' ? `PASSED WITH ${plural(s.warnings, 'WARNING').toUpperCase()}` : 'PASSED';
  const color = s.status === 'fail' ? '#d92d20' : s.status === 'warn' ? '#b54708' : '#067647';
  const batchRows = r.batches.map((b) => `<tr><td>${esc(b.header.batchNumber)}</td><td>${esc(b.header.companyName)}</td><td>${esc(b.header.secCode)}</td><td>${esc(b.header.companyEntryDescription)}</td><td>${esc(fmtDate(b.header.effectiveEntryDate))}</td><td class="n">${b.entries.length}</td><td class="n">${formatMoney(b.computed?.totalCredit ?? NaN)}</td><td class="n">${formatMoney(b.computed?.totalDebit ?? NaN)}</td></tr>`).join('');
  const issueRows = r.issues.map((i) => `<tr><td>${esc(i.severity)}</td><td>${i.line ?? ''}</td><td>${esc(i.field ?? '')}</td><td>${esc(i.message)}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>ACH Preflight report – ${esc(state.fileName)}</title>
<style>body{font:13px/1.45 system-ui,Segoe UI,sans-serif;color:#1b1f24;max-width:960px;margin:32px auto;padding:0 24px}h1{font-size:20px;margin:0}
.status{font-size:18px;font-weight:700;color:${color};border:2px solid ${color};padding:10px 14px;border-radius:10px;margin:16px 0}
table{border-collapse:collapse;width:100%;margin:8px 0 20px}th,td{border-bottom:1px solid #e3e6ea;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f6f7f9}
.n{text-align:right;font-variant-numeric:tabular-nums}.kv td:first-child{color:#667085;width:220px}.sign{display:flex;gap:40px;margin-top:40px}.sign div{flex:1;border-top:1px solid #1b1f24;padding-top:6px;color:#667085}
.foot{color:#667085;font-size:11px;margin-top:30px}</style></head><body>
<h1>ACH Pre-flight Report</h1><div style="color:#667085">${esc(state.fileName)} · generated ${esc(now.toLocaleString())}</div>
<div class="status">${statusText}</div>
<table class="kv">
<tr><td>Destination</td><td>${esc(h.immediateDestinationName || '')} (${esc(h.immediateDestination || '')})</td></tr>
<tr><td>Origin</td><td>${esc(h.immediateOriginName || '')} (${esc(h.immediateOrigin || '')})</td></tr>
<tr><td>File creation</td><td>${esc(fmtDate(h.fileCreationDate))} ${esc(h.fileCreationTime || '')} · modifier ${esc(h.fileIdModifier || '')}</td></tr>
<tr><td>Batches / entries / addenda</td><td>${s.batchCount} / ${s.entryCount} / ${s.addendaCount}</td></tr>
<tr><td>Total credits</td><td>${formatMoney(s.totalCreditCents)} (${s.creditCount})</td></tr>
<tr><td>Total debits</td><td>${formatMoney(s.totalDebitCents)} (${s.debitCount})</td></tr>
<tr><td>Entry hash (computed)</td><td>${r.computed ? String(r.computed.entryHash).padStart(10, '0') : '—'}</td></tr>
</table>
<h2 style="font-size:15px">Batches</h2><table><tr><th>#</th><th>Company</th><th>SEC</th><th>Description</th><th>Effective</th><th class="n">Entries</th><th class="n">Credits</th><th class="n">Debits</th></tr>${batchRows}</table>
<h2 style="font-size:15px">Issues (${r.issues.length})</h2>${r.issues.length ? `<table><tr><th>Severity</th><th>Line</th><th>Field</th><th>Message</th></tr>${issueRows}</table>` : '<p>No issues found.</p>'}
<div class="sign"><div>Prepared by / date</div><div>Approved by / date</div></div>
<div class="foot">Generated offline by <a href="https://achpreflight.com/?utm_source=report&amp;utm_medium=report_footer&amp;utm_campaign=report_referral">ACH Preflight</a>. This report checks file format and internal consistency only; it does not verify account ownership, available funds, or your bank's specific requirements.</div>
</body></html>`;
}

async function doExport(kind) {
  if (!state.result) return;
  if (kind === 'ach') await saveText(`${baseName()}.ach`, state.rawText, 'ACH file', 'ach');
  if (kind === 'pain001') await saveText(`${baseName()}-pain001.xml`, achToPain001(state.result, { maskAccounts: state.mask, fileName: state.fileName }), 'ISO 20022 pain.001 XML', 'xml');
  if (kind === 'entries') await saveText(`${baseName()}-entries.csv`, entriesToCsv(state.result, { maskAccounts: state.mask }), 'CSV', 'csv');
  if (kind === 'issues') await saveText(`${baseName()}-issues.csv`, issuesToCsv(state.result), 'CSV', 'csv');
  if (kind === 'report') await saveText(`${baseName()}-preflight-report.html`, buildReport(), 'HTML report', 'html');
  if (kind === 'remittance') openRemittanceModal();
  if (kind === 'print') {
    const prev = document.querySelector('.tabs button.active')?.getAttribute('data-tab') || 'issues';
    window.print();
    switchTab(prev);
  }
}

// ---------- events ----------
function openPicker() { /** @type {HTMLInputElement} */ ($('#fileInput')).click(); }
$('#openBtn').addEventListener('click', openPicker);
$('#openBtn2').addEventListener('click', openPicker);
$('#fileInput').addEventListener('change', (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  if (input.files?.[0]) readFile(input.files[0]);
  input.value = '';
});
document.querySelectorAll('[data-sample]').forEach((b) => b.addEventListener('click', () => loadSample(/** @type {HTMLElement} */ (b).dataset.sample)));

$('#maskToggle').addEventListener('change', (ev) => {
  state.mask = /** @type {HTMLInputElement} */ (ev.target).checked;
  if (state.result) { renderEntries(); drawRawRows(); renderDetail(); }
  if (vaultState.unlocked) renderVaultRows();
});

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => switchTab(/** @type {HTMLElement} */ (b).dataset.tab)));

$('#tab-issues').addEventListener('click', (ev) => {
  const el = /** @type {HTMLElement} */ (ev.target).closest('[data-issue]');
  if (!el) return;
  const is = state.result.issues[Number(/** @type {HTMLElement} */ (el).dataset.issue)];
  if (is.line) goToLine(is.line, { line: is.line, start: is.start, end: is.end });
});
$('#batches').addEventListener('click', (ev) => {
  const editBtn = /** @type {HTMLElement} */ (ev.target).closest('.e-edit');
  if (editBtn) {
    ev.stopPropagation();
    openEditEntryModal(Number(/** @type {HTMLElement} */ (editBtn).dataset.editLine));
    return;
  }
  const delBtn = /** @type {HTMLElement} */ (ev.target).closest('.e-del');
  if (delBtn) {
    ev.stopPropagation();
    const ln = Number(/** @type {HTMLElement} */ (delBtn).dataset.delLine);
    pushUndo();
    const { text } = deleteAchEntry(state.rawText, ln);
    loadText(state.fileName, text, true);
    switchTab('entries');
    toast(`Removed entry on line ${ln} (Ctrl+Z to undo)`);
    return;
  }
  const tr = /** @type {HTMLElement} */ (ev.target).closest('tr[data-line]');
  if (tr) goToLine(Number(/** @type {HTMLElement} */ (tr).dataset.line));
});
$('#rawRows').addEventListener('click', (ev) => {
  const row = /** @type {HTMLElement} */ (ev.target).closest('.raw-row');
  if (!row) return;
  state.selectedLine = Number(/** @type {HTMLElement} */ (row).dataset.line);
  const first = (state.lineIssues.get(state.selectedLine) || []).find((i) => i.start);
  state.highlight = first ? { line: state.selectedLine, start: first.start, end: first.end } : null;
  drawRawRows();
  renderDetail();
});
$('#rawDetail').addEventListener('click', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  if (t.id === 'rawSaveBtn') {
    applyRawDetailEdits();
    return;
  }
  const cdBtn = t.closest('.raw-fix-cd');
  if (cdBtn && state.selectedLine) {
    const cd = /** @type {HTMLElement} */ (cdBtn).dataset.cd || '';
    const ln = state.selectedLine;
    const res = updateAchRawLine(state.rawText, ln, [{ start: 12, end: 12, value: cd, padChar: '0', align: 'right' }]);
    if (!res.error) {
      pushUndo();
      loadText(state.fileName, res.text, true);
      goToLine(ln);
      toast(`Fixed routing check digit on line ${ln}`);
    }
  }
});
$('#rawDetail').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && /** @type {HTMLElement} */ (ev.target).classList.contains('raw-edit-inp')) {
    ev.preventDefault();
    applyRawDetailEdits();
  }
});
let rafPending = false;
$('#rawScroll').addEventListener('scroll', () => {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; drawRawRows(); });
});
window.addEventListener('resize', () => state.result && drawRawRows());

let searchTimer = 0;
$('#entrySearch').addEventListener('input', (ev) => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => { state.search = /** @type {HTMLInputElement} */ (ev.target).value; renderEntries(); }, 120);
});

// export menu
const menuList = /** @type {HTMLElement} */ ($('#exportMenu .menu-list'));
$('#exportBtn').addEventListener('click', (ev) => { ev.stopPropagation(); menuList.hidden = !menuList.hidden; });
document.addEventListener('click', () => { menuList.hidden = true; });
menuList.addEventListener('click', (ev) => {
  const b = /** @type {HTMLElement} */ (ev.target).closest('[data-export]');
  if (b) doExport(/** @type {HTMLElement} */ (b).dataset.export).catch((e) => toast(`Export failed: ${e}`));
});

// drag & drop anywhere
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#dragOverlay').hidden = false; });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dragOverlay').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dragOverlay').hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) readFile(file);
});

// keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); openPicker(); }
  if (mod && e.key.toLowerCase() === 's' && !$('#createWizard').hidden) { e.preventDefault(); saveProjectToFile(); }
  if (mod && e.key.toLowerCase() === 'p' && state.result) { e.preventDefault(); doExport('print'); }
  if (mod && e.key.toLowerCase() === 'z' && state.undoStack.length && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName || '')) {
    e.preventDefault();
    performUndo();
  }
  if (e.key === 'Escape') {
    if (!$('#editEntryModal').hidden) closeEditModal();
    if (!$('#licenseModal').hidden) $('#licenseModal').hidden = true;
    if (!$('#abaModal').hidden) $('#abaModal').hidden = true;
    if (!$('#profileModal').hidden) $('#profileModal').hidden = true;
  }
});
$('#undoBtn').addEventListener('click', performUndo);

// ---------- CSV -> ACH generator ----------
const csvState = { headers: /** @type {string[]} */ ([]), rows: /** @type {string[][]} */ ([]), fileName: 'batch.csv', lastGenerated: /** @type {any} */ (null) };

function initCsvGen() {
  const presetSel = /** @type {HTMLSelectElement} */ ($('#csvPreset'));
  presetSel.innerHTML = Object.entries(BANK_PRESETS)
    .map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`)
    .join('');
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  /** @type {HTMLInputElement} */ ($('#cfgEffDate')).value = tomorrow;

  presetSel.addEventListener('change', () => {
    const p = BANK_PRESETS[presetSel.value];
    if (!p) return;
    /** @type {HTMLInputElement} */ ($('#cfgDestRouting')).value = p.destRouting;
    /** @type {HTMLInputElement} */ ($('#cfgDestName')).value = p.destName;
    /** @type {HTMLInputElement} */ ($('#cfgOffsetRouting')).value = p.destRouting;
    /** @type {HTMLInputElement} */ ($('#cfgBalanced')).checked = p.balancedOffset;
    $('#offsetFields').hidden = !p.balancedOffset;
    refreshCsvPreview();
  });

  $('#cfgBalanced').addEventListener('change', (ev) => {
    $('#offsetFields').hidden = !(/** @type {HTMLInputElement} */ (ev.target).checked);
    refreshCsvPreview();
  });

  ['#cfgDestRouting', '#cfgDestName', '#cfgOriginId', '#cfgOriginName', '#cfgCompanyName', '#cfgCompanyId', '#cfgSec', '#cfgDesc', '#cfgEffDate', '#cfgOffsetRouting', '#cfgOffsetAccount']
    .forEach((sel) => $(sel).addEventListener('input', refreshCsvPreview));
}

function openCsvGen() {
  showView('csvGen');
  setActiveNav('csv');
  $('#fileName').textContent = 'CSV → ACH Converter';
  $('main').scrollTop = 0;
}

function closeCsvGen() {
  goHome();
}

function autoMapHeader(headers, patterns, required) {
  const idx = headers.findIndex((h) => patterns.some((rx) => rx.test(h)));
  if (idx >= 0) return idx;
  return required ? 0 : -1;
}

function loadCsvText(name, text) {
  const { headers, rows } = parseCsv(text);
  if (!headers.length || !rows.length) {
    toast('CSV file appears empty or missing data rows.');
    return;
  }
  csvState.headers = headers;
  csvState.rows = rows;
  csvState.fileName = name;
  $('#csvFileLabel').textContent = `${name} (${rows.length} rows)`;

  const fields = [
    ['mapName', 'Receiver Name', [/name|employee|vendor|payee|recipient/i], true],
    ['mapRouting', 'Routing #', [/routing|aba|transit/i], true],
    ['mapAccount', 'Account #', [/account|acct/i], true],
    ['mapAmount', 'Amount', [/amount|amt|pay|total|sum/i], true],
    ['mapType', 'Type / Direction', [/type|dir|code|tc/i], false],
    ['mapId', 'Employee / Invoice ID', [/id|emp|inv|ref/i], false],
    ['mapAddenda', 'Addenda Note', [/addenda|memo|note|desc/i], false],
  ];

  const optsNone = '<option value="-1">(none)</option>';
  const optsCols = headers.map((h, i) => `<option value="${i}">${esc(h)}</option>`).join('');
  $('#csvMapping').hidden = false;
  $('#csvMapping').innerHTML = fields.map(([id, label, pats, req]) => {
    const chosen = autoMapHeader(headers, /** @type {RegExp[]} */ (pats), /** @type {boolean} */ (req));
    return `<label class="field-row"><span>${label}</span><select id="${id}">${req ? '' : optsNone}${optsCols}</select></label>`;
  }).join('');

  fields.forEach(([id, , pats, req]) => {
    const sel = /** @type {HTMLSelectElement} */ (document.getElementById(/** @type {string} */ (id)));
    sel.value = String(autoMapHeader(headers, /** @type {RegExp[]} */ (pats), /** @type {boolean} */ (req)));
    sel.addEventListener('change', refreshCsvPreview);
  });
  refreshCsvPreview();
  /** @type {HTMLButtonElement} */ ($('#csvSaveTemplateBtn')).disabled = false;
}

function refreshCsvPreview() {
  if (!csvState.rows.length) return;
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value;
  const map = {
    nameCol: Number(val('mapName')),
    routingCol: Number(val('mapRouting')),
    accountCol: Number(val('mapAccount')),
    amountCol: Number(val('mapAmount')),
    typeCol: Number(val('mapType')),
    idCol: Number(val('mapId')),
    addendaCol: Number(val('mapAddenda')),
  };
  const res = csvToAch(csvState.rows, map, {
    destRouting: val('cfgDestRouting'),
    destName: val('cfgDestName'),
    originId: val('cfgOriginId'),
    originName: val('cfgOriginName'),
    companyName: val('cfgCompanyName'),
    companyId: val('cfgCompanyId'),
    secCode: val('cfgSec'),
    entryDesc: val('cfgDesc'),
    effectiveDate: val('cfgEffDate'),
    balancedOffset: /** @type {HTMLInputElement} */ ($('#cfgBalanced')).checked,
    offsetRouting: val('cfgOffsetRouting'),
    offsetAccount: val('cfgOffsetAccount'),
  });
  csvState.lastGenerated = res;
  const ok = res.errors.length === 0 && Boolean(res.text);
  /** @type {HTMLButtonElement} */ ($('#csvGenerateBtn')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('#csvSaveBtn')).disabled = !ok;
  $('#csvStatus').innerHTML = ok
    ? `<div class="ok">✓ Ready to generate: ${esc(res.summaryLabel)}</div>`
    : `<div class="err"><strong>${res.errors.length} issue(s) to fix:</strong><ul>${res.errors.slice(0, 8).map((e) => `<li>${esc(e)}</li>`).join('')}${res.errors.length > 8 ? `<li>…and ${res.errors.length - 8} more</li>` : ''}</ul></div>`;
}

initCsvGen();
$('#csvGenBtn').addEventListener('click', openCsvGen);
$('#csvGenBtn2').addEventListener('click', openCsvGen);
$('#csvCloseBtn').addEventListener('click', closeCsvGen);
$('#csvPickBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#csvFileInput')).click());
$('#csvFileInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (f) loadCsvText(f.name, await f.text());
  input.value = '';
});
$('#csvSampleBtn').addEventListener('click', () => loadCsvText('sample-payroll.csv', SAMPLE_CSV));
$('#csvGenerateBtn').addEventListener('click', () => {
  if (!csvState.lastGenerated?.text) return;
  const outName = csvState.fileName.replace(/\.[^.]+$/, '') + '.ach';
  loadText(outName, csvState.lastGenerated.text);
  toast(`Generated ${outName}`);
});
$('#csvSaveBtn').addEventListener('click', async () => {
  if (!csvState.lastGenerated?.text) return;
  const outName = csvState.fileName.replace(/\.[^.]+$/, '') + '.ach';
  await saveText(outName, csvState.lastGenerated.text, 'ACH file', 'ach');
});

// ---------- Encrypted Payee Vault ----------
const VAULT_STORAGE_KEY = 'ach_preflight_vault_v1';
const vaultState = {
  unlocked: false,
  passphrase: '',
  legacyPassphrase: false,
  payees: /** @type {any[]} */ ([]),
  originators: /** @type {any[]} */ ([]),
  activeOrigId: '',
  selected: new Set(),
  groupFilter: 'all',
};

function hasStoredVault() {
  return Boolean(localStorage.getItem(VAULT_STORAGE_KEY));
}

async function saveVaultToStorage() {
  if (!vaultState.unlocked || !vaultState.passphrase) return;
  const envelope = await encryptVault(
    { payees: vaultState.payees, originators: vaultState.originators, updatedAt: new Date().toISOString() },
    vaultState.passphrase,
    { purpose: 'vault', allowLegacyPassphrase: vaultState.passphrase.length < 12 },
  );
  localStorage.setItem(VAULT_STORAGE_KEY, envelope);
}

function applyOriginatorProfile(orig) {
  if (!orig) return;
  const set = (id, v) => { /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value = v ?? ''; };
  set('cfgDestRouting', orig.destRouting);
  set('cfgDestName', orig.destName);
  set('cfgOriginId', orig.originId);
  set('cfgOriginName', orig.originName);
  set('cfgCompanyName', orig.companyName);
  set('cfgCompanyId', orig.companyId);
  set('cfgSec', orig.secCode || 'PPD');
  set('cfgDesc', orig.entryDesc || 'PAYROLL');
  /** @type {HTMLInputElement} */ ($('#cfgBalanced')).checked = Boolean(orig.balancedOffset);
  $('#offsetFields').hidden = !orig.balancedOffset;
  set('cfgOffsetRouting', orig.offsetRouting || orig.destRouting);
  set('cfgOffsetAccount', orig.offsetAccount || '');
  refreshCsvPreview();
  updateVaultBatchSummary();
  updateStatusBar();
}

function renderOriginatorSelect() {
  const sel = /** @type {HTMLSelectElement} */ ($('#vaultOrigSelect'));
  sel.innerHTML = vaultState.originators
    .map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`)
    .join('');
  if (vaultState.activeOrigId && vaultState.originators.some((o) => o.id === vaultState.activeOrigId)) {
    sel.value = vaultState.activeOrigId;
  } else if (vaultState.originators.length) {
    vaultState.activeOrigId = vaultState.originators[0].id;
    sel.value = vaultState.activeOrigId;
  }
}

function openVaultView() {
  showView('payeeVault');
  setActiveNav('payees');
  $('#fileName').textContent = 'Encrypted Payee Address Book';
  $('main').scrollTop = 0;
  renderVaultScreen();
}

function closeVaultView() {
  goHome();
}

function renderVaultScreen() {
  const exists = hasStoredVault();
  $('#vaultLockCard').hidden = vaultState.unlocked;
  $('#vaultBody').hidden = !vaultState.unlocked;
  $('#vaultLockErr').innerHTML = '';
  updateStatusBar();
  if (!vaultState.unlocked) {
    $('#vaultLockTitle').textContent = exists ? 'Unlock Your Saved Payee Vault' : 'Step 1: Set a Vault Passphrase';
    $('#vaultLockDesc').textContent = exists
      ? 'A Payee Vault is already saved on this PC. Enter the passphrase you created earlier to view or edit your payees.'
      : 'No Payee Vault exists yet. Choose any passphrase (at least 12 characters) to encrypt and save your payees locally.';
    const passEl = /** @type {HTMLInputElement} */ ($('#vaultPassInput'));
    passEl.placeholder = exists ? 'Enter your saved passphrase' : 'Choose a passphrase (12+ characters)';
    $('#vaultUnlockBtn').textContent = exists ? 'Unlock Vault' : 'Create & Unlock';
    updateVaultPassHint();
    $('#vaultDemoWrap').hidden = exists;
    $('#vaultResetWrap').hidden = !exists;
    return;
  }
  renderOriginatorSelect();
  renderVaultRows();
}

function visiblePayees() {
  return vaultState.groupFilter === 'all'
    ? vaultState.payees
    : vaultState.payees.filter((p) => p.group === vaultState.groupFilter);
}

function renderVaultRows() {
  const list = visiblePayees();
  const tbody = $('#vaultRows');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="muted" style="text-align:center;padding:20px">No payees in this group yet. Add one above.</td></tr>';
  } else {
    tbody.innerHTML = list.map((p) => {
      const checked = vaultState.selected.has(p.id) ? 'checked' : '';
      return `<tr>
        <td><input type="checkbox" class="v-sel" data-id="${esc(p.id)}" ${checked} /></td>
        <td><strong>${esc(p.name)}</strong></td>
        <td><span class="pill">${esc(p.group)}</span></td>
        <td class="mono">${esc(p.routing)}</td>
        <td class="mono">${esc(acct(p.account))}</td>
        <td>${esc(p.type)}</td>
        <td class="num"><input class="vault-amt" data-amt-id="${esc(p.id)}" value="${esc(p.amount)}" /></td>
        <td class="mono">${esc(p.receiverId || '')}</td>
        <td><button class="btn v-del" data-del-id="${esc(p.id)}" title="Delete payee" style="padding:3px 8px">✕</button></td>
      </tr>`;
    }).join('');
  }
  updateVaultBatchSummary();
  updateStatusBar();
}

function buildVaultBatchAch() {
  const chosen = vaultState.payees.filter((p) => vaultState.selected.has(p.id));
  if (!chosen.length) return null;
  const rows = chosen.map((p) => [p.name, p.routing, p.account, p.amount, p.type, p.receiverId || '', p.addenda || '']);
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value;
  return csvToAch(rows, { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: 4, idCol: 5, addendaCol: 6 }, {
    destRouting: val('cfgDestRouting'),
    destName: val('cfgDestName'),
    originId: val('cfgOriginId'),
    originName: val('cfgOriginName'),
    companyName: val('cfgCompanyName'),
    companyId: val('cfgCompanyId'),
    secCode: val('cfgSec'),
    entryDesc: val('cfgDesc'),
    effectiveDate: val('cfgEffDate'),
    balancedOffset: /** @type {HTMLInputElement} */ ($('#cfgBalanced')).checked,
    offsetRouting: val('cfgOffsetRouting'),
    offsetAccount: val('cfgOffsetAccount'),
  });
}

function updateVaultBatchSummary() {
  const chosen = vaultState.payees.filter((p) => vaultState.selected.has(p.id));
  const res = chosen.length ? buildVaultBatchAch() : null;
  const ok = Boolean(res && res.errors.length === 0 && res.text);
  /** @type {HTMLButtonElement} */ ($('#vaultPrenoteBtn')).disabled = chosen.length === 0;
  /** @type {HTMLButtonElement} */ ($('#vaultGenBtn')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('#vaultSaveAchBtn')).disabled = !ok;

  const effDate = /** @type {HTMLInputElement} */ ($('#cfgEffDate')).value || '—';
  let drCnt = 0, drCents = 0, crCnt = 0, crCents = 0, preCnt = 0;
  for (const p of chosen) {
    const t = String(p.type || '').toLowerCase();
    const c = Math.round(Number(String(p.amount || '0').replace(/[$,\s]/g, '')) * 100) || 0;
    if (t.includes('prenote') || t === '23' || t === '28' || t === '33' || t === '38') preCnt++;
    else if (t.includes('deb') || t === '27' || t === '37') { drCnt++; drCents += c; }
    else { crCnt++; crCents += c; }
  }
  if (res && ok && res.totalDebitCents > drCents) {
    drCnt++;
    drCents = res.totalDebitCents;
  } else if (res && ok && res.totalCreditCents > crCents) {
    crCnt++;
    crCents = res.totalCreditCents;
  }
  $('#vsDebits').textContent = `${drCnt} · ${formatMoney(drCents)}`;
  $('#vsCredits').textContent = `${crCnt} · ${formatMoney(crCents)}`;
  $('#vsPrenotes').textContent = String(preCnt);
  $('#vsTotal').textContent = String(res?.entryCount ?? chosen.length);
  $('#vsDate').textContent = effDate;

  if (!chosen.length) {
    $('#vaultRunSummary').textContent = '0 payees selected';
  } else if (res && res.errors.length) {
    $('#vaultRunSummary').innerHTML = `<span style="color:var(--err)">${esc(res.errors[0])}</span>`;
  } else if (res) {
    $('#vaultRunSummary').textContent = `Ready to create ACH file: ${res.summaryLabel}`;
  }
}

function goHome() {
  showView('empty');
  setActiveNav('home');
  $('#fileName').textContent = state.result ? `${state.fileName} (loaded)` : 'Dashboard · Ready';
  renderDashKpis();
  $('main').scrollTop = 0;
}

$('#homeBtn').addEventListener('click', goHome);
$('#navHome').addEventListener('click', goHome);
$('#navInspector').addEventListener('click', () => {
  if (!state.result) return;
  showView('results');
  setActiveNav('results');
  $('#fileName').textContent = `${state.fileName} · ${plural(state.result.lineCount, 'record')}`;
  if (!$('#tab-raw').hidden) requestAnimationFrame(drawRawRows);
});
$('#step3Btn').addEventListener('click', () => openWizard(3));
$('#payeesBtn').addEventListener('click', openVaultView);

$('#mergeBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#mergeInput')).click());
$('#mergeInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const files = [...(input.files || [])];
  input.value = '';
  if (files.length < 2) { toast('Select 2 or more .ach files to merge.'); return; }
  const texts = await Promise.all(files.map((f) => f.text()));
  const merged = mergeAchFiles(texts);
  if (merged.errors.length) { toast(merged.errors[0]); return; }
  loadText('merged.ach', merged.text);
  toast(`Merged ${files.length} files (${merged.batchCount} batches)`);
});

$('#reverseBtn').addEventListener('click', () => {
  if (!state.rawText) return;
  const check = checkReversalEligibility(state.rawText, { reason: 'DUPLICATE_ENTRY' });
  const msg = check.eligible
    ? `Create a REVERSAL batch (${check.entryCount} entries)?\n\nNACHA rules require a permitted reason (e.g. duplicate/incorrect entry) and transmittal within 5 banking days of settlement.`
    : `Reversal Eligibility Warning:\n• ${check.warnings.join('\n• ')}\n\nProceed with creating REVERSAL batch anyway?`;
  if (!confirm(msg)) return;
  pushUndo();
  const rev = reverseAchFile(state.rawText, { reason: 'DUPLICATE_ENTRY' });
  const outName = state.fileName.replace(/(\.[^.]+)?$/, '-reversal.ach');
  loadText(outName, rev.text, true);
  logAudit('CREATE_REVERSAL', outName, `Created reversal (${rev.flippedCount} entries flipped, maxBankingDays=${check.maxBankingDays})`);
  toast(`Created REVERSAL batch (${rev.flippedCount} entries flipped)`);
});

$('#quickCsvBtn').addEventListener('click', () => doExport('entries'));

// ---------- Inline ACH Entry Editor Modal ----------
let editingLine = 0;
function initEditModal() {
  const sel = /** @type {HTMLSelectElement} */ ($('#edTxCode'));
  sel.innerHTML = Object.entries(TRANSACTION_CODES)
    .map(([code, info]) => `<option value="${code}">${code} — ${esc(info.label)}</option>`)
    .join('');
}
initEditModal();

function openEditEntryModal(lineNo) {
  let entry = null;
  for (const b of state.result?.batches || []) {
    entry = b.entries.find((e) => e.line === lineNo);
    if (entry) break;
  }
  if (!entry) return;
  editingLine = lineNo;
  $('#editModalTitle').textContent = `Edit Entry · Line ${lineNo}`;
  /** @type {HTMLInputElement} */ ($('#edName')).value = entry.receiverName || '';
  /** @type {HTMLInputElement} */ ($('#edId')).value = entry.identificationNumber || '';
  /** @type {HTMLInputElement} */ ($('#edRouting')).value = entry.routing || '';
  /** @type {HTMLInputElement} */ ($('#edAccount')).value = entry.dfiAccountNumber || '';
  /** @type {HTMLInputElement} */ ($('#edAmount')).value = Number.isFinite(entry.amountCents) ? (entry.amountCents / 100).toFixed(2) : '0.00';
  /** @type {HTMLSelectElement} */ ($('#edTxCode')).value = entry.transactionCode || '22';
  $('#editModalErr').innerHTML = '';
  $('#editEntryModal').hidden = false;
}

function closeEditModal() {
  $('#editEntryModal').hidden = true;
  editingLine = 0;
}

function openAddEntryModal() {
  if (!state.result?.batches?.length) {
    toast('No batch found in file. Use Edit as Project to build in the Wizard.');
    return;
  }
  editingLine = -1;
  $('#editModalTitle').textContent = 'Add New ACH Entry';
  /** @type {HTMLInputElement} */ ($('#edName')).value = '';
  /** @type {HTMLInputElement} */ ($('#edId')).value = '';
  /** @type {HTMLInputElement} */ ($('#edRouting')).value = '';
  /** @type {HTMLInputElement} */ ($('#edAccount')).value = '';
  /** @type {HTMLInputElement} */ ($('#edAmount')).value = '0.00';
  /** @type {HTMLSelectElement} */ ($('#edTxCode')).value = '22';
  $('#editModalErr').innerHTML = '';
  $('#editEntryModal').hidden = false;
}

function openInspectorInWizard() {
  if (!state.result) return;
  const r = state.result;
  const fh = r.fileHeader || {};
  const b0 = r.batches?.[0]?.header || {};
  const sec = String(b0.secCode || '').toUpperCase();
  const desc = String(b0.companyEntryDescription || '').toUpperCase();
  const hasDebits = (r.batches || []).some((b) => b.entries.some((e) => [27, 28, 37, 38].includes(Number(e.transactionCode))));
  let purpose = 'payroll';
  if (hasDebits || desc.includes('COLLECT')) purpose = 'collect';
  else if (sec === 'CCD' || desc.includes('PURCH') || desc.includes('BILL')) purpose = 'vendor';

  const eff = String(b0.effectiveEntryDate || '');
  const effDate = /^\d{6}$/.test(eff) ? `20${eff.slice(0, 2)}-${eff.slice(2, 4)}-${eff.slice(4, 6)}` : new Date().toISOString().slice(0, 10);
  const destRouting = String(fh.immediateDestination || '').replace(/\D/g, '').slice(0, 9) || '021000021';
  const recipients = [];
  for (const b of r.batches || []) {
    for (const e of b.entries || []) {
      const addenda = (e.addenda || []).map((a) => a.paymentRelatedInformation || '').filter(Boolean).join(' ').trim();
      recipients.push({
        name: (e.receiverName || '').trim(),
        routing: e.routing || `${e.rdfiId || ''}${e.checkDigit || ''}`,
        account: (e.dfiAccountNumber || '').trim(),
        amount: Number.isFinite(e.amountCents) ? (e.amountCents / 100).toFixed(2) : '0.00',
        type: String(e.transactionCode || '22'),
        id: (e.identificationNumber || '').trim(),
        addenda,
      });
    }
  }

  const base = defaultProjectData(wizState.projects.length + 1);
  const proj = {
    ...base,
    step: 2,
    projectName: (state.fileName || base.projectName).replace(/\.[^.]+$/, ''),
    purpose,
    companyName: (b0.companyName || base.companyName).trim(),
    companyId: (b0.companyIdentification || fh.immediateOrigin || base.companyId).trim(),
    destRouting,
    destName: (fh.immediateDestinationName || base.destName).trim(),
    effDate,
    recipients,
    updatedAt: new Date().toISOString(),
  };
  wizState.projects.unshift(proj);
  applyProjectToUI(proj);
  persistProjects();
  openWizard(2);
  toast(`Loaded ${recipients.length} entry/entries into project "${proj.projectName}"`);
}

$('#addEntryBtn').addEventListener('click', openAddEntryModal);
$('#openInWizardBtn').addEventListener('click', openInspectorInWizard);
$('#editAsProjectBtn').addEventListener('click', openInspectorInWizard);

$('#editCancelBtn').addEventListener('click', closeEditModal);
$('#editCancelBtn2').addEventListener('click', closeEditModal);
$('#editEntryForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (!editingLine) return;
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const amtNum = Number(val('edAmount').replace(/[$,\s]/g, ''));
  if (!Number.isFinite(amtNum) || amtNum < 0) {
    $('#editModalErr').innerHTML = '<div class="err">Enter a valid dollar amount (e.g. 1250.00).</div>';
    return;
  }
  const payload = {
    receiverName: val('edName'),
    identificationNumber: val('edId'),
    routing: val('edRouting'),
    account: val('edAccount'),
    amountCents: Math.round(amtNum * 100),
    transactionCode: val('edTxCode'),
  };
  const isAdd = editingLine === -1;
  const res = isAdd ? addAchEntry(state.rawText, payload) : updateAchEntry(state.rawText, editingLine, payload);
  if (res.error) {
    $('#editModalErr').innerHTML = `<div class="err">${esc(res.error)}</div>`;
    return;
  }
  const ln = editingLine;
  pushUndo();
  closeEditModal();
  loadText(state.fileName, res.text, true);
  switchTab('entries');
  toast(isAdd ? 'Added new entry & recalculated totals' : `Updated line ${ln} & recalculated totals`);
});

// ---------- $0.00 Prenote Test Batch ----------
$('#vaultPrenoteBtn').addEventListener('click', () => {
  const chosen = vaultState.payees.filter((p) => vaultState.selected.has(p.id));
  if (!chosen.length) return;
  const rows = chosen.map((p) => [p.name, p.routing, p.account, '0.00', p.type, p.receiverId || '', '']);
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value;
  const res = buildPrenoteBatch(rows, {
    destRouting: val('cfgDestRouting'),
    destName: val('cfgDestName'),
    originId: val('cfgOriginId'),
    originName: val('cfgOriginName'),
    companyName: val('cfgCompanyName'),
    companyId: val('cfgCompanyId'),
    secCode: val('cfgSec'),
    effectiveDate: val('cfgEffDate'),
  });
  if (res.errors.length) { toast(res.errors[0]); return; }
  loadText('prenote-test.ach', res.text);
  toast(`Generated $0.00 Prenote test file (${res.entryCount} accounts)`);
});

// ---------- Offline License Key Activation ----------
const LICENSE_KEY_STORAGE = 'ach_preflight_license_v1';
const licenseState = { tier: 'eval', entitlements: getTierEntitlements('eval'), payload: /** @type {any} */ (null) };
async function refreshLicenseStatus() {
  const stored = localStorage.getItem(LICENSE_KEY_STORAGE);
  const el = $('#statusLicense');
  const cur = $('#licCurrent');
  const remBtn = $('#licRemoveBtn');
  if (!stored) {
    licenseState.tier = 'eval';
    licenseState.entitlements = getTierEntitlements('eval');
    licenseState.payload = null;
    el.textContent = 'Evaluation Mode';
    cur.innerHTML = '<div class="muted">Running in Evaluation Mode.</div>';
    remBtn.hidden = true;
    return;
  }
  const check = await verifyLicenseKey(stored);
  if (check.valid && check.payload) {
    licenseState.tier = check.payload.tier;
    licenseState.entitlements = check.entitlements || getTierEntitlements(check.payload.tier);
    licenseState.payload = check.payload;
    const label = `${check.payload.tier.toUpperCase()} · ${check.payload.email}`;
    const expNote = check.payload.expiresAt ? ` · Expires ${check.payload.expiresAt}` : ' · Perpetual';
    el.textContent = `Licensed (${label})`;
    cur.innerHTML = `<div class="ok">✓ Activated: ${esc(label)} (${check.payload.seats || 1} seat${(check.payload.seats || 1) > 1 ? 's' : ''}${esc(expNote)})</div>`;
    remBtn.hidden = false;
  } else {
    licenseState.tier = 'eval';
    licenseState.entitlements = getTierEntitlements('eval');
    licenseState.payload = null;
    el.textContent = check.expired ? 'License Expired' : 'Evaluation Mode';
    cur.innerHTML = `<div class="err">${esc(check.error || 'Stored license key could not be verified.')}</div>`;
    remBtn.hidden = false;
  }
}

$('#licenseBtn').addEventListener('click', () => {
  $('#licErr').innerHTML = '';
  /** @type {HTMLInputElement} */ ($('#licInput')).value = '';
  $('#licenseModal').hidden = false;
  refreshLicenseStatus();
});
$('#licCloseBtn').addEventListener('click', () => { $('#licenseModal').hidden = true; });
$('#licActivateBtn').addEventListener('click', async () => {
  const key = /** @type {HTMLInputElement} */ ($('#licInput')).value.trim();
  const res = await verifyLicenseKey(key);
  if (!res.valid) {
    $('#licErr').innerHTML = `<div class="err">${esc(res.error || 'Invalid license key.')}</div>`;
    return;
  }
  localStorage.setItem(LICENSE_KEY_STORAGE, key);
  $('#licErr').innerHTML = '';
  await refreshLicenseStatus();
  toast(`License activated for ${res.payload?.email}`);
});
$('#licRemoveBtn').addEventListener('click', async () => {
  localStorage.removeItem(LICENSE_KEY_STORAGE);
  await refreshLicenseStatus();
  toast('License removed');
});

updateStatusBar();
refreshLicenseStatus();
$('#payeesBtn2').addEventListener('click', openVaultView);
$('#vaultCloseBtn').addEventListener('click', closeVaultView);

function updateVaultPassHint() {
  const hintEl = $('#vaultPassHint');
  if (!hintEl) return;
  const pass = /** @type {HTMLInputElement} */ ($('#vaultPassInput')).value;
  if (hasStoredVault()) {
    hintEl.textContent = 'Tip: Press Enter to unlock, or click Show to check for typos.';
    hintEl.style.color = '';
  } else if (pass.length >= 12) {
    hintEl.textContent = `✓ ${pass.length} / 12 characters — ready!`;
    hintEl.style.color = 'var(--ok, #16a34a)';
  } else {
    hintEl.textContent = `${pass.length} / 12 characters required (keep it safe — it cannot be recovered).`;
    hintEl.style.color = '';
  }
}

$('#vaultPassInput').addEventListener('input', updateVaultPassHint);
$('#vaultPassInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('#vaultUnlockBtn').click();
  }
});

$('#vaultPassToggleBtn').addEventListener('click', () => {
  const input = /** @type {HTMLInputElement} */ ($('#vaultPassInput'));
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('#vaultPassToggleBtn').textContent = show ? 'Hide' : 'Show';
  input.focus();
});

$('#vaultUnlockBtn').addEventListener('click', async () => {
  const pass = /** @type {HTMLInputElement} */ ($('#vaultPassInput')).value;
  $('#vaultLockErr').innerHTML = '';
  try {
    if (hasStoredVault()) {
      const data = await decryptVault(localStorage.getItem(VAULT_STORAGE_KEY) || '', pass);
      vaultState.payees = data.payees || [];
      vaultState.originators = data.originators?.length ? data.originators : DEMO_ORIGINATORS.map((o) => ({ ...o }));
      vaultState.passphrase = pass;
      vaultState.unlocked = true;
      vaultState.legacyPassphrase = pass.length < 12;
      vaultState.selected = new Set(vaultState.payees.map((p) => p.id));
      await loadWizardDraft();
    } else {
      if (!pass || pass.length < 12) {
        $('#vaultLockErr').innerHTML = '<div class="err">Choose a passphrase of at least 12 characters.</div>';
        return;
      }
      const useDemo = /** @type {HTMLInputElement} */ ($('#vaultDemoCheck')).checked;
      vaultState.payees = useDemo ? DEMO_PAYEES.map((p) => ({ ...p })) : [];
      vaultState.originators = DEMO_ORIGINATORS.map((o) => ({ ...o }));
      vaultState.passphrase = pass;
      vaultState.unlocked = true;
      vaultState.legacyPassphrase = false;
      vaultState.selected = new Set(vaultState.payees.map((p) => p.id));
      await saveVaultToStorage();
      await loadWizardDraft();
    }
    const passInput = /** @type {HTMLInputElement} */ ($('#vaultPassInput'));
    passInput.value = '';
    passInput.type = 'password';
    $('#vaultPassToggleBtn').textContent = 'Show';
    renderVaultScreen();
  } catch (err) {
    $('#vaultLockErr').innerHTML = `<div class="err">${esc(/** @type {Error} */ (err).message)}</div>`;
  }
});

$('#vaultChangePassBtn').addEventListener('click', () => {
  $('#vaultPassErr').textContent = '';
  $('#vaultNewPass').value = '';
  $('#vaultConfirmPass').value = '';
  $('#vaultPassModal').hidden = false;
  $('#vaultNewPass').focus();
});

$('#vaultPassCancelBtn').addEventListener('click', () => {
  $('#vaultPassModal').hidden = true;
  $('#vaultNewPass').value = '';
  $('#vaultConfirmPass').value = '';
});

$('#vaultPassSaveBtn').addEventListener('click', async () => {
  if (!vaultState.unlocked || !vaultState.passphrase) return;
  const next = $('#vaultNewPass').value;
  const confirm = $('#vaultConfirmPass').value;
  if (next.length < 12 || next.length > 1024) {
    $('#vaultPassErr').textContent = 'New passphrase must be between 12 and 1024 characters.';
    return;
  }
  if (confirm !== next) {
    $('#vaultPassErr').textContent = 'Passphrases do not match.';
    return;
  }
  const oldPass = vaultState.passphrase;
  const oldVault = localStorage.getItem(VAULT_STORAGE_KEY);
  const oldProjects = localStorage.getItem(PROJECTS_KEY);
  const saveButton = $('#vaultPassSaveBtn');
  saveButton.disabled = true;
  try {
    const vaultEnvelope = await encryptVault({
      payees: vaultState.payees,
      originators: vaultState.originators,
      updatedAt: new Date().toISOString(),
    }, next, { purpose: 'vault' });
    let projectsEnvelope = null;
    if (oldProjects) {
      const parsed = JSON.parse(oldProjects);
      const projectData = parsed?.v === 2
        ? await decryptVault(oldProjects, oldPass, { purpose: 'projects' })
        : parsed;
      if (Array.isArray(projectData.projects)) {
        projectsEnvelope = await encryptVault(projectData, next, { purpose: 'projects' });
      }
    } else if (wizState.projects.length) {
      projectsEnvelope = await encryptVault({
        activeId: wizState.activeProjectId,
        projects: wizState.projects,
        updatedAt: new Date().toISOString(),
      }, next, { purpose: 'projects' });
    }
    // Both encrypted replacements are prepared before storage is changed.
    if (projectsEnvelope) localStorage.setItem(PROJECTS_KEY, projectsEnvelope);
    localStorage.setItem(VAULT_STORAGE_KEY, vaultEnvelope);
    vaultState.passphrase = next;
    vaultState.legacyPassphrase = false;
    $('#vaultPassModal').hidden = true;
    $('#vaultNewPass').value = '';
    $('#vaultConfirmPass').value = '';
    toast('Vault passphrase changed; vault and saved projects re-encrypted.');
  } catch (err) {
    // Restore previous ciphertext if a storage write failed partway through.
    if (oldVault !== null) localStorage.setItem(VAULT_STORAGE_KEY, oldVault);
    if (oldProjects !== null) localStorage.setItem(PROJECTS_KEY, oldProjects);
    vaultState.passphrase = oldPass;
    $('#vaultPassErr').textContent = `Could not change passphrase: ${err.message || 'error'}`;
  } finally {
    saveButton.disabled = false;
  }
});

function clearProjectMemoryForVaultLock() {
  clearTimeout(projectPersistTimer);
  projectPersistTimer = 0;
  pendingProjectPayload = null;
  pendingProjectResolvers.splice(0).forEach((resolve) => resolve(false));
  wizState.projects = [];
  wizState.recipients = [];
  wizState.activeProjectId = '';
  const fresh = defaultProjectData(1);
  wizState.projects = [fresh];
  applyProjectToUI(fresh);
}

$('#vaultLockBtn').addEventListener('click', () => {
  vaultState.unlocked = false;
  vaultState.passphrase = '';
  vaultState.legacyPassphrase = false;
  vaultState.payees = [];
  vaultState.originators = [];
  vaultState.activeOrigId = '';
  vaultState.selected.clear();
  ['cfgDestRouting', 'cfgOriginId', 'cfgOffsetAccount'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  clearProjectMemoryForVaultLock();
  renderVaultScreen();
});

let resetConfirmTimer = 0;
$('#vaultResetBtn').addEventListener('click', () => {
  const btn = $('#vaultResetBtn');
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = 'Click again to permanently delete vault';
    clearTimeout(resetConfirmTimer);
    resetConfirmTimer = window.setTimeout(() => {
      delete btn.dataset.confirm;
      btn.textContent = 'Reset / Delete local vault';
    }, 3500);
    return;
  }
  delete btn.dataset.confirm;
  btn.textContent = 'Reset / Delete local vault';
  localStorage.removeItem(VAULT_STORAGE_KEY);
  vaultState.unlocked = false;
  vaultState.passphrase = '';
  vaultState.legacyPassphrase = false;
  vaultState.payees = [];
  vaultState.originators = [];
  vaultState.activeOrigId = '';
  vaultState.selected.clear();
  ['cfgDestRouting', 'cfgOriginId', 'cfgOffsetAccount'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  clearProjectMemoryForVaultLock();
  renderVaultScreen();
  toast('Local vault deleted');
});

$('#vaultBackupBtn').addEventListener('click', async () => {
  const env = localStorage.getItem(VAULT_STORAGE_KEY);
  if (env) await saveText('payees-backup.achvault', env, 'Encrypted ACH Vault', 'achvault');
});

$('#vaultImportBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#vaultImportInput')).click());
$('#vaultImportInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (f) {
    try {
      const txt = await f.text();
      const pass = $('#vaultPassInput').value;
      if (!pass) throw new Error('Enter the backup passphrase in the vault passphrase field first.');
      const data = await decryptVault(txt, pass, { purpose: 'vault' });
      if (!data || !Array.isArray(data.payees) || !Array.isArray(data.originators)) {
        throw new Error('Backup does not contain a valid payee vault.');
      }
      localStorage.setItem(VAULT_STORAGE_KEY, txt);
      vaultState.payees = data.payees;
      vaultState.originators = data.originators;
      vaultState.passphrase = pass;
      vaultState.legacyPassphrase = pass.length < 12;
      vaultState.unlocked = true;
      vaultState.selected = new Set(vaultState.payees.map((p) => p.id));
      $('#vaultPassInput').value = '';
      await loadWizardDraft();
      renderVaultScreen();
      toast('Encrypted vault backup imported and unlocked.');
    } catch (err) {
      toast(`Vault backup was not imported: ${err.message || 'invalid backup'}`);
    }
  }
  input.value = '';
});

$('#vaultGroupFilter').addEventListener('change', (ev) => {
  vaultState.groupFilter = /** @type {HTMLSelectElement} */ (ev.target).value;
  renderVaultRows();
});
$('#vaultSelectAllBtn').addEventListener('click', () => {
  visiblePayees().forEach((p) => vaultState.selected.add(p.id));
  renderVaultRows();
});
$('#vaultClearSelBtn').addEventListener('click', () => {
  visiblePayees().forEach((p) => vaultState.selected.delete(p.id));
  renderVaultRows();
});

function parseValidDollarInput(raw) {
  const s = String(raw ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n.toFixed(2) : null;
}

$('#addPayeeForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const routing = val('pRouting').replace(/\D/g, '');
  if (!isValidRouting(routing)) {
    toast('Invalid 9-digit ABA routing number (check digit failed).');
    return;
  }
  const type = val('pType');
  let amount = parseValidDollarInput(val('pAmount'));
  if (amount === null) {
    toast('Enter a valid non-negative dollar amount (e.g. 1250.00).');
    return;
  }
  if (type === 'prenote' && Number(amount) !== 0) {
    toast('Prenote entries must have a $0.00 amount.');
    return;
  }
  const p = {
    id: 'p_' + Date.now(),
    name: val('pName').toUpperCase(),
    routing,
    account: val('pAccount'),
    amount,
    type,
    group: val('pGroup'),
    receiverId: val('pId').toUpperCase(),
    addenda: '',
  };
  vaultState.payees.push(p);
  vaultState.selected.add(p.id);
  await saveVaultToStorage();
  /** @type {HTMLFormElement} */ ($('#addPayeeForm')).reset();
  renderVaultRows();
  toast(`Saved ${p.name} to encrypted vault`);
});

$('#vaultRows').addEventListener('change', async (ev) => {
  const target = /** @type {HTMLInputElement} */ (ev.target);
  if (target.classList.contains('v-sel')) {
    const id = target.dataset.id || '';
    if (target.checked) vaultState.selected.add(id); else vaultState.selected.delete(id);
    updateVaultBatchSummary();
  } else if (target.classList.contains('vault-amt')) {
    const id = target.dataset.amtId || '';
    const p = vaultState.payees.find((x) => x.id === id);
    if (p) {
      const cleanAmt = parseValidDollarInput(target.value);
      if (cleanAmt === null || (p.type === 'prenote' && Number(cleanAmt) !== 0)) {
        target.value = p.amount;
        toast(p.type === 'prenote' ? 'Prenote amount must be $0.00.' : 'Enter a valid non-negative dollar amount.');
        return;
      }
      p.amount = cleanAmt;
      target.value = cleanAmt;
      await saveVaultToStorage();
      updateVaultBatchSummary();
    }
  }
});

$('#vaultRows').addEventListener('click', async (ev) => {
  const btn = /** @type {HTMLElement} */ (ev.target).closest('.v-del');
  if (!btn) return;
  const id = /** @type {HTMLElement} */ (btn).dataset.delId;
  vaultState.payees = vaultState.payees.filter((p) => p.id !== id);
  vaultState.selected.delete(id);
  await saveVaultToStorage();
  renderVaultRows();
});

$('#vaultGenBtn').addEventListener('click', () => {
  const res = buildVaultBatchAch();
  if (!res || res.errors.length) return;
  loadText('payee-batch.ach', res.text);
  toast(`Generated payee-batch.ach (${res.entryCount} entries)`);
});

$('#vaultSaveAchBtn').addEventListener('click', async () => {
  const res = buildVaultBatchAch();
  if (!res || res.errors.length) return;
  await saveText('payee-batch.ach', res.text, 'ACH file', 'ach');
});

$('#vaultOrigSelect').addEventListener('change', (ev) => {
  vaultState.activeOrigId = /** @type {HTMLSelectElement} */ (ev.target).value;
  const orig = vaultState.originators.find((o) => o.id === vaultState.activeOrigId);
  applyOriginatorProfile(orig);
  if (orig) toast(`Switched origination account: ${orig.label}`);
});

$('#vaultSaveOrigBtn').addEventListener('click', () => {
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  /** @type {HTMLInputElement} */ ($('#profName')).value = `${val('cfgCompanyName')} (${val('cfgDestName')})`;
  $('#profErr').innerHTML = '';
  $('#profileModal').hidden = false;
});
$('#profCloseBtn').addEventListener('click', () => { $('#profileModal').hidden = true; });
$('#profCancelBtn').addEventListener('click', () => { $('#profileModal').hidden = true; });
$('#profileForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const label = val('profName');
  if (!label) { $('#profErr').innerHTML = '<div class="err">Enter a profile name.</div>'; return; }
  const orig = {
    id: 'orig_' + Date.now(),
    label,
    destRouting: val('cfgDestRouting'),
    destName: val('cfgDestName'),
    originId: val('cfgOriginId'),
    originName: val('cfgOriginName'),
    companyName: val('cfgCompanyName'),
    companyId: val('cfgCompanyId'),
    secCode: val('cfgSec'),
    entryDesc: val('cfgDesc'),
    balancedOffset: /** @type {HTMLInputElement} */ ($('#cfgBalanced')).checked,
    offsetRouting: val('cfgOffsetRouting'),
    offsetAccount: val('cfgOffsetAccount'),
  };
  vaultState.originators.push(orig);
  vaultState.activeOrigId = orig.id;
  await saveVaultToStorage();
  renderOriginatorSelect();
  $('#profileModal').hidden = true;
  toast(`Saved bank profile "${label}"`);
});

$('#vaultImportCsvBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#vaultImportCsvInput')).click());
$('#vaultImportCsvInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (!f) return;
  const { headers, rows } = parseCsv(await f.text());
  input.value = '';
  if (!rows.length) { toast('CSV has no rows to import.'); return; }
  const col = (pats, fb) => { const i = headers.findIndex((h) => pats.some((rx) => rx.test(h))); return i >= 0 ? i : fb; };
  const cName = col([/name|employee|vendor|payee/i], 0);
  const cRout = col([/routing|aba|transit/i], 1);
  const cAcct = col([/account|acct/i], 2);
  const cAmt = col([/amount|amt|pay/i], 3);
  const cType = col([/type|dir|code/i], -1);
  const cGrp = col([/group|dept|cat/i], -1);
  const cId = col([/id|emp|inv/i], -1);
  let added = 0;
  for (const r of rows) {
    const routing = String(r[cRout] ?? '').replace(/\D/g, '');
    const name = String(r[cName] ?? '').trim().toUpperCase();
    const account = String(r[cAcct] ?? '').trim();
    if (!name || !account || !isValidRouting(routing)) continue;
    const p = {
      id: 'p_' + Date.now() + '_' + added,
      group: cGrp >= 0 && r[cGrp] ? r[cGrp] : 'Payroll',
      name,
      routing,
      account,
      amount: String(r[cAmt] ?? '0.00').replace(/[$,\s]/g, ''),
      type: cType >= 0 && r[cType] ? r[cType] : 'credit',
      receiverId: cId >= 0 ? String(r[cId] ?? '').toUpperCase() : '',
      addenda: '',
    };
    vaultState.payees.push(p);
    vaultState.selected.add(p.id);
    added++;
  }
  await saveVaultToStorage();
  renderVaultRows();
  toast(`Imported ${added} valid payee(s) from ${f.name}`);
});

$('#vaultAbaUpdateBtn').addEventListener('click', () => {
  /** @type {HTMLInputElement} */ ($('#abaOld')).value = '';
  /** @type {HTMLInputElement} */ ($('#abaNew')).value = '';
  $('#abaErr').innerHTML = '';
  $('#abaModal').hidden = false;
});
$('#abaCloseBtn').addEventListener('click', () => { $('#abaModal').hidden = true; });
$('#abaCancelBtn').addEventListener('click', () => { $('#abaModal').hidden = true; });
$('#abaForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const oldAba = /** @type {HTMLInputElement} */ ($('#abaOld')).value.replace(/\D/g, '');
  const newAba = /** @type {HTMLInputElement} */ ($('#abaNew')).value.replace(/\D/g, '');
  if (!/^\d{9}$/.test(oldAba)) { $('#abaErr').innerHTML = '<div class="err">Enter a valid 9-digit old routing number.</div>'; return; }
  if (!isValidRouting(newAba)) { $('#abaErr').innerHTML = '<div class="err">New routing number fails the ABA check digit.</div>'; return; }
  let count = 0;
  for (const p of vaultState.payees) {
    if (p.routing === oldAba) { p.routing = newAba; count++; }
  }
  if (!count) { $('#abaErr').innerHTML = `<div class="err">No payees found with routing ${esc(oldAba)}.</div>`; return; }
  await saveVaultToStorage();
  renderVaultRows();
  $('#abaModal').hidden = true;
  toast(`Updated routing number on ${count} payee(s)`);
});

// ---------- Self-Guided 3-Step Create ACH Wizard & Multi-Project Store ----------
const WIZ_PAGE_SIZE = 200;
const PROJECTS_KEY = 'ach_preflight_projects_v1';
const wizState = {
  step: 1,
  page: 0,
  activeProjectId: '',
  projects: /** @type {any[]} */ ([]),
  recipients: /** @type {any[]} */ ([]),
  lastResult: /** @type {any} */ (null),
};

function defaultProjectData(idx = 1) {
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  return {
    id: 'proj_' + Date.now() + '_' + idx,
    step: 1,
    projectName: idx === 1 ? 'payroll-batch' : `payroll-batch-${idx}`,
    purpose: 'payroll',
    preset: 'standard',
    companyName: 'ACME WIDGETS INC',
    companyId: '1234567890',
    destRouting: '021000021',
    destName: 'JPMORGAN CHASE',
    effDate: tomorrow,
    balanced: false,
    offsetRouting: '021000021',
    offsetAccount: '',
    recipients: [],
    filePath: null,
    updatedAt: new Date().toISOString(),
  };
}

function snapshotCurrentProject() {
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id))?.value ?? '';
  const prev = wizState.projects.find((p) => p.id === wizState.activeProjectId);
  return {
    id: wizState.activeProjectId || ('proj_' + Date.now()),
    step: wizState.step,
    projectName: val('wProjectName') || 'untitled-batch',
    purpose: val('wPurpose') || 'payroll',
    preset: val('wPreset') || 'standard',
    companyName: val('wCompanyName'),
    companyId: val('wCompanyId'),
    destRouting: val('wDestRouting'),
    destName: val('wDestName'),
    effDate: val('wEffDate'),
    balanced: /** @type {HTMLInputElement} */ ($('#wBalanced')).checked,
    offsetRouting: val('wOffsetRouting'),
    offsetAccount: val('wOffsetAccount'),
    recipients: wizState.recipients,
    filePath: prev?.filePath || null,
    updatedAt: new Date().toISOString(),
  };
}

let projectPersistChain = Promise.resolve();
let projectPersistTimer = 0;
let pendingProjectPayload = null;
let pendingProjectResolvers = [];
let projectLockNoticeShown = false;

function persistProjects() {
  // Project snapshots contain recipient banking details. Never write them in
  // plaintext. Until the encrypted vault is unlocked, changes remain in memory.
  if (!vaultState.unlocked || !vaultState.passphrase) {
    if (!projectLockNoticeShown) {
      projectLockNoticeShown = true;
      toast('Unlock or create the encrypted Payee Vault to enable encrypted project auto-save.');
    }
    return Promise.resolve(false);
  }
  if (vaultState.passphrase.length < 12) {
    if (!projectLockNoticeShown) {
      projectLockNoticeShown = true;
      toast('Change the vault passphrase to at least 12 characters to enable encrypted project auto-save.');
    }
    return Promise.resolve(false);
  }
  projectLockNoticeShown = false;
  pendingProjectPayload = {
    activeId: wizState.activeProjectId,
    projects: wizState.projects,
    updatedAt: new Date().toISOString(),
  };
  clearTimeout(projectPersistTimer);
  const result = new Promise((resolve) => pendingProjectResolvers.push(resolve));
  projectPersistTimer = window.setTimeout(() => {
    const payload = pendingProjectPayload;
    const resolvers = pendingProjectResolvers;
    pendingProjectPayload = null;
    pendingProjectResolvers = [];
    const passphrase = vaultState.passphrase;
    projectPersistChain = projectPersistChain.then(async () => {
      if (!vaultState.unlocked || !passphrase || vaultState.passphrase !== passphrase) return false;
      const envelope = await encryptVault(payload, passphrase, { purpose: 'projects' });
      if (!vaultState.unlocked || vaultState.passphrase !== passphrase) return false;
      localStorage.setItem(PROJECTS_KEY, envelope);
      return true;
    }).catch((err) => {
      toast(`Could not securely save projects: ${err.message || 'storage error'}`);
      return false;
    });
    projectPersistChain.then((ok) => resolvers.forEach((resolve) => resolve(ok)));
  }, 400);
  return result;
}

function saveWizardDraft() {
  if (!wizState.activeProjectId) {
    const p = snapshotCurrentProject();
    wizState.activeProjectId = p.id;
    wizState.projects.unshift(p);
  } else {
    const idx = wizState.projects.findIndex((p) => p.id === wizState.activeProjectId);
    const snap = snapshotCurrentProject();
    if (idx >= 0) wizState.projects[idx] = snap;
    else wizState.projects.unshift(snap);
  }
  persistProjects();
  renderProjectsUI();
  if (!$('#createWizard').hidden) {
    $('#fileName').textContent = `${wizardFileName()} · Guided Wizard`;
  }
}

function applyProjectToUI(p) {
  wizState.activeProjectId = p.id;
  wizState.page = 0;
  wizState.recipients = Array.isArray(p.recipients) ? p.recipients : [];
  const set = (id, v) => { const el = /** @type {HTMLInputElement|HTMLSelectElement|null} */ (document.getElementById(id)); if (el && v !== undefined) el.value = v; };
  set('wProjectName', p.projectName);
  set('wPurpose', p.purpose);
  set('wPreset', p.preset);
  set('wCompanyName', p.companyName);
  set('wCompanyId', p.companyId);
  set('wDestRouting', p.destRouting);
  set('wDestName', p.destName);
  set('wEffDate', p.effDate);
  set('wOffsetRouting', p.offsetRouting);
  set('wOffsetAccount', p.offsetAccount);
  /** @type {HTMLInputElement} */ ($('#wBalanced')).checked = Boolean(p.balanced);
  $('#wOffsetFields').hidden = !p.balanced;
  $('#wizCountBadge').textContent = wizState.recipients.length.toLocaleString();
  renderProjectsUI();
}

function renderProjectsUI() {
  const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById('wProjSelect'));
  if (sel) {
    sel.innerHTML = wizState.projects
      .map((p) => `<option value="${esc(p.id)}">${esc(p.projectName || 'untitled')} (${(p.recipients?.length || 0).toLocaleString()})</option>`)
      .join('');
    if (wizState.activeProjectId) sel.value = wizState.activeProjectId;
  }

  const card = document.getElementById('projectsCard');
  const listEl = document.getElementById('projectsList');
  if (!card || !listEl) return;
  if (!wizState.projects.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  listEl.innerHTML = wizState.projects.map((p) => {
    const count = (p.recipients?.length || 0).toLocaleString();
    const stepLabel = `Step ${p.step || 1}/3`;
    const fileLabel = p.filePath ? ` · ${esc(p.filePath.split(/[\\/]/).pop())}` : '';
    return `<div class="proj-item">
      <div style="min-width:0">
        <strong>${esc(p.projectName || 'untitled')}</strong>
        <span class="muted">${count} recipient(s) · ${stepLabel} · ${esc(p.companyName || '')}${fileLabel}</span>
      </div>
      <div class="proj-actions">
        <button class="btn p-open" data-pid="${esc(p.id)}" style="padding:4px 10px;font-size:12px">Open</button>
        <button class="btn p-del" data-pdel="${esc(p.id)}" title="Delete project" style="padding:4px 8px;font-size:12px">✕</button>
      </div>
    </div>`;
  }).join('');
}

async function loadWizardDraft() {
  const raw = localStorage.getItem(PROJECTS_KEY);
  if (!raw) {
    if (wizState.projects.length) {
      await persistProjects();
      return;
    }
    const p = defaultProjectData(1);
    wizState.projects = [p];
    applyProjectToUI(p);
    return;
  }

  // Do not parse or display persisted project contents until the vault is
  // unlocked. Legacy v1 JSON projects are migrated after successful unlock.
  if (!vaultState.unlocked || !vaultState.passphrase) {
    const p = defaultProjectData(1);
    wizState.projects = [p];
    applyProjectToUI(p);
    return;
  }

  try {
    let data;
    const parsed = JSON.parse(raw);
    if (parsed?.v === 2) {
      data = await decryptVault(raw, vaultState.passphrase, { purpose: 'projects' });
    } else {
      // Backward-compatible one-time migration of older plaintext project
      // stores. The data is immediately re-saved as an encrypted v2 envelope.
      data = parsed;
    }
    wizState.projects = Array.isArray(data.projects) && data.projects.length
      ? data.projects
      : [defaultProjectData(1)];
    const active = wizState.projects.find((p) => p.id === data.activeId) || wizState.projects[0];
    applyProjectToUI(active);
    if (parsed?.v !== 2) await persistProjects();
  } catch (err) {
    toast(`Saved projects could not be unlocked: ${err.message || 'invalid data'}`);
    const p = defaultProjectData(1);
    wizState.projects = [p];
    applyProjectToUI(p);
  }
}

function createNewProject(openIt = true) {
  const p = defaultProjectData(wizState.projects.length + 1);
  wizState.projects.unshift(p);
  applyProjectToUI(p);
  persistProjects();
  renderProjectsUI();
  if (openIt) openWizard(1);
  toast(`Created project "${p.projectName}"`);
}

function deleteProjectById(id) {
  wizState.projects = wizState.projects.filter((p) => p.id !== id);
  if (!wizState.projects.length) {
    const fresh = defaultProjectData(1);
    wizState.projects = [fresh];
    applyProjectToUI(fresh);
  } else if (wizState.activeProjectId === id) {
    applyProjectToUI(wizState.projects[0]);
  }
  persistProjects();
  renderProjectsUI();
  if (!$('#createWizard').hidden) {
    $('#fileName').textContent = `${wizardFileName()} · Guided Wizard`;
  }
}

function wizardFileName() {
  const raw = /** @type {HTMLInputElement} */ ($('#wProjectName')).value.trim().replace(/[\\/:*?"<>|]+/g, '-');
  const cfg = getWizardConfig();
  const base = raw || `${cfg.entryDesc.toLowerCase()}-${cfg.effectiveDate}`;
  return base.toLowerCase().endsWith('.ach') ? base : `${base}.ach`;
}

function projectFileName(p) {
  const raw = (p?.projectName || 'ach-project').trim().replace(/[\\/:*?"<>|]+/g, '-').replace(/\.ach$/i, '');
  const base = raw || 'ach-project';
  return base.toLowerCase().endsWith('.achproj') ? base : `${base}.achproj`;
}

async function saveProjectToFile() {
  saveWizardDraft();
  const p = wizState.projects.find((x) => x.id === wizState.activeProjectId);
  if (!p) return;
  if (!vaultState.unlocked || !vaultState.passphrase) {
    toast('Unlock the encrypted Payee Vault before saving an encrypted .achproj file.');
    return;
  }
  const contents = await encryptVault({ format: 'ach-preflight-project', version: 2, project: p }, vaultState.passphrase, {
    purpose: 'projects', allowLegacyPassphrase: vaultState.passphrase.length < 12,
  });
  if (tauri?.dialog?.save && tauri?.core?.invoke) {
    let targetPath = p.filePath;
    if (!targetPath) {
      targetPath = await tauri.dialog.save({
        defaultPath: projectFileName(p),
        filters: [{ name: 'ACH Project', extensions: ['achproj'] }],
      });
      if (!targetPath) return;
      p.filePath = targetPath;
    }
    await tauri.core.invoke('save_text_file', { path: targetPath, contents });
    p.updatedAt = new Date().toISOString();
    persistProjects();
    renderProjectsUI();
    toast(`Saved project to ${targetPath}`);
    return;
  }
  const fname = projectFileName(p);
  const blob = new Blob([contents], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Saved project file ${fname}`);
}

async function importProjectFromJson(text, filePath = null) {
  try {
    const parsed = JSON.parse(text);
    let decoded = parsed;
    if (parsed?.v === 2) {
      if (!vaultState.unlocked || !vaultState.passphrase) throw new Error('Unlock the encrypted Payee Vault before opening this encrypted project.');
      decoded = await decryptVault(text, vaultState.passphrase, { purpose: 'projects' });
    }
    const raw = decoded?.format === 'ach-preflight-project' && decoded.project ? decoded.project : decoded;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.recipients)) {
      toast('Invalid .achproj project file');
      return;
    }
    const base = defaultProjectData(wizState.projects.length + 1);
    const proj = {
      ...base,
      ...raw,
      id: raw.id || base.id,
      filePath: filePath || raw.filePath || null,
      updatedAt: new Date().toISOString(),
    };
    const idx = wizState.projects.findIndex((x) => x.id === proj.id);
    if (idx >= 0) wizState.projects[idx] = proj;
    else wizState.projects.unshift(proj);
    applyProjectToUI(proj);
    persistProjects();
    openWizard(proj.step || 1);
    toast(`Opened project "${proj.projectName}"`);
  } catch (err) {
    toast(`Could not open project: ${err.message || 'invalid file'}`);
  }
}

async function openProjectFilePicker() {
  if (tauri?.dialog?.open && tauri?.core?.invoke) {
    const selected = await tauri.dialog.open({
      multiple: false,
      filters: [{ name: 'ACH Project', extensions: ['achproj', 'json'] }],
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (!path) return;
    const text = await tauri.core.invoke('read_text_file', { path });
    await importProjectFromJson(text, path);
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.achproj,.json';
  input.onchange = async () => {
    const f = input.files?.[0];
    if (f) await importProjectFromJson(await f.text());
  };
  input.click();
}

function initWizard() {
  const presetSel = /** @type {HTMLSelectElement} */ ($('#wPreset'));
  presetSel.innerHTML = Object.entries(BANK_PRESETS)
    .map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`)
    .join('');
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  /** @type {HTMLInputElement} */ ($('#wEffDate')).value = tomorrow;

  presetSel.addEventListener('change', () => {
    const p = BANK_PRESETS[presetSel.value];
    if (!p) return;
    /** @type {HTMLInputElement} */ ($('#wDestRouting')).value = p.destRouting;
    /** @type {HTMLInputElement} */ ($('#wDestName')).value = p.destName;
    /** @type {HTMLInputElement} */ ($('#wOffsetRouting')).value = p.destRouting;
    /** @type {HTMLInputElement} */ ($('#wBalanced')).checked = p.balancedOffset;
    $('#wOffsetFields').hidden = !p.balancedOffset;
  });

  $('#wBalanced').addEventListener('change', (ev) => {
    $('#wOffsetFields').hidden = !(/** @type {HTMLInputElement} */ (ev.target).checked);
  });

  $('#wPurpose').addEventListener('change', () => {
    const p = /** @type {HTMLSelectElement} */ ($('#wPurpose')).value;
    const typeSel = /** @type {HTMLSelectElement} */ ($('#wrType'));
    typeSel.value = p === 'collect' ? 'debit' : 'credit';
    saveWizardDraft();
  });

  ['#wProjectName', '#wPreset', '#wCompanyName', '#wCompanyId', '#wDestRouting', '#wDestName', '#wEffDate', '#wBalanced', '#wOffsetRouting', '#wOffsetAccount']
    .forEach((sel) => $(sel).addEventListener('input', saveWizardDraft));
  loadWizardDraft().catch((err) => toast(`Could not load projects: ${err.message || 'error'}`));
}
initWizard();

function openWizard(step = 1) {
  showView('createWizard');
  setActiveNav('create');
  $('#fileName').textContent = `${wizardFileName()} · Guided Wizard`;
  setWizardStep(step);
}

function setWizardStep(step) {
  if (step === 3 && wizState.recipients.length === 0) step = 2;
  wizState.step = step;
  $('#wizStep1').hidden = step !== 1;
  $('#wizStep2').hidden = step !== 2;
  $('#wizStep3').hidden = step !== 3;
  document.querySelectorAll('.wiz-step').forEach((b) => {
    const s = Number(/** @type {HTMLElement} */ (b).dataset.wstep);
    b.classList.toggle('active', s === step);
    b.classList.toggle('done', s < step);
  });
  $('main').scrollTop = 0;
  if (step === 2) renderWizardRows();
  if (step === 3) renderWizardReview();
  saveWizardDraft();
}

function validateWizardStep1() {
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const routing = val('wDestRouting').replace(/\D/g, '');
  if (!val('wCompanyName')) return 'Enter your Company Name.';
  if (!val('wCompanyId')) return 'Enter your Company Tax ID / EIN.';
  if (!isValidRouting(routing)) return 'Bank Routing # must be a valid 9-digit ABA routing number.';
  if (!val('wEffDate')) return 'Select a Pay / Effective Date.';
  if (/** @type {HTMLInputElement} */ ($('#wBalanced')).checked) {
    if (!isValidRouting(val('wOffsetRouting').replace(/\D/g, ''))) return 'Funding Account Routing # must be a valid 9-digit ABA routing number.';
    if (!val('wOffsetAccount')) return 'Enter your Funding Account Number for the balancing offset.';
  }
  return '';
}

function renderWizardRows() {
  const total = wizState.recipients.length;
  $('#wizCountBadge').textContent = total.toLocaleString();
  /** @type {HTMLButtonElement} */ ($('#wNext2Btn')).disabled = total === 0;
  const tbody = $('#wRows');
  const pager = $('#wPager');
  if (!total) {
    tbody.innerHTML = '<tr><td colspan="8" class="muted" style="text-align:center;padding:22px">No recipients yet. Add one above, import a CSV, or load sample employees.</td></tr>';
    pager.hidden = true;
    return;
  }
  const maxPage = Math.max(0, Math.ceil(total / WIZ_PAGE_SIZE) - 1);
  if (wizState.page > maxPage) wizState.page = maxPage;
  const start = wizState.page * WIZ_PAGE_SIZE;
  const end = Math.min(total, start + WIZ_PAGE_SIZE);
  const slice = wizState.recipients.slice(start, end);

  tbody.innerHTML = slice.map((r, offset) => {
    const i = start + offset;
    return `<tr>
      <td class="mono muted">${i + 1}</td>
      <td><strong>${esc(r.name)}</strong></td>
      <td class="mono">${esc(r.routing)}</td>
      <td class="mono">${esc(acct(r.account))}</td>
      <td>${esc(r.type)}</td>
      <td class="num"><input class="vault-amt w-amt" data-widx="${i}" value="${esc(r.amount)}" /></td>
      <td class="muted">${esc([r.id, r.addenda].filter(Boolean).join(' · ') || '—')}</td>
      <td><button class="btn w-del" data-wdel="${i}" title="Remove" style="padding:3px 8px">✕</button></td>
    </tr>`;
  }).join('');

  if (total > WIZ_PAGE_SIZE) {
    pager.hidden = false;
    pager.innerHTML = `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <span>Showing <strong>${(start + 1).toLocaleString()}–${end.toLocaleString()}</strong> of <strong>${total.toLocaleString()}</strong> recipients</span>
      <span style="display:flex;gap:8px">
        <button class="btn" id="wPrevPage" ${wizState.page === 0 ? 'disabled' : ''}>← Prev ${WIZ_PAGE_SIZE}</button>
        <button class="btn" id="wNextPage" ${wizState.page >= maxPage ? 'disabled' : ''}>Next ${WIZ_PAGE_SIZE} →</button>
      </span>
    </div>`;
    const prev = document.getElementById('wPrevPage');
    const next = document.getElementById('wNextPage');
    if (prev) prev.addEventListener('click', () => { wizState.page--; renderWizardRows(); });
    if (next) next.addEventListener('click', () => { wizState.page++; renderWizardRows(); });
  } else {
    pager.hidden = true;
  }
}

function getWizardConfig() {
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const purpose = val('wPurpose');
  const secCode = purpose === 'vendor' ? 'CCD' : 'PPD';
  const entryDesc = purpose === 'vendor' ? 'PURCHASE' : purpose === 'collect' ? 'COLLECT' : 'PAYROLL';
  return {
    destRouting: val('wDestRouting'),
    destName: val('wDestName'),
    originId: val('wCompanyId'),
    originName: val('wCompanyName'),
    companyName: val('wCompanyName'),
    companyId: val('wCompanyId'),
    secCode,
    entryDesc,
    effectiveDate: val('wEffDate'),
    balancedOffset: /** @type {HTMLInputElement} */ ($('#wBalanced')).checked,
    offsetRouting: val('wOffsetRouting'),
    offsetAccount: val('wOffsetAccount'),
  };
}

function renderWizardReview() {
  const cfg = getWizardConfig();
  const rows = wizState.recipients.map((r) => [r.name, r.routing, r.account, r.amount, r.type, r.id || '', r.addenda || '']);
  const res = csvToAch(rows, { nameCol: 0, routingCol: 1, accountCol: 2, amountCol: 3, typeCol: 4, idCol: 5, addendaCol: 6 }, cfg);
  wizState.lastResult = res;

  let drCnt = 0, drCents = 0, crCnt = 0, crCents = 0, preCnt = 0;
  for (const r of wizState.recipients) {
    const t = String(r.type || '').toLowerCase();
    const c = Math.round(Number(r.amount) * 100) || 0;
    if (t.includes('prenote')) preCnt++;
    else if (t.includes('deb')) { drCnt++; drCents += c; }
    else { crCnt++; crCents += c; }
  }
  if (res.errors.length === 0 && res.totalDebitCents > drCents) { drCnt++; drCents = res.totalDebitCents; }
  else if (res.errors.length === 0 && res.totalCreditCents > crCents) { crCnt++; crCents = res.totalCreditCents; }

  $('#wrCompany').textContent = `${cfg.companyName} · ${cfg.destName}`;
  $('#wrDate').textContent = cfg.effectiveDate;
  $('#wrCredits').textContent = `${crCnt.toLocaleString()} · ${formatMoney(crCents)}`;
  $('#wrDebits').textContent = `${drCnt.toLocaleString()} · ${formatMoney(drCents)}`;
  $('#wrPrenotes').textContent = preCnt.toLocaleString();
  $('#wrTotal').textContent = (res.entryCount || wizState.recipients.length).toLocaleString();

  const ok = res.errors.length === 0 && Boolean(res.text);
  /** @type {HTMLButtonElement} */ ($('#wSaveBtn')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('#wInspectBtn')).disabled = !ok;
  /** @type {HTMLButtonElement} */ ($('#wPrenoteBtn')).disabled = wizState.recipients.length === 0;

  const box = $('#wReviewStatus');
  if (ok) {
    box.className = 'status pass';
    box.innerHTML = `<span class="icon">✓</span><div><div class="big">Ready to Create — 0 Errors</div><div class="sub">${esc(res.summaryLabel)} · 94-character NACHA format verified.</div></div>`;
    $('#wStep3Err').innerHTML = '';
  } else {
    box.className = 'status fail';
    box.innerHTML = `<span class="icon">✕</span><div><div class="big">${res.errors.length} Issue(s) Need Attention</div><div class="sub">Fix the items below before saving your file.</div></div>`;
    $('#wStep3Err').innerHTML = `<div class="err"><ul>${res.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>`;
  }
}

$('#navCreate').addEventListener('click', () => openWizard(1));
$('#startWizardBtn').addEventListener('click', () => openWizard(1));
$('#wizJump1').addEventListener('click', () => openWizard(1));
$('#wizJump2').addEventListener('click', () => openWizard(2));
$('#wizCloseBtn').addEventListener('click', goHome);

document.querySelectorAll('.wiz-step').forEach((b) => b.addEventListener('click', () => {
  const target = Number(/** @type {HTMLElement} */ (b).dataset.wstep);
  if (target > 1) {
    const err = validateWizardStep1();
    if (err) { $('#wStep1Err').innerHTML = `<div class="err">${esc(err)}</div>`; setWizardStep(1); return; }
  }
  setWizardStep(target);
}));

$('#wNext1Btn').addEventListener('click', () => {
  const err = validateWizardStep1();
  if (err) { $('#wStep1Err').innerHTML = `<div class="err">${esc(err)}</div>`; return; }
  $('#wStep1Err').innerHTML = '';
  setWizardStep(2);
});
$('#wBack2Btn').addEventListener('click', () => setWizardStep(1));
$('#wNext2Btn').addEventListener('click', () => setWizardStep(3));
$('#wBack3Btn').addEventListener('click', () => setWizardStep(2));

$('#wAddForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  $('#wAddErr').innerHTML = '';
  const val = (id) => /** @type {HTMLInputElement|HTMLSelectElement} */ (document.getElementById(id)).value.trim();
  const routing = val('wrRouting').replace(/\D/g, '');
  if (!isValidRouting(routing)) {
    $('#wAddErr').innerHTML = '<div class="err">Invalid 9-digit ABA routing number (check digit failed).</div>';
    return;
  }
  const type = val('wrType');
  const amt = parseValidDollarInput(val('wrAmount'));
  if (amt === null) {
    $('#wAddErr').innerHTML = '<div class="err">Enter a valid dollar amount (e.g. 1250.00).</div>';
    return;
  }
  if (type === 'prenote' && Number(amt) !== 0) {
    $('#wAddErr').innerHTML = '<div class="err">Prenote entries must have a $0.00 amount.</div>';
    return;
  }
  wizState.recipients.push({
    name: val('wrName').toUpperCase(),
    routing,
    account: val('wrAccount'),
    amount: amt,
    type,
    id: val('wrId').toUpperCase(),
    addenda: val('wrAddenda').toUpperCase(),
  });
  /** @type {HTMLFormElement} */ ($('#wAddForm')).reset();
  saveWizardDraft();
  renderWizardRows();
  toast('Added recipient');
});

$('#wRows').addEventListener('change', (ev) => {
  const target = /** @type {HTMLInputElement} */ (ev.target);
  if (!target.classList.contains('w-amt')) return;
  const idx = Number(target.dataset.widx);
  const r = wizState.recipients[idx];
  if (!r) return;
  const amt = parseValidDollarInput(target.value);
  if (amt === null || (r.type === 'prenote' && Number(amt) !== 0)) {
    target.value = r.amount;
    toast(r.type === 'prenote' ? 'Prenote amount must be $0.00.' : 'Enter a valid non-negative dollar amount.');
    return;
  }
  r.amount = amt;
  target.value = amt;
  saveWizardDraft();
});

$('#wRows').addEventListener('click', (ev) => {
  const btn = /** @type {HTMLElement} */ (ev.target).closest('.w-del');
  if (!btn) return;
  wizState.recipients.splice(Number(/** @type {HTMLElement} */ (btn).dataset.wdel), 1);
  saveWizardDraft();
  renderWizardRows();
});

$('#wLoadSampleBtn').addEventListener('click', () => {
  const { rows } = parseCsv(SAMPLE_CSV);
  rows.forEach((r) => wizState.recipients.push({
    name: r[0], routing: r[1], account: r[2], amount: r[3], type: r[4] || 'credit', id: r[5] || '', addenda: r[6] || '',
  }));
  saveWizardDraft();
  renderWizardRows();
  toast(`Loaded ${rows.length} sample recipients`);
});

$('#wImportCsvBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#wCsvInput')).click());
$('#wCsvInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  const { headers, rows } = parseCsv(await f.text());
  if (!rows.length) { toast('CSV has no data rows.'); return; }
  const col = (pats, fb) => { const i = headers.findIndex((h) => pats.some((rx) => rx.test(h))); return i >= 0 ? i : fb; };
  const cN = col([/name|employee|vendor|payee/i], 0);
  const cR = col([/routing|aba|transit/i], 1);
  const cA = col([/account|acct/i], 2);
  const cM = col([/amount|amt|pay/i], 3);
  const cT = col([/type|dir|code/i], -1);
  const cI = col([/id|emp|inv/i], -1);
  const cD = col([/addenda|memo|note/i], -1);
  let added = 0;
  for (const r of rows) {
    const amt = parseValidDollarInput(r[cM] ?? '0');
    const rout = String(r[cR] ?? '').replace(/\D/g, '');
    if (!r[cN] || !r[cA] || amt === null || !isValidRouting(rout)) continue;
    wizState.recipients.push({
      name: String(r[cN]).trim().toUpperCase(),
      routing: rout,
      account: String(r[cA]).trim(),
      amount: amt,
      type: cT >= 0 && r[cT] ? r[cT] : 'credit',
      id: cI >= 0 ? String(r[cI] ?? '').toUpperCase() : '',
      addenda: cD >= 0 ? String(r[cD] ?? '').toUpperCase() : '',
    });
    added++;
  }
  saveWizardDraft();
  renderWizardRows();
  toast(`Imported ${added} valid recipient(s)`);
});

$('#wLoadVaultBtn').addEventListener('click', () => {
  if (!vaultState.unlocked) {
    openVaultView();
    toast('Unlock your Payee Vault first, or load sample employees.');
    return;
  }
  const chosen = vaultState.payees.filter((p) => vaultState.selected.has(p.id));
  const list = chosen.length ? chosen : vaultState.payees;
  list.forEach((p) => wizState.recipients.push({
    name: p.name, routing: p.routing, account: p.account, amount: p.amount, type: p.type, id: p.receiverId || '', addenda: p.addenda || '',
  }));
  saveWizardDraft();
  renderWizardRows();
  toast(`Loaded ${list.length} recipient(s) from Payee Vault`);
});

$('#wSaveBtn').addEventListener('click', async () => {
  if (!wizState.lastResult?.text) return;
  await saveText(wizardFileName(), wizState.lastResult.text, 'ACH file', 'ach');
});

$('#wInspectBtn').addEventListener('click', () => {
  if (!wizState.lastResult?.text) return;
  const fname = wizardFileName();
  loadText(fname, wizState.lastResult.text);
  toast(`Opened ${fname} in File Inspector`);
});

$('#wResetDraftBtn').addEventListener('click', () => {
  deleteProjectById(wizState.activeProjectId);
  setWizardStep(1);
  toast('Deleted project');
});

$('#wSaveProjBtn').addEventListener('click', () => {
  saveProjectToFile().catch((e) => toast(`Save project failed: ${e}`));
});
$('#dashOpenProjBtn').addEventListener('click', () => {
  openProjectFilePicker().catch((e) => toast(`Open project failed: ${e}`));
});
$('#wNewProjBtn').addEventListener('click', () => createNewProject(true));
$('#dashNewProjBtn').addEventListener('click', () => createNewProject(true));

$('#wProjSelect').addEventListener('change', (ev) => {
  const id = /** @type {HTMLSelectElement} */ (ev.target).value;
  const p = wizState.projects.find((x) => x.id === id);
  if (!p) return;
  applyProjectToUI(p);
  persistProjects();
  setWizardStep(p.step || 1);
  $('#fileName').textContent = `${wizardFileName()} · Guided Wizard`;
  toast(`Switched to "${p.projectName}"`);
});

$('#projectsList').addEventListener('click', (ev) => {
  const openBtn = /** @type {HTMLElement} */ (ev.target).closest('.p-open');
  if (openBtn) {
    const p = wizState.projects.find((x) => x.id === /** @type {HTMLElement} */ (openBtn).dataset.pid);
    if (!p) return;
    applyProjectToUI(p);
    persistProjects();
    openWizard(p.step || 1);
    return;
  }
  const delBtn = /** @type {HTMLElement} */ (ev.target).closest('.p-del');
  if (delBtn) {
    deleteProjectById(/** @type {HTMLElement} */ (delBtn).dataset.pdel);
    toast('Project deleted');
  }
});

window.addEventListener('beforeunload', (e) => {
  if (isDirty()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- unsaved-changes guard for in-app navigation ----------
// Capture-phase listener: runs before the button's own handler and can stop it.
let bypassLeaveGuard = false;
function askLeave() {
  return new Promise((resolve) => {
    const modal = $('#leaveModal');
    const done = (/** @type {'save'|'discard'|'cancel'} */ v) => {
      modal.hidden = true;
      $('#leaveSaveBtn').onclick = $('#leaveDiscardBtn').onclick = $('#leaveCancelBtn').onclick = null;
      resolve(v);
    };
    $('#leaveDesc').textContent = `"${state.fileName}" was edited and has not been saved as an .ach file. Leaving without saving keeps the edits in memory only until you open another file or close the app (Undo still works).`;
    $('#leaveSaveBtn').onclick = () => done('save');
    $('#leaveDiscardBtn').onclick = () => done('discard');
    $('#leaveCancelBtn').onclick = () => done('cancel');
    modal.hidden = false;
  });
}
const LEAVE_ANY_VIEW = '#openBtn, #homeOpenAchBtn, [data-sample]'; // these REPLACE the open file
const LEAVE_FROM_RESULTS = '.nav-item:not(#navInspector), #homeBtn'; // these just navigate away
document.addEventListener('click', async (ev) => {
  if (bypassLeaveGuard) return;
  const target = /** @type {HTMLElement} */ (ev.target)?.closest?.(`${LEAVE_ANY_VIEW}, ${LEAVE_FROM_RESULTS}`);
  if (!target || !needsLeavePrompt()) return;
  const replaces = target.matches(LEAVE_ANY_VIEW);
  if (!replaces && currentView !== 'results') return;
  ev.stopImmediatePropagation();
  ev.preventDefault();
  const choice = await askLeave();
  if (choice === 'cancel') return;
  if (choice === 'save') {
    const ok = await saveText(`${baseName()}.ach`, state.rawText, 'ACH file', 'ach');
    if (!ok) return; // user cancelled the save dialog: stay
  } else {
    leaveAckText = state.rawText;
  }
  bypassLeaveGuard = true;
  try { target.click(); } finally { bypassLeaveGuard = false; }
}, true);

$('#wPrenoteBtn').addEventListener('click', () => {
  if (!wizState.recipients.length) return;
  const cfg = getWizardConfig();
  const rows = wizState.recipients.map((r) => [r.name, r.routing, r.account, '0.00', r.type, r.id || '', '']);
  const res = buildPrenoteBatch(rows, cfg);
  if (res.errors.length) { toast(res.errors[0]); return; }
  loadText(`prenote-${cfg.effectiveDate}.ach`, res.text);
  toast(`Generated $0.00 Prenote test file (${res.entryCount} accounts)`);
});

// ---------- Returns & NOC Resolution Manager ----------
const RETURNS_KEY = 'ach_preflight_returns_v1';
const returnsState = { items: /** @type {any[]} */ ([]) };

function loadReturnsStore() {
  try {
    const raw = localStorage.getItem(RETURNS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) returnsState.items = parsed;
  } catch { /* ignore */ }
}

function saveReturnsStore() {
  try {
    const safe = returnsState.items.map((x) => ({ ...x, account: vaultState.unlocked ? x.account : '' }));
    localStorage.setItem(RETURNS_KEY, JSON.stringify(safe));
  } catch { /* ignore */ }
}

function openReturnsView() {
  showView('returnsView');
  setActiveNav('returns');
  $('#fileName').textContent = 'Returns & NOC Resolution Manager';
  $('main').scrollTop = 0;
  renderReturnsView();
}

function renderReturnsView() {
  const q = /** @type {HTMLInputElement} */ ($('#retSearch')).value.trim().toLowerCase();
  const stFilter = /** @type {HTMLSelectElement} */ ($('#retStatusFilter')).value;
  const all = returnsState.items;
  const openCount = all.filter((x) => x.status === 'Open' || x.status === 'In Review').length;
  const nocCount = all.filter((x) => x.kind === 'NOC').length;
  const retCount = all.filter((x) => x.kind === 'Return').length;
  const resCount = all.filter((x) => x.status === 'Resolved' || x.status === 'Vault Updated').length;

  $('#retCards').innerHTML = [
    ['Open / In Review', String(openCount), 'Require human review'],
    ['NOCs (Addenda 98)', String(nocCount), 'Update within 6 banking days'],
    ['Returns (Addenda 99)', String(retCount), 'Unsettled or disputed'],
    ['Resolved / Updated', String(resCount), 'Audit log recorded'],
  ].map(([k, v, sub]) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="sub">${sub}</div></div>`).join('');

  /** @type {HTMLButtonElement} */ ($('#retExportBtn')).disabled = all.length === 0;
  const filtered = all.filter((x) => {
    if (stFilter !== 'all' && x.status !== stFilter) return false;
    if (!q) return true;
    return `${x.reasonCode} ${x.reasonText} ${x.receiverName} ${x.traceNumber} ${x.status} ${x.matchedPayeeName}`.toLowerCase().includes(q);
  });

  if (!filtered.length) {
    $('#retTableWrap').innerHTML = `<div class="muted" style="padding:18px">${all.length ? 'No matching Return or NOC records.' : 'No Return or NOC files imported yet. Click "Import Return / NOC .ach…" or "Load Sample Return/NOC" to begin.'}</div>`;
    return;
  }

  $('#retTableWrap').innerHTML = `<table class="grid-table">
    <thead><tr><th>Type / Code</th><th>Reason &amp; Suggested Action</th><th>Receiver / Vault Match</th><th>Amount</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${filtered.map((x) => {
      const idx = all.indexOf(x);
      const matchBadge = x.matchedPayeeName
        ? `<div class="ok" style="font-size:11px">Matched: ${esc(x.matchedPayeeName)}</div>`
        : `<div class="muted" style="font-size:11px">No Vault match (${vaultState.unlocked ? 'not in vault' : 'unlock Vault to match'})</div>`;
      return `<tr>
        <td><strong>${esc(x.kind)} (${esc(x.addendaTypeCode)})</strong><div class="mono">${esc(x.reasonCode)}</div></td>
        <td><strong>${esc(x.reasonText)}</strong><div class="muted" style="font-size:12px">${esc(x.suggestedAction)}</div>${x.detail ? `<div class="mono muted" style="font-size:11px">Addenda: ${esc(x.detail)}</div>` : ''}</td>
        <td><div>${esc(x.receiverName)}</div><div class="mono muted" style="font-size:11px">${esc(x.routing)} · ${esc(acct(x.account))} · Trace ${esc(x.traceNumber)}</div>${matchBadge}</td>
        <td class="mono">${esc(formatMoney(x.amountCents))}</td>
        <td>
          <select class="ret-status" data-ridx="${idx}" style="padding:4px 6px;font-size:12px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg)">
            ${['Open', 'In Review', 'Vault Updated', 'Resolved'].map((s) => `<option value="${s}" ${x.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
          <input class="ret-note" data-ridx="${idx}" value="${esc(x.note || '')}" placeholder="Resolution note…" style="width:140px;margin-top:4px;padding:3px 6px;font-size:11px;border:1px solid var(--border);border-radius:5px;background:var(--bg);color:var(--fg)" />
        </td>
        <td style="white-space:nowrap">
          <button type="button" class="btn ret-vault" data-ridx="${idx}" style="padding:4px 8px;font-size:12px">Review in Vault</button>
        </td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
}

function importReturnFileText(text, label = 'return-file.ach') {
  const payees = vaultState.unlocked ? vaultState.payees : [];
  const { items } = extractReturnsAndNocs(text, payees);
  if (!items.length) {
    toast('No Addenda 98 (NOC) or Addenda 99 (Return) records found in this file.');
    return;
  }
  const existingIds = new Set(returnsState.items.map((x) => x.id));
  let added = 0;
  for (const it of items) {
    if (!existingIds.has(it.id)) {
      returnsState.items.unshift(it);
      added++;
    }
  }
  saveReturnsStore();
  renderReturnsView();
  logAudit('RETURN_IMPORT', label, `Imported ${added} Return/NOC exception(s)`);
  toast(`Imported ${added} new Return/NOC exception(s) from ${label}`);
}

function sampleReturnAch() {
  const pad = (s, n) => String(s ?? '').padEnd(n, ' ').slice(0, n);
  const n9 = '9'.repeat(94);
  return [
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
}

loadReturnsStore();
$('#navReturns').addEventListener('click', openReturnsView);
$('#retCloseBtn').addEventListener('click', goHome);
$('#retImportBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#retFileInput')).click());
$('#retFileInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (f) importReturnFileText(await f.text(), f.name);
  input.value = '';
});
$('#retSampleBtn').addEventListener('click', () => importReturnFileText(sampleReturnAch(), 'sample-returns-noc.ach'));
$('#retSearch').addEventListener('input', renderReturnsView);
$('#retStatusFilter').addEventListener('change', renderReturnsView);
$('#retClearBtn').addEventListener('click', () => {
  returnsState.items = returnsState.items.filter((x) => x.status !== 'Resolved' && x.status !== 'Vault Updated');
  saveReturnsStore();
  renderReturnsView();
  toast('Cleared resolved items');
});
$('#retExportBtn').addEventListener('click', async () => {
  if (!returnsState.items.length) return;
  await saveText('ach-returns-noc-exceptions.csv', exceptionsToCsv(returnsState.items, { maskAccounts: state.mask }), 'CSV', 'csv');
});
$('#retTableWrap').addEventListener('change', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  const idx = Number(t.dataset.ridx);
  if (!Number.isInteger(idx) || !returnsState.items[idx]) return;
  if (t.classList.contains('ret-status')) {
    returnsState.items[idx].status = /** @type {HTMLSelectElement} */ (t).value;
    saveReturnsStore();
    renderReturnsView();
  } else if (t.classList.contains('ret-note')) {
    returnsState.items[idx].note = /** @type {HTMLInputElement} */ (t).value;
    saveReturnsStore();
  }
});
$('#retTableWrap').addEventListener('click', (ev) => {
  const btn = /** @type {HTMLElement} */ (ev.target).closest('.ret-vault');
  if (!btn) return;
  openVaultView();
  toast('Review and update payee details manually in Payees & Banks.');
});

// --- Return / NOC Generator ---
$('#retGenToggleBtn').addEventListener('click', () => {
  const card = $('#retGenCard');
  card.hidden = !card.hidden;
});
$('#retGenCancelBtn').addEventListener('click', () => { $('#retGenCard').hidden = true; });
function buildGeneratedReturnOrNoc() {
  const kind = /** @type {HTMLSelectElement} */ ($('#retGenKind')).value === 'RETURN' ? 'RETURN' : 'NOC';
  const reasonCode = /** @type {HTMLInputElement} */ ($('#retGenCode')).value.trim().toUpperCase();
  const receiverName = /** @type {HTMLInputElement} */ ($('#retGenName')).value.trim();
  const routing = /** @type {HTMLInputElement} */ ($('#retGenRouting')).value.trim();
  const account = /** @type {HTMLInputElement} */ ($('#retGenAccount')).value.trim();
  const amountCents = Math.round((Number(/** @type {HTMLInputElement} */ ($('#retGenAmount')).value) || 0) * 100);
  const correctedData = /** @type {HTMLInputElement} */ ($('#retGenInfo')).value.trim();
  const acctCheck = validateBankAccount({ routing, account }, fedAchCustomDir);
  if (!acctCheck.valid) {
    toast(acctCheck.errors[0]);
    return null;
  }
  const text = buildReturnOrNocFile({ kind, reasonCode, routing, account, receiverName, amountCents, correctedData });
  logAudit('GENERATE_RETURN_NOC', `${kind}-${reasonCode}.ach`, `Generated ${kind} (${reasonCode}) for ${receiverName}`);
  return { kind, reasonCode, text };
}
$('#retGenDownloadBtn').addEventListener('click', async () => {
  const built = buildGeneratedReturnOrNoc();
  if (!built) return;
  await saveText(`generated-${built.kind.toLowerCase()}-${built.reasonCode.toLowerCase()}.ach`, built.text, 'ACH File', 'ach');
  toast(`Generated ${built.kind} (${built.reasonCode}) file.`);
});
$('#retGenInspectBtn').addEventListener('click', () => {
  const built = buildGeneratedReturnOrNoc();
  if (!built) return;
  loadText(`generated-${built.kind.toLowerCase()}-${built.reasonCode.toLowerCase()}.ach`, built.text);
});

// --- Compliance Audit Log & FedACH Directory ---
const AUDIT_STORAGE_KEY = 'ach_audit_log_v1';
const FEDACH_STORAGE_KEY = 'ach_fedach_custom_v1';
let auditLog = /** @type {import('./core/audit.js').AuditEntry[]} */ ([]);
let fedAchCustomDir = /** @type {Record<string, import('./core/fedach.js').FedAchEntry>|null} */ (null);
try {
  const rawAudit = localStorage.getItem(AUDIT_STORAGE_KEY);
  if (rawAudit) auditLog = JSON.parse(rawAudit);
} catch { auditLog = []; }
try {
  const rawFed = localStorage.getItem(FEDACH_STORAGE_KEY);
  if (rawFed) fedAchCustomDir = JSON.parse(rawFed);
} catch { fedAchCustomDir = null; }

async function logAudit(action, target, summary) {
  try {
    auditLog = await appendAuditEvent(auditLog, { action, actor: 'desktop-user', target, summary });
    if (auditLog.length > 1000) auditLog = auditLog.slice(-1000);
    localStorage.setItem(AUDIT_STORAGE_KEY, JSON.stringify(auditLog));
    if (!$('#auditView').hidden) renderAuditView();
  } catch { /* ignore storage quota errors */ }
}

function updateFedAchStatus() {
  const customCount = fedAchCustomDir ? Object.keys(fedAchCustomDir).length : 0;
  $('#fedAchStatus').textContent = customCount
    ? `Custom FedACH loaded (${customCount.toLocaleString()} institutions) + built-in major US banks`
    : 'Built-in major US banks active (import FedACHdir.txt to expand)';
}

function openAuditView() {
  showView('auditView');
  setActiveNav('audit');
  $('#fileName').textContent = 'Dashboard > History & Audit Log';
  updateFedAchStatus();
  renderFileHistory();
  renderAuditView();
}

async function renderAuditView() {
  const q = (/** @type {HTMLInputElement} */ ($('#auditSearch'))?.value || '').trim().toLowerCase();
  const check = await verifyAuditChain(auditLog);
  const badge = $('#auditChainBadge');
  badge.textContent = check.valid ? `✓ Chain Verified (${check.count})` : `⚠ Chain Broken at #${check.brokenAt}`;
  badge.className = `badge ${check.valid ? 'ok' : 'err'}`;

  const rows = auditLog.filter((e) => !q || `${e.action} ${e.target} ${e.summary}`.toLowerCase().includes(q)).slice().reverse();
  if (!rows.length) {
    $('#auditTableWrap').innerHTML = '<div class="muted" style="padding:18px">No audit events recorded yet.</div>';
    return;
  }
  $('#auditTableWrap').innerHTML = `
    <table class="tbl">
      <thead><tr><th>#</th><th>Timestamp (UTC)</th><th>Action</th><th>Target</th><th>Summary</th><th>SHA-256</th></tr></thead>
      <tbody>
        ${rows.slice(0, 200).map((e) => `
          <tr>
            <td>${e.seq}</td>
            <td class="mono">${esc(e.timestamp)}</td>
            <td><span class="badge">${esc(e.action)}</span></td>
            <td class="mono">${esc(e.target)}</td>
            <td>${esc(e.summary)}</td>
            <td class="mono" title="${esc(e.hash)}">${esc(e.hash.slice(0, 12))}…</td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

$('#navAudit').addEventListener('click', openAuditView);
$('#auditCloseBtn').addEventListener('click', goHome);
$('#auditSearch').addEventListener('input', renderAuditView);
$('#fedAchImportBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#fedAchFileInput')).click());
$('#fedAchFileInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (!f) return;
  const parsed = parseFedAchDir(await f.text());
  const count = Object.keys(parsed).length;
  if (!count) {
    toast('No valid FedACHdir.txt or CSV routing entries found.');
  } else {
    fedAchCustomDir = parsed;
    localStorage.setItem(FEDACH_STORAGE_KEY, JSON.stringify(parsed));
    updateFedAchStatus();
    await logAudit('FEDACH_IMPORT', f.name, `Imported ${count} FedACH routing entries`);
    toast(`Imported ${count.toLocaleString()} FedACH institutions.`);
  }
  input.value = '';
});
$('#abaLookupBtn').addEventListener('click', () => {
  const r = /** @type {HTMLInputElement} */ ($('#abaLookupInput')).value.trim();
  const res = lookupAbaDirectory(r, fedAchCustomDir);
  const el = $('#abaLookupResult');
  if (res.found) {
    el.textContent = `✓ ${res.name} (${res.city}, ${res.state}) [${res.source}]`;
    el.style.color = 'var(--ok, #16a34a)';
  } else if (res.validCheckDigit) {
    el.textContent = 'Check-digit valid (not in local FedACH directory)';
    el.style.color = '';
  } else {
    el.textContent = `Invalid ABA routing${res.expectedCheckDigit != null ? ` (expected check digit ${res.expectedCheckDigit})` : ''}`;
    el.style.color = 'var(--err, #dc2626)';
  }
});
$('#auditExportCsvBtn').addEventListener('click', async () => {
  await saveText('ach-preflight-audit-log.csv', auditToCsv(auditLog), 'CSV', 'csv');
});
$('#auditExportJsonBtn').addEventListener('click', async () => {
  await saveText('ach-preflight-audit-log.json', JSON.stringify(auditLog, null, 2), 'JSON', 'json');
});

$('#approveBatchBtn').addEventListener('click', async () => {
  if (!state.result) {
    toast('Open or generate an ACH file first, then click Record Sign-off.');
    return;
  }
  if (state.result.summary.errors > 0) {
    if (!confirm(`This file still has ${state.result.summary.errors} validation error(s). Record a sign-off anyway?`)) return;
  }
  // This only RECORDS who reviewed the file. It does not block export, and it is not
  // a two-person control because the app has no separate user identities.
  const reviewer = await askPrompt('Record Sign-off', 'Enter the name or initials of the person who reviewed this file. This is saved to the History audit log. It does not block export.', 'e.g. Jane Doe (Controller)');
  if (!reviewer) return;
  await logAudit('SIGN_OFF_RECORDED', state.fileName, `Sign-off recorded for ${reviewer} (${state.result.summary.entryCount} entries, ${state.result.summary.errors} errors, ${state.result.summary.warnings} warnings)`);
  toast(`Sign-off recorded for ${reviewer} in History.`);
});

// --- Saved CSV Mapping Templates ---
const CSV_TEMPLATES_KEY = 'ach_csv_templates_v1';
const CSV_MAP_IDS = ['mapName', 'mapRouting', 'mapAccount', 'mapAmount', 'mapType', 'mapId', 'mapAddenda'];
function loadCsvTemplates() {
  try { return JSON.parse(localStorage.getItem(CSV_TEMPLATES_KEY) || '[]'); } catch { return []; }
}
function renderCsvTemplatesSelect() {
  const sel = /** @type {HTMLSelectElement} */ ($('#csvTemplateSelect'));
  if (!sel) return;
  const list = loadCsvTemplates();
  sel.innerHTML = '<option value="">Saved mapping template…</option>' + list.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join('');
}
renderCsvTemplatesSelect();
$('#csvSaveTemplateBtn').addEventListener('click', async () => {
  if (!csvState.headers.length) return;
  const name = await askPrompt('Save CSV Mapping Template', 'Name this column mapping so you can reuse it on future imports:', 'e.g. Gusto Payroll, QuickBooks Vendors');
  if (!name) return;
  /** @type {Record<string, string>} */
  const cols = {};
  for (const id of CSV_MAP_IDS) {
    const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById(id));
    const idx = sel ? Number(sel.value) : -1;
    cols[id] = idx >= 0 && csvState.headers[idx] ? csvState.headers[idx] : '';
  }
  const list = loadCsvTemplates().filter((t) => t.name !== name);
  list.push({ name, cols });
  localStorage.setItem(CSV_TEMPLATES_KEY, JSON.stringify(list));
  renderCsvTemplatesSelect();
  renderDashKpis();
  toast(`Saved CSV template "${name}".`);
});
$('#csvTemplateSelect').addEventListener('change', (ev) => {
  const idx = Number(/** @type {HTMLSelectElement} */ (ev.target).value);
  const list = loadCsvTemplates();
  const tpl = Number.isInteger(idx) ? list[idx] : null;
  if (!tpl || !csvState.headers.length) return;
  for (const id of CSV_MAP_IDS) {
    const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById(id));
    if (!sel) continue;
    const hName = tpl.cols?.[id];
    const colIdx = hName ? csvState.headers.findIndex((h) => h.trim().toLowerCase() === hName.trim().toLowerCase()) : -1;
    if (colIdx >= 0) sel.value = String(colIdx);
  }
  refreshCsvPreview();
  toast(`Applied CSV mapping "${tpl.name}".`);
});

$('#retReconcileBtn').addEventListener('click', () => /** @type {HTMLInputElement} */ ($('#retReconcileInput')).click());
$('#retReconcileInput').addEventListener('change', async (ev) => {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const f = input.files?.[0];
  if (!f) return;
  const text = await f.text();
  const rec = reconcileAchFiles(text, returnsState.items);
  const banner = $('#retReconcileBanner');
  banner.hidden = false;
  banner.innerHTML = `
    <strong>Reconciliation vs. ${esc(f.name)}:</strong>
    <span class="badge ok">${rec.settledCount} Settled</span>
    <span class="badge err">${rec.returnedCount} Returned</span>
    <span class="badge">${rec.nocCount} NOC</span>
    <span class="muted">${rec.totalSubmitted} submitted · ${rec.unmatchedExceptionCount} unmatched exception(s)</span>`;
  await logAudit('RECONCILE_BATCH', f.name, `Settled=${rec.settledCount}, Returned=${rec.returnedCount}, NOC=${rec.nocCount}`);
  input.value = '';
});

// --- Dashboard KPI Strip (ACH Pro-style overview) ---
function renderDashKpis() {
  const wrap = $('#dashKpiCards');
  if (!wrap) return;
  const payeeVal = vaultState.unlocked ? `${vaultState.payees.length} Payees` : (hasStoredVault() ? 'Locked' : 'Set Up');
  const tplCount = loadCsvTemplates().length;
  const openRet = returnsState.items.filter((x) => x.status !== 'Resolved' && x.status !== 'Vault Updated').length;
  wrap.innerHTML = `
    <div class="kpi-card teal" id="kpiPayeesCard" title="Open Encrypted Payee Vault">
      <div class="kpi-plus">+</div>
      <div class="k">Payees &amp; Banks</div>
      <div class="v">${esc(payeeVal)}</div>
      <div class="sub">${vaultState.unlocked ? 'AES-256-GCM unlocked' : 'Click to open Payee Vault'}</div>
    </div>
    <div class="kpi-card amber" id="kpiTemplatesCard" title="Open CSV → ACH">
      <div class="kpi-plus">+</div>
      <div class="k">Saved CSV Templates</div>
      <div class="v">${tplCount}</div>
      <div class="sub">Reusable spreadsheet mappings</div>
    </div>
    <div class="kpi-card blue" id="kpiReturnsCard" title="Open Returns & NOCs">
      <div class="kpi-plus">+</div>
      <div class="k">Open Returns &amp; NOCs</div>
      <div class="v">${openRet}</div>
      <div class="sub">${returnsState.items.length} total exception(s)</div>
    </div>`;
  $('#kpiPayeesCard').addEventListener('click', openVaultView);
  $('#kpiTemplatesCard').addEventListener('click', openCsvGen);
  $('#kpiReturnsCard').addEventListener('click', openReturnsView);
  const homeOpen = $('#homeOpenAchBtn');
  if (homeOpen && !homeOpen.dataset.wired) {
    homeOpen.dataset.wired = '1';
    homeOpen.addEventListener('click', openPicker);
  }
}
renderDashKpis();

// --- Interactive 6-Step Guided Tour (ACH Pro-style) ---
const TOUR_STEPS = [
  {
    title: '1. Simple Dashboard & Quick Start',
    body: '<p>Start from the <strong>Dashboard</strong> to see your Payee Vault status, saved CSV templates, and open Return/NOC exceptions at a glance.</p><p class="muted">You can inspect an existing <code>.ach</code> file, launch the 3-step <strong>Create ACH Wizard</strong>, or convert a spreadsheet in seconds.</p>',
    tryLabel: 'Go to Dashboard',
    action: () => goHome(),
  },
  {
    title: '2. Encrypted Payees & Bank Profiles',
    body: '<p>Store employee/vendor bank accounts and origination bank profiles locally using <strong>AES-256-GCM encryption</strong>.</p><p class="muted">Choose a 12+ character passphrase once; your data never leaves your PC.</p>',
    tryLabel: 'Open Payees & Banks →',
    action: () => openVaultView(),
  },
  {
    title: '3. Excel / CSV → NACHA + Templates',
    body: '<p>Import any payroll or vendor CSV, map columns once, and click <strong>Save Mapping</strong> so future imports apply your template automatically.</p><p class="muted">Every generated file is automatically balanced and checked before export.</p>',
    tryLabel: 'Open CSV → ACH →',
    action: () => openCsvGen(),
  },
  {
    title: '4. Deep NACHA, Holiday & Risk Checks',
    body: '<p>Inspect every record and field in <strong>File Inspector</strong>. ACH Preflight flags formatting errors, <strong>Federal Reserve banking holidays</strong>, SEC rules (<code>WEB</code>/<code>TEL</code>/<code>POP</code>), and <strong>2026 risk indicators</strong>.</p><p class="muted">Use <strong>Auto-Fix</strong> for safe structural repairs or edit any line inline.</p>',
    tryLabel: 'Load Sample Broken File →',
    action: () => loadSample('broken-payroll.ach'),
  },
  {
    title: '5. Returns, NOCs & Reconciliation',
    body: '<p>Import bank <strong>Return (99)</strong> and <strong>NOC (98)</strong> files, match them to your Payee Vault, reconcile against your submitted batch, or generate test Return/NOC files.</p><p class="muted">ACH Preflight never auto-retries payments or edits bank details without human review.</p>',
    tryLabel: 'Open Returns & NOCs →',
    action: () => openReturnsView(),
  },
  {
    title: '6. Audit Log, FedACH & Remittance Notices',
    body: '<p>Every action is recorded in a <strong>SHA-256 hash-chained Audit Log</strong>, with local FedACH routing lookup, sign-off recording, CLI automation, and offline <strong>Remittance Notices</strong> under <strong>Export ▾</strong>.</p><p class="muted">100% offline — zero network access.</p>',
    tryLabel: 'Open Audit & FedACH →',
    action: () => openAuditView(),
  },
];
let tourIdx = 0;
function renderTourStep() {
  const s = TOUR_STEPS[tourIdx];
  $('#tourStepBadge').textContent = `Step ${tourIdx + 1} of ${TOUR_STEPS.length}`;
  $('#tourTitle').textContent = s.title;
  $('#tourBody').innerHTML = s.body;
  $('#tourTryBtn').textContent = s.tryLabel;
  $('#tourProgressBar').style.width = `${Math.round(((tourIdx + 1) / TOUR_STEPS.length) * 100)}%`;
  /** @type {HTMLButtonElement} */ ($('#tourPrevBtn')).disabled = tourIdx === 0;
  $('#tourNextBtn').textContent = tourIdx === TOUR_STEPS.length - 1 ? 'Finish ✓' : 'Next →';
}
function openTour(idx = 0) {
  tourIdx = idx;
  renderTourStep();
  $('#tourModal').hidden = false;
}
$('#takeTourBtn').addEventListener('click', () => openTour(0));
$('#tourCloseBtn').addEventListener('click', () => { $('#tourModal').hidden = true; });
$('#tourPrevBtn').addEventListener('click', () => { if (tourIdx > 0) { tourIdx--; renderTourStep(); } });
$('#tourNextBtn').addEventListener('click', () => {
  if (tourIdx < TOUR_STEPS.length - 1) { tourIdx++; renderTourStep(); }
  else { $('#tourModal').hidden = true; }
});
$('#tourTryBtn').addEventListener('click', () => {
  const act = TOUR_STEPS[tourIdx]?.action;
  $('#tourModal').hidden = true;
  if (act) act();
});

// --- Offline Remittance Notices (ACH Pro-style payment email preview) ---
function buildRemittanceHtml() {
  if (!state.result) return '';
  const note = (/** @type {HTMLInputElement} */ ($('#remCustomNote'))?.value || '').trim();
  const blocks = [];
  for (const b of state.result.batches) {
    const eff = b.header?.effectiveEntryDate || 'Next Banking Day';
    const company = b.header?.companyName || 'Originator';
    for (const e of b.entries) {
      const rName = (e.receiverName || 'Recipient').trim();
      const amt = formatMoney(e.amountCents);
      const acct = state.mask ? maskAccount(e.dfiAccountNumber) : e.dfiAccountNumber;
      blocks.push(`
        <div style="border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:10px">
          <div style="font-weight:700;margin-bottom:4px">Payment Notice — ${esc(rName)}</div>
          <div style="font-size:13px;margin-bottom:6px">Your payment from <strong>${esc(company)}</strong> of <strong>${esc(amt)}</strong> is scheduled for <strong>${esc(eff)}</strong> (Account <code>${esc(acct)}</code> · Trace <code>${esc(e.traceNumber)}</code>).</div>
          ${note ? `<div style="font-size:12px;padding:6px 8px;border-left:3px solid #16a34a;background:rgba(22,163,74,.08);margin-top:6px">${esc(note)}</div>` : ''}
        </div>`);
    }
  }
  return blocks.join('') || '<div class="muted">No entries in loaded file.</div>';
}
function openRemittanceModal() {
  if (!state.result) return;
  $('#remPreviewWrap').innerHTML = buildRemittanceHtml();
  $('#remittanceModal').hidden = false;
}
$('#remCloseBtn').addEventListener('click', () => { $('#remittanceModal').hidden = true; });
$('#remCustomNote').addEventListener('input', () => {
  if (!$('#remittanceModal').hidden) $('#remPreviewWrap').innerHTML = buildRemittanceHtml();
});
$('#remCopyBtn').addEventListener('click', async () => {
  const txt = $('#remPreviewWrap').innerText || '';
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(txt);
  toast('Copied remittance notices to clipboard.');
});
$('#remSaveHtmlBtn').addEventListener('click', async () => {
  const html = `<!doctype html><meta charset="utf-8"><title>Remittance Notices</title><body style="font-family:system-ui,sans-serif;max-width:720px;margin:24px auto">${buildRemittanceHtml()}</body>`;
  await saveText(`${baseName()}-remittance-notices.html`, html, 'HTML', 'html');
  logAudit('EXPORT_REMITTANCE', state.fileName, 'Saved offline remittance notices HTML');
});

// --- Sidebar Collapse (Full-Screen Edit Mode) ---
$('#toggleSidebarBtn').addEventListener('click', () => {
  const shell = document.querySelector('.app-shell');
  if (!shell) return;
  const hidden = shell.classList.toggle('sidebar-hidden');
  $('#toggleSidebarBtn').textContent = hidden ? '☰ Show Menu' : '☰';
});

// --- Sidebar Nav Routing ---
$('#navTemplates').addEventListener('click', openTemplatesView);

// --- Reusable In-App Prompt Modal (works in Tauri WebView2) ---
let promptResolve = /** @type {((val: string|null) => void)|null} */ (null);
function askPrompt(title, desc = '', placeholder = '', defaultVal = '') {
  return new Promise((resolve) => {
    promptResolve = resolve;
    $('#promptTitle').textContent = title;
    $('#promptDesc').textContent = desc;
    const inp = /** @type {HTMLInputElement} */ ($('#promptInput'));
    inp.placeholder = placeholder;
    inp.value = defaultVal;
    $('#promptModal').hidden = false;
    inp.focus();
  });
}
function closePrompt(val = null) {
  $('#promptModal').hidden = true;
  if (promptResolve) {
    const fn = promptResolve;
    promptResolve = null;
    fn(val);
  }
}
$('#promptCloseBtn').addEventListener('click', () => closePrompt(null));
$('#promptCancelBtn').addEventListener('click', () => closePrompt(null));
$('#promptForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const v = /** @type {HTMLInputElement} */ ($('#promptInput')).value.trim();
  closePrompt(v || null);
});

// --- Recent ACH File History (shown in History view) ---
const HISTORY_STORAGE_KEY = 'ach_file_history_v1';
let fileHistory = /** @type {Array<{ name: string, entries: number, creditsCents: number, debitsCents: number, errors: number, timestamp: string, text?: string }>} */ ([]);
try { fileHistory = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || '[]'); } catch { fileHistory = []; }
function recordFileHistory(name, text, result) {
  const s = result?.summary || {};
  const item = {
    name,
    entries: s.entryCount || 0,
    creditsCents: s.totalCreditsCents || 0,
    debitsCents: s.totalDebitsCents || 0,
    errors: s.errors || 0,
    timestamp: new Date().toISOString(),
    text: text && text.length <= 250000 ? text : undefined,
  };
  fileHistory = [item, ...fileHistory.filter((x) => x.name !== name || x.entries !== item.entries)].slice(0, 15);
  try { localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(fileHistory)); } catch { /* ignore quota */ }
}
function renderFileHistory() {
  const wrap = $('#fileHistoryWrap');
  if (!wrap) return;
  if (!fileHistory.length) {
    wrap.innerHTML = '<div class="muted" style="padding:14px">No ACH files opened or generated yet.</div>';
    return;
  }
  wrap.innerHTML = `
    <table class="tbl">
      <thead><tr><th>File</th><th>Entries</th><th>Credits</th><th>Debits</th><th>Status</th><th>Date</th><th>Action</th></tr></thead>
      <tbody>
        ${fileHistory.map((h, i) => `
          <tr>
            <td><strong>${esc(h.name)}</strong></td>
            <td>${h.entries}</td>
            <td class="mono">${esc(formatMoney(h.creditsCents))}</td>
            <td class="mono">${esc(formatMoney(h.debitsCents))}</td>
            <td><span class="badge ${h.errors ? 'err' : 'ok'}">${h.errors ? `${h.errors} error(s)` : 'Valid'}</span></td>
            <td class="mono">${esc(h.timestamp.slice(0, 16).replace('T', ' '))}</td>
            <td>
              ${h.text ? `<button class="btn hist-open" data-hidx="${i}">Inspect</button> <button class="btn hist-edit" data-hidx="${i}">Edit</button>` : '<span class="muted">Too large to cache</span>'}
            </td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}
$('#fileHistoryWrap').addEventListener('click', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  const idx = Number(t.dataset.hidx);
  const item = Number.isInteger(idx) ? fileHistory[idx] : null;
  if (!item?.text) return;
  if (t.classList.contains('hist-open')) {
    loadText(item.name, item.text);
  } else if (t.classList.contains('hist-edit')) {
    loadText(item.name, item.text);
    openInspectorInWizard();
  }
});

// --- Dedicated Templates View ---
function openTemplatesView() {
  showView('templatesView');
  setActiveNav('templates');
  $('#fileName').textContent = 'Dashboard > Templates';
  renderTemplatesView();
}
function renderTemplatesView() {
  const csvList = loadCsvTemplates();
  $('#tplCsvWrap').innerHTML = csvList.length
    ? `<table class="tbl"><thead><tr><th>Template Name</th><th>Mapped Fields</th><th>Action</th></tr></thead><tbody>
        ${csvList.map((t, i) => `<tr><td><strong>${esc(t.name)}</strong></td><td class="muted">${Object.values(t.cols || {}).filter(Boolean).length} columns</td><td><button class="btn primary tpl-use-csv" data-tidx="${i}">Use in Imports</button> <button class="btn tpl-del-csv" data-tidx="${i}">Delete</button></td></tr>`).join('')}
      </tbody></table>`
    : '<div class="muted" style="padding:14px">No CSV mapping templates saved yet. Go to <strong>Imports</strong>, load a CSV, and click <strong>Save Mapping</strong>.</div>';

  const projs = wizState.projects || [];
  $('#tplProjWrap').innerHTML = projs.length
    ? `<table class="tbl"><thead><tr><th>Project Name</th><th>Company</th><th>Recipients</th><th>Updated</th><th>Action</th></tr></thead><tbody>
        ${projs.map((p) => `<tr><td><strong>${esc(p.projectName)}</strong></td><td>${esc(p.companyName)}</td><td>${(p.recipients || []).length}</td><td class="mono">${esc((p.updatedAt || '').slice(0, 10))}</td><td><button class="btn primary tpl-edit-proj" data-pid="${esc(p.id)}">Edit</button> <button class="btn tpl-del-proj" data-pid="${esc(p.id)}">Delete</button></td></tr>`).join('')}
      </tbody></table>`
    : '<div class="muted" style="padding:14px">No saved payment projects yet. Click <strong>+ New Project</strong> to start.</div>';
}
$('#tplCloseBtn').addEventListener('click', goHome);
$('#tplGoCsvBtn').addEventListener('click', openCsvGen);
$('#tplNewProjBtn').addEventListener('click', () => {
  const proj = defaultProjectData(wizState.projects.length + 1);
  wizState.projects.unshift(proj);
  applyProjectToUI(proj);
  persistProjects();
  openWizard(1);
});
$('#tplCsvWrap').addEventListener('click', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  const idx = Number(t.dataset.tidx);
  if (!Number.isInteger(idx)) return;
  if (t.classList.contains('tpl-use-csv')) {
    openCsvGen();
    const sel = /** @type {HTMLSelectElement} */ ($('#csvTemplateSelect'));
    if (sel) { sel.value = String(idx); sel.dispatchEvent(new Event('change')); }
  } else if (t.classList.contains('tpl-del-csv')) {
    const list = loadCsvTemplates();
    list.splice(idx, 1);
    localStorage.setItem(CSV_TEMPLATES_KEY, JSON.stringify(list));
    renderCsvTemplatesSelect();
    renderTemplatesView();
    renderDashKpis();

// --- "What's new" card (shows once per release note id, then stays dismissed) ---
const WHATS_NEW_ID = '2026-12-beta-2';
const WHATS_NEW_KEY = 'ach_whatsnew_seen';
try {
  if (localStorage.getItem(WHATS_NEW_KEY) !== WHATS_NEW_ID) $('#whatsNewCard').hidden = false;
} catch { /* storage unavailable: just don't show */ }
$('#whatsNewDismissBtn').addEventListener('click', () => {
  $('#whatsNewCard').hidden = true;
  try { localStorage.setItem(WHATS_NEW_KEY, WHATS_NEW_ID); } catch { /* ignore */ }
});  }
});
$('#tplProjWrap').addEventListener('click', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  const pid = t.dataset.pid;
  if (!pid) return;
  const proj = wizState.projects.find((p) => p.id === pid);
  if (t.classList.contains('tpl-edit-proj') && proj) {
    applyProjectToUI(proj);
    openWizard(proj.step || 1);
  } else if (t.classList.contains('tpl-del-proj')) {
    wizState.projects = wizState.projects.filter((p) => p.id !== pid);
    persistProjects();
    renderTemplatesView();
  }
});

// --- ACH Authorizations Manager ---
const AUTH_STORAGE_KEY = 'ach_authorizations_v1';
let authRecords = /** @type {Array<{ id: string, recipient: string, type: string, date: string, ref: string, status: string }>} */ ([]);
try { authRecords = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || '[]'); } catch { authRecords = []; }
function saveAuthStore() { localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(authRecords)); }
function openAuthView() {
  showView('authView');
  setActiveNav('auth');
  $('#fileName').textContent = 'Dashboard > Authorizations';
  renderAuthView();
}
function renderAuthView() {
  const wrap = $('#authTableWrap');
  if (!authRecords.length) {
    wrap.innerHTML = '<div class="muted" style="padding:18px">No authorization records saved yet. Add one above to track 2-year NACHA retention compliance.</div>';
    return;
  }
  wrap.innerHTML = `
    <table class="tbl">
      <thead><tr><th>Recipient</th><th>Type</th><th>Auth Date</th><th>Reference</th><th>Status</th><th>Action</th></tr></thead>
      <tbody>
        ${authRecords.map((a, idx) => `
          <tr>
            <td><strong>${esc(a.recipient)}</strong></td>
            <td>${esc(a.type)}</td>
            <td class="mono">${esc(a.date)}</td>
            <td class="mono">${esc(a.ref || '—')}</td>
            <td><span class="badge ${a.status === 'Active' ? 'ok' : 'err'}">${esc(a.status)}</span></td>
            <td>
              <button class="btn auth-toggle" data-aidx="${idx}">${a.status === 'Active' ? 'Revoke' : 'Restore'}</button>
              <button class="btn auth-del" data-aidx="${idx}">Delete</button>
            </td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}
$('#navAuth').addEventListener('click', openAuthView);
$('#authCloseBtn').addEventListener('click', goHome);
$('#authForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const recipient = /** @type {HTMLInputElement} */ ($('#authRecipient')).value.trim();
  const type = /** @type {HTMLSelectElement} */ ($('#authType')).value;
  const date = /** @type {HTMLInputElement} */ ($('#authDate')).value;
  const ref = /** @type {HTMLInputElement} */ ($('#authRef')).value.trim();
  if (!recipient || !date) return;
  authRecords.unshift({ id: `auth-${Date.now()}`, recipient, type, date, ref, status: 'Active' });
  saveAuthStore();
  renderAuthView();
  logAudit('AUTH_ADDED', recipient, `${type} authorization dated ${date}`);
  /** @type {HTMLFormElement} */ ($('#authForm')).reset();
  toast(`Saved authorization for ${recipient}`);
});
$('#authTableWrap').addEventListener('click', (ev) => {
  const t = /** @type {HTMLElement} */ (ev.target);
  const idx = Number(t.dataset.aidx);
  if (!Number.isInteger(idx) || !authRecords[idx]) return;
  if (t.classList.contains('auth-toggle')) {
    authRecords[idx].status = authRecords[idx].status === 'Active' ? 'Revoked' : 'Active';
    saveAuthStore();
    renderAuthView();
  } else if (t.classList.contains('auth-del')) {
    authRecords.splice(idx, 1);
    saveAuthStore();
    renderAuthView();
  }
});
$('#authExportBtn').addEventListener('click', async () => {
  const safe = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const rows = [['Recipient', 'Type', 'Auth Date', 'Reference', 'Status'].map(safe).join(',')];
  for (const a of authRecords) rows.push([a.recipient, a.type, a.date, a.ref, a.status].map(safe).join(','));
  await saveText('ach-authorizations.csv', rows.join('\r\n') + '\r\n', 'CSV', 'csv');
});

// dev helper: ?sample=broken-payroll.ach&tab=raw  |  ?view=returns&demo=1  (used for screenshots)
const params = new URLSearchParams(location.search);
if (params.get('sample')) {
  loadSample(params.get('sample')).then(() => {
    if (params.get('tab')) switchTab(params.get('tab'));
    if (params.get('line')) goToLine(Number(params.get('line')));
  });
} else if (params.get('view') === 'returns') {
  openReturnsView();
  if (params.get('demo')) importReturnFileText(sampleReturnAch(), 'sample-returns-noc.ach');
}
