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

const corsHeaders = () => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-panel-key",
});

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders() },
  });

const nowMs = () => Date.now();

// ---------------------------------------------------------------------------
// Content-plan schedule mirror (Moscow time = UTC+3), kept in sync with
// fintech_bot/planner.py. Lets Worker cron trigger the planner reliably even
// when GitHub's own cron is delayed by hours.
// ---------------------------------------------------------------------------
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
const PLANNER_EARLY_MIN = 5;
const PLANNER_WINDOW_MIN = 180;
const CONTENT_SCHEDULE = {
  0: [{ msk: "08:45", kind: "main", rubric: "market_fintech", label: "mon_morning" }, { msk: "19:00", kind: "main", rubric: "deep_signal", label: "mon_evening" }],
  1: [{ msk: "08:45", kind: "main", rubric: "it_hype", label: "tue_morning" }, { msk: "13:00", kind: "main", rubric: "market_fintech", label: "tue_midday" }],
  2: [{ msk: "08:45", kind: "main", rubric: "market_fintech", label: "wed_morning" }, { msk: "13:00", kind: "main", rubric: "deep_signal", label: "wed_midday" }, { msk: "19:00", kind: "poll", rubric: "poll_interactive", label: "wed_poll" }],
  3: [{ msk: "08:45", kind: "main", rubric: "it_hype", label: "thu_morning" }, { msk: "13:00", kind: "main", rubric: "deep_signal", label: "thu_midday" }],
  4: [{ msk: "08:45", kind: "main", rubric: "market_fintech", label: "fri_morning" }, { msk: "19:00", kind: "main", rubric: "it_hype", label: "fri_evening" }],
  5: [{ msk: "12:00", kind: "poll", rubric: "poll_interactive", label: "sat_poll" }],
  6: [{ msk: "19:00", kind: "digest", rubric: "weekly_digest", label: "sun_digest" }],
};

const pad2 = (n) => String(n).padStart(2, "0");

function contentSlotsAround(now) {
  const mskNow = new Date(now + MSK_OFFSET_MS);
  const baseY = mskNow.getUTCFullYear();
  const baseM = mskNow.getUTCMonth();
  const baseD = mskNow.getUTCDate();
  const result = [];
  for (const offset of [-1, 0, 1]) {
    const day = new Date(Date.UTC(baseY, baseM, baseD + offset));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth();
    const d = day.getUTCDate();
    const weekday = day.getUTCDay();
    const dateStr = `${y}-${pad2(m + 1)}-${pad2(d)}`;
    for (const entry of CONTENT_SCHEDULE[weekday] || []) {
      const [hh, mm] = entry.msk.split(":").map(Number);
      const scheduledMs = Date.UTC(y, m, d, hh - 3, mm, 0);
      result.push({
        ...entry,
        slotKey: `${dateStr}:${entry.label}`,
        scheduledMs,
        scheduledLabel: `${dateStr} ${entry.msk} МСК`,
        deltaMinutes: (now - scheduledMs) / 60000,
      });
    }
  }
  result.sort((a, b) => a.scheduledMs - b.scheduledMs);
  return result;
}

async function fetchRepoJson(env, path) {
  const repo = env.GITHUB_REPO || "AnonimProger/openagent";
  if (env.GITHUB_TOKEN) {
    try {
      const response = await fetch(
        `https://api.github.com/repos/${repo}/contents/${path}?ref=main&t=${Date.now()}`,
        {
          headers: {
            authorization: `Bearer ${env.GITHUB_TOKEN}`,
            accept: "application/vnd.github.raw+json",
            "user-agent": "FinAl-Moderation-Worker",
          },
        }
      );
      if (response.ok) return JSON.parse(await response.text());
    } catch {
      // fall through to raw.githubusercontent.com
    }
  }
  try {
    const response = await fetch(
      `https://raw.githubusercontent.com/${repo}/main/${path}?t=${Date.now()}`,
      { headers: { "user-agent": "FinAl-Moderation-Worker" } }
    );
    if (response.ok) return await response.json();
  } catch {
    // handled by caller
  }
  return null;
}

