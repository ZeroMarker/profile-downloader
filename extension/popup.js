/**
 * Profile Media Downloader — Popup Script
 * Manages the extension popup UI and orchestrates WASM-backed media processing.
 *
 * WASM is loaded dynamically — if it fails, we fall back to pure JS.
 * The popup is never blocked by WASM loading.
 */

// WASM reference (loaded dynamically)
let wasm = null;

// State
let state = {
  platform: null,
  tabId: null,
  username: null,
  mediaItems: [],
  selectedIds: new Set(),
  downloadedIds: new Set(),
  isDownloading: false,
  wasmReady: false,
  monitorTimer: null,
};

// DOM refs
const $ = (sel) => document.querySelector(sel);
const sections = {
  status: $('#status-section'),
  profile: $('#profile-section'),
  media: $('#media-section'),
  progress: $('#progress-section'),
  error: $('#error-section'),
};

/**
 * Translate a UI string through chrome.i18n. Falls back to the message key
 * when translations are unavailable (e.g. unit tests).
 */
function t(key, substitutions) {
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n?.getMessage) {
      const message = chrome.i18n.getMessage(key, substitutions);
      if (message) return message;
    }
  } catch (_) {}
  return key;
}

/**
 * Apply the locale catalog to the static popup markup.
 */
function localizeStaticUi() {
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-alt]').forEach((el) => {
    el.setAttribute('alt', t(el.dataset.i18nAlt));
  });
  try {
    const language = chrome.i18n?.getUILanguage?.();
    if (language) document.documentElement.lang = language;
  } catch (_) {}
  document.title = t('extName');
  const count = $('#media-count');
  if (count) count.textContent = t('mediaCount', ['0']);
  updateDownloadButton();
}

/**
 * Initialize WASM module via dynamic import.
 * If this fails, we fall back to JS — never blocks the popup.
 */
async function initWasm() {
  try {
    const mod = await import('./wasm/profile_downloader_core.js');
    await mod.default(); // call init() from the wasm module
    wasm = mod;
    state.wasmReady = true;
    console.log('[ProfileDownloader] WASM core loaded');
  } catch (err) {
    console.warn('[ProfileDownloader] WASM load skipped, using JS fallback:', err.message);
  }
}

/**
 * Process media through WASM core (dedup, sort) with JS fallback.
 */
function processMedia(rawMedia) {
  if (state.wasmReady && wasm?.process_media_batch) {
    try {
      const jsonInput = JSON.stringify(rawMedia);
      const jsonOutput = wasm.process_media_batch(jsonInput);
      const result = JSON.parse(jsonOutput);
      if (result.error) {
        console.warn('[ProfileDownloader] WASM error:', result.error, '— using JS fallback');
        return jsFallbackProcess(rawMedia);
      }
      // Rust processes its core fields; retain page-specific download metadata.
      // Keep the first occurrence, matching the core's deduplication policy.
      const originals = new Map();
      rawMedia.forEach((item) => {
        if (!originals.has(item.id)) originals.set(item.id, item);
      });
      return result.map((item) => ({ ...originals.get(item.id), ...item }));
    } catch (err) {
      console.warn('[ProfileDownloader] WASM processing failed, using JS fallback:', err);
    }
  }
  return jsFallbackProcess(rawMedia);
}

/**
 * JS fallback: deduplicate by id, sort by timestamp descending.
 */
function jsFallbackProcess(media) {
  const seen = new Set();
  const deduped = media.filter((m) => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  deduped.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  return deduped;
}

/**
 * Send a message to content script with a timeout.
 * chrome.tabs.sendMessage can hang if the content script is not responding.
 */
function sendMessageWithTimeout(tabId, message, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(t('contentScriptTimeout')));
    }, timeoutMs);

    chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, (response) => {
      clearTimeout(timer);
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message || t('contentScriptError')));
      } else {
        resolve(response);
      }
    });
  });
}

function isMissingContentScriptError(err) {
  const message = err?.message || '';
  return message.includes('Could not establish connection')
    || message.includes('Receiving end does not exist');
}

async function extractMediaFromTab(tabId, platform) {
  const request = { action: 'extractMedia', platform };
  const timeout = !platform || platform === 'tiktok' ? 15000 : 5000;
  try {
    return await sendMessageWithTimeout(tabId, request, timeout);
  } catch (err) {
    if (!isMissingContentScriptError(err)) throw err;
    try {
      // A page can stay interactive while the document_idle script is pending.
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content_script.js'],
        injectImmediately: true,
      });
    } catch (injectionError) {
      console.warn('[ProfileDownloader] Content script injection failed:', injectionError);
      throw err;
    }
    return sendMessageWithTimeout(tabId, request, timeout);
  }
}

