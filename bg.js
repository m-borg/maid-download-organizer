// Service worker for MAID - Manifest V3

// Set to true to enable verbose console logging during development.
const DEBUG = false;

// Single source of truth for reserved storage keys (file-type filter flags).
// Any key NOT in this set is treated as a URL → folder rule.
const FILE_TYPE_KEYS = new Set(['torrents', 'images', 'videos', 'music', 'docs', 'arch']);

// File-type extension matchers (checked only when no URL rule matched)
const FILE_TYPE_RULES = [
  {
    key: 'torrents',
    folder: 'Torrents',
    regex: /\.torrent$/i
  },
  {
    key: 'images',
    folder: 'Images',
    regex: /\.(jpe?g|png|gif|bmp|webp|svg|avif|heic|heif|ico|tiff?)$/i
  },
  {
    key: 'videos',
    folder: 'Videos',
    regex: /\.(mp4|mkv|mov|webm|avi|m4v|wmv|flv)$/i
  },
  {
    key: 'music',
    folder: 'Music',
    regex: /\.(mp3|wav|flac|aac|ogg|m4a|opus|aiff|wma)$/i
  },
  {
    key: 'docs',
    folder: 'Documents',
    regex: /\.(pdf|docx?|pptx?|xlsx?|rtf|txt|csv|md|epub|od[tsp]|pages|numbers|key)$/i
  },
  {
    key: 'arch',
    folder: 'Archives',
    regex: /\.(zip|rar|dmg|7z|tar|gz|tgz|bz2|xz|zst|iso)$/i
  }
];

/**
 * Normalize and sanitize a relative download folder path so Chrome's
 * downloads.onDeterminingFilename API never rejects the suggestion.
 */
function sanitizeFolderPath(rawFolder) {
  if (typeof rawFolder !== 'string') return '';
  return rawFolder
    .replace(/\\/g, '/')
    .split('/')
    .map(segment =>
      segment
        .replace(/[<>:"|?*\x00-\x1f]/g, '')
        .trim()
        .replace(/\.+$/g, '')
        .trim()
    )
    .filter(segment => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/');
}

// Open or focus options page using the dedicated API (no "tabs" permission needed)
function openOrFocusOptionsPage() {
  chrome.runtime.openOptionsPage();
}

// Called when the user clicks on the extension action icon.
chrome.action.onClicked.addListener(() => {
  openOrFocusOptionsPage();
});

// Handle service worker lifecycle
self.addEventListener('install', () => {
  if (DEBUG) console.log('MAID service worker installing...');
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  if (DEBUG) console.log('MAID service worker activated!');
  event.waitUntil(clients.claim());
});

// Main download interception logic.
// Returns true to use the suggest() callback asynchronously.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  try {
    const rawUrl = item.url || '';
    const finalUrl = item.finalUrl || '';
    const originalFilename = item.filename || '';

    if (DEBUG) console.log('MAID: Download intercepted:', originalFilename, 'from', rawUrl, finalUrl);

    // Never intercept extension-internal downloads (e.g., Maid's own "Export Settings" JSON)
    if (
      !originalFilename ||
      rawUrl.startsWith('chrome-extension://') ||
      rawUrl.startsWith('blob:chrome-extension://')
    ) {
      suggest();
      return false;
    }

    // Build candidate URLs (case-insensitive): check both initial URL and post-redirect finalUrl.
    // For blob:/data: downloads, also consider item.referrer if present.
    const candidates = [];
    if (rawUrl) candidates.push(rawUrl.toLowerCase());
    if (finalUrl && finalUrl.toLowerCase() !== rawUrl.toLowerCase()) {
      candidates.push(finalUrl.toLowerCase());
    }
    if ((rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) && item.referrer) {
      candidates.push(item.referrer.toLowerCase());
    }

    chrome.storage.local.get(null, (storage) => {
      try {
        if (chrome.runtime.lastError || !storage) {
          suggest();
          return;
        }

        // --- Priority 1: URL-based rules ---
        // Sort longest (most specific) patterns first, with alphabetical tie-breaker,
        // so specific paths like "github.com/org/repo" win over "github.com".
        const urlRuleKeys = Object.keys(storage)
          .filter(key => !FILE_TYPE_KEYS.has(key) && typeof storage[key] === 'string' && key.trim() !== '')
          .sort((a, b) => b.length - a.length || a.localeCompare(b));

        let targetFolder = '';

        for (const key of urlRuleKeys) {
          const needle = key.toLowerCase();
          if (candidates.some(url => url.includes(needle))) {
            const cleanFolder = sanitizeFolderPath(storage[key]);
            if (cleanFolder) {
              if (DEBUG) console.log('URL match found:', key, '->', cleanFolder);
              targetFolder = cleanFolder;
              break;
            }
          }
        }

        // --- Priority 2: File-type rules (only applied if NO URL rule matched) ---
        if (!targetFolder) {
          const baseName = originalFilename.split(/[\\/]/).pop() || originalFilename;
          for (const rule of FILE_TYPE_RULES) {
            const flag = storage[rule.key];
            if ((flag === true || flag === 'true') && rule.regex.test(baseName)) {
              if (DEBUG) console.log(`${rule.folder} folder applied`);
              targetFolder = rule.folder;
              break;
            }
          }
        }

        if (!targetFolder) {
          // Leave download untouched when no rule matches
          suggest();
          return;
        }

        const finalFilename = `${targetFolder}/${originalFilename}`;
        if (DEBUG) console.log('Final filename:', finalFilename);
        suggest({ filename: finalFilename, conflictAction: 'uniquify' });
      } catch (innerErr) {
        if (DEBUG) console.error('MAID storage handler error:', innerErr);
        suggest();
      }
    });

    return true;
  } catch (err) {
    if (DEBUG) console.error('MAID listener error:', err);
    suggest();
    return false;
  }
});
