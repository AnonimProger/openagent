import test from 'node:test';
import assert from 'node:assert/strict';

import * as apiShared from '../functions/api/_shared.js';
import * as finalShared from '../functions/api/final/_shared.js';
import * as media from '../functions/api/final/media.js';

const ENV = {
  ADMIN_SECRET: 'test-secret',
  GITHUB_OWNER: 'org',
  GITHUB_REPO: 'repo',
  GITHUB_BRANCH: 'main'
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('requireAuth accepts only the configured bearer secret', async () => {
  const okRequest = new Request('https://example.test/api/status', {
    headers: { Authorization: `Bearer ${ENV.ADMIN_SECRET}` }
  });
  assert.equal(apiShared.requireAuth(okRequest, ENV), null);

  for (const header of [null, 'Bearer wrong', `Basic ${ENV.ADMIN_SECRET}`, '']) {
    const headers = header == null ? {} : { Authorization: header };
    const res = apiShared.requireAuth(new Request('https://example.test/api/status', { headers }), ENV);
    assert.ok(res, `expected rejection for ${JSON.stringify(header)}`);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'Неверный пароль');
  }

  const noSecret = apiShared.requireAuth(okRequest, { ...ENV, ADMIN_SECRET: '' });
  assert.equal(noSecret.status, 401);
  assert.equal(apiShared.timingSafeEqual('same', 'same'), true);
  assert.equal(apiShared.timingSafeEqual('same', 'different'), false);
});

test('parseCookies survives malformed percent escapes and keeps other cookies', async () => {
  const parsed = finalShared.parseCookies('good=one; broken=%E0%A4%A; final_session=a%2Eb; novalue; empty=');
  assert.equal(parsed.good, 'one');
  assert.equal(parsed.broken, '%E0%A4%A');
  assert.equal(parsed.final_session, 'a.b');
  assert.equal(parsed.empty, '');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'novalue'), false);

  const session = await finalShared.getSession(
    new Request('https://example.test/api/final/auth', { headers: { Cookie: 'final_session=%E0%A4%A' } }),
    ENV
  );
  assert.equal(session.authenticated, false);
});

test('final session tokens reject tampering, expiry and wrong secrets', async () => {
  const now = Math.floor(Date.parse('2026-12-30T10:00:00.000Z') / 1000);
  const created = await finalShared.createSessionToken(ENV, now);
  assert.match(created.token, /^\d+\./);
  assert.equal((await finalShared.verifySessionToken(created.token, ENV, now + 60)).ok, true);
  assert.equal((await finalShared.verifySessionToken(created.token, ENV, now + finalShared.SESSION_TTL_SECONDS + 1)).ok, false);
  assert.equal((await finalShared.verifySessionToken(`${created.token}0`, ENV, now + 60)).ok, false);
  assert.equal((await finalShared.verifySessionToken(created.token, { ADMIN_SECRET: 'other' }, now + 60)).ok, false);
  assert.equal((await finalShared.verifySessionToken('not-a-token', ENV, now)).ok, false);

  const cookie = finalShared.sessionCookieHeader(created.token, created.maxAge);
  assert.match(cookie, /^final_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, new RegExp(`Max-Age=${finalShared.SESSION_TTL_SECONDS}`));
  assert.equal(finalShared.timingSafeEqual, apiShared.timingSafeEqual);
});

test('mediaLimitsForMime rejects MIME/extension mismatches and generic types', () => {
  assert.deepEqual(finalShared.mediaLimitsForMime('image/png', 'photo.png'), {
    kind: 'image',
    maxBytes: finalShared.MEDIA_MAX_IMAGE_BYTES,
    mime: 'image/png'
  });
  assert.equal(finalShared.mediaLimitsForMime('IMAGE/JPG; charset=binary', 'photo.jpg').mime, 'image/jpeg');
  assert.equal(finalShared.mediaLimitsForMime('video/quicktime', 'clip.mov').kind, 'video');
  assert.equal(finalShared.mediaLimitsForMime('application/octet-stream', 'photo.webp').mime, 'image/webp');
  assert.equal(finalShared.mediaLimitsForMime('', 'clip.WEBM').mime, 'video/webm');

  assert.equal(finalShared.mediaLimitsForMime('text/html', 'photo.png'), null);
  assert.equal(finalShared.mediaLimitsForMime('application/javascript', 'clip.mp4'), null);
  assert.equal(finalShared.mediaLimitsForMime('image/svg+xml', 'icon.svg'), null);
  assert.equal(finalShared.mediaLimitsForMime('image/gif', 'anim.gif'), null);
  assert.equal(finalShared.mediaLimitsForMime('', 'png'), null);
  assert.equal(finalShared.mediaLimitsForMime('image/png', 'photo.exe').mime, 'image/png');
});

test('media upload rejects a disguised content type before touching GitHub', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('GitHub must not be called for rejected media');
  };
  try {
    const token = (await finalShared.createSessionToken(ENV)).token;
    const payload = Buffer.from('<script>alert(1)</script>', 'utf8').toString('base64');
    const res = await media.onRequestPost({
      request: new Request('https://example.test/api/final/media', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `final_session=${token}`
        },
        body: JSON.stringify({ filename: 'evil.png', mime: 'text/html', data_base64: payload })
      }),
      env: ENV
    });
    assert.equal(res.status, 415);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('media proxy serves unsafe stored MIME as an attachment and canonical media inline', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const token = (await finalShared.createSessionToken(ENV)).token;
    const callProxy = async (contentType, filename) => {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({ id: 123, name: filename, content_type: contentType, size: 9 });
        }
        return new Response('media-body', { status: 200, headers: { 'Content-Type': contentType } });
      };
      return media.onRequestGet({
        request: new Request('https://example.test/api/final/media?asset_id=123', {
          headers: { Cookie: `final_session=${token}` }
        }),
        env: ENV
      });
    };

    const unsafe = await callProxy('text/html', 'evil.png');
    assert.equal(unsafe.status, 200);
    assert.equal(unsafe.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(unsafe.headers.get('Content-Disposition'), 'attachment; filename="evil.png"');
    assert.equal(unsafe.headers.get('X-Content-Type-Options'), 'nosniff');

    const safe = await callProxy('image/png', 'photo.png');
    assert.equal(safe.status, 200);
    assert.equal(safe.headers.get('Content-Type'), 'image/png');
    assert.equal(safe.headers.get('Content-Disposition'), 'inline; filename="photo.png"');
    await safe.arrayBuffer();
    await unsafe.arrayBuffer();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
