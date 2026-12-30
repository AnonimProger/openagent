import {
  json,
  requireSession,
  readBody,
  repoApi,
  githubHeaders,
  owner,
  repo,
  base64ToBytes,
  bytesToBase64,
  mediaLimitsForMime,
  loadPanelStore,
  MEDIA_RELEASE_TAG,
  MEDIA_ORPHAN_DAYS
} from './_shared.js';

function extensionFor(filename, mime) {
  const raw = String(filename || '').toLowerCase();
  const dot = raw.lastIndexOf('.');
  if (dot >= 0 && dot < raw.length - 1) {
    const ext = raw.slice(dot + 1).replace(/[^a-z0-9]/g, '');
    if (ext && ext.length <= 6) return ext;
  }
  const map = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm'
  };
  return map[String(mime || '').toLowerCase()] || 'bin';
}

function safeFilename(name, mime) {
  const base = String(name || 'media').split(/[\\/]/).pop() || 'media';
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'media';
  if (cleaned.toLowerCase().endsWith(`.${extensionFor(base, mime)}`)) return cleaned;
  return `${cleaned}.${extensionFor(base, mime)}`;
}

async function getOrCreateVaultRelease(env) {
  const tag = MEDIA_RELEASE_TAG;
  const lookup = await fetch(`${repoApi(env)}/releases/tags/${encodeURIComponent(tag)}`, {
    headers: githubHeaders(env)
  });
  if (lookup.ok) {
    const release = await lookup.json();
    if (release && release.id) return release;
  } else if (lookup.status !== 404) {
    const detail = await lookup.text();
    throw new Error(`GitHub Releases API ${lookup.status}: ${detail.slice(0, 220)}`);
  }
  const created = await fetch(`${repoApi(env)}/releases`, {
    method: 'POST',
    headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      tag_name: tag,
      name: 'FinAl media vault (draft, private)',
      body: 'Private draft release for FinAl Studio media. Assets older than 14 days without references are cleaned automatically.',
      draft: true,
      prerelease: true
    })
  });
  if (!created.ok) {
    const detail = await created.text();
    throw new Error(`GitHub Releases API ${created.status}: ${detail.slice(0, 220)}`);
  }
  return created.json();
}

async function listReleaseAssets(env, releaseId) {
  const res = await fetch(`${repoApi(env)}/releases/${releaseId}/assets?per_page=100`, {
    headers: githubHeaders(env)
  });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

function referencedAssetIds(store) {
  const ids = new Set();
  for (const item of (store && store.items) || []) {
    if (!item || typeof item !== 'object') continue;
    const media = item.media && typeof item.media === 'object' ? item.media : {};
    const id = media.asset_id || media.assetId;
    if (id != null && String(id).trim()) ids.add(String(id).trim());
  }
  return ids;
}

async function cleanupOrphanAssets(env, releaseId, keepId = null) {
  const removed = [];
  try {
    const store = await loadPanelStore(env);
    const referenced = referencedAssetIds(store);
    if (keepId != null) referenced.add(String(keepId));
    const assets = await listReleaseAssets(env, releaseId);
    const nowMs = Date.now();
    const maxAgeMs = MEDIA_ORPHAN_DAYS * 24 * 3600 * 1000;
    for (const asset of assets) {
      if (!asset || asset.id == null) continue;
      if (referenced.has(String(asset.id))) continue;
      const createdMs = new Date(asset.created_at || 0).getTime();
      if (!Number.isFinite(createdMs) || nowMs - createdMs <= maxAgeMs) continue;
      const del = await fetch(`${repoApi(env)}/releases/assets/${asset.id}`, {
        method: 'DELETE',
        headers: githubHeaders(env)
      });
      if (del.ok || del.status === 204 || del.status === 404) removed.push(asset.id);
    }
  } catch (e) {
    // Cleanup is best-effort and must never block uploads.
  }
  return removed;
}

function decodeUpload(body) {
  if (!body || typeof body !== 'object') return null;
  const dataBase64 = body.data_base64 || body.dataBase64 || body.base64 || '';
  const dataUrl = body.data_url || body.dataUrl || '';
  const filename = String(body.filename || body.name || body.fileName || 'media');
  let mime = String(body.mime || body.type || body.contentType || body.content_type || '').trim();
  if (mime === 'image' || mime === 'video') mime = '';
  let raw = dataBase64;
  if (!raw && typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
    const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
    if (match && match[2]) {
      mime = mime || String(match[1] || '');
      raw = match[3];
    }
  }
  if (!raw && typeof body.bytes === 'string') raw = body.bytes;
  if (!raw) return null;
  mime = mime.toLowerCase();
  if (!mime || mime === 'application/octet-stream') {
    const ext = filename.toLowerCase().split('.').pop();
    const guess = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      mp4: 'video/mp4',
      mov: 'video/quicktime',
      webm: 'video/webm'
    };
    if (guess[ext]) mime = guess[ext];
  }
  let bytes;
  try {
    bytes = base64ToBytes(raw);
  } catch (e) {
    return null;
  }
  return { bytes, mime, filename };
}

