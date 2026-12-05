import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createServiceAccountJwt,
  getAccessToken,
  runPublish,
} from '../scripts/publish-cws.mjs';

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeTempZip() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cws-test-'));
  const zipPath = path.join(dir, 'ext.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04fake-zip-content'));
  return { dir, zipPath };
}

test('createServiceAccountJwt produces a valid RS256 JWT for CWS scope', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwt = createServiceAccountJwt({
    client_email: 'publisher@example.iam.gserviceaccount.com',
    private_key: pem,
  }, 1700000000);

  const [headerB64, payloadB64, sigB64] = jwt.split('.');
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));

  assert.equal(header.alg, 'RS256');
  assert.equal(payload.iss, 'publisher@example.iam.gserviceaccount.com');
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/chromewebstore');
  assert.equal(payload.iat, 1700000000);
  assert.equal(payload.exp, 1700003600);

  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  assert.equal(ok, true);
});

test('getAccessToken exchanges OAuth2 refresh token', async () => {
  const calls = [];
  const token = await getAccessToken({
    CWS_CLIENT_ID: 'cid',
    CWS_CLIENT_SECRET: 'csec',
    CWS_REFRESH_TOKEN: 'rtok',
  }, async (url, init) => {
    calls.push({ url, body: init.body.toString() });
    return makeResponse(200, { access_token: 'tok-oauth' });
  });

  assert.equal(token, 'tok-oauth');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.match(calls[0].body, /grant_type=refresh_token/);
  assert.match(calls[0].body, /refresh_token=rtok/);
});

test('runPublish polls async upload until SUCCEEDED and submits for review', async () => {
  const { dir, zipPath } = makeTempZip();
  const calls = [];
  let statusChecks = 0;

  try {
    const result = await runPublish({
      zipPath,
      env: {
        CWS_PUBLISHER_ID: 'pub-123',
        CWS_EXTENSION_ID: 'ext-456',
        CWS_CLIENT_ID: 'cid',
        CWS_CLIENT_SECRET: 'csec',
        CWS_REFRESH_TOKEN: 'rtok',
        CWS_PUBLISH_TYPE: 'DEFAULT_PUBLISH',
      },
      sleep: async () => {},
      log: () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        if (url === 'https://oauth2.googleapis.com/token') {
          return makeResponse(200, { access_token: 'tok-1' });
        }
        if (url.endsWith(':upload')) {
          return makeResponse(200, { uploadState: 'IN_PROGRESS', crxVersion: '1.0.4' });
        }
        if (url.endsWith(':fetchStatus')) {
          statusChecks++;
          return makeResponse(200, {
            lastAsyncUploadState: statusChecks < 2 ? 'IN_PROGRESS' : 'SUCCEEDED',
          });
        }
        if (url.endsWith(':publish')) {
          return makeResponse(200, { state: 'PENDING_REVIEW' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(statusChecks, 2);
    assert.equal(result.publishResult.state, 'PENDING_REVIEW');
    assert.equal(calls[1].url, 'https://chromewebstore.googleapis.com/upload/v2/publishers/pub-123/items/ext-456:upload');
    assert.equal(calls[4].url, 'https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/ext-456:publish');
    assert.equal(calls[4].body, JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runPublish skips publish step when CWS_PUBLISH_TYPE is UPLOAD_ONLY', async () => {
  const { dir, zipPath } = makeTempZip();
  const urls = [];

  try {
    const result = await runPublish({
      zipPath,
      env: {
        CWS_PUBLISHER_ID: 'pub-123',
        CWS_EXTENSION_ID: 'ext-456',
        CWS_CLIENT_ID: 'cid',
        CWS_CLIENT_SECRET: 'csec',
        CWS_REFRESH_TOKEN: 'rtok',
        CWS_PUBLISH_TYPE: 'UPLOAD_ONLY',
      },
      log: () => {},
      fetchImpl: async (url) => {
        urls.push(url);
        if (url === 'https://oauth2.googleapis.com/token') return makeResponse(200, { access_token: 'tok-1' });
        if (url.endsWith(':upload')) return makeResponse(200, { uploadState: 'SUCCEEDED', crxVersion: '1.0.4' });
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(result.publishResult, null);
    assert.equal(urls.some((u) => u.endsWith(':publish')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runPublish throws when upload state is FAILED and does not call publish', async () => {
  const { dir, zipPath } = makeTempZip();
  let publishCalled = false;

  try {
    await assert.rejects(
      () => runPublish({
        zipPath,
        env: {
          CWS_PUBLISHER_ID: 'pub-123',
          CWS_EXTENSION_ID: 'ext-456',
          CWS_CLIENT_ID: 'cid',
          CWS_CLIENT_SECRET: 'csec',
          CWS_REFRESH_TOKEN: 'rtok',
        },
        log: () => {},
        fetchImpl: async (url) => {
          if (url === 'https://oauth2.googleapis.com/token') return makeResponse(200, { access_token: 'tok-1' });
          if (url.endsWith(':upload')) return makeResponse(200, { uploadState: 'FAILED' });
          if (url.endsWith(':publish')) publishCalled = true;
          return makeResponse(200, {});
        },
      }),
      /did not succeed \(state=FAILED\)/,
    );
    assert.equal(publishCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
