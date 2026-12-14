# Maid — URL Filtering Guide

## How URL Filtering Works

### Simple Substring Matching

Maid checks whether your rule's URL pattern appears **anywhere** in the download URL (both before and after HTTP redirects). Matching is **case-insensitive**, fast, and predictable.

---

## Key Rules

### 1. No `https://` Needed
Enter just the domain or URL path you want to match:
- `github.com`
- `drive.google.com`
- `/invoices/`

### 2. Case-Insensitive Matching
- `GitHub.com` and `github.com` match identically.

### 3. Most Specific Match Wins
- When a download URL matches multiple rules, the **longest (most specific) pattern** wins automatically (with alphabetical tie-breaking for equal-length patterns).
- For example, `github.com/my-company` takes priority over `github.com`.

### 4. Nested Subfolders Supported
- Use forward slashes in folder names (e.g., `Work/Invoices` or `Development/GitHub`) to sort downloads into nested folders inside your Chrome Downloads directory.

---

## Examples

### Organizing by Project
```
github.com/company/project1   →  Work/Project1
github.com/company/project2   →  Work/Project2
github.com                    →  Personal/Coding
```

### Cloud & File Hosting
```
drive.google.com              →  Cloud/GoogleDrive
docs.google.com/export        →  Cloud/GoogleDocs
amazonaws.com                 →  Cloud/AWS
```

### Specific Path Matching
```
/downloads/invoices/          →  Finance/Invoices
/attachments/                 →  Mail/Attachments
```

---

## Filter Priority (URL Rules vs. File Type Filters)

1. **Website (URL) rules run first** (most specific pattern wins).
2. **File Type Filters run only if no Website rule matched.**
   - This prevents unwanted double-nesting like `Images/GitHub/screenshot.png` — if `github.com → Development` matches, all files from GitHub go directly into `Development/`.
   - Downloads from sites without a custom rule fall back to enabled File Type Filters (`Images`, `Videos`, `Documents`, `Music`, `Archives`, `Torrents`).
