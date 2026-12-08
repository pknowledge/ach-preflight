/**
 * Offline FedACH Routing Directory & Bank Account Format Validator.
 * Supports built-in major US financial institutions plus on-demand
 * local import of the official Federal Reserve FedACHdir.txt or CSV.
 */
import { isValidRouting, abaCheckDigit } from './ach.js';

/** @typedef {{ routing: string, name: string, city: string, state: string, source?: string }} FedAchEntry */

/** @type {Record<string, FedAchEntry>} */
export const FEDACH_DIRECTORY = {
  '011000015': { routing: '011000015', name: 'FEDERAL RESERVE BANK OF BOSTON', city: 'BOSTON', state: 'MA' },
  '021000021': { routing: '021000021', name: 'JPMORGAN CHASE BANK, NA', city: 'NEW YORK', state: 'NY' },
  '021000089': { routing: '021000089', name: 'CITIBANK, N.A.', city: 'NEW YORK', state: 'NY' },
  '021001088': { routing: '021001088', name: 'HSBC BANK USA, N.A.', city: 'NEW YORK', state: 'NY' },
  '021200025': { routing: '021200025', name: 'JPMORGAN CHASE BANK, NA', city: 'JERSEY CITY', state: 'NJ' },
  '026009593': { routing: '026009593', name: 'BANK OF AMERICA, N.A.', city: 'NEW YORK', state: 'NY' },
  '031000503': { routing: '031000503', name: 'PNC BANK, NATIONAL ASSOCIATION', city: 'PITTSBURGH', state: 'PA' },
  '031100649': { routing: '031100649', name: 'DISCOVER BANK', city: 'GREENWOOD', state: 'DE' },
  '031101279': { routing: '031101279', name: 'THE BANCORP BANK', city: 'WILMINGTON', state: 'DE' },
  '041000124': { routing: '041000124', name: 'PNC BANK, NATIONAL ASSOCIATION', city: 'CLEVELAND', state: 'OH' },
  '044000024': { routing: '044000024', name: 'THE HUNTINGTON NATIONAL BANK', city: 'COLUMBUS', state: 'OH' },
  '051000017': { routing: '051000017', name: 'BANK OF AMERICA, N.A.', city: 'RICHMOND', state: 'VA' },
  '053000196': { routing: '053000196', name: 'TRUIST BANK', city: 'CHARLOTTE', state: 'NC' },
  '054001204': { routing: '054001204', name: 'CAPITAL ONE, N.A.', city: 'MCLEAN', state: 'VA' },
  '061000052': { routing: '061000052', name: 'BANK OF AMERICA, N.A.', city: 'ATLANTA', state: 'GA' },
  '061000104': { routing: '061000104', name: 'TRUIST BANK', city: 'ATLANTA', state: 'GA' },
  '063100277': { routing: '063100277', name: 'BANK OF AMERICA, N.A.', city: 'TAMPA', state: 'FL' },
  '071000013': { routing: '071000013', name: 'JPMORGAN CHASE BANK, NA', city: 'CHICAGO', state: 'IL' },
  '071000288': { routing: '071000288', name: 'BMO BANK N.A.', city: 'CHICAGO', state: 'IL' },
  '072000326': { routing: '072000326', name: 'COMERICA BANK', city: 'DETROIT', state: 'MI' },
  '081000210': { routing: '081000210', name: 'U.S. BANK N.A.', city: 'ST. LOUIS', state: 'MO' },
  '091000019': { routing: '091000019', name: 'WELLS FARGO BANK, N.A.', city: 'MINNEAPOLIS', state: 'MN' },
  '091000022': { routing: '091000022', name: 'U.S. BANK N.A.', city: 'ST. PAUL', state: 'MN' },
  '101000187': { routing: '101000187', name: 'UMB BANK, N.A.', city: 'KANSAS CITY', state: 'MO' },
  '111000614': { routing: '111000614', name: 'JPMORGAN CHASE BANK, NA', city: 'DALLAS', state: 'TX' },
  '111900659': { routing: '111900659', name: 'WELLS FARGO BANK, N.A.', city: 'DALLAS', state: 'TX' },
  '121000248': { routing: '121000248', name: 'WELLS FARGO BANK, N.A.', city: 'SAN FRANCISCO', state: 'CA' },
  '121000358': { routing: '121000358', name: 'BANK OF AMERICA, N.A.', city: 'SAN FRANCISCO', state: 'CA' },
  '121140399': { routing: '121140399', name: 'FIRST CITIZENS BANK (SVB)', city: 'SANTA CLARA', state: 'CA' },
  '122000247': { routing: '122000247', name: 'WELLS FARGO BANK, N.A.', city: 'LOS ANGELES', state: 'CA' },
  '122105278': { routing: '122105278', name: 'WELLS FARGO BANK, N.A.', city: 'PHOENIX', state: 'AZ' },
  '124003116': { routing: '124003116', name: 'ALLY BANK', city: 'SANDY', state: 'UT' },
  '124303120': { routing: '124303120', name: 'SOFI BANK, NATIONAL ASSOCIATION', city: 'COTTONWOOD HEIGHTS', state: 'UT' },
  '211370545': { routing: '211370545', name: 'TD BANK, N.A.', city: 'LEWISTON', state: 'ME' },
  '256074974': { routing: '256074974', name: 'NAVY FEDERAL CREDIT UNION', city: 'VIENNA', state: 'VA' },
  '314074269': { routing: '314074269', name: 'USAA FEDERAL SAVINGS BANK', city: 'SAN ANTONIO', state: 'TX' },
  '322271627': { routing: '322271627', name: 'JPMORGAN CHASE BANK, NA', city: 'LOS ANGELES', state: 'CA' },
};

