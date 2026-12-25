import {
  json,
  readBody,
  timingSafeEqual,
  sessionSecret,
  createSessionToken,
  getSession,
  sessionCookieHeader,
  SESSION_TTL_SECONDS
} from './_shared.js';

function jsonWithCookie(data, status, cookie) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': cookie
    }
  });
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session.authenticated) {
    return json({ authenticated: false }, 200);
  }
  return json({ authenticated: true, expiresAt: session.expiresAt, ttlSeconds: SESSION_TTL_SECONDS }, 200);
}

export async function onRequestPost({ request, env }) {
  let body = null;
  try {
    body = await request.json();
  } catch (e) {
    body = null;
  }
  if (body && typeof body === 'object' && body.logout === true) {
    return jsonWithCookie({ ok: true, authenticated: false }, 200, sessionCookieHeader('', 0));
  }
  const password = body && typeof body === 'object'
    ? String(body.password != null ? body.password : body.secret != null ? body.secret : '').trim()
    : '';
  if (!password) {
    return json({ error: 'Password is required' }, 400);
  }
  const secret = sessionSecret(env);
  if (!secret) {
    return json({ error: 'ADMIN_SECRET is not configured' }, 503);
  }
  if (!timingSafeEqual(password, secret)) {
    return json({ error: 'Invalid password' }, 401);
  }
  try {
    const session = await createSessionToken(env);
    return jsonWithCookie(
      { ok: true, authenticated: true, expiresAt: session.expiresAt, ttlSeconds: SESSION_TTL_SECONDS },
      200,
      sessionCookieHeader(session.token, session.maxAge)
    );
  } catch (e) {
    return json({ error: 'Unable to create session' }, 500);
  }
}

export async function onRequestDelete() {
  return jsonWithCookie({ ok: true, authenticated: false }, 200, sessionCookieHeader('', 0));
}