export async function onRequestUpload(context) {
  const { request, env } = context;
  const unauthorized = await requireSession(request, env);
  if (unauthorized) return unauthorized;
  try {
    const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
    let upload = null;
    let cleanupOnly = false;
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('file') || form.get('media');
      if (file && typeof file === 'object' && typeof file.arrayBuffer === 'function') {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const filename = String(file.name || form.get('filename') || 'media');
        let mime = String(file.type || form.get('mime') || '').toLowerCase();
        if (!mime || mime === 'application/octet-stream') {
          const probe = decodeUpload({ filename, mime: '', data_base64: bytesToBase64(bytes) });
          mime = probe ? probe.mime : mime;
        }
        upload = { bytes, mime, filename };
      }
    } else {
      const body = await readBody(request);
      if (body && (body.action === 'cleanup' || body.cleanup === true)) {
        cleanupOnly = true;
      } else {
        upload = decodeUpload(body);
      }
    }

    if (cleanupOnly) {
      const release = await getOrCreateVaultRelease(env);
      const removed = await cleanupOrphanAssets(env, release.id);
      return json({ ok: true, cleanup: { removed, maxAgeDays: MEDIA_ORPHAN_DAYS } }, 200);
    }
    if (!upload || !upload.bytes || !upload.bytes.length) {
      return json({ ok: false, error: 'No media payload (expected base64 data_url/data_base64 or multipart file)' }, 400);
    }
    const limits = mediaLimitsForMime(upload.mime, upload.filename);
    if (!limits) {
      return json(
        { ok: false, error: 'Unsupported media type. Allowed: JPG/PNG/WEBP and MP4/MOV/WEBM' },
        415
      );
    }
    if (upload.bytes.length > limits.maxBytes) {
      const maxMb = Math.round(limits.maxBytes / (1024 * 1024));
      return json({ ok: false, error: `Media is too large (max ${maxMb} MB for ${limits.kind})` }, 413);
    }
    // Store only the canonical whitelisted MIME type, never the raw client value.
    upload.mime = limits.mime;

    const release = await getOrCreateVaultRelease(env);
    const assetName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeFilename(upload.filename, upload.mime)}`;
    const uploadUrl = `https://uploads.github.com/repos/${owner(env)}/${repo(env)}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`;
    const uploaded = await fetch(uploadUrl, {
      method: 'POST',
      headers: githubHeaders(env, {
        'Content-Type': upload.mime,
        'Content-Length': String(upload.bytes.length)
      }),
      body: upload.bytes
    });
    if (!uploaded.ok) {
      const detail = await uploaded.text();
      return json({ ok: false, error: `GitHub asset upload ${uploaded.status}: ${detail.slice(0, 240)}` }, 502);
    }
    const asset = await uploaded.json();
    const assetId = asset.id;
    const url = `/api/final/media?asset_id=${encodeURIComponent(String(assetId))}`;
    const removed = await cleanupOrphanAssets(env, release.id, assetId);
    return json(
      {
        ok: true,
        asset_id: assetId,
        id: assetId,
        name: upload.filename,
        asset_name: asset.name || assetName,
        mime: upload.mime,
        type: limits.kind === 'video' ? 'video' : 'image',
        size: upload.bytes.length,
        url,
        preview: url,
        release_id: release.id,
        cleanup: { removed, maxAgeDays: MEDIA_ORPHAN_DAYS }
      },
      200
    );
  } catch (error) {
    return json({ ok: false, error: error && error.message ? error.message : 'Media upload failed' }, 502);
  }
}

