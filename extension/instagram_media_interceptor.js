/** Observe Instagram API responses; grid DOM only exposes cover images. */
(function () {
  'use strict';
  const published = new Map();
  // full_name is only exposed in Instagram's JSON payloads; the rendered DOM
  // has no reliable element for it. Keep every user node we see and let the
  // content script pick the one matching the current profile handle.
  const profiles = new Map();

  function rememberProfiles(payload) {
    const visited = new Set();
    function walk(value) {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);
      if (typeof value.username === 'string' && typeof value.full_name === 'string') {
        const fullName = value.full_name.trim();
        if (fullName) {
          profiles.set(value.username.toLowerCase(), {
            username: value.username,
            full_name: fullName,
            avatar: value.profile_pic_url_hd || value.profile_pic_url || null,
          });
        }
      }
      Object.values(value).forEach(walk);
    }
    walk(payload);
  }

  function publishProfiles() {
    if (profiles.size === 0) return;
    window.postMessage({
      source: 'profile-downloader',
      type: 'instagram-profile',
      profiles: Array.from(profiles.values()),
    }, '*');
  }

  const imageUrl = (item) => item?.image_versions2?.candidates?.[0]?.url || item?.display_url || item?.display_src || null;
  const videoUrl = (item) => item?.video_versions?.[0]?.url || item?.video_url || null;
  const ownerUsername = (item) => item?.user?.username || item?.owner?.username || item?.owner?.user?.username || null;

  function childrenOf(item) {
    if (Array.isArray(item?.carousel_media)) return item.carousel_media;
    const edges = item?.edge_sidecar_to_children?.edges;
    return Array.isArray(edges) ? edges.map((edge) => edge?.node).filter(Boolean) : [];
  }

  function normalize(item) {
    const code = item?.code || item?.shortcode;
    const owner = ownerUsername(item);
    if (!code || !owner) return null;
    const children = childrenOf(item);
    const sources = children.length > 0 ? children : [item];
    const media = sources.map((source) => {
      const video = videoUrl(source);
      const image = imageUrl(source);
      if (video) return { type: 'video', url: video, thumbnail: image };
      if (image) return { type: 'image', url: image, thumbnail: image };
      return null;
    }).filter(Boolean);
    if (media.length === 0) return null;
    return {
      code: String(code),
      ownerUsername: owner,
      kind: (item?.product_type === 'clips' || item?.is_video || videoUrl(item)) ? 'reel' : 'p',
      caption: item?.caption?.text || item?.edge_media_to_caption?.edges?.[0]?.node?.text || null,
      media,
    };
  }

  function urlExpirationSec(rawUrl) {
    const match = String(rawUrl || '').match(/[?&]oe=([0-9a-f]+)(?:&|$)/i);
    if (!match) return null;
    const sec = parseInt(match[1], 16);
    return Number.isFinite(sec) ? sec : null;
  }

  function itemMinExpirationSec(item) {
    let min = null;
    for (const media of (item?.media || [])) {
      const exp = urlExpirationSec(media?.url);
      if (exp !== null && (min === null || exp < min)) min = exp;
    }
    return min;
  }

  function shouldReplacePublished(existing, next) {
    if (!existing) return true;
    const oldUrls = existing.media.map((media) => media.url).join('|');
    const newUrls = next.media.map((media) => media.url).join('|');
    if (oldUrls === newUrls) return false;
    const oldExp = itemMinExpirationSec(existing);
    const newExp = itemMinExpirationSec(next);
    if (oldExp !== null && newExp !== null && newExp < oldExp) return false;
    return true;
  }

  function extract(payload) {
    const items = [];
    const visited = new Set();
    function walk(value) {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);
      const item = normalize(value);
      if (item) {
        if (shouldReplacePublished(published.get(item.code), item)) {
          published.set(item.code, item);
          items.push(item);
        }
        return;
      }
      Object.values(value).forEach(walk);
    }
    walk(payload);
    return items;
  }

  function isJsonContentType(contentType) {
    const ct = String(contentType || '').toLowerCase();
    return ct.includes('json') || ct.includes('javascript');
  }

  function parsePayloads(body) {
    if (body && typeof body === 'object') return [body];
    if (typeof body !== 'string') return [];
    const trimmed = body.trim().replace(/^for\s*\(\s*;\s*;\s*\)\s*;/, '').trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return [];
    try {
      return [JSON.parse(trimmed)];
    } catch (_) {}
    const payloads = [];
    for (const rawLine of trimmed.split('\n')) {
      const line = rawLine.trim().replace(/^for\s*\(\s*;\s*;\s*\)\s*;/, '').trim();
      if (!line || (line[0] !== '{' && line[0] !== '[')) continue;
      try {
        payloads.push(JSON.parse(line));
      } catch (_) {}
    }
    return payloads;
  }

  function publishBody(body) {
    try {
      const payloads = parsePayloads(body);
      if (payloads.length === 0) return;
      const items = [];
      for (const payload of payloads) {
        rememberProfiles(payload);
        items.push(...extract(payload));
      }
      publishProfiles();
      if (items.length > 0) window.postMessage({ source: 'profile-downloader', type: 'instagram-media', items }, '*');
    } catch (_) {}
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window
        || event.data?.source !== 'profile-downloader'
        || event.data?.type !== 'instagram-media-request') return;
    const items = Array.from(published.values());
    if (items.length > 0) window.postMessage({ source: 'profile-downloader', type: 'instagram-media', items }, '*');
    publishProfiles();
  });

  const originalFetch = window.fetch;
  if (originalFetch) {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        if (isJsonContentType(response.headers.get('content-type'))) response.clone().text().then(publishBody).catch(() => {});
      } catch (_) {}
      return response;
    };
  }

  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const type = this.responseType;
        if ((type === '' || type === 'text' || type === 'json')
            && isJsonContentType(this.getResponseHeader('content-type'))) {
          publishBody(this.response);
        }
      } catch (_) {}
    }, { once: true });
    return originalSend.apply(this, args);
  };
})();
