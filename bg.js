// Service worker for MAID - Manifest V3

// Set to true to enable verbose console logging during development.
const DEBUG = false;

// Reserved storage keys: file-type filter flags + local-only internal settings.
// Any key NOT in RESERVED_KEYS is treated as a URL → folder rule.
const FILE_TYPE_KEYS = new Set(['torrents', 'images', 'videos', 'music', 'docs', 'arch']);
const SYNC_ENABLED_KEY = '_maid_sync_enabled';
const SYNC_LAST_REV_KEY = '_maid_sync_last_rev';
const TIMESTAMPS_KEY = '_maid_timestamps';
const INTERNAL_KEYS = new Set([SYNC_ENABLED_KEY, SYNC_LAST_REV_KEY, TIMESTAMPS_KEY]);
const RESERVED_KEYS = new Set([...FILE_TYPE_KEYS, ...INTERNAL_KEYS]);

// Sync storage key prefix (chunked format avoids chrome.storage.sync 512-item limit)
const SYNC_META_KEY = 'maid_sync_meta';
const SYNC_CHUNK_PREFIX = 'maid_sync_';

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

/**
 * Unpack chunked Maid settings from chrome.storage.sync snapshot.
 * Returns { rev, data } or null if no valid synced payload exists.
 */
function unpackSyncedData(syncStorage) {
  const meta = syncStorage && syncStorage[SYNC_META_KEY];
  if (!meta || typeof meta !== 'object' || typeof meta.chunks !== 'number' || meta.chunks < 1) {
    return null;
  }

  let json = '';
  for (let i = 0; i < meta.chunks; i++) {
    const part = syncStorage[SYNC_CHUNK_PREFIX + i];
    if (typeof part !== 'string') return null;
    json += part;
  }

  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const clean = {};
    let timestamps = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key === TIMESTAMPS_KEY) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          for (const [tsKey, tsVal] of Object.entries(value)) {
            if (typeof tsKey === 'string' && typeof tsVal === 'number' && Number.isFinite(tsVal)) {
              timestamps[tsKey] = tsVal;
            }
          }
        }
        continue;
      }
      if (INTERNAL_KEYS.has(key)) continue;
      if (FILE_TYPE_KEYS.has(key)) {
        if (typeof value === 'boolean') clean[key] = value;
      } else if (typeof key === 'string' && typeof value === 'string' && key.trim() !== '') {
        const cleanFolder = sanitizeFolderPath(value);
        if (cleanFolder) clean[key.trim()] = cleanFolder;
      }
    }

    // Keep only timestamps matching active synced URL rules
    const prunedTimestamps = {};
    for (const key of Object.keys(clean)) {
      if (!FILE_TYPE_KEYS.has(key) && typeof timestamps[key] === 'number') {
        prunedTimestamps[key] = timestamps[key];
      }
    }

    return { rev: typeof meta.rev === 'string' ? meta.rev : '', data: clean, timestamps: prunedTimestamps };
  } catch (err) {
    if (DEBUG) console.error('MAID failed to parse synced data:', err);
    return null;
  }
}

/**
 * Pull remote chrome.storage.sync updates into chrome.storage.local when
 * this browser has sync enabled (works even when the Options page is closed).
 */
function pullSyncedChangesIfEnabled() {
  chrome.storage.local.get(null, (localStorageData) => {
    if (chrome.runtime.lastError || !localStorageData) return;
    if (localStorageData[SYNC_ENABLED_KEY] !== true) return;

    chrome.storage.sync.get(null, (syncData) => {
      if (chrome.runtime.lastError || !syncData) return;
      const unpacked = unpackSyncedData(syncData);
      if (!unpacked) return;

      // Ignore our own revision echo
      if (unpacked.rev && unpacked.rev === localStorageData[SYNC_LAST_REV_KEY]) {
        return;
      }

      // Compute keys to remove (old local URL rules / file-type flags not in remote)
      const keysToRemove = Object.keys(localStorageData).filter(
        key => !INTERNAL_KEYS.has(key) && !(key in unpacked.data)
      );

      const updates = {
        ...unpacked.data,
        [TIMESTAMPS_KEY]: unpacked.timestamps,
        [SYNC_ENABLED_KEY]: true,
        [SYNC_LAST_REV_KEY]: unpacked.rev
      };

      const applyUpdates = () => {
        chrome.storage.local.set(updates, () => {
          if (DEBUG && !chrome.runtime.lastError) {
            console.log('MAID applied synced rules, rev:', unpacked.rev);
          }
        });
      };

      if (keysToRemove.length > 0) {
        chrome.storage.local.remove(keysToRemove, applyUpdates);
      } else {
        applyUpdates();
      }
    });
  });
}

// Listen for incoming sync updates from other browsers/devices
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync' && (changes[SYNC_META_KEY] || Object.keys(changes).some(k => k.startsWith(SYNC_CHUNK_PREFIX)))) {
    pullSyncedChangesIfEnabled();
  }
});

// Also reconcile on browser startup if sync is enabled on this browser
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    pullSyncedChangesIfEnabled();
  });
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

    // Workaround for Chromium downloads_api.cc:932 (CrBug 40706258 / 569240938):
    // Calling bare suggest() sends conflict_action="" -> kNone in C++, which fails
    // `(conflict_action != kUniquify)` and wipes out creator_suggested_filename_ from
    // chrome.downloads.download({ url: 'blob:...', filename }) (reverting to a raw UUID).
    // Passing an invalid relative path with conflictAction:'uniquify' makes Chromium clear
    // our filename to "" while keeping kUniquify, so DeterminerCallback skips
    // DetermineFilenameInternal and preserves the originating extension's filename intact.
    const abstainFromFilenameOverride = () => {
      suggest({ filename: '..', conflictAction: 'uniquify' });
    };

    if (
      !originalFilename ||
      item.byExtensionId ||
      rawUrl.startsWith('chrome-extension://') ||
      rawUrl.startsWith('blob:chrome-extension://')
    ) {
      abstainFromFilenameOverride();
      return;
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
          abstainFromFilenameOverride();
          return;
        }

        // --- Priority 1: URL-based rules ---
        // Sort longest (most specific) patterns first, with alphabetical tie-breaker,
        // so specific paths like "github.com/org/repo" win over "github.com".
        const urlRuleKeys = Object.keys(storage)
          .filter(key => !RESERVED_KEYS.has(key) && typeof storage[key] === 'string' && key.trim() !== '')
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
          abstainFromFilenameOverride();
          return;
        }

        const finalFilename = `${targetFolder}/${originalFilename}`;
        if (DEBUG) console.log('Final filename:', finalFilename);
        suggest({ filename: finalFilename, conflictAction: 'uniquify' });
      } catch (innerErr) {
        if (DEBUG) console.error('MAID storage handler error:', innerErr);
        abstainFromFilenameOverride();
      }
    });

    return true;
  } catch (err) {
    if (DEBUG) console.error('MAID listener error:', err);
    try {
      suggest({ filename: '..', conflictAction: 'uniquify' });
    } catch (_) {}
    return false;
  }
});
