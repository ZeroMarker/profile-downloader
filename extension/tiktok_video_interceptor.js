/**
 * Runs in TikTok's main world before the application starts. It observes API
 * responses and initial hydration state, and publishes direct CDN video/photo
 * URLs and profile metadata to the isolated content script.
 */
(function () {
  'use strict';

  const published = new Map();
  const capturedItems = new Map();
  const profiles = new Map();
  const downloadBlobs = new Set();

  function firstUrl(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.find((item) => typeof item === 'string') || null;
    return null;
  }

  function directUrl(value) {
    const raw = firstUrl(value);
    if (!raw) return null;
    try {
      const url = new URL(raw.replace(/\\u002F/gi, '/').replace(/\\\//g, '/'));
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      if (/\/@[^/]+\/(?:video|photo)\/\d+/.test(url.pathname)) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function bestVideoUrl(candidates) {
    const urls = [];
    function add(value) {
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      const url = directUrl(value);
      if (url && !urls.includes(url)) urls.push(url);
    }
    candidates.forEach(add);

    function score(rawUrl) {
      const url = new URL(rawUrl);
      let value = 0;
      if (url.hostname !== 'www.tiktok.com' && url.hostname !== 'tiktok.com') value += 100;
      if (/\/(?:video\/tos|obj\/tos|tos-)/i.test(url.pathname)) value += 50;
      if (/mime_type=video|video_mp4/i.test(url.search)) value += 20;
      if (/\/aweme\/v\d+\/play|\/player\/v\d+/i.test(url.pathname)) value -= 100;
      return value;
    }

    return urls.sort((a, b) => score(b) - score(a))[0] || null;
  }

  function bitrateCandidates(video) {
    const list = [
      ...(Array.isArray(video?.bitrateInfo) ? video.bitrateInfo : []),
      ...(Array.isArray(video?.bitRate) ? video.bitRate : []),
    ];
    list.sort((a, b) => (Number(b?.Bitrate || b?.bitrate || 0) || 0) - (Number(a?.Bitrate || a?.bitrate || 0) || 0));
    const out = [];
    for (const entry of list) {
      if (entry?.PlayAddr?.UrlList) out.push(entry.PlayAddr.UrlList);
      if (entry?.playAddr?.UrlList) out.push(entry.playAddr.UrlList);
      if (entry?.play_addr?.url_list) out.push(entry.play_addr.url_list);
    }
    return out;
  }

  function extractPhotoUrls(item) {
    const images = item?.imagePost?.images || item?.image_post_info?.images;
    if (!Array.isArray(images) || images.length === 0) return [];
    const urls = [];
    for (const image of images) {
      const url = directUrl(
        image?.imageURL?.urlList
        || image?.imageURL?.url_list
        || image?.display_image?.url_list
        || image?.ownerWatermarkImage?.urlList
        || image?.urlList
        || image?.url_list
        || image?.url
      );
      if (url && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }

  function currentUsername() {
    const match = window.location?.pathname?.match(/^\/@([^/]+)/);
    return match ? match[1].toLowerCase() : null;
  }

  function rememberProfile(user, stats) {
    if (!user || typeof user !== 'object') return;
    const username = String(user.uniqueId || user.unique_id || '').trim();
    if (!username) return;
    const key = username.toLowerCase();
    const prev = profiles.get(key) || {};
    profiles.set(key, {
      username,
      display_name: user.nickname || prev.display_name || null,
      avatar_url: directUrl(user.avatarLarger || user.avatarMedium || user.avatarThumb) || prev.avatar_url || null,
      bio: user.signature ?? prev.bio ?? null,
      follower_count: stats?.followerCount ?? stats?.follower_count ?? prev.follower_count ?? null,
      following_count: stats?.followingCount ?? stats?.following_count ?? prev.following_count ?? null,
      post_count: stats?.videoCount ?? stats?.video_count ?? prev.post_count ?? null,
    });
  }

  function extractMedia(payload) {
    const foundVideos = [];
    const foundItems = [];
    const visited = new Set();

    function walk(value) {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);

      if (value.user && typeof value.user === 'object' && (value.user.uniqueId || value.user.unique_id)) {
        rememberProfile(value.user, value.stats || value.statsV2);
      }

      const item = value.itemStruct || value;
      const id = String(item.id || item.aweme_id || item.awemeId || '');
      if (id && /^\d+$/.test(id)) {
        const authorObj = typeof item.author === 'object' ? item.author : null;
        if (authorObj) rememberProfile(authorObj, item.authorStats);
        const owner = typeof item.author === 'string'
          ? item.author
          : String(authorObj?.uniqueId || authorObj?.unique_id || '');
        const rawTime = Number(item.createTime || item.create_time || 0);
        const timestamp = rawTime > 0 ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : null;
        const caption = item.desc || null;

        const photoUrls = extractPhotoUrls(item);
        if (photoUrls.length > 0) {
          const media = photoUrls.map((url, index) => ({
            id: `img_${index}`,
            type: 'image',
            url,
            thumbnail: url,
          }));
          const normalized = {
            postId: id,
            owner: owner.toLowerCase(),
            kind: 'photo',
            caption,
            timestamp,
            media,
          };
          capturedItems.set(id, normalized);
          foundItems.push(normalized);
        } else if (item.video && typeof item.video === 'object') {
          const video = item.video;
          const candidates = [
            ...bitrateCandidates(video),
            video.playAddr,
            video.downloadAddr,
            video.play_addr?.url_list,
            video.download_addr?.url_list,
          ];
          const url = bestVideoUrl(candidates);
          if (url) {
            if (published.get(id) !== url) {
              published.set(id, url);
              foundVideos.push({ id, url });
            }
            const normalized = {
              postId: id,
              owner: owner.toLowerCase(),
              kind: 'video',
              caption,
              timestamp,
              media: [{
                id: 'video',
                type: 'video',
                url,
                thumbnail: directUrl(video.cover || video.dynamicCover || video.originCover),
              }],
            };
            capturedItems.set(id, normalized);
            foundItems.push(normalized);
          }
        }
      }

      Object.values(value).forEach(walk);
    }

    walk(payload);
    return { videos: foundVideos, items: foundItems };
  }

  function initialState() {
    try {
      if (window.SIGI_STATE) extractMedia(window.SIGI_STATE);
    } catch (_) {}
    if (typeof document === 'undefined') return;
    const scripts = document.querySelectorAll
      ? document.querySelectorAll('script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#SIGI_STATE')
      : [];
    for (const script of scripts) {
      try {
        if (script.textContent) extractMedia(JSON.parse(script.textContent));
      } catch (_) {}
    }
  }

  function publishMedia(videosToSend) {
    const videos = videosToSend || Array.from(published, ([id, url]) => ({ id, url }));
    if (videos.length > 0) {
      window.postMessage({
        source: 'profile-downloader',
        type: 'tiktok-videos',
        videos,
      }, '*');
    }
    const owner = currentUsername();
    const items = owner
      ? [...capturedItems.values()].filter((item) => !item.owner || item.owner === owner)
      : [...capturedItems.values()];
    const profile = owner ? profiles.get(owner) || null : null;
    if (items.length > 0 || profile) {
      window.postMessage({
        source: 'profile-downloader',
        type: 'tiktok-media',
        profile,
        items,
      }, '*');
    }
  }

  function publishBody(body) {
    if (!body) return;
    try {
      const payload = typeof body === 'string' ? JSON.parse(body) : body;
      const { videos, items } = extractMedia(payload);
      if (videos.length > 0 || items.length > 0 || profiles.size > 0) {
        publishMedia(videos);
      }
    } catch (_) {}
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'profile-downloader') return;
    if (event.data?.type === 'tiktok-video-request' || event.data?.type === 'tiktok-media-request') {
      initialState();
      publishMedia();
      return;
    }

    if (event.data?.type === 'tiktok-download-request') {
      downloadMedia(event.data);
      return;
    }

    if (event.data?.type === 'tiktok-revoke-blob' && downloadBlobs.delete(event.data?.blobUrl)) {
      URL.revokeObjectURL(event.data.blobUrl);
    }
  });

  async function downloadMedia(request) {
    try {
      const response = await fetch(request.url, {
        credentials: 'include',
        redirect: 'follow',
        headers: { accept: 'video/*,image/*,*/*;q=0.8' },
      });
      if (!response.ok) throw new Error(`TikTok returned HTTP ${response.status}`);
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        throw new Error('TikTok returned an HTML page instead of media data');
      }
      const blob = await response.blob();
      if (
        blob.size === 0
        || (!blob.type.startsWith('video/') && !blob.type.startsWith('image/') && blob.size < 100000)
      ) {
        throw new Error(`TikTok returned invalid media (${blob.type || 'unknown type'})`);
      }

      const objectUrl = URL.createObjectURL(blob);
      // A queued download may wait longer than two minutes. Release on completion
      // (or failure) via the background worker, or when this document closes.
      downloadBlobs.add(objectUrl);
      window.postMessage({
        source: 'profile-downloader',
        type: 'tiktok-download-result',
        requestId: request.requestId,
        success: true,
        bytes: blob.size,
        blobUrl: objectUrl,
      }, '*');
    } catch (err) {
      window.postMessage({
        source: 'profile-downloader',
        type: 'tiktok-download-result',
        requestId: request.requestId,
        success: false,
        error: err?.message || 'TikTok media fetch failed',
      }, '*');
    }
  }

  const originalFetch = window.fetch;
  if (originalFetch) {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('json')) {
          response.clone().text().then(publishBody).catch(() => {});
        }
      } catch (_) {}
      return response;
    };
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    this.__profileDownloaderUrl = String(args[1] || '');
    return originalOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const contentType = this.getResponseHeader('content-type') || '';
        if (contentType.includes('json')) {
          publishBody(typeof this.response === 'string' ? this.response : this.responseText);
        }
      } catch (_) {}
    }, { once: true });
    return originalSend.apply(this, args);
  };
})();
