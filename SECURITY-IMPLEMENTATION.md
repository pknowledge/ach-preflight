# ACH Preflight security implementation notes

## Changes in this patch

### Encrypted project storage

- Project auto-save now stores an AES-256-GCM encrypted envelope in the existing `ach_preflight_projects_v1` localStorage key.
- Project encryption uses PBKDF2-HMAC-SHA-256 with 600,000 iterations, a fresh 16-byte salt, and a fresh 12-byte AES-GCM nonce for each save.
- The AES-GCM additional authenticated data binds v2 envelopes to the `projects` purpose, preventing a vault envelope from being accepted as a project envelope (and vice versa).
- `.achproj` exports are encrypted using the same project-purpose envelope. Opening encrypted `.achproj` files requires the unlocked vault passphrase.
- Autosave is debounced to avoid running the expensive password KDF on every keystroke.
- While the vault is locked, project edits can be made in memory, but are not written to localStorage. The UI informs the user that encrypted auto-save requires unlocking or creating the Payee Vault.
- Locking the vault clears in-memory project recipients, payees, originator profiles, and selected sensitive configuration fields.

### Legacy project migration

- Existing plaintext project storage is not overwritten or discarded on startup.
- It is read only after the user successfully unlocks the vault. If the existing vault passphrase is at least 12 characters, it is immediately migrated to an encrypted project envelope. If it is shorter, change the vault passphrase first; project auto-save remains disabled until then.
- Existing plaintext `.achproj` files remain importable for backward compatibility. Saving them again writes an encrypted `.achproj` file.
- Keep a separate backup before installing this update. Do not delete the old project store until the encrypted project data has been confirmed.

### Vault encryption hardening

- New vaults require a passphrase of at least 12 characters.
- New v2 envelopes use PBKDF2-SHA-256 at 600,000 iterations and AES-256-GCM.
- Salt and nonce lengths, ciphertext length, envelope algorithm/version, purpose, and KDF iteration bounds are validated before decryption.
- New v2 ciphertext authenticates its version, purpose, and iteration count as AES-GCM additional authenticated data.
- Existing v1 vault envelopes (200,000 PBKDF2 iterations and legacy passphrases) remain readable. A legacy vault with a short passphrase can continue to be unlocked and saved in the legacy format, but project auto-save and plaintext-project migration require a 12-character passphrase. Use Change passphrase to upgrade it.
- Added a Change passphrase action. It re-encrypts the vault and any saved project store with the new passphrase before updating the in-memory passphrase.
- Vault backup import now verifies decryption and payload shape before replacing the local vault.

## Important operational notes

- The passphrase is not recoverable. Losing it means losing access to the encrypted vault and encrypted project drafts.
- Encrypted project drafts use the same passphrase as the Payee Vault. If the vault is deleted, retain the passphrase to reopen existing project drafts; creating a new vault with a different passphrase will not decrypt them.
- Older plaintext project data remains plaintext until a successful vault unlock performs the migration. Make a backup and unlock the vault promptly after installing this version.
- This patch does not change the existing Tauri native `read_text_file` / `save_text_file` command permissions. Those arbitrary-path native commands remain a separate hardening task and should be addressed before a security-sensitive commercial release.
- This patch is not a formal cryptographic or NACHA compliance certification.

## Validation performed

- `node --check src/app.js`
- `node --check src/core/vault.js`
- `npm test` — 27 tests passed, including new v2 purpose-binding, strong-passphrase, and legacy-v1 migration coverage.
