/**
 * Profile Media Downloader — Content Script
 * Continuously accumulates media items as the user scrolls, so that
 * even content that gets removed from the DOM (virtual scrolling) is captured.
 *
 * Uses MutationObserver to catch new media elements as they appear.
 * When the popup sends 'extractMedia', the accumulated list is returned.
 *
 * Also injects a page-context script to access JavaScript runtime variables
 * that content scripts cannot reach (isolated world).
 */

(function () {
  'use strict';

  // The popup may inject this script before the manifest's document_idle run.
  if (globalThis.__profileDownloaderContentScriptInitialized) return;
  globalThis.__profileDownloaderContentScriptInitialized = true;

  let platform = null;
  let accumulatedMedia = [];
  let accumulatedSeen = new Set();
  let observer = null;
  let scanTimer = null;
  let profileKey = null;
  let profileGeneration = 0;
  let profileHasChanged = false;
  const preparedBlobUrls = new Set();
  const twitterVideoCandidates = new Map();
  const tiktokVideoCandidates = new Map();
  const tiktokPhotoCandidates = new Map();
  const tiktokResolutionTasks = new Map();
  const tiktokDownloadRequests = new Map();
  let douyinProfile = null;
  let kuaishouProfile = null;
  let xiaohongshuProfile = null;
  let weiboProfile = null;
  let tiktokProfile = null;
  let instagramProfile = null;
  let onlyFansResolutionRunning = false;

  function t(key) {
    try {
      if (chrome.i18n?.getMessage) {
        const message = chrome.i18n.getMessage(key);
        if (message) return message;
      }
    } catch (_) {}
    return key;
  }

  function detectPlatform() {
    const host = window.location.hostname.toLowerCase();
    const isHost = (domain) => host === domain || host.endsWith('.' + domain);
    // file:// URLs — detect from page content (exported HTML)
    if (!host || window.location.protocol === 'file:') {
      const html = document.documentElement.innerHTML.toLowerCase();
      if (html.includes('twitter.com') || html.includes('x.com')) return 'twitter';
      if (html.includes('douyin.com')) return 'douyin';
      if (html.includes('kuaishou.com')) return 'kuaishou';
      if (html.includes('xiaohongshu.com')) return 'xiaohongshu';
      if (html.includes('tiktok.com')) return 'tiktok';
      if (html.includes('instagram.com')) return 'instagram';
      if (html.includes('onlyfans.com')) return 'onlyfans';
      if (html.includes('weibo.com')) return 'weibo';
      // Check page title
      const title = document.title.toLowerCase();
      if (title.includes('x') || title.includes('twitter')) return 'twitter';
      if (title.includes('xiaohongshu') || title.includes('小红书')) return 'xiaohongshu';
      if (title.includes('tiktok')) return 'tiktok';
      if (title.includes('instagram')) return 'instagram';
      if (title.includes('onlyfans')) return 'onlyfans';
      if (title.includes('微博') || title.includes('weibo')) return 'weibo';
      return null;
    }
    if (isHost('twitter.com') || isHost('x.com')) return 'twitter';
    if (isHost('douyin.com')) return 'douyin';
    if (isHost('kuaishou.com')) return 'kuaishou';
    if (isHost('xiaohongshu.com')) return 'xiaohongshu';
    if (host === 'space.bilibili.com') return 'bilibili';
    if (isHost('tiktok.com')) return 'tiktok';
    if (isHost('instagram.com')) return 'instagram';
    if (isHost('onlyfans.com')) return 'onlyfans';
    if (isHost('weibo.com')) return 'weibo';
    return null;
  }

  function extractUsername() {
    // For file:// URLs (exported pages), try to find username from page content
    if (window.location.protocol === 'file:') {
      // Try meta tags or canonical URL
      const canonical = document.querySelector('link[rel="canonical"], meta[property="og:url"]');
      if (canonical) {
        const url = canonical.href || canonical.content;
        const m = url.match(/(?:twitter|x)\.com\/([^\/\?#]+)/i);
        if (m) return m[1].replace(/^@/, '');
      }
      // Try page title: "@username on X"
      const titleMatch = document.title.match(/@(\S+)/);
      if (titleMatch) return titleMatch[1];
      return 'exported_page';
    }
    const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
    const segments = path.split('/').filter(Boolean);
    if (platform === 'bilibili') return segments.find(segment => /^\d+$/.test(segment)) || '';
    if (platform === 'douyin' && segments[0] === 'user') return segments[1] || '';
    if (platform === 'kuaishou' && segments[0] === 'profile') return segments[1] || '';
    if (platform === 'xiaohongshu' && segments[0] === 'user' && segments[1] === 'profile') return segments[2] || '';
    if (platform === 'weibo' && ['u', 'n'].includes(segments[0]?.toLowerCase())) {
      return (segments[1] || '').replace(/^@/, '');
    }
    const firstSegment = segments[0] || '';
    return firstSegment.replace(/^@/, '');
  }

  function isProfilePage() {
    // file:// URLs are always treated as profile pages (exported content)
    if (window.location.protocol === 'file:') return true;
    const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
    const firstSegment = path.split('/')[0] || '';
    if (platform === 'douyin') return /^user\/[^/]+\/?$/.test(path);
    if (platform === 'bilibili') return /^(?:[a-z]{2}(?:-[a-z]{2})?\/)?\d+(?:\/(?:video|upload\/video))?$/i.test(path);
    if (platform === 'kuaishou') return /^profile\/[^/]+\/?$/.test(path);
    if (platform === 'xiaohongshu') return /^user\/profile\/[^/]+\/?$/.test(path);
    const excluded = ['home', 'explore', 'notifications', 'messages', 'bookmarks',
                      'settings', 'search', 'i', 'login', 'signup', 'register',
                      'about', 'privacy', 'tos', 'discover', 'foryou', 'following',
                      'reels', 'explore', 'direct', 'accounts', 'p', 'stories',
                      'my', 'posts', 'subscriptions', 'hot', 'newlogin', 'tv'];
    if (platform === 'weibo' && ['u', 'n'].includes(firstSegment.toLowerCase())) {
      return path.split('/').filter(Boolean).length >= 2;
    }
    return firstSegment.length > 0 && !excluded.includes(firstSegment.toLowerCase());
  }

  function extractTwitterMediaId(url) {
    const match = url.match(/\/media\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : url.split('/').pop().split('?')[0];
  }

  function resolveImageUrl(img) {
    if (!img) return null;
    if (img.src && !img.src.startsWith('data:') && !img.src.startsWith('blob:')) {
      return img.src;
    }
    return img.getAttribute('data-src')
        || img.getAttribute('data-url')
        || img.getAttribute('data-original')
        || img.getAttribute('data-media-url')
        || null;
  }

  // ===== Twitter / X =====

  function normalizeTwitterVideoUrl(rawUrl) {
    if (!rawUrl) return null;
    const decoded = String(rawUrl)
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/&amp;/gi, '&');

    const match = decoded.match(/https?:\/\/video\.twimg\.com\/[^\s"<>']+?\.mp4(?:\?[^\s"<>']*)?/i);
    if (!match) return null;

    try {
      const url = new URL(match[0]);
      const path = url.pathname;
      if (url.hostname !== 'video.twimg.com' || !path.endsWith('.mp4')) return null;
      if (path.includes('/aud/')) return null;
      if (/\/vid\/(?:avc1|hevc)\/\d+\/\d+\//i.test(path)) return null;
      if (/\/(?:init|segment|chunk)[^/]*\.mp4$/i.test(path)) return null;
      url.hash = '';
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function extractTwitterVideoAssetId(url) {
    if (!url) return null;
    const value = String(url).replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    const numericId = value.match(/\/(?:amplify_video|ext_tw_video)(?:_thumb)?\/(\d+)\//i);
    if (numericId) return numericId[1];

    const gifId = value.match(/\/tweet_video(?:_thumb)?\/([^/?#.]+)(?:\.(?:mp4|jpg|jpeg|png))?/i);
    return gifId ? gifId[1] : null;
  }

  function twitterVideoQuality(url) {
    const dimensions = url.match(/\/(\d{2,5})x(\d{2,5})\//);
    const pixels = dimensions ? Number(dimensions[1]) * Number(dimensions[2]) : 0;
    const bitrate = Number(new URL(url).searchParams.get('bitrate')) || 0;
    return pixels * 10000000 + bitrate;
  }

  function rememberTwitterVideo(rawUrl) {
    const url = normalizeTwitterVideoUrl(rawUrl);
    if (!url) return false;

    const assetId = extractTwitterVideoAssetId(url);
    const key = assetId || new URL(url).pathname;
    const current = twitterVideoCandidates.get(key);
    if (!current || twitterVideoQuality(url) > twitterVideoQuality(current)) {
      twitterVideoCandidates.set(key, url);
      if (assetId) {
        const existing = accumulatedMedia.find((item) => item.id === 'tw_video_' + assetId);
        if (existing) existing.url = url;
      }
      return true;
    }
    return false;
  }

  /** Collect MP4 variants and keep only the highest quality URL per X media asset. */
  function collectTwitterVideoCandidates() {
    let found = 0;
    const sources = performance.getEntriesByType('resource').map((entry) => entry.name);

    document.querySelectorAll('script').forEach((script) => {
      if (script.textContent && script.textContent.includes('video.twimg.com')) {
        sources.push(script.textContent);
      }
    });

    // Exported pages can contain escaped URLs outside script tags.
    if (window.location.protocol === 'file:') {
      sources.push(document.documentElement.innerHTML);
    }

    sources.forEach((source) => {
      const decoded = String(source)
        .replace(/\\u002F/gi, '/')
        .replace(/\\\//g, '/')
        .replace(/&amp;/gi, '&');
      const matches = decoded.match(/https?:\/\/video\.twimg\.com\/[^\s"<>']+?\.mp4(?:\?[^\s"<>']*)?/gi) || [];
      matches.forEach((url) => {
        if (rememberTwitterVideo(url)) found++;
      });
    });

    return found;
  }

  /**
   * Request background to inject video extraction code into the page's main world
   * via chrome.scripting.executeScript with world: 'MAIN'.
   * This bypasses the page's CSP that blocks inline <script> injection.
   */
  function requestPageScriptInjection() {
    try {
      chrome.runtime.sendMessage({ action: 'injectVideoExtractor' });
      if (platform === 'tiktok') {
        window.postMessage({
          source: 'profile-downloader',
          type: 'tiktok-video-request',
        }, '*');
      } else if (platform === 'instagram') {
        window.postMessage({ source: 'profile-downloader', type: 'instagram-media-request' }, '*');
      } else if (platform === 'onlyfans') {
        window.postMessage({ source: 'profile-downloader', type: 'onlyfans-media-request' }, '*');
      } else if (platform === 'douyin') {
        window.postMessage({ source: 'profile-downloader', type: 'douyin-media-request' }, '*');
      } else if (platform === 'kuaishou') {
        window.postMessage({ source: 'profile-downloader', type: 'kuaishou-media-request' }, '*');
      } else if (platform === 'xiaohongshu') {
        window.postMessage({ source: 'profile-downloader', type: 'xiaohongshu-media-request' }, '*');
      } else if (platform === 'weibo') {
        window.postMessage({ source: 'profile-downloader', type: 'weibo-media-request' }, '*');
      }
    } catch(_) {}
  }
  function setupPageMessageListener() {
    window.addEventListener('message', function(event) {
      if (event.data?.source === 'profile-downloader'
          && ['twitter-videos', 'tiktok-videos', 'tiktok-media', 'instagram-media', 'instagram-profile', 'onlyfans-media', 'weibo-media', 'douyin-media', 'kuaishou-media', 'xiaohongshu-media'].includes(event.data.type)
          && !syncProfileContext()) return;
      if (event.source === window && platform === 'instagram'
          && event.data?.source === 'profile-downloader' && event.data.type === 'instagram-profile') {
        const handle = extractUsername().toLowerCase();
        const match = (event.data.profiles || []).find((profile) =>
          String(profile?.username || '').toLowerCase() === handle);
        if (match) instagramProfile = match;
      }
      if (event.source === window && platform === 'douyin'
          && event.data?.source === 'profile-downloader' && event.data.type === 'douyin-media') {
        const username = extractUsername();
        if (event.data.profile?.sec_uid === username) douyinProfile = event.data.profile;
        for (const item of event.data.items || []) {
          if (item.ownerId !== username) continue;
          for (const media of item.media || []) {
            let url;
            try { url = new URL(media.url); } catch (_) { continue; }
            if (!['https:', 'http:'].includes(url.protocol) || /(^|\.)douyin\.com$/.test(url.hostname)) continue;
            const id = `dy_${item.postId}_${media.id}`;
            if (accumulatedSeen.has(id)) continue;
            accumulatedSeen.add(id);
            accumulatedMedia.push({ id, media_type: media.type === 'video' ? 'Video' : 'Image',
              url: url.href, thumbnail_url: media.thumbnail || null,
              post_url: `https://www.douyin.com/${media.type === 'image' ? 'note' : 'video'}/${item.postId}`,
              platform: 'douyin', username, caption: item.caption || null, timestamp: item.timestamp,
              content_type: media.type === 'video' ? 'video/mp4' : null });
          }
        }
      }
      if (event.source === window && platform === 'kuaishou'
          && event.data?.source === 'profile-downloader' && event.data.type === 'kuaishou-media') {
        const profileId = extractUsername();
        if (event.data.profile?.profile_id === profileId) kuaishouProfile = event.data.profile;
        const username = kuaishouProfile?.username || profileId;
        for (const item of event.data.items || []) {
          if (item.ownerId !== profileId) continue;
          accumulatedMedia = accumulatedMedia.filter((existing) => existing.id !== `ks_${item.postId}`);
          for (const media of item.media || []) {
            let url;
            try { url = new URL(media.url); } catch (_) { continue; }
            if (!['https:', 'http:'].includes(url.protocol)) continue;
            if (!/(^|\.)(kwaicdn|yximgs|kwimgs|kspkg)\.com$/i.test(url.hostname)) continue;
            const id = `ks_${item.postId}_${media.id}`;
            if (accumulatedSeen.has(id)) continue;
            accumulatedSeen.add(id);
            accumulatedMedia.push({ id, media_type: media.type === 'video' ? 'Video' : 'Image',
              url: url.href, thumbnail_url: media.thumbnail || null,
              post_url: `https://www.kuaishou.com/short-video/${item.postId}`,
              platform: 'kuaishou', username, caption: item.caption || null, timestamp: item.timestamp,
              content_type: media.type === 'video' ? 'video/mp4' : 'image/jpeg' });
          }
        }
      }
      if (event.source === window && platform === 'xiaohongshu'
          && event.data?.source === 'profile-downloader' && event.data.type === 'xiaohongshu-media') {
        const profileId = extractUsername();
        if (event.data.profile?.profile_id === profileId) xiaohongshuProfile = event.data.profile;
        const username = xiaohongshuProfile?.username || profileId;
        for (const item of event.data.items || []) {
          if (item.ownerId !== profileId) continue;
          const prefix = `xhs_${item.postId}_`;
          if (!item.isCoverOnly) {
            accumulatedMedia = accumulatedMedia.filter((existing) => !existing.id.startsWith(prefix));
            for (const key of Array.from(accumulatedSeen)) {
              if (key.startsWith(prefix)) accumulatedSeen.delete(key);
            }
          }
          for (const media of item.media || []) {
            let url;
            try { url = new URL(media.url); } catch (_) { continue; }
            if (!['https:', 'http:'].includes(url.protocol)) continue;
            const host = url.hostname.toLowerCase();
            const isXhsCdn = host === 'xhscdn.com'
              || host.endsWith('.xhscdn.com')
              || host === 'ci.xiaohongshu.com'
              || host === 'picasso-static.xiaohongshu.com'
              || /^sns-(?:img|video|webpic|avatar)-[a-z0-9-]+\.xiaohongshu\.com$/i.test(host);
            if (!isXhsCdn) continue;
            const id = `${prefix}${media.id}`;
            if (accumulatedSeen.has(id)) continue;
            accumulatedSeen.add(id);
            accumulatedMedia.push({
              id,
              media_type: media.type === 'video' ? 'Video' : 'Image',
              url: url.href,
              thumbnail_url: media.thumbnail || null,
              post_url: `https://www.xiaohongshu.com/explore/${item.postId}`,
              platform: 'xiaohongshu',
              username,
              caption: item.caption || null,
              timestamp: item.timestamp,
              content_type: media.type === 'video' ? 'video/mp4' : 'image/jpeg',
            });
          }
        }
      }
      if (event.source === window && platform === 'tiktok'
          && event.data?.source === 'profile-downloader' && event.data.type === 'tiktok-media') {
        const username = extractUsername();
        if (event.data.profile?.username?.toLowerCase() === username.toLowerCase()) {
          tiktokProfile = event.data.profile;
        }
        for (const item of event.data.items || []) {
          if (item.owner ? item.owner.toLowerCase() !== username.toLowerCase() : profileHasChanged) continue;
          for (const media of item.media || []) {
            const url = normalizeTikTokVideoUrl(media.url);
            if (!url) continue;
            if (media.type === 'video') {
              tiktokVideoCandidates.set(String(item.postId), url);
              if (accumulatedSeen.has(String(item.postId))) continue;
              accumulatedSeen.add(String(item.postId));
              accumulatedMedia.push({
                id: 'tt_' + item.postId,
                media_type: 'Video',
                url,
                thumbnail_url: media.thumbnail || null,
                post_url: `https://www.tiktok.com/@${username}/video/${item.postId}`,
                platform: 'tiktok',
                username,
                caption: item.caption || null,
                timestamp: item.timestamp || null,
                content_type: 'video/mp4',
              });
            } else {
              const id = `tt_${item.postId}_${media.id}`;
              if (accumulatedSeen.has(id)) continue;
              accumulatedSeen.add(id);
              accumulatedMedia.push({
                id,
                media_type: 'Image',
                url,
                thumbnail_url: media.thumbnail || url,
                post_url: `https://www.tiktok.com/@${username}/photo/${item.postId}`,
                platform: 'tiktok',
                username,
                caption: item.caption || null,
                timestamp: item.timestamp || null,
                content_type: 'image/jpeg',
              });
            }
          }
        }
      }
      if (event.data && event.data.source === 'profile-downloader' && event.data.type === 'twitter-videos') {
        var urls = event.data.urls || [];
        var found = 0;
        urls.forEach(function(url) {
          if (rememberTwitterVideo(url)) found++;
        });
        if (found > 0) {
          scanTwitterDOM();
          console.log('[ProfileDownloader] Injected script found', found, 'video variant(s)');
        }
      }
      if (event.data && event.data.source === 'profile-downloader' && event.data.type === 'tiktok-videos') {
        var videos = event.data.videos || [];
        videos.forEach(function(video) {
          var url = normalizeTikTokVideoUrl(video.url);
          if (video.id && url) tiktokVideoCandidates.set(String(video.id), url);
        });
        if (videos.length > 0) {
          scanTikTokDOM();
          console.log('[ProfileDownloader] Captured', videos.length, 'TikTok video URL(s)');
        }
      }
      if (event.source === window
          && event.data?.source === 'profile-downloader'
          && event.data?.type === `${pagePlatform()}-download-result`) {
        const pending = tiktokDownloadRequests.get(event.data.requestId);
        if (!pending) {
          // The page fetch can finish after the request timed out.
          if (event.data.blobUrl) {
            window.postMessage({ source: 'profile-downloader', type: `${pagePlatform()}-revoke-blob`, blobUrl: event.data.blobUrl }, '*');
          }
          return;
        }
        tiktokDownloadRequests.delete(event.data.requestId);
        if (!event.data.success || !event.data.blobUrl) {
          pending.reject(new Error(event.data.error || t('mediaDownloadFailed')));
          return;
        }
        preparedBlobUrls.add(event.data.blobUrl);
        chrome.runtime.sendMessage({
          action: 'downloadPreparedMedia',
          item: {
            id: pending.item.id,
            url: event.data.blobUrl,
            filename: pending.item.filename,
          },
        }).then((response) => {
          if (!response?.success) throw new Error(response?.error || t('couldNotStartMediaDownload'));
          pending.resolve(response);
        }).catch((err) => {
          preparedBlobUrls.delete(event.data.blobUrl);
          window.postMessage({ source: 'profile-downloader', type: `${pagePlatform()}-revoke-blob`, blobUrl: event.data.blobUrl }, '*');
          pending.reject(err);
        });
      }
      if (event.source === window
          && event.data?.source === 'profile-downloader'
          && event.data?.type === 'instagram-media') {
        const username = extractUsername();
        let found = 0;
        (event.data.items || []).forEach((item) => {
          if (item.ownerUsername?.toLowerCase() !== username.toLowerCase()) return;
          const postUrl = `https://www.instagram.com/${username}/${item.kind || 'p'}/${item.code}/`;
          accumulatedMedia = accumulatedMedia.filter((existing) => {
            try {
              const pathname = new URL(existing.post_url).pathname;
              const existingCode = pathname.match(/\/(?:p|reel)\/([^/?#]+)\/?$/i)?.[1];
              const samePost = pathname === new URL(postUrl).pathname || existingCode === item.code;
              return !samePost || existing.id.startsWith(`ig_${item.code}_`);
            } catch (_) {
              return true;
            }
          });
          (item.media || []).forEach((media, index) => {
            const id = `ig_${item.code}_${index}`;
            if (!media.url) return;
            const entry = { id, media_type: media.type === 'video' ? 'Video' : 'Image', url: media.url, thumbnail_url: media.thumbnail || (media.type === 'image' ? media.url : null), post_url: postUrl, platform: 'instagram', username, caption: item.caption || null, content_type: media.type === 'video' ? 'video/mp4' : 'image/jpeg' };
            if (accumulatedSeen.has(id)) {
              const existing = accumulatedMedia.find((m) => m.id === id);
              if (existing && existing.url !== media.url) {
                const oldExp = instagramUrlExpirySec(existing.url);
                const newExp = instagramUrlExpirySec(media.url);
                if (oldExp === null || newExp === null || newExp >= oldExp) {
                  Object.assign(existing, entry);
                }
              }
              return;
            }
            accumulatedSeen.add(id);
            accumulatedMedia.push(entry);
            found++;
          });
        });
        if (found > 0) console.log('[ProfileDownloader] Captured', found, 'Instagram media item(s)');
      }
      if (event.source === window
          && event.data?.source === 'profile-downloader'
          && event.data?.type === 'onlyfans-media') {
        const username = extractUsername();
        let found = 0;
        (event.data.items || []).forEach((item) => {
          if (item.ownerUsername?.toLowerCase() !== username.toLowerCase()) return;
          (item.media || []).forEach((media, index) => {
            const id = `of_${media.id || `${item.postId}_${index}`}`;
            if (!media.url || accumulatedSeen.has(id)) return;
            accumulatedSeen.add(id);
            accumulatedMedia.push({
              id,
              media_type: media.type === 'video' ? 'Video' : 'Image',
              url: media.url,
              thumbnail_url: media.thumbnail || (media.type === 'image' ? media.url : null),
              post_url: item.postUrl || `https://onlyfans.com/${item.postId}/${username}`,
              platform: 'onlyfans',
              username,
              caption: item.caption || null,
              timestamp: item.timestamp || null,
              content_type: media.type === 'video' ? 'video/mp4' : 'image/jpeg',
            });
            found++;
          });
        });
        if (found > 0) console.log('[ProfileDownloader] Captured', found, 'accessible OnlyFans media item(s)');
      }
      if (event.source === window
          && event.data?.source === 'profile-downloader'
          && event.data?.type === 'weibo-media') {
        const username = extractUsername();
        let found = 0;
        (event.data.items || []).forEach((item) => {
          if (item.ownerId && /^\d+$/.test(username) && item.ownerId !== username) return;
          if (item.ownerName && !weiboProfile?.display_name) {
            weiboProfile = { username, display_name: item.ownerName };
          }
          const postUrl = `https://weibo.com/${item.ownerId || username}/${item.postId}`;
          (item.media || []).forEach((media, index) => {
            const id = `wb_${media.id || `${item.postId}_${index}`}`;
            if (!media.url || accumulatedSeen.has(id)) return;
            accumulatedSeen.add(id);
            accumulatedMedia.push({
              id,
              media_type: media.type === 'video' ? 'Video' : 'Image',
              url: media.url,
              thumbnail_url: media.thumbnail || (media.type === 'image' ? media.url : null),
              post_url: postUrl,
              platform: 'weibo',
              username,
              caption: item.caption || null,
              timestamp: item.timestamp || null,
              content_type: media.type === 'video' ? 'video/mp4' : 'image/jpeg',
            });
            found++;
          });
        });
        if (found > 0) console.log('[ProfileDownloader] Captured', found, 'Weibo media item(s)');
      }
    });
  }

  function twitterPostInfo(tweet, fallbackUsername) {
    const links = tweet.querySelectorAll('a[href*="/status/"]');
    for (const link of links) {
      try {
        const url = new URL(link.href, window.location.origin);
        const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
        if (match) {
          return { username: match[1], tweetId: match[2], postUrl: url.origin + url.pathname };
        }
      } catch (_) {}
    }
    return { username: fallbackUsername, tweetId: null, postUrl: window.location.href };
  }

  function twitterImageBelongsToProfile(img, username) {
    const tweet = img.closest?.('article[data-testid="tweet"]');
    if (tweet) return twitterPostInfo(tweet, '').username.toLowerCase() === username.toLowerCase();
    const link = img.closest?.('a[href*="/status/"]');
    if (link) {
      try {
        const owner = new URL(link.href, window.location.origin).pathname.match(/^\/([^/]+)\/status\/\d+/)?.[1];
        return owner?.toLowerCase() === username.toLowerCase();
      } catch (_) { return false; }
    }
    // Unattributed images are safe only on the original document's profile.
    return !profileHasChanged;
  }

  function findTwitterVideoForTweet(tweet) {
    const video = tweet.querySelector('video');
    const poster = video?.poster || video?.getAttribute('poster') || '';
    const assetId = extractTwitterVideoAssetId(poster);
    if (assetId && twitterVideoCandidates.has(assetId)) {
      return { assetId, url: twitterVideoCandidates.get(assetId), poster: poster || null };
    }

    const directUrl = normalizeTwitterVideoUrl(video?.currentSrc || video?.src);
    if (directUrl) {
      const directAssetId = extractTwitterVideoAssetId(directUrl);
      return { assetId: directAssetId, url: directUrl, poster: poster || null };
    }

    return null;
  }

  function scanTwitterMediaGrid(username) {
    let found = 0;
    const videoLinks = document.querySelectorAll(
      'a[href*="/status/"][href*="/video/"]'
    );

    videoLinks.forEach((link) => {
      const thumbnail = link.querySelector(
        'img[src*="amplify_video_thumb"], ' +
        'img[src*="ext_tw_video_thumb"], ' +
        'img[src*="tweet_video_thumb"]'
      );
      const thumbnailUrl = resolveImageUrl(thumbnail);
      const assetId = extractTwitterVideoAssetId(thumbnailUrl);
      if (!assetId || !twitterVideoCandidates.has(assetId)) return;

      const statusMatch = link.pathname.match(/^\/([^/]+)\/status\/(\d+)\/video\/\d+/i);
      if (!statusMatch || statusMatch[1].toLowerCase() !== username.toLowerCase()) return;
      const postUrl = statusMatch
        ? window.location.origin + '/' + statusMatch[1] + '/status/' + statusMatch[2]
        : link.href;
      const id = 'tw_video_' + assetId;
      const videoItem = {
        id,
        media_type: 'Video',
        url: twitterVideoCandidates.get(assetId),
        thumbnail_url: thumbnailUrl?.replace(/name=\w+/, 'name=large') || null,
        post_url: postUrl,
        platform: 'twitter',
        username,
        content_type: 'video/mp4',
      };
      const existing = accumulatedMedia.find((item) => item.id === id);

      if (existing) {
        Object.assign(existing, videoItem);
      } else {
        accumulatedMedia.push(videoItem);
        accumulatedSeen.add(id);
        found++;
      }
    });

    return found;
  }

  function scanTwitterDOM() {
    const username = extractUsername();
    let found = 0;

    // X commonly exposes blob: video elements; resolve their real MP4 via resource timing.
    collectTwitterVideoCandidates();

    // The /{username}/media route renders links and thumbnails, not tweet articles.
    found += scanTwitterMediaGrid(username);

    // Scan each tweet so videos retain the correct post URL and thumbnail.
    const tweetArticles = document.querySelectorAll('article[data-testid="tweet"]');
    tweetArticles.forEach((tweet) => {
      const post = twitterPostInfo(tweet, username);
      if (post.username.toLowerCase() !== username.toLowerCase()
          || (profileHasChanged && !post.tweetId)) return;
      const postUrl = post.postUrl;

      const imgs = tweet.querySelectorAll('img[src*="pbs.twimg.com/media"], img[data-src*="pbs.twimg.com/media"]');
      imgs.forEach((img) => {
        let src = resolveImageUrl(img);
        if (!src) return;
        src = src.replace(/name=\w+/, 'name=large');
        if (!accumulatedSeen.has(src)) {
          accumulatedSeen.add(src);
          accumulatedMedia.push({
            id: 'tw_' + extractTwitterMediaId(src),
            media_type: 'Image',
            url: src,
            thumbnail_url: src,
            post_url: postUrl,
            platform: 'twitter',
            username,
            content_type: 'image/jpeg',
          });
          found++;
        }
      });

      const resolvedVideo = findTwitterVideoForTweet(tweet);
      if (resolvedVideo) {
        const mediaKey = resolvedVideo.assetId || post.tweetId;
        if (!mediaKey) return;
        const id = 'tw_video_' + mediaKey;
        const existing = accumulatedMedia.find((item) => item.id === id);
        const videoItem = {
          id,
          media_type: 'Video',
          url: resolvedVideo.url,
          thumbnail_url: resolvedVideo.poster,
          post_url: postUrl,
          platform: 'twitter',
          username,
          content_type: 'video/mp4',
        };

        if (existing) {
          Object.assign(existing, videoItem);
        } else {
          accumulatedMedia.push(videoItem);
          accumulatedSeen.add(id);
          found++;
        }
      }
    });

    // Catch images outside currently mounted tweet articles.
    const allImgs = document.querySelectorAll(
      'img[src*="pbs.twimg.com/media"], img[data-src*="pbs.twimg.com/media"]'
    );
    allImgs.forEach((img) => {
      if (!twitterImageBelongsToProfile(img, username)) return;
      let src = resolveImageUrl(img);
      if (!src) return;
      src = src.replace(/name=\w+/, 'name=large');
      if (!accumulatedSeen.has(src)) {
        accumulatedSeen.add(src);
        accumulatedMedia.push({
          id: 'tw_' + extractTwitterMediaId(src),
          media_type: 'Image',
          url: src,
          thumbnail_url: src,
          post_url: window.location.href,
          platform: 'twitter',
          username,
          content_type: 'image/jpeg',
        });
        found++;
      }
    });

    return found;
  }

  function getTwitterProfile(username) {
    const info = { username };
    // Only read the profile header: page-wide selectors hit the hidden "View keyboard
    // shortcuts" heading, "Who to follow" cells, or the logged-in user's nav avatar.
    const column = document.querySelector('[data-testid="primaryColumn"]');
    const header = column?.querySelector('[data-testid="UserName"]');
    const headerName = header?.querySelector('span')?.textContent.trim();
    if (headerName && !headerName.startsWith('@')) {
      info.display_name = headerName;
    } else {
      // Title format: "Display Name (@handle) / X" — trust it only for this handle.
      const m = document.title.match(/^(.+?) \(@([^)]+)\)/);
      if (m && m[2].toLowerCase() === String(username).toLowerCase()) info.display_name = m[1].trim();
    }
    const avatarEl = Array.from(column?.querySelectorAll('a[href$="/photo"] img[src*="pbs.twimg.com/profile_images"]') || [])
      .find(img => img.closest('a').getAttribute('href').toLowerCase() === `/${String(username).toLowerCase()}/photo`);
    if (avatarEl) info.avatar_url = avatarEl.src;
    return info;
  }

  // ===== TikTok =====

  function normalizeTikTokVideoUrl(rawUrl) {
    const candidate = Array.isArray(rawUrl) ? rawUrl[0] : rawUrl;
    if (!candidate || typeof candidate !== 'string') return null;

    const decoded = candidate
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/&amp;/gi, '&');

    try {
      const url = new URL(decoded);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      if (/\/@[^/]+\/(?:video|photo)\/\d+/.test(url.pathname)) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function bestTikTokVideoUrl(candidates) {
    const urls = [];
    function add(value) {
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      const url = normalizeTikTokVideoUrl(value);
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

  function collectTikTokVideoCandidates() {
    function remember(item) {
      if (!item || typeof item !== 'object') return;
      const video = item.video || item.itemStruct?.video;
      const itemId = String(item.id || item.aweme_id || item.itemStruct?.id || '');
      if (!video || !itemId) return;

      const candidates = [
        video.playAddr,
        video.downloadAddr,
        video.play_addr?.url_list,
        video.download_addr?.url_list,
        video.bitRate?.[0]?.playAddr?.UrlList,
        video.bitrateInfo?.[0]?.PlayAddr?.UrlList,
      ];
      const url = bestTikTokVideoUrl(candidates);
      if (url) {
        tiktokVideoCandidates.set(itemId, url);
      }
    }

    function walk(value, visited = new Set()) {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);
      remember(value);
      Object.values(value).forEach((child) => walk(child, visited));
    }

    document.querySelectorAll('script').forEach((script) => {
      const text = script.textContent?.trim();
      if (!text || (!text.includes('playAddr') && !text.includes('play_addr'))) return;
      try {
        walk(JSON.parse(text));
      } catch (_) {}
    });

    return tiktokVideoCandidates.size;
  }

  function extractTikTokPhotoUrls(item) {
    const images = item?.imagePost?.images || item?.image_post_info?.images;
    if (!Array.isArray(images) || images.length === 0) return [];
    const urls = [];
    for (const image of images) {
      const url = normalizeTikTokVideoUrl(
        image?.imageURL?.urlList
        || image?.imageURL?.url_list
        || image?.display_image?.url_list
        || image?.urlList
        || image?.url_list
        || image?.url
      );
      if (url && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }

  function resolveTikTokPost(videoId, postUrl) {
    if (tiktokVideoCandidates.has(videoId) || tiktokPhotoCandidates.has(videoId)) return Promise.resolve(true);
    if (tiktokResolutionTasks.has(videoId)) return tiktokResolutionTasks.get(videoId);

    const generation = profileGeneration;
    const task = (async () => {
      try {
        const endpoint = new URL('/api/item/detail/', window.location.origin);
        endpoint.searchParams.set('itemId', videoId);
        const response = await fetch(endpoint.href, {
          credentials: 'include',
          headers: { accept: 'application/json' },
        });
        if (!response.ok) return false;
        const payload = await response.json();
        syncProfileContext();
        if (generation !== profileGeneration) return false;

        let matched = false;
        const visited = new Set();
        function walk(value) {
          if (!value || typeof value !== 'object' || visited.has(value) || matched) return;
          visited.add(value);
          const item = value.itemStruct || value;
          const id = String(item.id || item.aweme_id || item.awemeId || '');
          if (id === videoId) {
            const photos = extractTikTokPhotoUrls(item);
            if (photos.length > 0) {
              tiktokPhotoCandidates.set(videoId, photos);
              matched = true;
              return;
            }
            if (item.video) {
              const candidates = [
                item.video.playAddr,
                item.video.downloadAddr,
                item.video.play_addr?.url_list,
                item.video.download_addr?.url_list,
                item.video.bitRate?.[0]?.playAddr?.UrlList,
                item.video.bitrateInfo?.[0]?.PlayAddr?.UrlList,
              ];
              const url = bestTikTokVideoUrl(candidates);
              if (url) {
                tiktokVideoCandidates.set(videoId, url);
                matched = true;
              }
            }
          }
          Object.values(value).forEach(walk);
        }
        walk(payload);
        return matched;
      } catch (err) {
        console.warn('[ProfileDownloader] Could not resolve TikTok post', postUrl, err);
        return false;
      }
    })().finally(() => {
      if (tiktokResolutionTasks.get(videoId) === task) tiktokResolutionTasks.delete(videoId);
    });

    tiktokResolutionTasks.set(videoId, task);
    return task;
  }

  function scanTikTokDOM() {
    const username = extractUsername();
    let found = 0;

    collectTikTokVideoCandidates();

    try {
      const html = document.documentElement.innerHTML;
      const sigiMatch = html.match(/window\.SIGI_STATE\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
      if (sigiMatch) {
        const sigi = JSON.parse(sigiMatch[1]);
        const itemModule = sigi.ItemModule;
        if (itemModule) {
          Object.values(itemModule).forEach((item) => {
            const owner = typeof item.author === 'string' ? item.author
              : item.author?.uniqueId || item.author?.unique_id;
            if (owner ? owner.toLowerCase() !== username.toLowerCase() : profileHasChanged) return;
            const video = item.video;
            const videoUrl = bestTikTokVideoUrl([
              video?.bitRate?.[0]?.playAddr?.UrlList,
              video?.bitrateInfo?.[0]?.PlayAddr?.UrlList,
              video?.playAddr,
              video?.downloadAddr,
            ]);
            if (videoUrl && !accumulatedSeen.has(item.id)) {
              accumulatedSeen.add(item.id);
              accumulatedMedia.push({
                id: 'tt_' + item.id,
                media_type: 'Video',
                url: videoUrl,
                thumbnail_url: video.cover || video.dynamicCover || null,
                post_url: 'https://www.tiktok.com/@' + username + '/video/' + item.id,
                platform: 'tiktok',
                username,
                caption: item.desc || null,
                content_type: 'video/mp4',
              });
              found++;
            }
          });
        }
      }
    } catch (_) {}

    const postLinks = document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]');
    postLinks.forEach((link) => {
      const href = link.href;
      const pathname = new URL(href, window.location.origin).pathname;
      const match = pathname.match(/^\/@([^/]+)\/(video|photo)\/(\d+)/);
      if (!match) return;
      const [, owner, kind, postId] = match;
      if (owner.toLowerCase() !== username.toLowerCase()) return;

      if (kind === 'photo') {
        const photos = tiktokPhotoCandidates.get(postId);
        if (!photos) {
          if (!accumulatedSeen.has(`tt_${postId}_img_0`)) {
            resolveTikTokPost(postId, href).then((resolved) => {
              if (resolved) debouncedScan();
            });
          }
          return;
        }
        photos.forEach((photoUrl, index) => {
          const id = `tt_${postId}_img_${index}`;
          if (accumulatedSeen.has(id)) return;
          accumulatedSeen.add(id);
          accumulatedMedia.push({
            id,
            media_type: 'Image',
            url: photoUrl,
            thumbnail_url: photoUrl,
            post_url: href,
            platform: 'tiktok',
            username,
            content_type: 'image/jpeg',
          });
          found++;
        });
        return;
      }

      if (!accumulatedSeen.has(postId)) {
        const videoUrl = tiktokVideoCandidates.get(postId);
        // A TikTok post URL returns HTML. Only expose an item when the
        // embedded page state gives us a real CDN media URL.
        if (!videoUrl) {
          resolveTikTokPost(postId, href).then((resolved) => {
            if (resolved) debouncedScan();
          });
          return;
        }
        accumulatedSeen.add(postId);
        const thumb = link.querySelector('img');
        accumulatedMedia.push({
          id: 'tt_' + postId,
          media_type: 'Video',
          url: videoUrl,
          thumbnail_url: thumb?.src || null,
          post_url: href,
          platform: 'tiktok',
          username,
          content_type: 'video/mp4',
        });
        found++;
      }
    });

    return found;
  }

  function getTikTokProfile(username) {
    const info = { ...(tiktokProfile || {}), username: tiktokProfile?.username || username };
    if (!info.display_name) {
      const nameEl = document.querySelector('h2[data-e2e="user-subtitle"], h1[data-e2e="user-title"]');
      if (nameEl) info.display_name = nameEl.textContent.trim();
    }
    if (!info.avatar_url) {
      const avatarEl = document.querySelector('[data-e2e="user-avatar"] img, img[data-e2e="user-avatar"]');
      if (avatarEl) info.avatar_url = avatarEl.src;
    }
    return info;
  }

  function pagePlatform() {
    if (platform === 'douyin') return 'douyin';
    if (platform === 'kuaishou') return 'kuaishou';
    if (platform === 'xiaohongshu') return 'xiaohongshu';
    return 'tiktok';
  }

  function downloadTikTokInPage(item) {
    return new Promise((resolve, reject) => {
      const requestId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        tiktokDownloadRequests.delete(requestId);
        reject(new Error(t('mediaFetchTimeout')));
      }, 60000);
      tiktokDownloadRequests.set(requestId, {
        item,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      window.postMessage({
        source: 'profile-downloader',
        type: `${pagePlatform()}-download-request`,
        requestId,
        url: item.url,
        filename: item.filename,
      }, '*');
    });
  }

  async function downloadTikTokBatch(items) {
    const errors = [];
    let downloaded = 0;
    let skipped = 0;
    for (const item of items) {
      try {
        const response = await downloadTikTokInPage(item);
        if (response?.skipped) skipped++;
        else downloaded++;
      } catch (err) {
        errors.push({ id: item.id, error: err.message || t('downloadFailedPlain') });
      }
    }
    return {
      success: downloaded + skipped > 0,
      queued: downloaded,
      skipped,
      failed: errors.length,
      errors: errors.slice(0, 10),
      error: downloaded + skipped === 0 ? (errors[0]?.error || t('noMediaDownloaded')) : undefined,
    };
  }

  // ===== Instagram =====

  function instagramUrlExpirySec(rawUrl) {
    const match = String(rawUrl || '').match(/[?&]oe=([0-9a-f]+)(?:&|$)/i);
    if (!match) return null;
    const sec = parseInt(match[1], 16);
    return Number.isFinite(sec) ? sec : null;
  }

  function isInstagramItemFromProfile(item, username) {
    const owner = item?.user?.username
      || item?.owner?.username
      || item?.owner?.user?.username;
    return !owner || owner.toLowerCase() === username.toLowerCase();
  }

  function instagramPostLinkForImage(img, username) {
    const link = img.closest('a[href]');
    if (!link) return null;
    try {
      const url = new URL(link.href, window.location.origin);
      const match = url.pathname.match(/^\/([^/]+)\/(?:p|reel)\/[^/?#]+\/?$/i);
      return match && match[1].toLowerCase() === username.toLowerCase()
        ? url.href
        : null;
    } catch (_) {
      return null;
    }
  }

  function scanInstagramDOM() {
    const username = extractUsername();
    let found = 0;

    try {
      const html = document.documentElement.innerHTML;
      const match = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;/);
      if (match) {
        const data = JSON.parse(match[1]);
        const items = data?.items || data?.feed?.items || data?.profile?.items || [];
        items.forEach((item) => {
          if (!isInstagramItemFromProfile(item, username)) return;
          const id = 'ig_' + (item.code || item.id);
          if (accumulatedSeen.has(id)) return;
          accumulatedSeen.add(id);

          if (item.carousel_media) {
            item.carousel_media.forEach((cm, index) => {
              const imageUrl = cm.image_versions2?.candidates?.[0]?.url;
              const videoUrl = cm.video_versions?.[0]?.url;
              const url = videoUrl || imageUrl;
              const childId = `${id}_${index}`;
              if (!url || accumulatedSeen.has(childId)) return;
              accumulatedSeen.add(childId);
              accumulatedMedia.push({ id: childId, media_type: videoUrl ? 'Video' : 'Image', url, thumbnail_url: imageUrl || null, post_url: 'https://instagram.com/' + username + '/p/' + item.code, platform: 'instagram', username, caption: item.caption?.text || item.caption || null, content_type: videoUrl ? 'video/mp4' : 'image/jpeg' });
              found++;
            });
          } else {
            const url = item.image_versions2?.candidates?.[0]?.url || item.display_url || item.display_src;
            if (url) {
              const isVideo = !!item.video_versions;
              accumulatedMedia.push({ id, media_type: isVideo ? 'Video' : 'Image', url: isVideo ? (item.video_versions?.[0]?.url || url) : url, thumbnail_url: url, post_url: 'https://instagram.com/p/' + item.code, platform: 'instagram', username, caption: item.caption?.text || item.caption || null, content_type: isVideo ? 'video/mp4' : 'image/jpeg' });
              found++;
            }
          }
        });
      }
    } catch (_) {}

    // Profile post thumbnails are linked to /p/ or /reel/. Scanning every CDN
    // image also captures the signed-in user's avatar, comment avatars, story
    // rings, recommendations, and the profile avatar itself.
    const imgs = document.querySelectorAll(
      'a[href*="/p/"] img, a[href*="/reel/"] img'
    );
    imgs.forEach((img) => {
      const src = resolveImageUrl(img);
      const postUrl = instagramPostLinkForImage(img, username);
      if (!src || !postUrl || src.includes('profile_pic') || accumulatedSeen.has(src)) return;
      accumulatedSeen.add(src);
      accumulatedMedia.push({ id: 'ig_' + src.split('/').pop().split('?')[0], media_type: 'Image', url: src, thumbnail_url: src, post_url: postUrl, platform: 'instagram', username, content_type: 'image/jpeg' });
      found++;
    });

    return found;
  }

  function getInstagramProfile(username) {
    const info = { username };
    const handle = String(username || '').toLowerCase();
    const header = document.querySelector('header');

    // Instagram's rendered header has no stable display-name element, and the
    // SPA often leaves document.title as plain "Instagram". The page's own
    // JSON payloads always carry full_name, so prefer the captured profile.
    if (instagramProfile && String(instagramProfile.username || '').toLowerCase() === handle) {
      const name = String(instagramProfile.full_name || '').trim();
      if (name && name.toLowerCase() !== handle) info.display_name = name;
      if (instagramProfile.avatar) info.avatar_url = instagramProfile.avatar;
    }

    // Older Instagram markup put the display name in the profile header's
    // <h1>. The current layout only uses <h2> for the username and plain text
    // for the display name, so an h1-only selector returns nothing.
    const nameEl = header?.querySelector('h1');
    const domName = nameEl?.textContent.trim();
    if (domName && !info.display_name) info.display_name = domName;

    // The page title is the stable source across layouts:
    // "Display Name (@handle) • Instagram photos and videos". Only trust it
    // when the handle matches, so a stale SPA title can't name another profile.
    if (!info.display_name) {
      const titles = [document.title, document.querySelector('meta[property="og:title"]')?.content];
      for (const title of titles) {
        const match = String(title || '').match(/^(.+)\s*\(@([^)]+)\)/);
        if (!match || match[2].toLowerCase() !== handle) continue;
        const name = match[1].trim().replace(/^@/, '');
        if (name && name.toLowerCase() !== handle) {
          info.display_name = name;
          break;
        }
      }
    }

    const avatarEl = header?.querySelector('img[src*="profile_pic"]')
      || document.querySelector('img[src*="profile_pic"], header img');
    if (avatarEl && !info.avatar_url) info.avatar_url = avatarEl.src;
    return info;
  }

  // ===== OnlyFans =====

  function onlyFansDomId(url) {
    let hash = 2166136261;
    for (let index = 0; index < url.length; index++) {
      hash ^= url.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `of_dom_${(hash >>> 0).toString(16)}`;
  }

  function scanOnlyFansDOM() {
    const username = extractUsername();
    let found = 0;

    // The /videos route renders poster tiles rather than <video> elements.
    // A real video tile has a post URL, a play button, and a media-grid image.
    // Locked tiles use .b-post__unknown and are deliberately excluded.
    document.querySelectorAll('main a[href]').forEach((link) => {
      let postId;
      try {
        const parts = new URL(link.href, window.location.origin).pathname
          .split('/')
          .filter(Boolean);
        if (parts.length === 2
            && /^\d+$/.test(parts[0])
            && parts[1].toLowerCase() === username.toLowerCase()) {
          postId = parts[0];
        }
      } catch (_) {
        return;
      }
      const thumbnail = link.querySelector('img.b-photos__item__img');
      const hasPlayButton = !!link.querySelector('.b-photos__item__play-btn, [data-icon-name="icon-play"]');
      if (!postId || !thumbnail || !hasPlayButton || link.querySelector('.b-post__unknown')) return;
      const thumbnailUrl = resolveImageUrl(thumbnail);
      if (!thumbnailUrl) return;
      const id = `of_grid_${postId}_${onlyFansDomId(thumbnailUrl).slice(7)}`;
      if (accumulatedSeen.has(id)) return;
      accumulatedSeen.add(id);
      accumulatedMedia.push({
        id,
        media_type: 'Video',
        url: link.href,
        thumbnail_url: thumbnailUrl,
        post_url: link.href,
        platform: 'onlyfans',
        username,
        content_type: 'video/mp4',
        requires_resolution: true,
      });
      found++;
    });
    return found;
  }

  function onlyFansMediaToken(url) {
    if (!url) return null;
    const match = String(url).match(/_([a-f0-9]{16,})_frame_\d+\.jpg/i);
    return match?.[1] || null;
  }

  function onlyFansVideoQuality(url) {
    if (/_source\.mp4(?:\?|$)/i.test(url)) return Number.MAX_SAFE_INTEGER;
    const match = url.match(/_(\d+)p\.mp4(?:\?|$)/i);
    return match ? Number(match[1]) : 0;
  }

  function waitForOnlyFansVideo(item, timeoutMs = 15000) {
    const wantedToken = onlyFansMediaToken(item.thumbnail_url);
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const inspect = () => {
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog) {
          const videos = Array.from(dialog.querySelectorAll('video'));
          const matchingVideo = videos.find((video) => {
            const posterToken = onlyFansMediaToken(video.poster);
            return wantedToken && posterToken === wantedToken;
          }) || (videos.length === 1 ? videos[0] : null);
          if (matchingVideo) {
            const urls = Array.from(matchingVideo.querySelectorAll('source'))
              .map((source) => source.src)
              .filter((url) => /^https?:\/\//i.test(url) && /\.mp4(?:\?|$)/i.test(url));
            const direct = matchingVideo.currentSrc || matchingVideo.src;
            if (/^https?:\/\//i.test(direct || '') && /\.mp4(?:\?|$)/i.test(direct)) urls.push(direct);
            urls.sort((a, b) => onlyFansVideoQuality(b) - onlyFansVideoQuality(a));
            if (urls[0]) return resolve(urls[0]);
          }
        }
        if (Date.now() - startedAt >= timeoutMs) return reject(new Error(t('onlyfansSourceTimeout')));
        setTimeout(inspect, 150);
      };
      inspect();
    });
  }

  function closeOnlyFansDialog() {
    const dialog = document.querySelector('[role="dialog"]');
    const close = dialog?.querySelector('button[aria-label="Close"], button[title="Close"], .b-modal__close')
      || Array.from(dialog?.querySelectorAll('button') || []).find((button) => {
        const label = button.getAttribute('aria-label')
          || button.getAttribute('title')
          || button.textContent
          || '';
        return label.trim().toLowerCase() === 'close';
      });
    if (close) close.click();
  }

  async function resolveOnlyFansItem(item) {
    const target = Array.from(document.querySelectorAll('main a[href]')).find((link) => {
      if (link.href !== item.post_url) return false;
      const image = link.querySelector('img.b-photos__item__img');
      return onlyFansMediaToken(resolveImageUrl(image)) === onlyFansMediaToken(item.thumbnail_url);
    });
    if (!target || target.querySelector('.b-post__unknown')) {
      throw new Error(t('onlyfansTileUnavailable'));
    }
    target.click();
    try {
      return await waitForOnlyFansVideo(item);
    } finally {
      closeOnlyFansDialog();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function downloadOnlyFansBatch(items) {
    if (onlyFansResolutionRunning) throw new Error(t('onlyfansResolutionRunning'));
    onlyFansResolutionRunning = true;
    const errors = [];
    let downloaded = 0;
    let skipped = 0;
    try {
      for (const item of items) {
        try {
          const url = item.requires_resolution ? await resolveOnlyFansItem(item) : item.url;
          const response = await chrome.runtime.sendMessage({
            action: 'downloadPreparedMedia',
            item: { id: item.id, url, filename: item.filename },
          });
          if (!response?.success) throw new Error(response?.error || t('couldNotStartOnlyfansDownload'));
          if (response.skipped) skipped++;
          else downloaded++;
        } catch (err) {
          errors.push({ id: item.id, error: err.message || t('downloadFailedPlain') });
        }
      }
    } finally {
      onlyFansResolutionRunning = false;
    }
    return {
      success: downloaded + skipped > 0,
      queued: downloaded,
      skipped,
      failed: errors.length,
      errors: errors.slice(0, 10),
      error: downloaded + skipped === 0 ? (errors[0]?.error || t('noOnlyfansVideos')) : undefined,
    };
  }

  function getOnlyFansProfile(username) {
    const info = { username };
    const nameEl = document.querySelector('main h1, main h2, [class*="user-name"]');
    if (nameEl) info.display_name = nameEl.textContent.trim();
    const avatar = document.querySelector('main img[class*="avatar"], header img[class*="avatar"]');
    if (avatar) info.avatar_url = resolveImageUrl(avatar);
    return info;
  }

  // ===== Weibo =====

  function normalizeWeiboImageUrl(rawUrl) {
    if (!rawUrl) return null;
    try {
      const url = new URL(rawUrl, window.location.origin);
      if (!url.hostname.endsWith('.sinaimg.cn')) return null;
      const parts = url.pathname.split('/');
      if (parts.length > 2) parts[1] = 'large';
      url.pathname = parts.join('/');
      url.hash = '';
      return url.href;
    } catch (_) {
      return null;
    }
  }

  function weiboPostInfo(element, username) {
    const container = element.closest('article, [class*="Feed_wrap"], [class*="card-wrap"]')
      || element.parentElement;
    const links = container?.querySelectorAll('a[href]') || [];
    for (const link of links) {
      try {
        const url = new URL(link.href, window.location.origin);
        const parts = url.pathname.split('/').filter(Boolean);
        if (url.hostname.endsWith('weibo.com')
            && parts.length >= 2
            && /^[A-Za-z0-9]+$/.test(parts[1])
            && (parts[0] === username || /^\d+$/.test(parts[0]))) {
          return {
            id: parts[1],
            url: `https://weibo.com/${parts[0]}/${parts[1]}`,
            container,
          };
        }
      } catch (_) {}
    }
    return { id: null, url: `https://weibo.com/u/${username}`, container };
  }

  function scanWeiboDOM() {
    const username = extractUsername();
    let found = 0;

    document.querySelectorAll('main img, article img, [class*="Feed_wrap"] img').forEach((img) => {
      if (img.closest('header, nav, [class*="avatar"], [class*="comment"]')) return;
      const url = normalizeWeiboImageUrl(resolveImageUrl(img));
      if (!url) return;
      const { id: postId, url: postUrl, container } = weiboPostInfo(img, username);
      const asset = url.split('/').pop()?.split('?')[0] || url;
      const id = `wb_${postId || 'dom'}_${asset}`;
      if (accumulatedSeen.has(id)) return;
      accumulatedSeen.add(id);
      const captionNode = container?.querySelector('[class*="detail_wbtext"], [class*="Feed_body"]');
      accumulatedMedia.push({
        id,
        media_type: 'Image',
        url,
        thumbnail_url: resolveImageUrl(img),
        post_url: postUrl,
        platform: 'weibo',
        username,
        caption: captionNode?.textContent?.trim() || null,
        content_type: 'image/jpeg',
      });
      found++;
    });

    document.querySelectorAll('main video, article video, [class*="Feed_wrap"] video').forEach((video) => {
      const direct = video.currentSrc || video.src
        || Array.from(video.querySelectorAll('source')).map((source) => source.src).find(Boolean);
      if (!direct || !/^https?:\/\//i.test(direct) || direct.startsWith('blob:')) return;
      const { id: postId, url: postUrl, container } = weiboPostInfo(video, username);
      const id = `wb_${postId || 'dom'}_video`;
      if (accumulatedSeen.has(id)) return;
      accumulatedSeen.add(id);
      const captionNode = container?.querySelector('[class*="detail_wbtext"], [class*="Feed_body"]');
      accumulatedMedia.push({
        id,
        media_type: 'Video',
        url: direct,
        thumbnail_url: video.poster || null,
        post_url: postUrl,
        platform: 'weibo',
        username,
        caption: captionNode?.textContent?.trim() || null,
        content_type: 'video/mp4',
      });
      found++;
    });
    return found;
  }

  function parseWeiboTitleDisplayName(title) {
    const raw = String(title || '').trim();
    if (!raw) return null;
    const profileMatch = raw.match(/^@?(.+?)\s*的个人主页(?:\s*[-–—|]\s*微博)?$/);
    if (profileMatch && profileMatch[1].trim()) return profileMatch[1].trim();
    const weiboMatch = raw.match(/^@?(.+?)的微博(?:[_-]\s*微博|\s*[-–—|]\s*微博)?$/);
    if (weiboMatch && weiboMatch[1].trim()) return weiboMatch[1].trim();
    return null;
  }

  function getWeiboProfile(username) {
    const info = { username };
    if (weiboProfile?.display_name) {
      info.display_name = weiboProfile.display_name;
    } else {
      const nameCandidates = document.querySelectorAll('[class*="ProfileHeader_name"], main h1, main h2');
      for (const el of nameCandidates) {
        const text = el.textContent?.trim();
        if (text) {
          info.display_name = text;
          break;
        }
      }
      if (!info.display_name) {
        const fromTitle = parseWeiboTitleDisplayName(document.title);
        if (fromTitle) info.display_name = fromTitle;
      }
    }
    const avatar = document.querySelector('main [class*="avatar"] img, [class*="ProfileHeader"] img');
    if (avatar) info.avatar_url = resolveImageUrl(avatar);
    return info;
  }

  function bilibiliImage(img) {
    for (const src of [img?.currentSrc, img?.src, img?.getAttribute('data-src')]) {
      if (!src) continue;
      try {
        const url = new URL(src, window.location.origin);
        if (url.hostname.endsWith('.hdslb.com') && ['http:', 'https:'].includes(url.protocol)
            && !url.username && !url.password && !url.port && !url.href.includes('"')) {
          url.protocol = 'https:';
          return url.href;
        }
      } catch (_) {}
    }
    return null;
  }

  function scanBilibiliDOM() {
    const username = extractUsername();
    let found = 0;
    for (const img of document.querySelectorAll('a[href*="/video/"] img')) {
      const link = img.closest('a[href]');
      const videoId = /^https?:\/\/www\.bilibili\.com\/(?:[a-z]{2}(?:-[a-zA-Z]{2})?\/)?video\/(BV[0-9A-Za-z]{10}|av[0-9]+)\/?(?:[?#]|$)/.exec(link?.href)?.[1];
      const thumbnail = bilibiliImage(img);
      if (!videoId || !thumbnail || accumulatedSeen.has(videoId)) continue;
      const postUrl = 'https://www.bilibili.com/video/' + videoId;
      accumulatedSeen.add(videoId);
      accumulatedMedia.push({
        id: videoId, media_type: 'Video', url: postUrl, thumbnail_url: thumbnail,
        post_url: postUrl, platform: 'bilibili', username, content_type: 'video/mp4',
        caption: link.title || img.alt || null,
      });
      found++;
    }
    return found;
  }

  function getBilibiliProfile(username) {
    const name = document.querySelector('#h-name, .nickname, .upinfo-detail__name');
    const avatar = document.querySelector('#h-avatar, .upinfo-avatar img');
    return { username, display_name: name?.textContent.trim() || null, avatar_url: bilibiliImage(avatar) };
  }

  // ===== Dispatcher =====

  function syncProfileContext() {
    const nextKey = platform && isProfilePage()
      ? `${platform}:${['douyin', 'xiaohongshu'].includes(platform) ? extractUsername() : extractUsername().toLowerCase()}` : null;
    if (nextKey !== profileKey) {
      if (profileGeneration > 0 || nextKey === null) profileHasChanged = true;
      profileKey = nextKey;
      profileGeneration++;
      accumulatedMedia = [];
      douyinProfile = null;
      kuaishouProfile = null;
      xiaohongshuProfile = null;
      weiboProfile = null;
      tiktokProfile = null;
      instagramProfile = null;
      accumulatedSeen.clear();
      twitterVideoCandidates.clear();
      tiktokVideoCandidates.clear();
      tiktokPhotoCandidates.clear();
      tiktokResolutionTasks.clear();
      if (nextKey) requestPageScriptInjection();
    }
    return nextKey !== null;
  }

  function scanDOM() {
    if (!syncProfileContext()) return 0;
    switch (platform) {
      case 'twitter':  return scanTwitterDOM();
      case 'tiktok':   return scanTikTokDOM();
      case 'instagram': return scanInstagramDOM();
      case 'onlyfans': return scanOnlyFansDOM();
      case 'weibo': return scanWeiboDOM();
      case 'bilibili': return scanBilibiliDOM();
      default:         return 0;
    }
  }

  function getProfileInfo() {
    const username = extractUsername();
    switch (platform) {
      case 'twitter':  return getTwitterProfile(username);
      case 'tiktok':   return getTikTokProfile(username);
      case 'instagram': return getInstagramProfile(username);
      case 'onlyfans': return getOnlyFansProfile(username);
      case 'kuaishou': {
        const urlId = extractUsername();
        return { ...kuaishouProfile, username: kuaishouProfile?.username || urlId,
          profile_id: urlId, display_name: kuaishouProfile?.display_name || null };
      }
      case 'xiaohongshu': {
        const urlId = extractUsername();
        const name = document.querySelector('.user-name, .user-nickname .name, [class*="user-name"]');
        const avatar = document.querySelector('.avatar-wrapper img, img.user-image');
        return {
          ...xiaohongshuProfile,
          username: xiaohongshuProfile?.username || urlId,
          profile_id: urlId,
          display_name: xiaohongshuProfile?.display_name || name?.textContent?.trim() || null,
          avatar_url: xiaohongshuProfile?.avatar_url || avatar?.src || null,
        };
      }
      case 'douyin': {
        const name = document.querySelector('[data-e2e="user-info"] h1, [data-e2e="user-info"] h2');
        return { ...douyinProfile, username: douyinProfile?.username || username,
          profile_id: username, display_name: douyinProfile?.display_name || name?.textContent?.trim() || null };
      }
      case 'weibo': return getWeiboProfile(username);
      case 'bilibili': return getBilibiliProfile(username);
      default:         return { username };
    }
  }

  function debouncedScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      const found = scanDOM();
      if (found > 0) {
        console.log('[ProfileDownloader] +' + found + ' new media items (total: ' + accumulatedMedia.length + ')');
      }
      scanTimer = null;
    }, 300);
  }

  // ===== MutationObserver =====

  function startObserver() {
    if (observer) observer.disconnect();
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.addedNodes.length > 0) {
          debouncedScan();
          break;
        }
      }
    });
    // SPA navigation can replace the entire main element.
    const targetNode = document.documentElement;
    observer.observe(targetNode, { childList: true, subtree: true });
    console.log('[ProfileDownloader] Observer watching for new media on ' + platform);
  }

  // ===== Init =====

  function init() {
    platform = detectPlatform();
    if (!platform) return;
    profileHasChanged = !isProfilePage();

    // Set up page-context message listener (for JS runtime data)
    setupPageMessageListener();

    // Re-scan browser history navigation; DOM observation covers SPA rendering.
    window.addEventListener('popstate', debouncedScan);
    window.addEventListener('hashchange', debouncedScan);

    // Initial full scan
    const initial = scanDOM();
    console.log('[ProfileDownloader] Initial scan: ' + initial + ' items found');

    // Start watching for new content
    startObserver();
  }

  // ===== Message Handler =====

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'releasePreparedBlob') {
      preparedBlobUrls.delete(request.url);
      window.postMessage({ source: 'profile-downloader', type: `${pagePlatform()}-revoke-blob`, blobUrl: request.url }, '*');
      sendResponse({ success: true });
    } else if (request.action === 'validatePreparedBlob') {
      sendResponse({ valid: preparedBlobUrls.has(request.url) });
    } else if (request.action === 'extractMedia') {
      if (!platform) {
        sendResponse({ error: t('unsupportedPlatform') });
        return false;
      }
      (async () => {
        try {
        scanDOM();
        if (platform === 'tiktok' && tiktokResolutionTasks.size > 0) {
          await Promise.race([
            Promise.allSettled(Array.from(tiktokResolutionTasks.values())),
            new Promise((resolve) => setTimeout(resolve, 12000)),
          ]);
          scanDOM();
        }
        const seen = new Set();
        const deduped = accumulatedMedia.filter((m) => {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
          return true;
        });
        accumulatedMedia = deduped;
        sendResponse({
          platform,
          media: platform === 'douyin'
            ? accumulatedMedia.map(item => ({ ...item, username: douyinProfile?.username || extractUsername(), display_name: getProfileInfo().display_name }))
            : platform === 'kuaishou'
            ? accumulatedMedia.map(item => ({ ...item, display_name: kuaishouProfile?.display_name || null }))
            : platform === 'xiaohongshu'
            ? accumulatedMedia.map(item => ({ ...item, username: xiaohongshuProfile?.username || extractUsername(), display_name: getProfileInfo().display_name }))
            : platform === 'tiktok'
            ? accumulatedMedia.map(item => ({ ...item, display_name: getProfileInfo().display_name || null }))
            : accumulatedMedia,
          username: extractUsername(),
          profileInfo: getProfileInfo(),
          totalScanned: accumulatedMedia.length,
        });
        } catch (err) {
          console.error('[ProfileDownloader] Extraction error:', err);
          sendResponse({ error: err.message || t('extractionFailed') });
        }
      })();
    } else if (request.action === 'downloadTikTokBatch'
        || (platform === 'douyin' && request.action === 'downloadDouyinBatch')
        || (platform === 'kuaishou' && request.action === 'downloadKuaishouBatch')
        || (platform === 'xiaohongshu' && request.action === 'downloadXiaohongshuBatch')) {
      downloadTikTokBatch(Array.isArray(request.items) ? request.items : [])
        .then(sendResponse)
        .catch((err) => sendResponse({ success: false, error: err.message }));
    } else if (request.action === 'downloadOnlyFansBatch') {
      downloadOnlyFansBatch(Array.isArray(request.items) ? request.items : [])
        .then(sendResponse)
        .catch((err) => sendResponse({ success: false, error: err.message }));
    }
    return true;
  });

  // Start
  init();
})();