/**
 * Initialize the popup — detect current tab and platform.
 * WASM is loaded in the background and never blocks the UI.
 */
async function init() {
  localizeStaticUi();
  // Start loading WASM in background (non-blocking)
  initWasm();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      showError(t('noActiveTab'));
      return;
    }

    const url = new URL(tab.url);
    const hostname = url.hostname.toLowerCase();
    const isFileUrl = url.protocol === 'file:';
    const isHost = (domain) => !isFileUrl && (hostname === domain || hostname.endsWith('.' + domain));

    // Detect platform (pure JS, always works regardless of WASM)
    let platform;
    if (isHost('twitter.com') || isHost('x.com')) {
      platform = 'twitter';
    } else if (isHost('douyin.com')) {
      platform = 'douyin';
    } else if (isHost('kuaishou.com')) {
      platform = 'kuaishou';
    } else if (isHost('xiaohongshu.com')) {
      platform = 'xiaohongshu';
    } else if (hostname === 'space.bilibili.com') {
      platform = 'bilibili';
    } else if (isHost('tiktok.com')) {
      platform = 'tiktok';
    } else if (isHost('instagram.com')) {
      platform = 'instagram';
    } else if (isHost('onlyfans.com')) {
      platform = 'onlyfans';
    } else if (isHost('weibo.com')) {
      platform = 'weibo';
    }

    if (!platform && !isFileUrl) {
      showError(t('unsupportedPlatform'));
      return;
    }

    state.platform = platform;
    state.tabId = tab.id;

    if (platform) renderPlatformBadge(platform);

    // Check if we're on a profile page (not homepage/feed)
    // For file:// URLs, skip this check — content script handles it
    if (!isFileUrl) {
      const pathSegments = url.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (pathSegments.length === 0
          || (platform === 'bilibili'
            && !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?\d+(?:\/(?:video|upload\/video))?\/?$/i.test(url.pathname))
          || (platform === 'xiaohongshu'
            && !/^\/user\/profile\/[^/]+\/?$/i.test(url.pathname))) {
        showError(t('navigateToProfile'));
        return;
      }
    }

    // Extract media from the page via content script (with timeout)
    const response = await extractMediaFromTab(tab.id, state.platform);

    if (response?.error) {
      showError(response.error);
      return;
    }

    if (isFileUrl) {
      if (!response?.platform) {
        showError(t('unsupportedPlatform'));
        return;
      }
      state.platform = response.platform;
      renderPlatformBadge(state.platform);
    }

    if (response?.profileInfo) {
      state.username = response.username;
      renderProfile(response.profileInfo);
    }
    if (response?.media && response.media.length > 0) {
      // Process through WASM core if ready, else JS fallback
      state.mediaItems = processMedia(response.media.map(item => ({
        ...item,
        display_name: item.display_name || response.profileInfo?.display_name || null,
      })));
      renderMediaList(state.mediaItems);
      await refreshDownloadedMarks();
      await restoreDownloadState();
    } else {
      showError(t('noMediaFound'));
    }
  } catch (err) {
    if (isMissingContentScriptError(err)) {
      showError(t('contentScriptUnavailable'));
    } else {
      console.error('[ProfileDownloader] Init error:', err);
      showError(err.message || t('initFailed'));
    }
  }
}

/**
 * Ask the background which items are already downloaded or queued, so they
 * are marked in the grid and skipped by "Download All".
 */
async function refreshDownloadedMarks() {
  try {
    const filenames = state.mediaItems.map(generateFilename);
    const response = await chrome.runtime.sendMessage({ action: 'getDownloadedFilenames', filenames });
    const done = new Set(response?.filenames || []);
    state.downloadedIds = new Set(state.mediaItems
      .filter((item, index) => done.has(filenames[index]))
      .map((item) => item.id));
  } catch (_) {
    return;
  }
  document.querySelectorAll('.media-item').forEach((el) => {
    el.classList.toggle('downloaded', state.downloadedIds.has(el.dataset.id));
  });
  const count = $('#media-count');
  if (count && state.downloadedIds.size > 0) {
    const badge = state.wasmReady ? ' ⚡' : '';
    count.textContent = t('mediaCountDownloaded', [String(state.mediaItems.length), String(state.downloadedIds.size)]) + badge;
  }
}

