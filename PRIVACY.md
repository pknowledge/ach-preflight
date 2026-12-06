# ACH Preflight – Privacy Policy

**Effective Date:** December 6, 2026

## 1. Zero Cloud & Zero Telemetry
ACH Preflight is a 100% offline desktop application. It does **not** transmit, upload, collect, or share any financial data, bank routing numbers, account numbers, payee records, `.ach` files, or usage telemetry over the internet.

## 2. Local Data Storage
- **Payee Vault & Projects:** Stored locally on your device. When encrypted with your Vault passphrase, records are protected with `AES-256-GCM` (`PBKDF2-SHA256`, `600,000` iterations).
- **Exports & Project Files:** `.ach`, `.achproj`, `.achvault`, `.csv`, `.xml`, and `.html` files are written only to file paths you explicitly select.

## 3. Passphrase Responsibility
Because ACH Preflight has no server or cloud account, your Vault passphrase cannot be recovered or reset by us. Keep regular `.achvault` backups and store your passphrase securely.
