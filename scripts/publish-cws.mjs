#!/usr/bin/env node
/**
 * Upload and optionally publish a Chrome extension ZIP via Chrome Web Store API v2.
 *
 * Authentication (supports either):
 *   1. Service Account (recommended):
 *      - CWS_SERVICE_ACCOUNT_KEY: JSON string of a Google service account key
 *   2. OAuth2 Refresh Token:
 *      - CWS_CLIENT_ID
 *      - CWS_CLIENT_SECRET
 *      - CWS_REFRESH_TOKEN
 *
 * Target identifiers:
 *   - CWS_PUBLISHER_ID
 *   - CWS_EXTENSION_ID
 *
 * Options:
 *   - CWS_PUBLISH_TYPE: DEFAULT_PUBLISH (default) | STAGED_PUBLISH | UPLOAD_ONLY
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const UPLOAD_BASE = 'https://chromewebstore.googleapis.com/upload/v2';
const API_BASE = 'https://chromewebstore.googleapis.com/v2';

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function createServiceAccountJwt(serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
  const tokenUri = serviceAccount.token_uri || DEFAULT_TOKEN_URI;
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: CWS_SCOPE,
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), serviceAccount.private_key);
  return `${signingInput}.${base64Url(signature)}`;
}

async function parseJsonResponse(response, label) {
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    const detail = data ? JSON.stringify(data) : response.statusText;
    throw new Error(`${label} failed (${response.status}): ${detail}`);
  }
  return data || {};
}

export async function getAccessToken(env, fetchImpl = fetch) {
  if (env.CWS_SERVICE_ACCOUNT_KEY) {
    const sa = typeof env.CWS_SERVICE_ACCOUNT_KEY === 'string'
      ? JSON.parse(env.CWS_SERVICE_ACCOUNT_KEY)
      : env.CWS_SERVICE_ACCOUNT_KEY;
    if (!sa?.client_email || !sa?.private_key) {
      throw new Error('CWS_SERVICE_ACCOUNT_KEY is missing client_email or private_key');
    }
    const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI;
    const assertion = createServiceAccountJwt(sa);
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const res = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = await parseJsonResponse(res, 'Service account token exchange');
    if (!data.access_token) throw new Error('Token response did not include access_token');
    return data.access_token;
  }

  if (env.CWS_CLIENT_ID && env.CWS_CLIENT_SECRET && env.CWS_REFRESH_TOKEN) {
    const body = new URLSearchParams({
      client_id: env.CWS_CLIENT_ID,
      client_secret: env.CWS_CLIENT_SECRET,
      refresh_token: env.CWS_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    });
    const res = await fetchImpl(DEFAULT_TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = await parseJsonResponse(res, 'OAuth2 token refresh');
    if (!data.access_token) throw new Error('Token response did not include access_token');
    return data.access_token;
  }

  throw new Error(
    'Missing Chrome Web Store credentials. Provide CWS_SERVICE_ACCOUNT_KEY or '
    + 'CWS_CLIENT_ID + CWS_CLIENT_SECRET + CWS_REFRESH_TOKEN.'
  );
}

export async function uploadPackage({ publisherId, extensionId, zipBuffer, token }, fetchImpl = fetch) {
  const url = `${UPLOAD_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:upload`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/zip',
    },
    body: zipBuffer,
  });
  return parseJsonResponse(res, 'Chrome Web Store upload');
}

export async function fetchItemStatus({ publisherId, extensionId, token }, fetchImpl = fetch) {
  const url = `${API_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:fetchStatus`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseJsonResponse(res, 'Chrome Web Store fetchStatus');
}

export async function waitForUpload({
  publisherId,
  extensionId,
  token,
  initialState,
  pollIntervalMs = 5000,
  maxAttempts = 24,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}, fetchImpl = fetch) {
  let state = initialState;
  for (let attempt = 1; state === 'IN_PROGRESS' && attempt <= maxAttempts; attempt++) {
    await sleep(pollIntervalMs);
    const status = await fetchItemStatus({ publisherId, extensionId, token }, fetchImpl);
    state = status.lastAsyncUploadState || status.uploadState || state;
    if (state !== 'IN_PROGRESS') return { state, status };
  }
  return { state, status: null };
}

export async function publishItem({ publisherId, extensionId, token, publishType = 'DEFAULT_PUBLISH' }, fetchImpl = fetch) {
  const url = `${API_BASE}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:publish`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType }),
  });
  return parseJsonResponse(res, 'Chrome Web Store publish');
}

export async function runPublish({
  zipPath,
  env = process.env,
  fetchImpl = fetch,
  pollIntervalMs = 5000,
  maxAttempts = 24,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}) {
  if (!zipPath) throw new Error('Usage: publish-cws.mjs <path-to-extension.zip>');
  const publisherId = (env.CWS_PUBLISHER_ID || '').trim();
  const extensionId = (env.CWS_EXTENSION_ID || '').trim();
  const publishType = (env.CWS_PUBLISH_TYPE || 'DEFAULT_PUBLISH').trim();

  if (!publisherId) throw new Error('Missing CWS_PUBLISHER_ID');
  if (!extensionId) throw new Error('Missing CWS_EXTENSION_ID');
  if (!['DEFAULT_PUBLISH', 'STAGED_PUBLISH', 'UPLOAD_ONLY'].includes(publishType)) {
    throw new Error(`Unsupported CWS_PUBLISH_TYPE: ${publishType}`);
  }

  const zipBuffer = fs.readFileSync(zipPath);
  const token = await getAccessToken(env, fetchImpl);

  log(`Uploading ${zipPath} (${zipBuffer.length} bytes) to item ${extensionId}...`);
  const uploadResult = await uploadPackage({ publisherId, extensionId, zipBuffer, token }, fetchImpl);
  log(`Upload response: state=${uploadResult.uploadState || 'unknown'}, crxVersion=${uploadResult.crxVersion || 'unknown'}`);

  let finalState = uploadResult.uploadState;
  if (finalState === 'IN_PROGRESS') {
    log('Upload is processing asynchronously; polling fetchStatus...');
    const waited = await waitForUpload({
      publisherId,
      extensionId,
      token,
      initialState: finalState,
      pollIntervalMs,
      maxAttempts,
      sleep,
    }, fetchImpl);
    finalState = waited.state;
    log(`Async upload finished with state=${finalState}`);
  }

  if (finalState && finalState !== 'SUCCEEDED') {
    throw new Error(`Chrome Web Store upload did not succeed (state=${finalState})`);
  }

  if (publishType === 'UPLOAD_ONLY') {
    log('CWS_PUBLISH_TYPE=UPLOAD_ONLY; skipping publish submission.');
    return { uploadResult, publishResult: null };
  }

  log(`Submitting item ${extensionId} for review with publishType=${publishType}...`);
  const publishResult = await publishItem({ publisherId, extensionId, token, publishType }, fetchImpl);
  log(`Publish response: state=${publishResult.state || 'unknown'}`);
  return { uploadResult, publishResult };
}

let isMain = false;
if (process.argv[1]) {
  try {
    isMain = fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
  } catch (_) {
    isMain = false;
  }
}
if (isMain) {
  runPublish({ zipPath: process.argv[2] }).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