async function restoreDownloadState() {
  try {
    const status = await chrome.runtime.sendMessage({ action: 'getDownloadQueueStatus' });
    if ((status?.pending || 0) + (status?.active || 0) === 0) {
      if (status?.lastError) {
        sections.progress.classList.remove('hidden');
        $('#progress-text').textContent = status.lastError;
      }
      return;
    }
    state.isDownloading = true;
    $('#download-all-btn').disabled = true;
    $('#download-selected-btn').disabled = true;
    $('#select-all-btn').disabled = true;
    updateDownloadButton();
    sections.progress.classList.remove('hidden');
    $('#progress-fill').style.width = '70%';
    $('#progress-text').textContent = downloadQueueText(status);
    monitorDownloads();
  } catch (_) {}
}

function downloadQueueText(status) {
  const progress = t('queueProgress', [String(status.pending || 0), String(status.active || 0)]);
  return status.lastError ? `${progress}. ${status.lastError}` : progress;
}

function monitorDownloads() {
  if (state.monitorTimer) return;
  state.monitorTimer = setInterval(async () => {
    try {
      const status = await chrome.runtime.sendMessage({ action: 'getDownloadQueueStatus' });
      const remaining = (status?.pending || 0) + (status?.active || 0);
      if (remaining > 0) {
        $('#progress-text').textContent = downloadQueueText(status);
        return;
      }
      clearInterval(state.monitorTimer);
      state.monitorTimer = null;
      state.isDownloading = false;
      $('#download-all-btn').disabled = false;
      $('#select-all-btn').disabled = false;
      $('#progress-fill').style.width = '100%';
      $('#progress-text').textContent = status.lastError || t('downloadsComplete');
      updateDownloadButton();
    } catch (_) {}
  }, 1000);
}

/**
 * Update the platform badge at the top.
 */
function renderPlatformBadge(platform) {
  const badges = {
    twitter: ['🐦', 'platformTwitter'],
    tiktok: ['🎵', 'platformTiktok'],
    douyin: ['🎵', 'platformDouyin'],
    kuaishou: ['🎬', 'platformKuaishou'],
    xiaohongshu: ['📕', 'platformXiaohongshu'],
    bilibili: ['📺', 'platformBilibili'],
    instagram: ['📸', 'platformInstagram'],
    onlyfans: ['🔐', 'platformOnlyfans'],
    weibo: ['🧣', 'platformWeibo'],
  };
  const [icon, labelKey] = badges[platform] || ['❓', null];
  updatePlatformBadge(icon, labelKey ? t(labelKey) : platform);
}

function updatePlatformBadge(icon, text) {
  $('#platform-icon').textContent = icon;
  $('#platform-text').textContent = t('platformDetected', [text]);
}

/**
 * Render profile information.
 */
function renderProfile(info) {
  if (!info) return;
  sections.profile.classList.remove('hidden');
  const username = info.username || state.username || '';
  $('#profile-username').textContent = state.platform === 'douyin'
    ? (username === info.profile_id ? t('douyinUserId', [username]) : t('douyinHandle', [username]))
    : state.platform === 'kuaishou' && info.profile_id && info.profile_id !== username
    ? t('kuaishouId', [username])
    : state.platform === 'xiaohongshu' && info.profile_id && info.profile_id !== username
    ? t('xiaohongshuId', [username])
    : `@${username}`;
  $('#profile-display-name').textContent = info.display_name || '';
  const stats = [];
  if (info.post_count != null) stats.push(t('statPosts', [String(info.post_count)]));
  if (info.follower_count != null) stats.push(t('statFollowers', [String(info.follower_count)]));
  if (info.following_count != null) stats.push(t('statFollowing', [String(info.following_count)]));
  $('#profile-stats').textContent = stats.join(' · ');
  if (info.avatar_url) {
    $('#profile-avatar').src = info.avatar_url;
  }
}

/**
 * Render the media grid.
 */
