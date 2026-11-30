/** Inspect media already returned to the open Xiaohongshu profile page. */
(function () {
  'use strict';
  if (window.__PROFILE_DOWNLOADER_XIAOHONGSHU__) return;
  window.__PROFILE_DOWNLOADER_XIAOHONGSHU__ = true;

  const captured = new Map();
  const profiles = new Map();
  const downloadBlobs = new Set();

  function isAllowedMediaHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'xhscdn.com'
      || host.endsWith('.xhscdn.com')
      || host === 'ci.xiaohongshu.com'
      || host === 'picasso-static.xiaohongshu.com'
      || /^sns-(?:img|video|webpic|avatar)-[a-z0-9-]+\.xiaohongshu\.com$/i.test(host);
  }

  function normalizeMediaUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    if (!trimmed) return null;
    const withScheme = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    try {
      const url = new URL(withScheme);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      if (!isAllowedMediaHost(url.hostname)) return null;
      if (url.protocol === 'http:') url.protocol = 'https:';
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function unwrap(value) {
    if (!value || typeof value !== 'object') return value;
    if ('_rawValue' in value && value._rawValue !== undefined) return value._rawValue;
    if ('_value' in value && value._value !== undefined) return value._value;
    return value;
  }

  function bestImageUrl(image) {
    const obj = unwrap(image);
    if (!obj) return null;
    if (typeof obj === 'string') return normalizeMediaUrl(obj);
    const infoList = unwrap(obj.info_list || obj.infoList);
    if (Array.isArray(infoList)) {
      const preferred = infoList.find((entry) => {
        const scene = String(entry?.image_scene || entry?.imageScene || entry?.scene || '').toUpperCase();
        return scene === 'WB_DFT' || scene === 'CRD_WM_WEBP' || scene === 'WB_ORIG';
      });
      const preferredUrl = normalizeMediaUrl(preferred?.url);
      if (preferredUrl) return preferredUrl;
    }
    const direct = [
      obj.url_default,
      obj.urlDefault,
      obj.url,
      obj.url_pre,
      obj.urlPre,
      obj.traceId ? null : obj.src,
    ];
    for (const candidate of direct) {
      const url = normalizeMediaUrl(candidate);
      if (url) return url;
    }
    if (Array.isArray(infoList)) {
      for (const entry of infoList) {
        const url = normalizeMediaUrl(entry?.url);
        if (url) return url;
      }
    }
    return null;
  }

  function bestVideoUrl(video) {
    const obj = unwrap(video);
    if (!obj || typeof obj !== 'object') return null;
    const stream = unwrap(obj.media?.stream || obj.stream);
    if (stream && typeof stream === 'object') {
      const codecs = ['h264', 'h265', 'av1'];
      for (const codec of codecs) {
        const list = unwrap(stream[codec]);
        if (!Array.isArray(list) || list.length === 0) continue;
        const sorted = [...list].sort((a, b) => {
          const scoreA = (Number(a?.video_bitrate || a?.videoBitrate || 0) || 0)
            + (Number(a?.width || 0) * Number(a?.height || 0));
          const scoreB = (Number(b?.video_bitrate || b?.videoBitrate || 0) || 0)
            + (Number(b?.width || 0) * Number(b?.height || 0));
          return scoreB - scoreA;
        });
        for (const variant of sorted) {
          const candidates = [
            variant?.master_url,
            variant?.masterUrl,
            ...(Array.isArray(variant?.backup_urls) ? variant.backup_urls : []),
            ...(Array.isArray(variant?.backupUrls) ? variant.backupUrls : []),
          ];
          for (const candidate of candidates) {
            const url = normalizeMediaUrl(candidate);
            if (url) return url;
          }
        }
      }
    }
    const originKey = obj.consumer?.origin_video_key || obj.consumer?.originVideoKey
      || obj.origin_video_key || obj.originVideoKey;
    if (typeof originKey === 'string' && originKey.trim()) {
      const cleanKey = originKey.trim().replace(/^\/+/, '');
      return normalizeMediaUrl(`https://sns-video-bd.xhscdn.com/${cleanKey}`);
    }
    return null;
  }

  function parseCount(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const wan = trimmed.match(/^([\d.]+)\s*万$/);
    if (wan) return Math.round(Number(wan[1]) * 10000);
    return null;
  }

  function currentOwnerId() {
    return window.location.pathname.match(/^\/user\/profile\/([^/]+)\/?$/)?.[1] || null;
  }

  function rememberProfile(userId, patch) {
    if (!userId) return;
    const id = String(userId);
    const prev = profiles.get(id) || {};
    profiles.set(id, {
      profile_id: id,
      username: patch.username || prev.username || id,
      display_name: patch.display_name || prev.display_name || null,
      avatar_url: patch.avatar_url || prev.avatar_url || null,
      bio: patch.bio ?? prev.bio ?? null,
      follower_count: patch.follower_count ?? prev.follower_count ?? null,
      following_count: patch.following_count ?? prev.following_count ?? null,
      post_count: patch.post_count ?? prev.post_count ?? null,
    });
  }

  function collectProfile(value, fallbackOwnerId) {
    const obj = unwrap(value);
    if (!obj || typeof obj !== 'object') return;
    const basic = unwrap(obj.basicInfo || obj.basic_info);
    if (!basic || typeof basic !== 'object') return;
    const userId = basic.user_id || basic.userId || obj.user_id || obj.userId || fallbackOwnerId;
    if (!userId) return;
    const interactions = unwrap(obj.interactions);
    let followers = null;
    let following = null;
    if (Array.isArray(interactions)) {
      for (const entry of interactions) {
        const type = String(entry?.type || '').toLowerCase();
        if (type === 'fans') followers = parseCount(entry.count);
        else if (type === 'follows') following = parseCount(entry.count);
      }
    }
    rememberProfile(userId, {
      username: basic.redId || basic.red_id || String(userId),
      display_name: basic.nickname || basic.nick_name || null,
      avatar_url: normalizeMediaUrl(basic.imageb || basic.images || basic.avatar),
      bio: basic.desc ?? null,
      follower_count: followers,
      following_count: following,
    });
  }

  function normalizeNote(raw) {
    const obj = unwrap(raw);
    if (!obj || typeof obj !== 'object') return null;
    const card = unwrap(obj.noteCard || obj.note_card || obj.note || obj);
    if (!card || typeof card !== 'object') return null;

    const postId = String(card.note_id || card.noteId || obj.note_id || obj.noteId || obj.id || card.id || '').trim();
    if (!postId || !/^[a-z0-9_-]{8,}$/i.test(postId)) return null;

    const user = unwrap(card.user || obj.user);
    const ownerId = String(user?.user_id || user?.userId || user?.id || '').trim();
    if (!ownerId) return null;

    if (user && (user.nickname || user.nick_name || user.avatar)) {
      rememberProfile(ownerId, {
        display_name: user.nickname || user.nick_name || null,
        avatar_url: normalizeMediaUrl(user.avatar),
      });
    }

    const type = String(card.type || obj.type || '').toLowerCase();
    const coverUrl = bestImageUrl(card.cover);
    const media = [];
    let isCoverOnly = false;

    if (type === 'video' || card.video) {
      const videoUrl = bestVideoUrl(card.video);
      if (videoUrl) {
        media.push({
          id: 'video',
          type: 'video',
          url: videoUrl,
          thumbnail: coverUrl || bestImageUrl((unwrap(card.image_list || card.imageList) || [])[0]) || null,
        });
      }
    }

    if (media.length === 0) {
      const imageList = unwrap(card.image_list || card.imageList);
      if (Array.isArray(imageList) && imageList.length > 0) {
        imageList.forEach((img, index) => {
          const url = bestImageUrl(img);
          if (url) {
            media.push({ id: `img_${index}`, type: 'image', url, thumbnail: url });
          }
        });
      } else if (type !== 'video' && coverUrl) {
        media.push({ id: 'img_0', type: 'image', url: coverUrl, thumbnail: coverUrl });
        isCoverOnly = true;
      }
    }

    if (media.length === 0) return null;

    const rawTime = Number(card.time || card.last_update_time || card.lastUpdateTime || 0);
    const timestamp = rawTime > 0 ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : null;

    return {
      postId,
      ownerId,
      caption: card.display_title || card.displayTitle || card.title || card.desc || null,
      timestamp,
      media,
      isCoverOnly,
    };
  }

  function rememberNote(item) {
    if (!item) return;
    const prev = captured.get(item.postId);
    if (!prev) {
      captured.set(item.postId, item);
      return;
    }
    if (prev.isCoverOnly && !item.isCoverOnly) {
      captured.set(item.postId, item);
      return;
    }
    if (!item.isCoverOnly && item.media.length > prev.media.length) {
      captured.set(item.postId, item);
    }
  }

  function collect(value, depth = 0, seen = new Set(), fallbackOwnerId = null) {
    const obj = unwrap(value);
    if (!obj || typeof obj !== 'object' || depth > 20 || seen.has(obj)) return;
    seen.add(obj);

    collectProfile(obj, fallbackOwnerId);

    if (Array.isArray(obj)) {
      for (const entry of obj) {
        const note = normalizeNote(entry);
        if (note) rememberNote(note);
        collect(entry, depth + 1, seen, fallbackOwnerId);
      }
      return;
    }

    const single = normalizeNote(obj);
    if (single) rememberNote(single);

    if (Array.isArray(obj.notes)) {
      for (const entry of obj.notes) {
        if (Array.isArray(entry)) {
          entry.forEach((item) => {
            const note = normalizeNote(item);
            if (note) rememberNote(note);
          });
        } else {
          const note = normalizeNote(entry);
          if (note) rememberNote(note);
        }
      }
    }

    if (Array.isArray(obj.items)) {
      for (const entry of obj.items) {
        const note = normalizeNote(entry);
        if (note) rememberNote(note);
      }
    }

    for (const child of Object.values(obj)) {
      collect(child, depth + 1, seen, fallbackOwnerId);
    }
  }

  function initialState() {
    const owner = currentOwnerId();
    try {
      if (window.__INITIAL_STATE__) {
        const state = typeof window.__INITIAL_STATE__ === 'string'
          ? JSON.parse(window.__INITIAL_STATE__)
          : window.__INITIAL_STATE__;
        collect(state, 0, new Set(), owner);
      }
    } catch (_) {}
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      try {
        collect(JSON.parse(script.textContent), 0, new Set(), owner);
      } catch (_) {}
    }
  }

  function publish() {
    const owner = currentOwnerId();
    window.postMessage({
      source: 'profile-downloader',
      type: 'xiaohongshu-media',
      profile: owner ? profiles.get(owner) || null : null,
      items: owner ? [...captured.values()].filter((item) => item.ownerId === owner) : [],
    }, '*');
  }

  const originalFetch = window.fetch;
  if (originalFetch) {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        if ((response.headers.get('content-type') || '').includes('json')) {
          const owner = currentOwnerId();
          response.clone().json().then((value) => {
            collect(value, 0, new Set(), owner);
            publish();
          }).catch(() => {});
        }
      } catch (_) {}
      return response;
    };
  }

  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const contentType = this.getResponseHeader('content-type') || '';
        if (contentType && !contentType.includes('json')) return;
        const payload = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
        collect(payload, 0, new Set(), currentOwnerId());
        publish();
      } catch (_) {}
    }, { once: true });
    return originalSend.apply(this, args);
  };

  async function downloadMedia(request) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== 'https:' || !isAllowedMediaHost(url.hostname)) {
        throw new Error('Unsupported Xiaohongshu media URL');
      }
      const response = await originalFetch.call(window, url.href, {
        credentials: 'omit',
        redirect: 'follow',
        referrer: 'https://www.xiaohongshu.com/',
        referrerPolicy: 'strict-origin-when-cross-origin',
      });
      if (!response.ok) throw new Error('Xiaohongshu returned HTTP ' + response.status);
      const type = (response.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('video/') && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
        throw new Error('Xiaohongshu returned invalid media (' + (type || 'unknown type') + ')');
      }
      const blob = await response.blob();
      if (!blob.size) throw new Error('Xiaohongshu returned empty media');
      const blobUrl = URL.createObjectURL(blob);
      downloadBlobs.add(blobUrl);
      window.postMessage({
        source: 'profile-downloader',
        type: 'xiaohongshu-download-result',
        requestId: request.requestId,
        success: true,
        blobUrl,
        bytes: blob.size,
      }, '*');
    } catch (err) {
      window.postMessage({
        source: 'profile-downloader',
        type: 'xiaohongshu-download-result',
        requestId: request.requestId,
        success: false,
        error: err.message || 'Xiaohongshu media fetch failed',
      }, '*');
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'profile-downloader') return;
    if (event.data.type === 'xiaohongshu-download-request') {
      downloadMedia(event.data);
      return;
    }
    if (event.data.type === 'xiaohongshu-revoke-blob') {
      if (downloadBlobs.delete(event.data.blobUrl)) URL.revokeObjectURL(event.data.blobUrl);
      return;
    }
    if (event.data.type !== 'xiaohongshu-media-request') return;
    initialState();
    publish();
  });
})();
