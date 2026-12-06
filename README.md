# ACH Preflight

**100% Offline ACH Creation, Inspection, Validation & Repair Software.** Built with **Tauri 2** + zero-dependency ES modules.

> *"Professional ACH file creation, inspection, and validation. Your financial data stays on your computer."*

## Key Features

- **100% Offline & Air-Gapped:** Zero network permissions in Tauri capabilities and strict Content Security Policy (`connect-src 'self'`).
- **Guided 3-Step Create ACH Wizard & Multi-Project Workflow:**
  - Create Payroll (`PPD`), Vendor (`CCD`), or Collection (`PPD`) batches with bank presets and optional balanced offset records.
  - Work across multiple client batches simultaneously with `.achproj` project files and AES-256-GCM encrypted local project storage.
- **Encrypted Payee Vault (`Payees & Banks`):**
  - Stores employees, vendors, and origination bank profiles locally using **AES-256-GCM** (`PBKDF2-SHA256`, `600,000` iterations, purpose-bound AAD).
  - Supports **Change Passphrase**, encrypted `.achvault` backup/restore, bulk routing updates, and `$0.00` Prenote verification batches.
- **File Inspector, Repair & Inline Raw Editor:**
  - Validates 94-character NACHA records, ABA check digits, batch/file control totals, entry hashes, 10-line block padding, trace numbers, prenotes, SEC rules, and duplicate payments.
  - Distinguishes **NOC (Addenda 98)** and **Return (Addenda 99)** records with `R01–R85` and `C01–C13` reason code explanations.
  - **Auto-Fix** repairs lengths, lowercase, European/Unicode accents to 7-bit ASCII, control totals, and padding.
  - **Inline Raw File Editing:** Edit any field directly in the Raw File right-side preview (with 1-click routing check-digit fix and `Ctrl+Z` undo), `+ Add Entry`, or load any file into a Project (`Edit as Project`).
- **Interoperability & Exports:**
  - **CSV → ACH** converter and **ISO 20022 `pain.001.001.03` XML** import/export.
  - Export `.ach`, HTML Audit Report, Print/Save to PDF, Entries CSV (formula-injection safe + account masking), and Issues CSV.
  - Merge `.ach` files and generate Reversal batches.

## Development & Testing

```bash
# Run unit tests (Node 22+)
npm test

# Run Tauri desktop app in dev mode
npm run dev

# Build release executable / installer
npm run build
```

## Documentation & Policies

- [Privacy Policy](PRIVACY.md)
- [End User License Agreement (EULA)](EULA.md)
- [Security Implementation Notes](SECURITY-IMPLEMENTATION.md)