function renderMediaList(media) {
  sections.media.classList.remove('hidden');
  const grid = $('#media-list');
  const count = $('#media-count');
  const badge = state.wasmReady ? ' ⚡' : '';
  count.textContent = t('mediaCount', [String(media.length)]) + badge;

  if (media.length === 0) {
    grid.innerHTML = `<div class="loading">${t('mediaEmpty')}</div>`;
    return;
  }

  grid.innerHTML = media
    .map((item, index) => {
      const isVideo = item.media_type === 'video' || item.media_type === 'Video';
      const thumb = item.thumbnail_url || item.url;
      return `
        <div class="media-item" data-index="${index}" data-id="${item.id}">
          <img src="${thumb}" alt="${t('mediaAlt')}" loading="lazy" class="media-thumbnail" />
          <span class="media-type-badge">${isVideo ? '🎬' : '🖼️'}</span>
          <span class="checkbox-overlay"></span>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.media-thumbnail').forEach((img) => {
    img.addEventListener('error', () => {
      img.style.display = 'none';
      img.parentElement?.classList.add('broken');
    }, { once: true });
  });

  // Click to toggle selection
  grid.querySelectorAll('.media-item').forEach((el) => {
    el.addEventListener('click', () => toggleSelection(el.dataset.id));
  });

  updateDownloadButton();
}

/**
 * Toggle selection of a media item.
 */
function toggleSelection(id) {
  if (state.isDownloading) return;
  if (state.selectedIds.has(id)) {
    state.selectedIds.delete(id);
  } else {
    state.selectedIds.add(id);
  }

  document.querySelectorAll('.media-item').forEach((el) => {
    el.classList.toggle('selected', state.selectedIds.has(el.dataset.id));
  });

  updateDownloadButton();
}

function isVideoItem(item) {
  return String(item?.media_type || '').toLowerCase() === 'video';
}

function isImageItem(item) {
  return String(item?.media_type || '').toLowerCase() === 'image';
}

/**
 * Update the download button states and the per-type counts.
 */
function updateDownloadButton() {
  const btn = $('#download-selected-btn');
  const count = state.selectedIds.size;
  if (btn) {
    btn.disabled = count === 0 || state.isDownloading;
    btn.textContent = t('downloadSelectedCount', [String(count)]);
  }

  updateTypeButton('#download-videos-btn', 'downloadVideos',
    state.mediaItems.filter(isVideoItem).length);
  updateTypeButton('#download-images-btn', 'downloadImages',
    state.mediaItems.filter(isImageItem).length);
}

function updateTypeButton(selector, labelKey, count) {
  const btn = $(selector);
  if (!btn) return;
  btn.disabled = count === 0 || state.isDownloading;
  btn.textContent = t(labelKey, [String(count)]);
}

/**
 * Start downloading selected, all, or a single media type.
 * `scope` is one of: 'selected', 'all', 'videos', 'images'.
 */
async function startDownload(scope = 'all') {
  if (state.isDownloading) return;

  await refreshDownloadedMarks();
  const requested = scope === 'selected'
    ? state.mediaItems.filter((m) => state.selectedIds.has(m.id))
    : scope === 'videos'
    ? state.mediaItems.filter(isVideoItem)
    : scope === 'images'
    ? state.mediaItems.filter(isImageItem)
    : state.mediaItems;
  const items = requested.filter((m) => !state.downloadedIds.has(m.id));
  const alreadyDone = requested.length - items.length;

  if (requested.length === 0) {
    sections.progress.classList.remove('hidden');
    $('#progress-fill').style.width = '0%';
    $('#progress-text').textContent = scope === 'videos'
      ? t('noVideosFound')
      : scope === 'images' ? t('noImagesFound') : t('noMediaItems');
    return;
  }
  if (items.length === 0) {
    sections.progress.classList.remove('hidden');
    $('#progress-fill').style.width = '100%';
    $('#progress-text').textContent = t('allAlreadyDownloaded', [String(requested.length)]);
    return;
  }
  state.isDownloading = true;

  $('#download-all-btn').disabled = true;
  $('#download-selected-btn').disabled = true;
  $('#select-all-btn').disabled = true;
  updateDownloadButton();

  sections.progress.classList.remove('hidden');
  const fill = $('#progress-fill');
  const text = $('#progress-text');
  fill.style.width = '15%';
  text.textContent = t('addingFiles', [String(items.length)]);

  try {
    const downloadItems = items.map((item) => ({
      id: item.id,
      url: item.url,
      ...(item.platform === 'bilibili' && { resolveBilibili: true }),
      filename: generateFilename(item),
    }));
    const inPageBatchActions = {
      tiktok: 'downloadTikTokBatch',
      douyin: 'downloadDouyinBatch',
      kuaishou: 'downloadKuaishouBatch',
      xiaohongshu: 'downloadXiaohongshuBatch',
    };
    const response = inPageBatchActions[state.platform]
      ? await chrome.tabs.sendMessage(state.tabId, {
          action: inPageBatchActions[state.platform],
          items: downloadItems,
        })
      : state.platform === 'onlyfans'
      ? await chrome.tabs.sendMessage(state.tabId, {
          action: 'downloadOnlyFansBatch',
          items: items.map((item) => ({
            id: item.id,
            url: item.url,
            post_url: item.post_url,
            thumbnail_url: item.thumbnail_url,
            requires_resolution: !!item.requires_resolution,
            filename: generateFilename(item),
          })),
        })
      : await chrome.runtime.sendMessage({
          action: 'downloadBatch',
          items: downloadItems,
        });
    if (!response || response.error) {
      throw new Error(response?.error || t('couldNotStart'));
    }

    fill.style.width = '100%';
    const skipped = alreadyDone + (response.skipped || 0);
    const notes = [];
    if (skipped > 0) notes.push(t('noteSkipped', [String(skipped)]));
    if (response.failed > 0) notes.push(t('noteFailed', [String(response.failed)]));
    text.textContent = `${t('queuedFiles', [String(response.queued)])}${
      notes.length ? ` (${notes.join(', ')})` : ''
    }`;
  } catch (err) {
    console.error('[ProfileDownloader] Batch download failed:', err);
    fill.style.width = '100%';
    text.textContent = t('downloadFailed', [err.message || t('unknownError')]);
  }

  const queueStatus = await chrome.runtime.sendMessage({ action: 'getDownloadQueueStatus' });
  if ((queueStatus?.pending || 0) + (queueStatus?.active || 0) > 0) {
    state.isDownloading = true;
    text.textContent = downloadQueueText(queueStatus);
    monitorDownloads();
  } else {
    if (queueStatus?.lastError) text.textContent = queueStatus.lastError;
    state.isDownloading = false;
    $('#download-all-btn').disabled = false;
    $('#select-all-btn').disabled = false;
    updateDownloadButton();
  }
}

/**
 * Sanitize one path segment. Leading/trailing underscores are kept by
 * default because they are valid (and common) in profile handles such as
 * "__kkr____"; only the nickname has its edges trimmed. Display names are
 * otherwise preserved exactly as returned by the platform.
 */
function sanitizePathSegment(value, fallback, trimUnderscores = false) {
  let safe = String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_')
    .replace(/[. ]+$/g, '');
  if (trimUnderscores) safe = safe.replace(/^_+|_+$/g, '');
  return safe || fallback;
}

/**
 * Generate a filename: {platform}/{username}_{nickname}/{id}.{ext}.
 * When the profile has no display name the nickname segment is omitted:
 * {platform}/{username}/{id}.{ext}.
 * Chrome downloads API creates subdirectories automatically.
 */
function generateFilename(item) {
  const ext = getExtension(item);
  const safeUsername = sanitizePathSegment(item.username, 'unknown');
  // Ids scraped from media URLs already carry an extension (Instagram's
  // "..._n.jpg"), which would otherwise produce "..._n.jpg.jpg".
  const safeId = sanitizePathSegment(item.id, 'media')
    .replace(/(?:\.(?:jpe?g|png|gif|webp|webm|mp4|mov|m4v|mp3|m4a))+$/i, '') || 'media';
  const nickname = sanitizePathSegment(item.display_name, '', true);
  const platform = sanitizePathSegment(item.platform, 'unknown');
  const folder = nickname ? `${safeUsername}_${nickname}` : safeUsername;
  return `${platform}/${folder}/${safeId}.${ext}`;
}

/**
 * Get file extension from media type.
 */
function getExtension(item) {
  if (item.media_type === 'video' || item.media_type === 'Video') return 'mp4';
  if (item.content_type?.includes('png')) return 'png';
  if (item.content_type?.includes('gif')) return 'gif';
  if (item.content_type?.includes('webp')) return 'webp';
  if (item.content_type?.includes('webm')) return 'webm';
  if (item.content_type?.includes('mp4')) return 'mp4';
  return 'jpg';
}

/**
 * Show error in the UI.
 */
function showError(msg) {
  sections.error.classList.remove('hidden');
  $('#error-text').textContent = msg;
}

// ===== Event Listeners =====
document.addEventListener('DOMContentLoaded', init);

$('#select-all-btn')?.addEventListener('click', () => {
  if (state.isDownloading) return;
  const allSelected = state.mediaItems.length > 0 && state.selectedIds.size === state.mediaItems.length;
  state.selectedIds.clear();
  if (!allSelected) {
    state.mediaItems.forEach((m) => state.selectedIds.add(m.id));
  }
  document.querySelectorAll('.media-item').forEach((el) => {
    el.classList.toggle('selected', state.selectedIds.has(el.dataset.id));
  });
  updateDownloadButton();
});

$('#download-selected-btn')?.addEventListener('click', () => startDownload('selected'));
$('#download-all-btn')?.addEventListener('click', () => startDownload('all'));
$('#download-videos-btn')?.addEventListener('click', () => startDownload('videos'));
$('#download-images-btn')?.addEventListener('click', () => startDownload('images'));

$('#retry-btn')?.addEventListener('click', () => {
  sections.error.classList.add('hidden');
  init();
});
