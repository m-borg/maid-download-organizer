# Maid — Security & Privacy Documentation

## Security Overview

Maid is built on **Manifest V3** with minimal permissions and strict input validation.

### 1. Minimal Permissions
Only two permissions are requested in `manifest.json`:
- **`downloads`** — Required to organize incoming download paths via `chrome.downloads.onDeterminingFilename` and suggest frequently used domains from local download history on the Options page.
- **`storage`** — Required to store your URL rules and file-type preferences locally in `chrome.storage.local`.

No `tabs`, `scripting`, or `<all_urls>` host permissions are requested, and Maid never injects content scripts into web pages.

### 2. Content Security Policy & XSS Protection
- Enforces `"script-src 'self'; object-src 'self'"` on extension pages.
- Zero inline scripts or inline event handlers (`onclick`, `onerror`, etc.).
- All user-supplied strings (URLs, folder names, search queries, toast messages) are rendered strictly via `.textContent` and DOM APIs — never via `.innerHTML`.

### 3. Download Path Sanitization & Import Validation
- Folder names are sanitized on input, on JSON import, and inside the background service worker to strip illegal filename characters and block relative path traversal (`.` / `..`) or leading/trailing slashes.
- Reserved file-type keys (`images`, `videos`, `docs`, `music`, `arch`, `torrents`) are protected from rule collisions.
- Imported JSON backups undergo schema and length validation before being saved to `chrome.storage.local`.

### 4. Privacy
- **No Tracking or Analytics:** Maid collects zero telemetry or personal data.
- **Local Storage Only:** Rules and settings stay locally on your machine unless you explicitly export a JSON backup.
- **Favicons on Options Page:** When viewing the Options page, valid domain names fetch 32px site icons from Google's public favicon endpoint (`www.google.com/s2/favicons`); path-only patterns use a built-in local SVG icon with no network request.