async function fetchPanelSnapshot(env) {
  const fresh = await fetchRepoJson(env, "final_panel.json");
  if (fresh && typeof fresh === "object") {
    await env.DRAFTS.put("cache:panel_snapshot", JSON.stringify(fresh), { expirationTtl: 60 * 60 * 24 });
    return fresh;
  }
  const cached = await env.DRAFTS.get("cache:panel_snapshot");
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {
      return null;
    }
  }
  return null;
}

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
  if (!env.GITHUB_TOKEN) return false;
  const repo = env.GITHUB_REPO || "AnonimProger/openagent";
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "FinAl-Moderation-Worker",
      },
      body: JSON.stringify({ event_type: eventType, client_payload: payload || {} }),
    });
    return response.ok || response.status === 204;
  } catch {
    // dispatch is best-effort; draft state is already saved in KV
    return false;
  }
}

async function recordPanelAction(env, action) {
  let list = [];
  try {
    const raw = await env.DRAFTS.get("panel_actions");
    if (raw) list = JSON.parse(raw);
    if (!Array.isArray(list)) list = [];
  } catch {
    list = [];
  }
  list.push(action);
  await env.DRAFTS.put("panel_actions", JSON.stringify(list.slice(-60)));
}

async function markSlotDone(env, slotKey) {
  if (!slotKey) return;
  await env.DRAFTS.put(`autodone:${slotKey}`, "1", { expirationTtl: 60 * 60 * 24 * 3 });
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
    slot_key: body.slot_key || post.slotKey || null,
    slot_label: body.slot_label || null,
    item_id: body.item_id || null,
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
    await markSlotDone(env, draft.slot_key);
    await appendPreviewStatus(env, draft, "Пропущено редактором");
    await dispatchGitHub(env, "final_skipped", {
      draft_id: id,
      item_id: draft.item_id || "",
      slot_key: draft.slot_key || "",
      slot_label: draft.slot_label || "",
      rubric: draft.rubric,
      headline: draft.headline,
      reason: "Отклонено на премодерации в Telegram",
    });
    return json({ ok: true });
  }
  if (prefix === "reg") {
    draft.status = "regenerating";
    draft.closed_at = nowMs();
    await saveDraft(env, draft);
    await removePending(env, id);
    await markSlotDone(env, draft.slot_key);
    await appendPreviewStatus(env, draft, "Отправлено на перегенерацию");
    await dispatchGitHub(env, "final_regenerate", {
      draft_id: id,
      item_id: draft.item_id || "",
      slot_key: draft.slot_key || "",
      slot_label: draft.slot_label || "",
      rubric: draft.rubric,
      headline: draft.headline,
    });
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
  await markSlotDone(env, draft.slot_key);
  await dispatchGitHub(env, "final_published", {
    draft_id: id,
    item_id: draft.item_id || "",
    slot_key: draft.slot_key || "",
    slot_label: draft.slot_label || "",
    rubric: draft.rubric,
    headline: draft.headline,
    signal_score: draft.signal_score,
    published_at: draft.published_at,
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

async function dispatchDueAutopost(env) {
  if (!env.GITHUB_TOKEN) return;
  const now = nowMs();
  const due = contentSlotsAround(now).filter(
    (slot) => slot.deltaMinutes >= -PLANNER_EARLY_MIN && slot.deltaMinutes <= PLANNER_WINDOW_MIN
  );
  for (const slot of due) {
    const done = await env.DRAFTS.get(`autodone:${slot.slotKey}`);
    if (done) continue;
    let state = { attempts: 0, last_at: 0 };
    try {
      const raw = await env.DRAFTS.get(`autodispatch:${slot.slotKey}`);
      if (raw) state = { ...state, ...JSON.parse(raw) };
    } catch {
      // start fresh
    }
    if (Number(state.attempts || 0) >= 6) continue;
    if (now - Number(state.last_at || 0) < 30 * 60 * 1000) continue;
    state.attempts = Number(state.attempts || 0) + 1;
    state.last_at = now;
    await env.DRAFTS.put(`autodispatch:${slot.slotKey}`, JSON.stringify(state), {
      expirationTtl: 60 * 60 * 24 * 4,
    });
    await dispatchGitHub(env, "final_auto_slot", {
      slot_key: slot.slotKey,
      slot_label: slot.label,
      scheduled_msk: slot.scheduledLabel,
      source: "worker_cron",
    });
  }
}

async function dispatchPanelTickIfNeeded(env) {
  if (!env.GITHUB_TOKEN) return;
  const snapshot = await fetchPanelSnapshot(env);
  if (!snapshot || !Array.isArray(snapshot.items)) return;
  const now = nowMs();
  const due = snapshot.items.some((item) => {
    if (!item || item.status !== "queued") return false;
    const dt = Date.parse(item.scheduledFor || "");
    if (!Number.isFinite(dt)) return true;
    return (now - dt) / 60000 >= -PLANNER_EARLY_MIN;
  });
  if (!due) return;
  const lastRaw = await env.DRAFTS.get("paneltick:last");
  if (now - Number(lastRaw || 0) < 10 * 60 * 1000) return;
  await env.DRAFTS.put("paneltick:last", String(now), { expirationTtl: 60 * 60 * 24 });
  await dispatchGitHub(env, "final_panel_tick", { source: "worker_cron" });
}

async function handleScheduled(env) {
  try {
    await dispatchDueAutopost(env);
  } catch {
    // scheduling dispatch must never block moderation
  }
  try {
    await dispatchPanelTickIfNeeded(env);
  } catch {
    // panel queue tick is best-effort
  }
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
        await markSlotDone(env, draft.slot_key);
        await appendPreviewStatus(env, draft, "Автоотмена через 120 минут: требуется ручное подтверждение");
        await notifyAdmin(env, `FinAl: черновик ${id} автоотменён (рискованный/light_irony/низкий SignalScore).`);
        await dispatchGitHub(env, "final_skipped", {
          draft_id: id,
          item_id: draft.item_id || "",
          slot_key: draft.slot_key || "",
          rubric: draft.rubric,
          headline: draft.headline,
          reason: "Автоотмена через 120 минут (рискованный или низкий SignalScore)",
        });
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
        await markSlotDone(env, draft.slot_key);
        await appendPreviewStatus(env, draft, "Автопубликация через 90 минут (верифицированный пост)");
        await notifyAdmin(env, `FinAl: черновик ${id} автопубликован в @StonksFinAl.`);
        await dispatchGitHub(env, "final_published", {
          draft_id: id,
          item_id: draft.item_id || "",
          slot_key: draft.slot_key || "",
          slot_label: draft.slot_label || "",
          rubric: draft.rubric,
          headline: draft.headline,
          signal_score: draft.signal_score,
          auto: true,
          published_at: draft.published_at,
        });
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


// ---------------------------------------------------------------------------
// Web control panel API
// ---------------------------------------------------------------------------
const PANEL_ACTIONS = new Set([
  "generate_proposals",
  "create_manual",
  "edit_item",
  "ai_edit",
  "regenerate_text",
  "regenerate_cover",
  "regenerate_video",
  "queue_item",
  "unqueue_item",
  "skip_item",
  "remove_item",
  "publish_item",
  "refresh",
]);
const PANEL_MEDIA_TTL = 60 * 60 * 24 * 60;

function panelSecret(env) {
  return env.PANEL_SECRET || env.MODERATION_SECRET || "";
}

function checkPanelAuth(request, env) {
  const secret = panelSecret(env);
  if (!secret) return false;
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : request.headers.get("x-panel-key") || "";
  return timingSafeEqual(token, secret);
}

async function readPanelActions(env) {
  try {
    const raw = await env.DRAFTS.get("panel_actions");
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function handlePanelState(request, env) {
  const snapshot = await fetchPanelSnapshot(env);
  if (!snapshot) return json({ ok: false, error: "snapshot_unavailable" }, 503);
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  for (const item of items) {
    if (!item || !item.draftId) continue;
    const draft = await getDraft(env, item.draftId);
    if (!draft) continue;
    item.draftStatus = draft.status;
    item.draftMediaType = draft.media_type || null;
    item.hasPendingDraft = draft.status === "pending";
    if (draft.status === "pending" && ["moderation", "queued"].includes(item.status)) {
      item.status = "moderation";
      item.statusLabel = "На модерации";
    }
  }
  const now = nowMs();
  const actions = await readPanelActions(env);
  const pending = actions.filter((entry) => now - Number(entry.at || 0) < 20 * 60 * 1000).slice(-25);
  const origin = new URL(request.url).origin;
  return json({
    ok: true,
    snapshot,
    pendingActions: pending,
    worker: {
      url: origin,
      canDispatch: Boolean(env.GITHUB_TOKEN),
      canPublishDraft: Boolean(env.TG_BOT_TOKEN),
      mediaUploads: Boolean(env.DRAFTS),
      authConfigured: Boolean(panelSecret(env)),
    },
  });
}

async function handlePanelMediaUpload(request, env) {
  if (!checkPanelAuth(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }
  const b64 = String(body.base64 || "").trim();
  if (!b64) return json({ ok: false, error: "base64 required" }, 400);
  if (b64.length > 36 * 1024 * 1024) return json({ ok: false, error: "media too large (max 25 MB)" }, 413);
  let bytes;
  try {
    bytes = bytesFromBase64(b64);
  } catch {
    return json({ ok: false, error: "invalid base64" }, 400);
  }
  if (bytes.byteLength > 25 * 1024 * 1024) return json({ ok: false, error: "media too large (max 25 MB)" }, 413);
  const mime = String(body.mime || "application/octet-stream").slice(0, 120);
  const name = String(body.name || "file").slice(0, 180);
  const id = makeId(12);
  const meta = {
    id,
    name,
    mime,
    size: bytes.byteLength,
    type: mime.startsWith("video/") ? "video" : "image",
    created_at: nowMs(),
  };
  await env.DRAFTS.put(`media_blob:${id}`, bytes.buffer, { expirationTtl: PANEL_MEDIA_TTL });
  await env.DRAFTS.put(`media_meta:${id}`, JSON.stringify(meta), { expirationTtl: PANEL_MEDIA_TTL });
  const url = `${new URL(request.url).origin}/panel/media/${id}`;
  return json({ ok: true, id, url, name, mime, size: meta.size, type: meta.type });
}

async function handlePanelMediaGet(request, env, id) {
  if (!id) return json({ ok: false, error: "not found" }, 404);
  const metaRaw = await env.DRAFTS.get(`media_meta:${id}`);
  if (!metaRaw) return json({ ok: false, error: "not found" }, 404);
  let meta;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    return json({ ok: false, error: "not found" }, 404);
  }
  const blob = await env.DRAFTS.get(`media_blob:${id}`, "arrayBuffer");
  if (!blob) return json({ ok: false, error: "expired" }, 404);
  const headers = {
    ...corsHeaders(),
    "content-type": meta.mime || "application/octet-stream",
    "cache-control": "public, max-age=31536000, immutable",
    "accept-ranges": "bytes",
  };
  const range = request.headers.get("range") || "";
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (match) {
    const total = blob.byteLength;
    let start = match[1] === "" ? 0 : Number(match[1]);
    let end = match[2] === "" ? total - 1 : Number(match[2]);
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end || start >= total) {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "content-range": `bytes */${total}` },
      });
    }
    const chunk = blob.slice(start, end + 1);
    return new Response(chunk, {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${start}-${end}/${total}`,
        "content-length": String(chunk.byteLength),
      },
    });
  }
  return new Response(blob, { status: 200, headers });
}

async function handlePanelAction(request, env) {
  if (!checkPanelAuth(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, 400);
  }
  const action = String(body.action || "").trim();
  if (!PANEL_ACTIONS.has(action)) return json({ ok: false, error: "unknown action" }, 400);
  const data =
    body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? { ...body.payload }
      : { ...body };
  delete data.action;
  if (body.itemId && !data.itemId) data.itemId = body.itemId;
  if (body.id && !data.itemId) data.itemId = body.id;
  if (body.draftId && !data.draftId) data.draftId = body.draftId;
  const actionId = makeId(10);
  const now = nowMs();

  if (action === "refresh") {
    return json({ ok: true, done: true, refreshedAt: now });
  }

  if (action === "publish_item" && data.draftId) {
    const draft = await getDraft(env, data.draftId);
    if (draft && draft.status === "pending") {
      const result = await publishDraftToMain(env, draft, false);
      if (!result.ok) return json({ ok: false, error: result.error || "telegram publish failed" }, 502);
      draft.status = "published";
      draft.closed_at = now;
      draft.published_at = now;
      await saveDraft(env, draft);
      await removePending(env, draft.id);
      await markSlotDone(env, draft.slot_key);
      await appendPreviewStatus(env, draft, "Опубликовано в @StonksFinAl из панели");
      const itemId = data.itemId || draft.item_id || "";
      await dispatchGitHub(env, "final_published", {
        draft_id: draft.id,
        item_id: itemId,
        slot_key: draft.slot_key || "",
        slot_label: draft.slot_label || "",
        rubric: draft.rubric,
        headline: draft.headline,
        signal_score: draft.signal_score,
        published_at: draft.published_at,
        source: "panel",
      });
      await recordPanelAction(env, { id: actionId, action, item_id: itemId, status: "done", at: now });
      return json({ ok: true, done: true, actionId, draft_id: draft.id });
    }
  }

  if (action === "skip_item" && data.draftId) {
    const draft = await getDraft(env, data.draftId);
    if (draft && draft.status === "pending") {
      draft.status = "skipped";
      draft.closed_at = now;
      await saveDraft(env, draft);
      await removePending(env, draft.id);
      await markSlotDone(env, draft.slot_key);
      await appendPreviewStatus(env, draft, "Отклонено в панели управления");
      await dispatchGitHub(env, "final_skipped", {
        draft_id: draft.id,
        item_id: data.itemId || draft.item_id || "",
        slot_key: draft.slot_key || "",
        rubric: draft.rubric,
        headline: draft.headline,
        reason: data.reason || "Отклонено в панели",
      });
      await recordPanelAction(env, {
        id: actionId,
        action,
        item_id: data.itemId || draft.item_id || "",
        status: "done",
        at: now,
      });
      return json({ ok: true, done: true, actionId, draft_id: draft.id });
    }
  }

  const dispatched = await dispatchGitHub(env, "final_panel_action", {
    action,
    payload: data,
    requested_at: now,
    source: "panel",
    action_id: actionId,
  });
  if (!dispatched) {
    return json({ ok: false, error: "github_dispatch_failed", hint: "Проверьте GITHUB_TOKEN и GITHUB_REPO в Worker" }, 503);
  }
  await recordPanelAction(env, {
    id: actionId,
    action,
    item_id: data.itemId || "",
    status: "dispatched",
    at: now,
  });
  return json({ ok: true, accepted: true, actionId });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method === "GET" && url.pathname === "/panel/state") return handlePanelState(request, env);
    if (request.method === "POST" && url.pathname === "/panel/action") return handlePanelAction(request, env);
    if (request.method === "POST" && url.pathname === "/panel/media") return handlePanelMediaUpload(request, env);
    if (request.method === "GET" && url.pathname.startsWith("/panel/media/")) {
      return handlePanelMediaGet(request, env, decodeURIComponent(url.pathname.slice("/panel/media/".length)));
    }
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
