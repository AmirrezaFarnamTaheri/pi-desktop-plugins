# Chrome Cookie → PI-Desktop import tool

Decrypts the login cookies from the local Chrome profile and imports them into the cookie store of PI-Desktop's built-in browser (the work-panel browser), so Jev Browser Use (Jev) tasks can reach sites that require a login (chatgpt.com, Google, and so on) in an already-authenticated state.

> ⚠️ **macOS only.** Cookies are sensitive credentials: `cookies.before_import.backup` and `import.log` in this directory are already excluded by `.gitignore`. **Never commit real cookies to the repository.**

## How it works

- Reads `Chrome Safe Storage` from the macOS Keychain (at runtime, never written to disk), derives an AES-128-CBC key with PBKDF2, and decrypts `encrypted_value` from the Chrome Cookies DB (v10 format, including the 32-byte integrity prefix used by v24+).
- Upserts into PI-Desktop's work-browser Cookies DB as a plaintext value with `encrypted_value` cleared, matching the format PI-Desktop's own browser uses.
- Backs up the current cookie store to `cookies.before_import.backup` before importing.

## Usage

One-time dependency install (pycryptodomex):

```bash
python3 -m pip install --user --break-system-packages pycryptodomex
```

**Option 1: manual import** (quit PI-Desktop completely with Cmd+Q first):

```bash
./run_import.sh
```

**Option 2: import in the background** (start the script first, then quit PI-Desktop; it runs automatically once it detects the exit):

```bash
./run_import_when_closed.sh &
```

Reopen PI-Desktop after the import finishes and open https://chatgpt.com to confirm the session persists.

## Restoring the backup

```bash
cp cookies.before_import.backup \
  "$HOME/Library/Application Support/PI-Desktop/Partitions/work-browser/Cookies"
```

## Files

| File | Description |
| --- | --- |
| `run_import.sh` | Manual import entry point (environment checks + backup + run) |
| `run_import_when_closed.sh` | Background watcher that imports automatically after PI-Desktop exits |
| `import_cookies.py` | Core: decrypt Chrome cookies and write them into the PI-Desktop cookie store |
| `cookies.before_import.backup` | Backup generated at runtime (not committed) |
| `import.log` | Watcher-mode run log (not committed) |
