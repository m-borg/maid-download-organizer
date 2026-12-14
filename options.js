// MAID - Options Page Script

// Apply saved theme immediately before paint to avoid any light-to-dark flash
const INITIAL_THEME = localStorage.getItem('theme') === 'light' ? 'light' : 'dark';
document.documentElement.setAttribute('data-theme', INITIAL_THEME);

// Reserved storage keys (file-type filter flags). Any key NOT in this set is a URL → folder rule.
const FILE_TYPE_KEYS = new Set(['torrents', 'images', 'videos', 'music', 'docs', 'arch']);

const VALID_SORTS = new Set([
    'date-added',
    'date-added-old',
    'url-asc',
    'url-desc',
    'folder-asc',
    'folder-desc'
]);
const VALID_PER_PAGE = new Set([10, 25, 50, 100]);
const VALID_TIMEFRAMES = new Set(['1', '3', '6', '12', '24', 'all']);

// Global UI state
const savedSort = localStorage.getItem('filterSort');
let currentSort = VALID_SORTS.has(savedSort) ? savedSort : 'date-added';
let filterTimestamps = {};
let suppressNextFolderFocusSuggest = false;
let suppressNextUrlFocusSuggest = false;

let currentPage = 1;
const savedPerPage = localStorage.getItem('itemsPerPage');
let itemsPerPage = savedPerPage === 'all'
    ? 'all'
    : (VALID_PER_PAGE.has(parseInt(savedPerPage, 10)) ? parseInt(savedPerPage, 10) : 10);

let searchQuery = '';
let selectedFolder = '';
let _lastFolderDropdownSignature = null;

// In-memory mirror of chrome.storage.local so all UI filtering, searching, sorting,
// pagination, and autocomplete run synchronously in <0.2ms with zero IPC lag.
let storageCache = {};
let _pendingLocalWrites = 0;

// Advanced settings
const rawThreshold = parseInt(localStorage.getItem('minDownloadThreshold'), 10);
let minDownloadThreshold = (!Number.isNaN(rawThreshold) && rawThreshold >= 1 && rawThreshold <= 50)
    ? rawThreshold
    : 10;

const savedTimeframe = localStorage.getItem('historyTimeframe');
let historyTimeframe = VALID_TIMEFRAMES.has(savedTimeframe) ? savedTimeframe : '6';

// Cached download history URL suggestions (60s TTL) + cached favicon URLs
let _urlSuggestionsCache = null;
let _urlSuggestionsCacheTime = 0;
let _urlSuggestionsInFlight = null;
const URL_SUGGESTIONS_CACHE_TTL = 60000;
const MAX_URL_SUGGESTIONS_RENDERED = 30;
const _faviconUrlCache = new Map();

// Built-in CSP-safe SVG fallback icon for non-domain patterns or offline favicons
const FALLBACK_FAVICON =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236b727f' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cline x1='2' y1='12' x2='22' y2='12'/%3E%3Cpath d='M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'/%3E%3C/svg%3E";

function persistSet(updates) {
    _pendingLocalWrites++;
    chrome.storage.local.set(updates, () => {
        setTimeout(() => { _pendingLocalWrites = Math.max(0, _pendingLocalWrites - 1); }, 30);
    });
}

function persistRemove(keys) {
    _pendingLocalWrites++;
    chrome.storage.local.remove(keys, () => {
        setTimeout(() => { _pendingLocalWrites = Math.max(0, _pendingLocalWrites - 1); }, 30);
    });
}

/**
 * Normalize and sanitize a relative folder path for Chrome downloads.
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

function validateFolderInput(rawFolder) {
    if (typeof rawFolder !== 'string' || !rawFolder.trim()) {
        return { ok: false, folder: '' };
    }
    if (/[<>:"|?*\x00-\x1f]/.test(rawFolder)) {
        return { ok: false, folder: '' };
    }
    const rawSegments = rawFolder.replace(/\\/g, '/').split('/');
    if (rawSegments.some(s => s.trim() === '..' || s.trim() === '.')) {
        return { ok: false, folder: '' };
    }
    const clean = sanitizeFolderPath(rawFolder);
    if (!clean || clean.length > 250) {
        return { ok: false, folder: '' };
    }
    return { ok: true, folder: clean };
}

function validateUrlInput(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return { ok: false, url: '' };
    }
    const trimmed = rawUrl.trim();
    if (/\s/.test(trimmed) || trimmed.length > 1000) {
        return { ok: false, url: '' };
    }
    if (FILE_TYPE_KEYS.has(trimmed.toLowerCase())) {
        return { ok: false, url: '' };
    }
    return { ok: true, url: trimmed };
}

function flashInvalidInput(inputElem) {
    if (!inputElem) return;
    inputElem.classList.add('input-invalid');
    setTimeout(() => inputElem.classList.remove('input-invalid'), 1400);
    inputElem.focus();
}

/**
 * Fast, linear-time domain extractor (zero backtracking regexes).
 */
