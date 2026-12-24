// FinAl moderation + invite attribution Worker for @openfinalbot
// Handles: one-click draft approval from FinAlTesting -> @StonksFinAl,
// asymmetric timeout policy, cached Telegram file_id reuse, invite-link
// attribution via chat_member updates.
//
// Bindings (wrangler.toml):
//   KV  DRAFTS
// Secrets / vars:
//   TG_BOT_TOKEN, WEBHOOK_SECRET, MODERATION_SECRET, ADMIN_TG_USER_IDS,
//   TG_TEST_CHANNEL_ID, TG_MAIN_CHANNEL_ID, TG_ADMIN_CHAT_ID,
//   GITHUB_REPO, GITHUB_TOKEN
// Cron Trigger: every 15 minutes (see wrangler.toml).

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CANCEL_MINUTES = 120;
const PUBLISH_MINUTES = 90;
const MAX_ATTEMPTS = 3;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const nowMs = () => Date.now();

function makeId(length = 8) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function tg(env, method, payload, files = null) {
  const url = `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`;
  let init;
  if (files) {
    const form = new FormData();
    for (const [key, value] of Object.entries(payload || {})) {
      if (value !== undefined && value !== null) form.append(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    for (const [field, file] of Object.entries(files)) {
      form.append(field, file.blob, file.name || "file");
    }
    init = { method: "POST", body: form };
  } else {
    init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload || {}),
    };
  }
  try {
    const response = await fetch(url, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok !== true) {
      return { ok: false, error: body.description || `HTTP ${response.status}`, body };
    }
    return { ok: true, result: body.result };
  } catch (error) {
    return { ok: false, error: `network:${error.name || "error"}` };
  }
}

function moderationKeyboard(id) {
  // Telegram Bot API 10.x semantic styles (success/primary/danger).
  // callback_data is limited to 64 UTF-8 bytes: 3-char prefix + ":" + 8-char id.
  return {
    inline_keyboard: [
      [
        { text: "Опубликовать", callback_data: `pub:${id}`, style: "success" },
        { text: "Перегенерировать", callback_data: `reg:${id}`, style: "primary" },
        { text: "Пропустить", callback_data: `skp:${id}`, style: "danger" },
      ],
      [{ text: "Только текст", callback_data: `txt:${id}` }],
    ],
  };
}

function bytesFromBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getPendingIndex(env) {
  const raw = await env.DRAFTS.get("pending_index");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function setPendingIndex(env, ids) {
  await env.DRAFTS.put("pending_index", JSON.stringify(ids.slice(0, 200)));
}

async function addPending(env, id) {
  const ids = await getPendingIndex(env);
  if (!ids.includes(id)) ids.push(id);
  await setPendingIndex(env, ids);
}

async function removePending(env, id) {
  const ids = await getPendingIndex(env);
  await setPendingIndex(env, ids.filter((item) => item !== id));
}

async function getDraft(env, id) {
  const raw = await env.DRAFTS.get(`draft:${id}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveDraft(env, draft) {
  await env.DRAFTS.put(`draft:${draft.id}`, JSON.stringify(draft));
}

function isAdmin(env, userId) {
  const ids = String(env.ADMIN_TG_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(String(userId));
}

function captionFor(draft, maxLen = 1024) {
  const html = String(draft.clean_html || "");
  if (html.length <= maxLen) return html;
  const cover = (draft.post && draft.post.cover) || {};
  const headline = String(cover.headline || draft.post?.topic_fingerprint || "FinAl").slice(0, 180);
  return `<b>${headline.replace(/[<>&]/g, "")}</b>\n@StonksFinAl`;
}

function plainTextLength(html) {
  return String(html || "").replace(/<[^>]+>/g, "").trim().length;
}

async function appendPreviewStatus(env, draft, note) {
  if (!draft.preview_message_id) return;
  const chatId = env.TG_TEST_CHANNEL_ID;
  const suffix = `\n\n<i>${note}</i>`;
  if (draft.media_type === "video") {
    await tg(env, "editMessageCaption", {
      chat_id: chatId,
      message_id: draft.preview_message_id,
      caption: captionFor(draft, 950) + suffix,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
  } else if (draft.media_type === "photo") {
    await tg(env, "editMessageCaption", {
      chat_id: chatId,
      message_id: draft.preview_message_id,
      caption: captionFor(draft, 950) + suffix,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
  } else {
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: draft.preview_message_id,
      text: String(draft.clean_html || draft.post?.post_html || note).slice(0, 3900) + suffix,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
  }
}

async function publishDraftToMain(env, draft, forceText = false) {
  const channel = env.TG_MAIN_CHANNEL_ID || "@StonksFinAl";
  const post = draft.post || {};
  const html = String(draft.clean_html || post.post_html || "");
  if (forceText || post.visual_format === "plain_text" || (!draft.media_file_id && !draft.media_type)) {
    return tg(env, "sendMessage", {
      chat_id: channel,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }
  if (post.visual_format === "poll") {
    const poll = post.poll || {};
    const options = (poll.options || []).map((o) => String(typeof o === "object" ? o.text : o).replace(/<[^>]+>/g, "").slice(0, 100)).filter(Boolean).slice(0, 12);
    const result = await tg(env, "sendPoll", {
      chat_id: channel,
      question: String(poll.question || "Ваш выбор").replace(/<[^>]+>/g, "").slice(0, 300),
      options,
      is_anonymous: true,
      allows_multiple_answers: Boolean(poll.allows_multiple_answers),
      ...(poll.hide_results_until_closes ? { hide_results_until_closes: true } : {}),
      ...(Number.isInteger(poll.open_period) ? { open_period: poll.open_period } : {}),
    });
    if (!result.ok) return result;
    if (plainTextLength(html) > 40) {
      await tg(env, "sendMessage", { chat_id: channel, text: html, parse_mode: "HTML" });
    }
    return result;
  }
  // Cached server-side file_id: no re-upload on approval.
  const method = draft.media_type === "video" ? "sendVideo" : "sendPhoto";
  const field = draft.media_type === "video" ? "video" : "photo";
  const caption = captionFor(draft, 1000);
  const result = await tg(env, method, {
    chat_id: channel,
    [field]: draft.media_file_id,
    caption,
    parse_mode: "HTML",
    ...(draft.media_type === "video" ? { supports_streaming: true } : {}),
  });
  if (!result.ok) return result;
  if (String(html).length > 1000) {
    const follow = await tg(env, "sendMessage", { chat_id: channel, text: html, parse_mode: "HTML" });
    if (!follow.ok) return follow;
  }
  return result;
}

async function dispatchGitHub(env, eventType, payload) {
  if (!env.GITHUB_REPO || !env.GITHUB_TOKEN) return;
  try {
    await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "FinAl-Moderation-Worker",
      },
      body: JSON.stringify({ event_type: eventType, client_payload: payload || {} }),
    });
  } catch {
    // dispatch is best-effort; draft state is already saved in KV
  }
}

async function notifyAdmin(env, text) {
  const chatId = env.TG_ADMIN_CHAT_ID;
  if (!chatId) return;
  await tg(env, "sendMessage", { chat_id: chatId, text: text.slice(0, 3900), parse_mode: "HTML" });
}

async function handleDraft(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!env.MODERATION_SECRET || !timingSafeEqual(token, env.MODERATION_SECRET)) {
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }
  const post = body.post || {};
  const cleanHtml = String(body.clean_html || post.post_html || "");
  if (!post || typeof post !== "object" || !cleanHtml) {
    return json({ ok: false, error: "post and clean_html required" }, 400);
  }
  const id = makeId(8);
  const cover = post.cover || {};
  const previewCaption = captionFor({ post, clean_html: cleanHtml }, 900)
    + `\n\n<i>Черновик ${id}. Опубликовать, перегенерировать, пропустить или отправить только текст.</i>`;
  let previewResult;
  let mediaType = null;
  let mediaFileId = null;
  if (body.media_base64) {
    const bytes = bytesFromBase64(body.media_base64);
    const mime = String(body.media_mime || "image/png");
    const name = String(body.media_name || (mime.includes("video") ? "cover.mp4" : "cover.png"));
    const blob = new Blob([bytes], { type: mime });
    const isVideo = mime.includes("video");
    previewResult = await tg(
      env,
      isVideo ? "sendVideo" : "sendPhoto",
      {
        chat_id: env.TG_TEST_CHANNEL_ID,
        caption: previewCaption,
        parse_mode: "HTML",
        reply_markup: moderationKeyboard(id),
        ...(isVideo ? { supports_streaming: true } : {}),
      },
      { [isVideo ? "video" : "photo"]: { blob, name } }
    );
    if (previewResult.ok) {
      mediaType = isVideo ? "video" : "photo";
      if (isVideo) {
        mediaFileId = previewResult.result.video?.file_id || null;
      } else {
        const sizes = previewResult.result.photo || [];
        mediaFileId = sizes.length ? sizes[sizes.length - 1].file_id : null;
      }
    }
  } else {
    previewResult = await tg(env, "sendMessage", {
      chat_id: env.TG_TEST_CHANNEL_ID,
      text: previewCaption.slice(0, 3900),
      parse_mode: "HTML",
      reply_markup: moderationKeyboard(id),
      disable_web_page_preview: true,
    });
  }
  if (!previewResult.ok) {
    return json({ ok: false, error: previewResult.error || "telegram preview failed" }, 502);
  }
  const draft = {
    id,
    post,
    clean_html: cleanHtml,
    status: "pending",
    created_at: nowMs(),
    attempts: 0,
    preview_message_id: previewResult.result.message_id,
    media_type: mediaType,
    media_file_id: mediaFileId,
    headline: String(cover.headline || post.topic_fingerprint || "").slice(0, 160),
    rubric: post.rubric || null,
    signal_score: Number(post.signal_score || 0),
    verifier_passed: post.verifier_passed !== false,
  };
  await saveDraft(env, draft);
  await addPending(env, id);
  return json({ ok: true, id });
}

async function handleCallback(env, update) {
  const callback = update.callback_query || {};
  const data = String(callback.data || "");
  const fromId = callback.from?.id;
  // Always confirm quickly (Telegram waits ~10-30 s) to stop the spinner.
  const answer = (text) =>
    tg(env, "answerCallbackQuery", { callback_query_id: callback.id, ...(text ? { text, show_alert: true } : {}) });
  if (!isAdmin(env, fromId)) {
    await answer("Недостаточно прав");
    return json({ ok: true });
  }
  const [prefix, id] = data.split(":");
  if (!prefix || !id || !["pub", "reg", "skp", "txt"].includes(prefix)) {
    await answer("Неизвестное действие");
    return json({ ok: true });
  }
  const draft = await getDraft(env, id);
  if (!draft) {
    await answer("Черновик не найден");
    return json({ ok: true });
  }
  if (draft.status !== "pending") {
    await answer("Черновик уже обработан");
    return json({ ok: true });
  }
  await answer("");

  if (prefix === "skp") {
    draft.status = "skipped";
    draft.closed_at = nowMs();
    await saveDraft(env, draft);
    await removePending(env, id);
    await appendPreviewStatus(env, draft, "Пропущено редактором");
    await dispatchGitHub(env, "final_skipped", { draft_id: id, rubric: draft.rubric });
    return json({ ok: true });
  }
  if (prefix === "reg") {
    draft.status = "regenerating";
    draft.closed_at = nowMs();
    await saveDraft(env, draft);
    await removePending(env, id);
    await appendPreviewStatus(env, draft, "Отправлено на перегенерацию");
    await dispatchGitHub(env, "final_regenerate", { draft_id: id, rubric: draft.rubric, headline: draft.headline });
    return json({ ok: true });
  }
  // pub or txt
  const result = await publishDraftToMain(env, draft, prefix === "txt");
  if (!result.ok) {
    draft.attempts = Number(draft.attempts || 0) + 1;
    await saveDraft(env, draft);
    await notifyAdmin(env, `FinAl: ошибка публикации черновика ${id}: ${result.error}`);
    return json({ ok: true });
  }
  draft.status = prefix === "txt" ? "published_text" : "published";
  draft.closed_at = nowMs();
  draft.published_at = nowMs();
  await saveDraft(env, draft);
  await removePending(env, id);
  await appendPreviewStatus(env, draft, prefix === "txt" ? "Опубликовано только текстом" : "Опубликовано в @StonksFinAl");
  await dispatchGitHub(env, "final_published", {
    draft_id: id,
    rubric: draft.rubric,
    headline: draft.headline,
    signal_score: draft.signal_score,
  });
  return json({ ok: true });
}

async function handleChatMember(env, update) {
  const memberUpdate = update.chat_member || update.my_chat_member;
  if (!memberUpdate) return;
  const chatId = memberUpdate.chat?.id;
  const user = memberUpdate.new_chat_member?.user || memberUpdate.from || {};
  const userId = user.id;
  if (!chatId || !userId) return;
  const status = memberUpdate.new_chat_member?.status;
  const key = `member:${chatId}:${userId}`;
  if (["member", "administrator", "creator"].includes(status)) {
    const invite = memberUpdate.invite_link || null;
    const name = invite?.name || null;
    const record = {
      chat_id: chatId,
      user_id: userId,
      invite_name: name,
      invite_link: invite?.invite_link || null,
      joined_at: nowMs(),
    };
    await env.DRAFTS.put(key, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 120 });
    if (name) {
      await updateLinkStat(env, name, "joined");
    }
  } else if (["left", "kicked"].includes(status)) {
    const existingRaw = await env.DRAFTS.get(key);
    if (existingRaw) {
      try {
        const existing = JSON.parse(existingRaw);
        existing.left_at = nowMs();
        await env.DRAFTS.put(key, JSON.stringify(existing), { expirationTtl: 60 * 60 * 24 * 120 });
        if (existing.invite_name) await updateLinkStat(env, existing.invite_name, "left");
      } catch {
        // ignore malformed tracking record
      }
    }
  }
}

async function updateLinkStat(env, name, field) {
  const statKey = `linkstat:${name}`;
  let stat = { joined: 0, left: 0, retention7d: 0, retention30d: 0 };
  try {
    const raw = await env.DRAFTS.get(statKey);
    if (raw) stat = { ...stat, ...JSON.parse(raw) };
  } catch {
    // keep defaults
  }
  stat[field] = Number(stat[field] || 0) + 1;
  await env.DRAFTS.put(statKey, JSON.stringify(stat));
}

async function handleWebhook(request, env) {
  const secret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET)) {
    return json({ ok: false, error: "forbidden" }, 403);
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return json({ ok: false, error: "invalid update" }, 400);
  }
  try {
    if (update.callback_query) return await handleCallback(env, update);
    if (update.chat_member || update.my_chat_member) {
      await handleChatMember(env, update);
      return json({ ok: true });
    }
  } catch (error) {
    return json({ ok: true, warning: String(error) });
  }
  return json({ ok: true });
}

function isRiskyDraft(draft) {
  const post = draft.post || {};
  return (
    post.rubric === "light_irony" ||
    draft.verifier_passed === false ||
    Number(post.signal_score || draft.signal_score || 0) < 70
  );
}

async function handleScheduled(env) {
  const ids = await getPendingIndex(env);
  const now = nowMs();
  for (const id of ids) {
    const draft = await getDraft(env, id);
    if (!draft) {
      await removePending(env, id);
      continue;
    }
    if (draft.status !== "pending") {
      await removePending(env, id);
      continue;
    }
    const ageMinutes = (now - Number(draft.created_at || now)) / 60000;
    const risky = isRiskyDraft(draft);
    if (risky) {
      if (ageMinutes >= CANCEL_MINUTES) {
        draft.status = "auto_cancelled";
        draft.closed_at = now;
        await saveDraft(env, draft);
        await removePending(env, id);
        await appendPreviewStatus(env, draft, "Автоотмена через 120 минут: требуется ручное подтверждение");
        await notifyAdmin(env, `FinAl: черновик ${id} автоотменён (рискованный/light_irony/низкий SignalScore).`);
      }
      continue;
    }
    if (ageMinutes >= PUBLISH_MINUTES) {
      const result = await publishDraftToMain(env, draft, false);
      if (result.ok) {
        draft.status = "auto_published";
        draft.closed_at = now;
        draft.published_at = now;
        await saveDraft(env, draft);
        await removePending(env, id);
        await appendPreviewStatus(env, draft, "Автопубликация через 90 минут (верифицированный пост)");
        await notifyAdmin(env, `FinAl: черновик ${id} автопубликован в @StonksFinAl.`);
        await dispatchGitHub(env, "final_published", { draft_id: id, rubric: draft.rubric, auto: true });
      } else {
        draft.attempts = Number(draft.attempts || 0) + 1;
        await saveDraft(env, draft);
        await notifyAdmin(env, `FinAl: автопубликация ${id} не удалась (попытка ${draft.attempts}/${MAX_ATTEMPTS}): ${result.error}`);
        if (draft.attempts >= MAX_ATTEMPTS) {
          draft.status = "failed";
          await saveDraft(env, draft);
          await removePending(env, id);
        }
      }
    }
  }
}

async function handleCreateLink(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!env.MODERATION_SECRET || !timingSafeEqual(token, env.MODERATION_SECRET)) {
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }
  const name = String(body.name || "").trim().slice(0, 32);
  if (!name) return json({ ok: false, error: "name required" }, 400);
  const payload = { chat_id: env.TG_MAIN_CHANNEL_ID || "@StonksFinAl", name };
  if (body.expire_date) payload.expire_date = Number(body.expire_date);
  if (body.member_limit) payload.member_limit = Number(body.member_limit);
  // Never send member_limit and creates_join_request together.
  const result = await tg(env, "createChatInviteLink", payload);
  if (!result.ok) return json({ ok: false, error: result.error }, 502);
  return json({ ok: true, name, link: result.result.invite_link });
}

async function handleLinkStats(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!env.MODERATION_SECRET || !timingSafeEqual(token, env.MODERATION_SECRET)) {
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  const name = new URL(request.url).searchParams.get("name");
  if (!name) return json({ ok: false, error: "name required" }, 400);
  const raw = await env.DRAFTS.get(`linkstat:${name}`);
  return json({ ok: true, name, stats: raw ? JSON.parse(raw) : { joined: 0, left: 0 } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/draft") return handleDraft(request, env);
    if (request.method === "POST" && url.pathname === "/webhook") return handleWebhook(request, env);
    if (request.method === "POST" && url.pathname === "/link") return handleCreateLink(request, env);
    if (request.method === "GET" && url.pathname === "/link-stats") return handleLinkStats(request, env);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true, service: "final-moderation" });
    return json({ ok: false, error: "not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },
};