export async function onRequestGet({ request, env }) {
  const unauthorized = await requireSession(request, env);
  if (unauthorized) return unauthorized;
  try {
    const url = new URL(request.url);
    const assetId = String(url.searchParams.get('asset_id') || url.searchParams.get('id') || '').trim();
    if (!assetId || !/^\d+$/.test(assetId)) {
      return json({ ok: false, error: 'asset_id is required' }, 400);
    }
    const metaRes = await fetch(`${repoApi(env)}/releases/assets/${assetId}`, {
      headers: githubHeaders(env)
    });
    if (metaRes.status === 404) {
      return json({ ok: false, error: 'Media asset not found' }, 404);
    }
    if (!metaRes.ok) {
      const detail = await metaRes.text();
      return json({ ok: false, error: `GitHub asset API ${metaRes.status}: ${detail.slice(0, 200)}` }, 502);
    }
    const meta = await metaRes.json();
    const filename = String(meta.name || `asset-${assetId}`);
    const storedMime = String(meta.content_type || meta.mime_type || '');
    const limits = mediaLimitsForMime(storedMime, filename);
    // Existing vault assets might have been uploaded with a non-media MIME
    // type. Never echo it back inline: fall back to a safe attachment download.
    const mime = limits ? limits.mime : 'application/octet-stream';
    const inline = Boolean(limits);
    const safeFilenameValue = filename.replace(/[\u0000-\u001f\u007f"\\]/g, '_');
    const rangeHeader = request.headers.get('Range') || request.headers.get('range') || '';
    const baseHeaders = {
      Accept: 'application/octet-stream',
      ...(rangeHeader ? { Range: rangeHeader } : {})
    };
    let upstream = await fetch(`${repoApi(env)}/releases/assets/${assetId}`, {
      headers: { ...githubHeaders(env), ...baseHeaders },
      redirect: 'manual'
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('Location') || upstream.headers.get('location');
      if (location) {
        upstream = await fetch(location, {
          headers: rangeHeader ? { Range: rangeHeader } : {},
          redirect: 'follow'
        });
      }
    }
    if (!upstream.ok && upstream.status !== 206) {
      return json({ ok: false, error: `Media upstream error ${upstream.status}` }, 502);
    }
    const headers = new Headers();
    headers.set('Content-Type', mime);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', 'private, max-age=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeFilenameValue}"`);

    if (upstream.status === 206) {
      const contentRange = upstream.headers.get('Content-Range') || upstream.headers.get('content-range');
      const contentLength = upstream.headers.get('Content-Length') || upstream.headers.get('content-length');
      if (contentRange) headers.set('Content-Range', contentRange);
      if (contentLength) headers.set('Content-Length', contentLength);
      return new Response(upstream.body, { status: 206, headers });
    }

    const total = Number(meta.size || 0) || null;
    if (rangeHeader && /^bytes=/.test(rangeHeader)) {
      const buffer = new Uint8Array(await upstream.arrayBuffer());
      const length = buffer.length;
      const spec = rangeHeader.slice(6).split(',')[0].trim();
      const [startRaw, endRaw] = spec.split('-');
      let start;
      let end;
      if (startRaw === '') {
        const suffix = Number(endRaw);
        start = Math.max(0, length - suffix);
        end = length - 1;
      } else {
        start = Number(startRaw);
        end = endRaw === '' || endRaw == null ? length - 1 : Number(endRaw);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= length || end < start) {
        headers.set('Content-Range', `bytes */${total || length}`);
        return new Response('', { status: 416, headers });
      }
      end = Math.min(end, length - 1);
      const slice = buffer.slice(start, end + 1);
      headers.set('Content-Range', `bytes ${start}-${end}/${total || length}`);
      headers.set('Content-Length', String(slice.length));
      return new Response(slice, { status: 206, headers });
    }

    if (total) headers.set('Content-Length', String(total));
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    return json({ ok: false, error: error && error.message ? error.message : 'Media proxy failed' }, 502);
  }
}

export async function onRequestPost(context) {
  return onRequestUpload(context);
}

export async function onRequest(context) {
  if (context.request.method === 'GET' || context.request.method === 'HEAD') {
    return onRequestGet(context);
  }
  if (context.request.method === 'POST') {
    return onRequestPost(context);
  }
  return json({ ok: false, error: 'Method Not Allowed' }, 405);
}