/**
 * Parse an official Federal Reserve FedACHdir.txt (155-char fixed-width)
 * or a CSV with columns: routing,name,city,state.
 * @param {string} text
 * @returns {Record<string, FedAchEntry>}
 */
export function parseFedAchDir(text) {
  /** @type {Record<string, FedAchEntry>} */
  const out = {};
  if (!text) return out;
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line) continue;
    // Official FedACHdir.txt fixed-width format (155 chars, starts with 9-digit routing)
    if (line.length >= 93 && /^\d{9}/.test(line) && !line.includes(',')) {
      const routing = line.slice(0, 9);
      const name = line.slice(35, 71).trim();
      const city = line.slice(71, 91).trim();
      const state = line.slice(91, 93).trim();
      if (isValidRouting(routing) && name) {
        out[routing] = { routing, name, city, state, source: 'FedACHdir' };
      }
      continue;
    }
    // Simple CSV fallback: routing,name,city,state
    const parts = line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
    if (parts.length >= 2 && /^\d{9}$/.test(parts[0]) && isValidRouting(parts[0])) {
      out[parts[0]] = {
        routing: parts[0],
        name: parts[1] || 'UNKNOWN INSTITUTION',
        city: parts[2] || '',
        state: parts[3] || '',
        source: 'Custom CSV',
      };
    }
  }
  return out;
}

/**
 * Look up a 9-digit ABA routing number in custom FedACH directory first,
 * then the built-in offline directory.
 * @param {string} routing
 * @param {Record<string, FedAchEntry>|null} [customDir]
 */
export function lookupAbaDirectory(routing, customDir = null) {
  const r = String(routing || '').trim();
  const validFormat = /^\d{9}$/.test(r);
  const validCheckDigit = validFormat && isValidRouting(r);
  if (customDir && customDir[r]) {
    return { found: true, validCheckDigit, ...customDir[r], source: customDir[r].source || 'Imported FedACH' };
  }
  if (FEDACH_DIRECTORY[r]) {
    return { found: true, validCheckDigit, ...FEDACH_DIRECTORY[r], source: 'Built-in FedACH' };
  }
  const expected = /^\d{8}/.test(r) ? abaCheckDigit(r.slice(0, 8)) : null;
  return { found: false, routing: r, validCheckDigit, expectedCheckDigit: expected };
}

const VALID_TX_CODES = new Set([
  '21', '22', '23', '24', '26', '27', '28', '29',
  '31', '32', '33', '34', '36', '37', '38', '39',
  '41', '42', '43', '44', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56',
]);

const DUMMY_ACCOUNTS = new Set([
  '000000000', '0000000000', '111111111', '123456789', '987654321', '1234567890',
]);

/**
 * Offline bank account & routing risk validation (no network calls).
 * @param {{ routing: string, account: string, txCode?: string }} input
 * @param {Record<string, FedAchEntry>|null} [customDir]
 */
export function validateBankAccount(input, customDir = null) {
  const routing = String(input?.routing || '').trim();
  const account = String(input?.account || '').trim();
  const txCode = input?.txCode ? String(input.txCode).trim() : '';

  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  if (!/^\d{9}$/.test(routing)) {
    errors.push('Routing number must be exactly 9 digits.');
  } else if (!isValidRouting(routing)) {
    errors.push(`Invalid ABA check digit (expected ${abaCheckDigit(routing.slice(0, 8))}).`);
  }

  const bank = lookupAbaDirectory(routing, customDir);
  if (/^\d{9}$/.test(routing) && isValidRouting(routing) && !bank.found) {
    warnings.push('Routing number is not in the local FedACH directory (import FedACHdir.txt to verify).');
  }

  if (!account) {
    errors.push('Account number is required.');
  } else {
    if (account.length < 4 || account.length > 17) {
      errors.push('Account number must be between 4 and 17 characters.');
    }
    if (!/^[A-Za-z0-9-]+$/.test(account)) {
      errors.push('Account number contains invalid characters (allowed: A-Z, 0-9, -).');
    }
    if (DUMMY_ACCOUNTS.has(account) || /^(.)\1{5,}$/.test(account)) {
      warnings.push('Account number matches a common placeholder or repeating-digit pattern.');
    }
  }

  if (txCode && !VALID_TX_CODES.has(txCode)) {
    errors.push(`Unsupported NACHA transaction code "${txCode}".`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    bank: bank.found ? bank : null,
  };
}