function extractValidDomain(urlString) {
    if (!urlString || typeof urlString !== 'string') return null;

    let candidate = urlString.trim();
    if (!candidate || candidate[0] === '/' || candidate[0] === '.') return null;

    try {
        if (candidate.includes('://')) {
            candidate = new URL(candidate).hostname;
        } else {
            if (candidate.startsWith('*.')) candidate = candidate.slice(2);
            const slashIdx = candidate.search(/[/?#:]/);
            if (slashIdx !== -1) candidate = candidate.slice(0, slashIdx);
        }
    } catch (_) {
        return null;
    }

    if (!candidate || candidate.length > 253 || !candidate.includes('.')) return null;

    const labels = candidate.toLowerCase().split('.');
    const tld = labels[labels.length - 1];
    if (tld.length < 2 || (!/^[a-z]{2,}$/.test(tld) && !/^xn--[a-z0-9]+$/.test(tld))) {
        return null;
    }

    for (const label of labels) {
        if (
            !label ||
            label.length > 63 ||
            label[0] === '-' ||
            label[label.length - 1] === '-' ||
            !/^[a-z0-9-]+$/.test(label)
        ) {
            return null;
        }
    }

    return labels.join('.');
}

function getResolvedFaviconSrc(urlString) {
    let cached = _faviconUrlCache.get(urlString);
    if (cached !== undefined) return cached;

    const domain = extractValidDomain(urlString);
    cached = domain
        ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`
        : FALLBACK_FAVICON;
    _faviconUrlCache.set(urlString, cached);
    return cached;
}

function applyFavicon(imgElem, urlString) {
    imgElem.decoding = 'async';
    const src = getResolvedFaviconSrc(urlString);
    if (src !== FALLBACK_FAVICON) {
        imgElem.addEventListener(
            'error',
            () => {
                _faviconUrlCache.set(urlString, FALLBACK_FAVICON);
                if (imgElem.src !== FALLBACK_FAVICON) {
                    imgElem.src = FALLBACK_FAVICON;
                }
            },
            { once: true }
        );
    }
    imgElem.src = src;
}

function loadTimestamps() {
    const stored = localStorage.getItem('filterTimestamps');
    if (!stored) return;
    try {
        const parsed = JSON.parse(stored);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            filterTimestamps = parsed;
        }
    } catch (_) {
        filterTimestamps = {};
    }
}

function saveTimestamps() {
    localStorage.setItem('filterTimestamps', JSON.stringify(filterTimestamps));
}

function showConfirmModal(filterCount, onConfirm) {
    const modal = document.getElementById('confirm-modal');
    const countElement = document.getElementById('filter-count-modal');
    const confirmBtn = document.getElementById('modal-confirm');
    const cancelBtn = document.getElementById('modal-cancel');
    const overlay = modal.querySelector('.modal-overlay');

    countElement.textContent = filterCount;
    modal.classList.add('show');

    const newConfirmBtn = confirmBtn.cloneNode(true);
    const newCancelBtn = cancelBtn.cloneNode(true);
    const newOverlay = overlay.cloneNode(true);

    confirmBtn.parentNode.replaceChild(newConfirmBtn, confirmBtn);
    cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);
    overlay.parentNode.replaceChild(newOverlay, overlay);

    requestAnimationFrame(() => newCancelBtn.focus());

    const closeModal = () => {
        modal.classList.remove('show');
        document.removeEventListener('keydown', escHandler);
    };

    function escHandler(e) {
        if (e.key === 'Escape' && modal.classList.contains('show')) {
            closeModal();
        }
    }
    document.addEventListener('keydown', escHandler);

    newConfirmBtn.addEventListener('click', () => {
        closeModal();
        onConfirm();
    });
    newCancelBtn.addEventListener('click', closeModal);
    newOverlay.addEventListener('click', closeModal);
}

// Synchronous folder aggregation from in-memory storageCache
function getExistingFoldersSync() {
    const folderCounts = {};
    for (const key in storageCache) {
        if (!FILE_TYPE_KEYS.has(key) && typeof storageCache[key] === 'string') {
            const folder = storageCache[key];
            folderCounts[folder] = (folderCounts[folder] || 0) + 1;
        }
    }
    return Object.entries(folderCounts)
        .map(([folder, count]) => ({ folder, count }))
        .sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));
}

function renameFolder(oldName, rawNewName) {
    const validation = validateFolderInput(rawNewName);
    const inputElem = document.getElementById('new-folder-name');

    if (!validation.ok) {
        flashInvalidInput(inputElem);
        return false;
    }

    const cleanNewName = validation.folder;
    if (oldName === cleanNewName) return true;

    const updates = {};
    let count = 0;

    for (const key in storageCache) {
        if (!FILE_TYPE_KEYS.has(key) && storageCache[key] === oldName) {
            storageCache[key] = cleanNewName;
            updates[key] = cleanNewName;
            count++;
        }
    }

    if (count === 0) return false;

    selectedFolder = cleanNewName;
    renderFilters();
    persistSet(updates);
    return true;
}

function selectFolderSuggestion(folder) {
    const folderInput = document.getElementById('folder-input');
    const suggestionsDiv = document.getElementById('folder-suggestions');

    folderInput.value = folder;
    suggestionsDiv.classList.remove('show');
    suggestionsDiv.innerHTML = '';

    suppressNextFolderFocusSuggest = true;
    folderInput.focus();
    requestAnimationFrame(() => { suppressNextFolderFocusSuggest = false; });
}

function showFolderSuggestions(inputValue) {
    const suggestionsDiv = document.getElementById('folder-suggestions');
    const folders = getExistingFoldersSync();

    if (folders.length === 0) {
        suggestionsDiv.classList.remove('show');
        return;
    }

    let filtered = folders;
    if (inputValue && inputValue.trim()) {
        const q = inputValue.trim().toLowerCase();
        filtered = folders.filter(f => f.folder.toLowerCase().includes(q));
    }

    if (filtered.length === 0) {
        suggestionsDiv.classList.remove('show');
        return;
    }

    filtered = filtered.slice(0, 5);

    suggestionsDiv.innerHTML = '';
    const template = document.getElementById('tpl-folder-suggestion').content;
    const fragment = document.createDocumentFragment();

    filtered.forEach(f => {
        const clone = document.importNode(template, true);
        const item = clone.querySelector('.folder-suggestion-item');
        item.setAttribute('data-folder', f.folder);
        clone.querySelector('.folder-name-text').textContent = f.folder;
        clone.querySelector('.folder-suggestion-count').textContent = String(f.count);
        fragment.appendChild(clone);
    });

    suggestionsDiv.appendChild(fragment);
    suggestionsDiv.classList.add('show');
}

function hideFolderSuggestions(e) {
    const suggestionsDiv = document.getElementById('folder-suggestions');
    const autocompleteWrapper = document.querySelector('.autocomplete-wrapper');
    if (!autocompleteWrapper || !autocompleteWrapper.contains(e.target)) {
        suggestionsDiv.classList.remove('show');
    }
}

// Download history fetcher (cached for 60s & pre-warmed during idle time)
function getPopularDownloadURLs(callback) {
    const now = Date.now();
    if (_urlSuggestionsCache && (now - _urlSuggestionsCacheTime) < URL_SUGGESTIONS_CACHE_TTL) {
        callback(_urlSuggestionsCache);
        return;
    }

    if (_urlSuggestionsInFlight) {
        _urlSuggestionsInFlight.push(callback);
        return;
    }
    _urlSuggestionsInFlight = [callback];

    const searchOptions = { limit: 5000 };
    if (historyTimeframe !== 'all') {
        const startDate = new Date();
        startDate.setMonth(startDate.getMonth() - parseInt(historyTimeframe, 10));
        searchOptions.startedAfter = startDate.toISOString();
    }

    chrome.downloads.search(searchOptions, (downloads) => {
        const waiters = _urlSuggestionsInFlight || [];
        _urlSuggestionsInFlight = null;

        if (chrome.runtime.lastError || !Array.isArray(downloads)) {
            waiters.forEach(cb => cb([]));
            return;
        }

        const urlCount = {};
        for (let i = 0; i < downloads.length; i++) {
            const candidate = downloads[i].finalUrl || downloads[i].url;
            if (!candidate || candidate.startsWith('chrome-extension://') || candidate.startsWith('blob:')) {
                continue;
            }
            try {
                const domain = new URL(candidate).hostname.toLowerCase();
                if (domain) {
                    urlCount[domain] = (urlCount[domain] || 0) + 1;
                }
            } catch (_) { /* skip invalid URLs */ }
        }

        const sorted = Object.entries(urlCount)
            .map(([url, count]) => ({ url, count }))
            .filter(item => item.count >= minDownloadThreshold && item.url !== '')
            .sort((a, b) => b.count - a.count || a.url.localeCompare(b.url));

        _urlSuggestionsCache = sorted;
        _urlSuggestionsCacheTime = Date.now();

        waiters.forEach(cb => cb(sorted));
    });
}

function selectUrlSuggestion(url) {
    const urlInput = document.getElementById('url-input');
    const folderInput = document.getElementById('folder-input');
    const suggestionsDiv = document.getElementById('url-suggestions');

    urlInput.value = url;
    suggestionsDiv.classList.remove('show');
    suggestionsDiv.innerHTML = '';

    suppressNextUrlFocusSuggest = true;
    requestAnimationFrame(() => { suppressNextUrlFocusSuggest = false; });

    if (!folderInput.value.trim()) {
        folderInput.focus();
    } else {
        urlInput.focus();
    }
}

function renderURLSuggestionsList(urls, inputValue) {
    const suggestionsDiv = document.getElementById('url-suggestions');
    if (urls.length === 0) {
        suggestionsDiv.classList.remove('show');
        return;
    }

    const existingURLs = [];
    for (const key in storageCache) {
        if (!FILE_TYPE_KEYS.has(key)) {
            existingURLs.push(key.toLowerCase());
        }
    }

    const q = inputValue ? inputValue.trim().toLowerCase() : '';
    const filtered = [];

    for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        const domain = u.url;
        if (q && !domain.includes(q)) continue;
        if (existingURLs.some(existing => existing === domain || domain.includes(existing))) continue;

        filtered.push(u);
        if (filtered.length >= MAX_URL_SUGGESTIONS_RENDERED) break;
    }

    if (filtered.length === 0) {
        suggestionsDiv.classList.remove('show');
        return;
    }

    suggestionsDiv.innerHTML = '';
    const template = document.getElementById('tpl-url-suggestion').content;
    const fragment = document.createDocumentFragment();

    filtered.forEach(u => {
        const clone = document.importNode(template, true);
        const item = clone.querySelector('.url-suggestion-item');
        item.setAttribute('data-url', u.url);
        applyFavicon(clone.querySelector('.suggestion-favicon'), u.url);
        clone.querySelector('.suggestion-url-text').textContent = u.url;
        clone.querySelector('.url-suggestion-count').textContent = `${u.count} downloads`;
        fragment.appendChild(clone);
    });

    suggestionsDiv.appendChild(fragment);
    suggestionsDiv.classList.add('show');
}

function showURLSuggestions(inputValue) {
    const now = Date.now();
    if (_urlSuggestionsCache && (now - _urlSuggestionsCacheTime) < URL_SUGGESTIONS_CACHE_TTL) {
        renderURLSuggestionsList(_urlSuggestionsCache, inputValue);
        return;
    }
    getPopularDownloadURLs((urls) => {
        if (document.activeElement === document.getElementById('url-input')) {
            renderURLSuggestionsList(urls, document.getElementById('url-input').value);
        }
    });
}

function hideURLSuggestions(e) {
    const suggestionsDiv = document.getElementById('url-suggestions');
    const urlWrapper = document.querySelector('.url-input-wrapper');
    if (!urlWrapper || !urlWrapper.contains(e.target)) {
        suggestionsDiv.classList.remove('show');
    }
}

function attachAutocompleteKeyboard(inputElem, suggestionsDiv, itemSelector, onSelectItem, onEnterFallback) {
    inputElem.addEventListener('keydown', (e) => {
        const isOpen = suggestionsDiv.classList.contains('show');
        const items = isOpen ? Array.from(suggestionsDiv.querySelectorAll(itemSelector)) : [];
        const currentIndex = items.findIndex(el => el.classList.contains('active'));

        if (e.key === 'ArrowDown' && items.length > 0) {
            e.preventDefault();
            if (currentIndex >= 0) items[currentIndex].classList.remove('active');
            const nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
            items[nextIndex].classList.add('active');
            items[nextIndex].scrollIntoView({ block: 'nearest' });
            return;
        }

        if (e.key === 'ArrowUp' && items.length > 0) {
            e.preventDefault();
            if (currentIndex >= 0) items[currentIndex].classList.remove('active');
            const prevIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
            items[prevIndex].classList.add('active');
            items[prevIndex].scrollIntoView({ block: 'nearest' });
            return;
        }

        if (e.key === 'Escape' && isOpen) {
            e.preventDefault();
            suggestionsDiv.classList.remove('show');
            return;
        }

        if (e.key === 'Enter') {
            e.preventDefault();
            if (isOpen && currentIndex >= 0 && items[currentIndex]) {
                onSelectItem(items[currentIndex]);
            } else {
                suggestionsDiv.classList.remove('show');
                onEnterFallback();
            }
        }
    });
}

function addFilter() {
    const urlInput = document.getElementById('url-input');
    const folderInput = document.getElementById('folder-input');

    const urlValidation = validateUrlInput(urlInput.value);
    if (!urlValidation.ok) {
        flashInvalidInput(urlInput);
        return;
    }

    const folderValidation = validateFolderInput(folderInput.value);
    if (!folderValidation.ok) {
        flashInvalidInput(folderInput);
        return;
    }

    const url = urlValidation.url;
    const folder = folderValidation.folder;

    const duplicateKey = Object.keys(storageCache).find(
        k => !FILE_TYPE_KEYS.has(k) && k.toLowerCase() === url.toLowerCase()
    );
    if (duplicateKey !== undefined) {
        flashInvalidInput(urlInput);
        return;
    }

    storageCache[url] = folder;
    filterTimestamps[url] = Date.now();
    saveTimestamps();

    urlInput.value = '';
    folderInput.value = '';
    document.getElementById('url-suggestions').classList.remove('show');
    document.getElementById('folder-suggestions').classList.remove('show');
    currentPage = 1;

    renderFilters();
    persistSet({ [url]: folder });
}

function deleteFilter(key) {
    delete storageCache[key];
    delete filterTimestamps[key];
    saveTimestamps();

    renderFilters();
    persistRemove(key);
}

function editFilter(oldUrl, field, rawNewValue) {
    const oldFolder = storageCache[oldUrl];
    if (typeof oldFolder !== 'string') {
        renderFilters();
        return;
    }

    if (field === 'url') {
        const urlValidation = validateUrlInput(rawNewValue);
        if (!urlValidation.ok) {
            renderFilters();
            return;
        }

        const newUrl = urlValidation.url;
        if (newUrl === oldUrl) {
            renderFilters();
            return;
        }

        const duplicateKey = Object.keys(storageCache).find(
            k => !FILE_TYPE_KEYS.has(k) && k !== oldUrl && k.toLowerCase() === newUrl.toLowerCase()
        );
        if (duplicateKey !== undefined) {
            renderFilters();
            return;
        }

        delete storageCache[oldUrl];
        storageCache[newUrl] = oldFolder;

        const timestamp = filterTimestamps[oldUrl] || Date.now();
        delete filterTimestamps[oldUrl];
        filterTimestamps[newUrl] = timestamp;
        saveTimestamps();

        renderFilters();
        persistRemove(oldUrl);
        persistSet({ [newUrl]: oldFolder });
    } else {
        const folderValidation = validateFolderInput(rawNewValue);
        if (!folderValidation.ok) {
            renderFilters();
            return;
        }

        const newFolder = folderValidation.folder;
        if (newFolder === oldFolder) {
            renderFilters();
            return;
        }

        storageCache[oldUrl] = newFolder;
        renderFilters();
        persistSet({ [oldUrl]: newFolder });
    }
}

function sortFilters(filters) {
    const sorted = [...filters];

    switch (currentSort) {
        case 'date-added':
            sorted.sort((a, b) => (filterTimestamps[b.url] || 0) - (filterTimestamps[a.url] || 0) || a.url.localeCompare(b.url));
            break;
        case 'date-added-old':
            sorted.sort((a, b) => (filterTimestamps[a.url] || 0) - (filterTimestamps[b.url] || 0) || a.url.localeCompare(b.url));
            break;
        case 'url-asc':
            sorted.sort((a, b) => a.url.localeCompare(b.url));
            break;
        case 'url-desc':
            sorted.sort((a, b) => b.url.localeCompare(a.url));
            break;
        case 'folder-asc':
            sorted.sort((a, b) => a.folder.localeCompare(b.folder) || a.url.localeCompare(b.url));
            break;
        case 'folder-desc':
            sorted.sort((a, b) => b.folder.localeCompare(a.folder) || a.url.localeCompare(b.url));
            break;
    }

    return sorted;
}

function clearAllFilters() {
    const filterKeys = Object.keys(storageCache).filter(key => !FILE_TYPE_KEYS.has(key));
    const filterCount = filterKeys.length;
    if (filterCount === 0) return;

    showConfirmModal(filterCount, () => {
        for (const key of filterKeys) {
            delete storageCache[key];
        }
        filterTimestamps = {};
        saveTimestamps();
        selectedFolder = '';

        renderFilters();
        persistRemove(filterKeys);
    });
}

/**
 * Synchronous, zero-IPC render of rules list, folder dropdown, counts, and pagination.
 */
function renderFilters() {
    const container = document.getElementById('filters-container');
    const paginationControls = document.getElementById('pagination-controls');
    const countElem = document.getElementById('filter-count');
    const countLabelElem = document.getElementById('filter-count-label');
    const folderSelect = document.getElementById('folder-filter-select');
    const renameFolderBtn = document.getElementById('rename-folder-btn');

    const filters = [];
    const folderCounts = {};
    let timestampsModified = false;

    for (const key in storageCache) {
        if (!FILE_TYPE_KEYS.has(key) && typeof storageCache[key] === 'string') {
            const folder = storageCache[key];
            filters.push({ url: key, folder });
            folderCounts[folder] = (folderCounts[folder] || 0) + 1;

            if (filterTimestamps[key] === undefined) {
                filterTimestamps[key] = 0;
                timestampsModified = true;
            }
        }
    }

    if (timestampsModified) saveTimestamps();

    if (selectedFolder && !folderCounts[selectedFolder]) {
        selectedFolder = '';
    }

    // Only touch #folder-filter-select DOM when folders or counts actually changed
    const foldersSorted = Object.entries(folderCounts)
        .map(([folder, count]) => ({ folder, count }))
        .sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));

    const signature = foldersSorted.map(f => `${f.folder}:${f.count}`).join('|');
    if (signature !== _lastFolderDropdownSignature) {
        _lastFolderDropdownSignature = signature;
        folderSelect.innerHTML = '';
        const allOption = document.createElement('option');
        allOption.value = '';
        allOption.textContent = 'All Folders';
        folderSelect.appendChild(allOption);

        foldersSorted.forEach(({ folder, count }) => {
            const opt = document.createElement('option');
            opt.value = folder;
            opt.textContent = `${folder} (${count})`;
            folderSelect.appendChild(opt);
        });
    }

    if (folderSelect.value !== selectedFolder) {
        folderSelect.value = selectedFolder;
    }
    renameFolderBtn.style.display = selectedFolder ? 'flex' : 'none';

    const sortedFilters = sortFilters(filters);
    let filteredFilters = sortedFilters;

    if (selectedFolder) {
        filteredFilters = filteredFilters.filter(f => f.folder === selectedFolder);
    }

    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery) {
        const q = trimmedQuery.toLowerCase();
        filteredFilters = filteredFilters.filter(
            f => f.url.toLowerCase().includes(q) || f.folder.toLowerCase().includes(q)
        );
    }

    const isFiltered = Boolean(selectedFolder || trimmedQuery);
    if (isFiltered && filters.length > 0) {
        countElem.textContent = `${filteredFilters.length}/${filters.length}`;
        countLabelElem.textContent = filters.length === 1 ? 'Rule' : 'Rules';
    } else {
        countElem.textContent = String(filters.length);
        countLabelElem.textContent = filters.length === 1 ? 'Rule' : 'Rules';
    }

    if (filters.length === 0) {
        container.innerHTML = '';
        container.appendChild(document.importNode(document.getElementById('tpl-empty-state').content, true));
        paginationControls.style.display = 'none';
        return;
    }

    if (filteredFilters.length === 0) {
        container.innerHTML = '';
        const clone = document.importNode(document.getElementById('tpl-no-results').content, true);
        let reason = 'No filters match the current filter';
        if (trimmedQuery && selectedFolder) {
            reason = `No filters match "${trimmedQuery}" in "${selectedFolder}"`;
        } else if (trimmedQuery) {
            reason = `No filters match "${trimmedQuery}"`;
        } else if (selectedFolder) {
            reason = `No filters in "${selectedFolder}"`;
        }
        clone.querySelector('.no-results-text').textContent = reason;
        container.appendChild(clone);
        paginationControls.style.display = 'none';
        return;
    }

    const totalPages = itemsPerPage === 'all' ? 1 : Math.ceil(filteredFilters.length / itemsPerPage);
    if (currentPage > totalPages) currentPage = totalPages;
    if (currentPage < 1) currentPage = 1;

    const displayFilters = itemsPerPage === 'all'
        ? filteredFilters
        : filteredFilters.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

    const showPaginationBar = filteredFilters.length > 10 || itemsPerPage !== 10;
    if (!showPaginationBar) {
        paginationControls.style.display = 'none';
    } else {
        paginationControls.style.display = 'flex';
        const showPageButtons = itemsPerPage !== 'all' && totalPages > 1;
        document.getElementById('prev-page').style.display = showPageButtons ? 'flex' : 'none';
        document.getElementById('next-page').style.display = showPageButtons ? 'flex' : 'none';
        document.getElementById('page-numbers').style.display = showPageButtons ? 'flex' : 'none';
        if (showPageButtons) {
            updatePaginationControls(totalPages);
        }
    }

    container.innerHTML = '';
    const template = document.getElementById('tpl-filter-item').content;
    const fragment = document.createDocumentFragment();

    for (let i = 0; i < displayFilters.length; i++) {
        const filter = displayFilters[i];
        const clone = document.importNode(template, true);

        const urlDiv = clone.querySelector('.filter-url');
        urlDiv.setAttribute('data-key', filter.url);
        applyFavicon(clone.querySelector('.url-favicon'), filter.url);
        clone.querySelector('.url-text').textContent = filter.url;

        const folderDiv = clone.querySelector('.filter-folder');
        folderDiv.setAttribute('data-key', filter.url);
        clone.querySelector('.folder-text').textContent = filter.folder;

        clone.querySelector('.btn-delete').setAttribute('data-filter', filter.url);
        fragment.appendChild(clone);
    }

    container.appendChild(fragment);
}

function updatePaginationControls(totalPages) {
    const prevBtn = document.getElementById('prev-page');
    const nextBtn = document.getElementById('next-page');
    const pageNumbers = document.getElementById('page-numbers');

    prevBtn.disabled = currentPage <= 1;
    nextBtn.disabled = currentPage >= totalPages;

    pageNumbers.innerHTML = '';

    const fragment = document.createDocumentFragment();
    const maxVisiblePages = 7;

    const buildPageBtn = (num, isActive) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `page-number${isActive ? ' active' : ''}`;
        btn.setAttribute('data-page', String(num));
        btn.textContent = String(num);
        return btn;
    };

    const buildEllipsis = () => {
        const span = document.createElement('span');
        span.className = 'page-number ellipsis';
        span.textContent = '...';
        return span;
    };

    if (totalPages <= maxVisiblePages) {
        for (let i = 1; i <= totalPages; i++) {
            fragment.appendChild(buildPageBtn(i, i === currentPage));
        }
    } else {
        fragment.appendChild(buildPageBtn(1, currentPage === 1));
        if (currentPage <= 3) {
            for (let i = 2; i <= 5; i++) fragment.appendChild(buildPageBtn(i, i === currentPage));
            fragment.appendChild(buildEllipsis());
        } else if (currentPage >= totalPages - 2) {
            fragment.appendChild(buildEllipsis());
            for (let i = totalPages - 4; i < totalPages; i++) fragment.appendChild(buildPageBtn(i, i === currentPage));
        } else {
            fragment.appendChild(buildEllipsis());
            for (let i = currentPage - 1; i <= currentPage + 1; i++) fragment.appendChild(buildPageBtn(i, i === currentPage));
            fragment.appendChild(buildEllipsis());
        }
        fragment.appendChild(buildPageBtn(totalPages, currentPage === totalPages));
    }

    pageNumbers.appendChild(fragment);
}

function startEditing(element) {
    if (element.querySelector('.edit-input')) return;

    const field = element.getAttribute('data-field');
    const key = element.getAttribute('data-key');
    const currentValue = field === 'url'
        ? (element.querySelector('.url-text')?.textContent ?? key)
        : (element.querySelector('.folder-text')?.textContent ?? '');

    element.classList.add('editing');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'edit-input';
    input.value = currentValue;

    if (field === 'url') {
        const favicon = element.querySelector('.url-favicon');
        element.textContent = '';
        if (favicon) element.appendChild(favicon);
        element.appendChild(input);
    } else {
        const folderText = element.querySelector('.folder-text');
        folderText.textContent = '';
        folderText.appendChild(input);
    }

    input.focus();
    input.select();

    let editFinished = false;

    const commitEdit = () => {
        if (editFinished) return;
        editFinished = true;
        editFilter(key, field, input.value);
    };

    const cancelEdit = () => {
        if (editFinished) return;
        editFinished = true;
        renderFilters();
    };

    input.addEventListener('blur', () => {
        if (!editFinished) commitEdit();
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            commitEdit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            cancelEdit();
        }
    });
}

function updateFileTypeToggles() {
    document.getElementById('filter-images').checked = storageCache.images === true || storageCache.images === 'true';
    document.getElementById('filter-videos').checked = storageCache.videos === true || storageCache.videos === 'true';
    document.getElementById('filter-torrents').checked = storageCache.torrents === true || storageCache.torrents === 'true';
    document.getElementById('filter-music').checked = storageCache.music === true || storageCache.music === 'true';
    document.getElementById('filter-docs').checked = storageCache.docs === true || storageCache.docs === 'true';
    document.getElementById('filter-archives').checked = storageCache.arch === true || storageCache.arch === 'true';
}

function saveFileTypeFilter(type, enabled) {
    storageCache[type] = enabled;
    persistSet({ [type]: enabled });
}

function exportSettings() {
    const jsonData = JSON.stringify(storageCache, null, 2);
    const blob = new Blob([jsonData], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    downloadLink.download = `maid_settings_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function importSettings(file) {
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const settings = JSON.parse(e.target.result);
            if (typeof settings !== 'object' || Array.isArray(settings) || settings === null) {
                return;
            }

            const validatedSettings = {};
            const seenLowerUrls = new Set();
            let validCount = 0;

            for (const [rawKey, rawValue] of Object.entries(settings)) {
                if (FILE_TYPE_KEYS.has(rawKey)) {
                    if (typeof rawValue === 'boolean') {
                        validatedSettings[rawKey] = rawValue;
                        validCount++;
                    } else if (rawValue === 'true' || rawValue === 'false') {
                        validatedSettings[rawKey] = rawValue === 'true';
                        validCount++;
                    }
                } else if (typeof rawKey === 'string' && typeof rawValue === 'string') {
                    const urlCheck = validateUrlInput(rawKey);
                    const cleanFolder = sanitizeFolderPath(rawValue);
                    if (
                        urlCheck.ok &&
                        cleanFolder &&
                        cleanFolder.length <= 250 &&
                        !seenLowerUrls.has(urlCheck.url.toLowerCase())
                    ) {
                        seenLowerUrls.add(urlCheck.url.toLowerCase());
                        validatedSettings[urlCheck.url] = cleanFolder;
                        validCount++;
                    }
                }
            }

            if (validCount === 0) return;

            storageCache = { ...validatedSettings };
            const now = Date.now();
            filterTimestamps = {};
            let offset = 0;
            for (const key in validatedSettings) {
                if (!FILE_TYPE_KEYS.has(key)) {
                    filterTimestamps[key] = now - offset++;
                }
            }
            saveTimestamps();
            currentPage = 1;
            renderFilters();
            updateFileTypeToggles();

            _pendingLocalWrites++;
            chrome.storage.local.clear(() => {
                chrome.storage.local.set(validatedSettings, () => {
                    setTimeout(() => { _pendingLocalWrites = Math.max(0, _pendingLocalWrites - 1); }, 30);
                });
            });
        } catch (error) {
            console.error('Import error:', error);
        }
    };
    reader.readAsText(file);
}

function initTheme() {
    const themeToggle = document.getElementById('theme-toggle');
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    themeToggle.checked = currentTheme === 'dark';

    themeToggle.addEventListener('change', (e) => {
        const theme = e.target.checked ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('theme', theme);
    });
}

document.addEventListener('DOMContentLoaded', () => {
    loadTimestamps();
    initTheme();

    const sortSelect = document.getElementById('sort-select');
    sortSelect.value = currentSort;

    const perPageSelect = document.getElementById('per-page-select');
    perPageSelect.value = itemsPerPage === 'all' ? 'all' : String(itemsPerPage);

    // Single initial storage load -> populates storageCache and renders immediately
    chrome.storage.local.get(null, (storage) => {
        storageCache = storage ? { ...storage } : {};
        renderFilters();
        updateFileTypeToggles();

        // Pre-warm download history suggestions during idle time so first click on URL input is 0ms
        const scheduleIdle = window.requestIdleCallback || ((fn) => setTimeout(fn, 250));
        scheduleIdle(() => getPopularDownloadURLs(() => {}));
    });

    // Event delegation for filter rows & pagination buttons
    const filtersContainer = document.getElementById('filters-container');
    filtersContainer.addEventListener('click', (e) => {
        if (e.target.closest('.edit-input')) return;

        const deleteBtn = e.target.closest('.btn-delete');
        if (deleteBtn) {
            deleteFilter(deleteBtn.getAttribute('data-filter'));
            return;
        }

        const editable = e.target.closest('.editable');
        if (editable) {
            startEditing(editable);
        }
    });

    document.getElementById('page-numbers').addEventListener('click', (e) => {
        const pageBtn = e.target.closest('button.page-number');
        if (pageBtn) {
            currentPage = parseInt(pageBtn.getAttribute('data-page'), 10);
            renderFilters();
        }
    });

    // Event delegation for autocomplete dropdown clicks
    const urlSuggestionsDiv = document.getElementById('url-suggestions');
    const folderSuggestionsDiv = document.getElementById('folder-suggestions');

    urlSuggestionsDiv.addEventListener('mousedown', (e) => {
        const item = e.target.closest('.url-suggestion-item');
        if (item) {
            e.preventDefault();
            e.stopPropagation();
            selectUrlSuggestion(item.getAttribute('data-url'));
        }
    });

    folderSuggestionsDiv.addEventListener('mousedown', (e) => {
        const item = e.target.closest('.folder-suggestion-item');
        if (item) {
            e.preventDefault();
            e.stopPropagation();
            selectFolderSuggestion(item.getAttribute('data-folder'));
        }
    });

    // URL info toggle
    const toggleInfoBtn = document.getElementById('toggle-url-info');
    const infoBox = document.getElementById('url-info-box');
    toggleInfoBtn.addEventListener('click', () => {
        const isVisible = infoBox.style.display !== 'none';
        infoBox.style.display = isVisible ? 'none' : 'flex';
        toggleInfoBtn.classList.toggle('active', !isVisible);
        toggleInfoBtn.setAttribute('aria-expanded', String(!isVisible));
        toggleInfoBtn.title = isVisible ? 'Show help' : 'Hide help';
    });

    document.getElementById('add-filter-btn').addEventListener('click', addFilter);
    document.getElementById('clear-all-btn').addEventListener('click', clearAllFilters);

    sortSelect.addEventListener('change', (e) => {
        currentSort = e.target.value;
        localStorage.setItem('filterSort', currentSort);
        currentPage = 1;
        renderFilters();
    });

    document.getElementById('folder-filter-select').addEventListener('change', (e) => {
        selectedFolder = e.target.value;
        currentPage = 1;
        renderFilters();
    });

    // Rename Folder Modal
    const renameModal = document.getElementById('rename-folder-modal');
    const newFolderInput = document.getElementById('new-folder-name');

    function closeRenameModal() {
        renameModal.classList.remove('show');
        document.removeEventListener('keydown', handleRenameEsc);
    }

    function handleRenameEsc(e) {
        if (e.key === 'Escape' && renameModal.classList.contains('show')) {
            closeRenameModal();
        }
    }

    document.getElementById('rename-folder-btn').addEventListener('click', () => {
        if (!selectedFolder) return;

        let count = 0;
        for (const key in storageCache) {
            if (!FILE_TYPE_KEYS.has(key) && storageCache[key] === selectedFolder) {
                count++;
            }
        }

        document.getElementById('old-folder-name').textContent = selectedFolder;
        document.getElementById('folder-filter-count').textContent = String(count);
        newFolderInput.value = selectedFolder;
        renameModal.classList.add('show');
        document.addEventListener('keydown', handleRenameEsc);

        requestAnimationFrame(() => {
            newFolderInput.focus();
            newFolderInput.select();
        });
    });

    document.getElementById('rename-modal-cancel').addEventListener('click', closeRenameModal);
    document.querySelector('#rename-folder-modal .modal-overlay').addEventListener('click', closeRenameModal);

    document.getElementById('rename-modal-confirm').addEventListener('click', () => {
        if (renameFolder(selectedFolder, newFolderInput.value)) {
            closeRenameModal();
        }
    });

    newFolderInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('rename-modal-confirm').click();
        }
    });

    // Pagination
    perPageSelect.addEventListener('change', (e) => {
        const value = e.target.value;
        itemsPerPage = value === 'all' ? 'all' : parseInt(value, 10);
        localStorage.setItem('itemsPerPage', itemsPerPage);
        currentPage = 1;
        renderFilters();
    });

    document.getElementById('prev-page').addEventListener('click', () => {
        if (currentPage > 1) {
            currentPage--;
            renderFilters();
        }
    });

    document.getElementById('next-page').addEventListener('click', () => {
        currentPage++;
        renderFilters();
    });

    // Instant synchronous search
    const filterSearch = document.getElementById('filter-search');
    const clearSearchBtn = document.getElementById('clear-search');

    filterSearch.addEventListener('input', (e) => {
        searchQuery = e.target.value;
        currentPage = 1;
        clearSearchBtn.style.display = searchQuery.trim() ? 'flex' : 'none';
        renderFilters();
    });

    clearSearchBtn.addEventListener('click', () => {
        filterSearch.value = '';
        searchQuery = '';
        clearSearchBtn.style.display = 'none';
        currentPage = 1;
        renderFilters();
        filterSearch.focus();
    });

    filterSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && filterSearch.value) {
            e.preventDefault();
            filterSearch.value = '';
            searchQuery = '';
            clearSearchBtn.style.display = 'none';
            currentPage = 1;
            renderFilters();
        }
    });

    // Instant URL & Folder Autocomplete
    const urlInput = document.getElementById('url-input');
    const folderInput = document.getElementById('folder-input');

    urlInput.addEventListener('focus', () => {
        folderSuggestionsDiv.classList.remove('show');
        if (!suppressNextUrlFocusSuggest) {
            showURLSuggestions(urlInput.value);
        }
    });

    urlInput.addEventListener('input', (e) => {
        if (!suppressNextUrlFocusSuggest) {
            showURLSuggestions(e.target.value);
        }
    });

    attachAutocompleteKeyboard(
        urlInput,
        urlSuggestionsDiv,
        '.url-suggestion-item',
        (activeItem) => selectUrlSuggestion(activeItem.getAttribute('data-url')),
        () => folderInput.focus()
    );

    folderInput.addEventListener('focus', () => {
        urlSuggestionsDiv.classList.remove('show');
        if (!suppressNextFolderFocusSuggest) {
            showFolderSuggestions(folderInput.value);
        }
    });

    folderInput.addEventListener('input', (e) => {
        if (!suppressNextFolderFocusSuggest) {
            showFolderSuggestions(e.target.value);
        }
    });

    attachAutocompleteKeyboard(
        folderInput,
        folderSuggestionsDiv,
        '.folder-suggestion-item',
        (activeItem) => selectFolderSuggestion(activeItem.getAttribute('data-folder')),
        () => addFilter()
    );

    document.addEventListener('click', hideFolderSuggestions);
    document.addEventListener('click', hideURLSuggestions);

    // File type toggles
    [
        ['filter-images', 'images'],
        ['filter-videos', 'videos'],
        ['filter-docs', 'docs'],
        ['filter-music', 'music'],
        ['filter-archives', 'arch'],
        ['filter-torrents', 'torrents']
    ].forEach(([elemId, key]) => {
        document.getElementById(elemId).addEventListener('change', (e) => {
            saveFileTypeFilter(key, e.target.checked);
        });
    });

    // Export / Import
    document.getElementById('export-btn').addEventListener('click', exportSettings);
    document.getElementById('import-btn').addEventListener('click', () => {
        document.getElementById('import-file').click();
    });

    document.getElementById('import-file').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) importSettings(file);
        e.target.value = '';
    });

    const dropZone = document.getElementById('import-drop-zone');

    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
    });

    ['dragenter', 'dragover'].forEach(eventName => {
        dropZone.addEventListener(eventName, () => {
            dropZone.classList.add('drag-over');
        });
    });

    dropZone.addEventListener('dragleave', (e) => {
        if (!dropZone.contains(e.relatedTarget)) {
            dropZone.classList.remove('drag-over');
        }
    });

    dropZone.addEventListener('drop', (e) => {
        dropZone.classList.remove('drag-over');
        const files = e.dataTransfer.files;
        if (files.length > 0) {
            const file = files[0];
            if (file.type === 'application/json' || file.name.toLowerCase().endsWith('.json')) {
                importSettings(file);
            }
        }
    });

    // Advanced Settings Accordion
    const advancedToggleBtn = document.getElementById('advanced-toggle-btn');
    const advancedSettingsContent = document.getElementById('advanced-settings-content');
    const advancedSettingsHeader = document.getElementById('advanced-settings-header');

    advancedSettingsHeader.addEventListener('click', () => {
        const isExpanded = advancedSettingsContent.classList.contains('expanded');
        if (isExpanded) {
            advancedSettingsContent.classList.remove('expanded');
            advancedSettingsContent.style.display = 'none';
            advancedSettingsHeader.classList.remove('is-open');
            advancedToggleBtn.classList.remove('open');
            advancedToggleBtn.setAttribute('aria-expanded', 'false');
        } else {
            advancedSettingsContent.style.display = 'block';
            advancedSettingsContent.classList.add('expanded');
            advancedSettingsHeader.classList.add('is-open');
            advancedToggleBtn.classList.add('open');
            advancedToggleBtn.setAttribute('aria-expanded', 'true');
        }
    });

    // Advanced Settings - Threshold & Timeframe
    const thresholdSlider = document.getElementById('min-download-threshold');
    const thresholdValue = document.getElementById('threshold-value');

    thresholdSlider.value = String(minDownloadThreshold);
    thresholdValue.textContent = String(minDownloadThreshold);

    thresholdSlider.addEventListener('input', (e) => {
        const value = parseInt(e.target.value, 10);
        thresholdValue.textContent = String(value);
        minDownloadThreshold = value;
        localStorage.setItem('minDownloadThreshold', String(value));
        _urlSuggestionsCache = null;

        if (document.activeElement === urlInput) {
            showURLSuggestions(urlInput.value);
        }
    });

    const timeframeSelect = document.getElementById('history-timeframe');
    const timeframeValue = document.getElementById('timeframe-value');

    function getTimeframeText(value) {
        const labels = {
            '1': 'Last Month',
            '3': 'Last 3 Months',
            '6': 'Last 6 Months',
            '12': 'Last Year',
            '24': 'Last 2 Years',
            'all': 'All Time'
        };
        return labels[value] || 'Last 6 Months';
    }

    timeframeSelect.value = historyTimeframe;
    timeframeValue.textContent = getTimeframeText(historyTimeframe);

    timeframeSelect.addEventListener('change', (e) => {
        const value = e.target.value;
        historyTimeframe = value;
        timeframeValue.textContent = getTimeframeText(value);
        localStorage.setItem('historyTimeframe', value);
        _urlSuggestionsCache = null;

        if (document.activeElement === urlInput) {
            showURLSuggestions(urlInput.value);
        }
    });

    // Sync storageCache only when modified externally (e.g., another open options tab)
    chrome.storage.onChanged.addListener((_, namespace) => {
        if (namespace === 'local' && _pendingLocalWrites === 0) {
            chrome.storage.local.get(null, (storage) => {
                storageCache = storage ? { ...storage } : {};
                renderFilters();
                updateFileTypeToggles();
            });
        }
    });
});
