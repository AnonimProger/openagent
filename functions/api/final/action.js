import {
  json,
  requireSession,
  readBody,
  dispatchWorkflow,
  randomId,
  makeItemId,
  isoNow,
  normalizeStatus,
  normalizeItem,
  enrichItem,
  recordHistory,
  plainTextToTelegramHtml,
  rubricLabelFromConfig,
  guessVisualFormat,
  parseIsoSafe,
  loadPanelStore,
  savePanelStore,
  loadAppState,
  saveAppState,
  loadConfig,
  findItemInStore,
  assignSlot,
  applySlotToItem,
  clearSlotFromItem,
  summarizeStore,
  validateMediaAsset,
  makeSlotKey,
  stripHtml
} from './_shared.js';

const HEAVY_ACTIONS = new Set([
  'generate_proposals',
  'generate_proposal',
  'ai_edit',
  'regenerate_text',
  'regenerate_cover',
  'regenerate_video',
  'publish_now',
  'publish_item'
]);

const IMMEDIATE_ACTIONS = new Set([
  'refresh',
  'create_manual',
  'edit_item',
  'queue_item',
  'unqueue_item',
  'skip_item',
  'remove_item',
  'reorder_item',
  'move_item',
  'update_settings'
]);

const MAX_POST_TEXT_LENGTH = 4096;

function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

function clearQueueState(item) {
  for (const key of ['queueState', 'queueReason', 'queueDeltaMinutes']) delete item[key];
}

function resetPublishState(item) {
  item.lastError = null;
  delete item.lastErrorAt;
  delete item.errorType;
  delete item.qualityGate;
  item.publishAttempts = 0;
}

function validatePostText(html) {
  if (stripHtml(html).length > MAX_POST_TEXT_LENGTH) {
    return `Текст поста длиннее ${MAX_POST_TEXT_LENGTH} символов`;
  }
  return '';
}

function extractData(body) {
  if (!body || typeof body !== 'object') return {};
  if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
    return { ...body, ...body.payload };
  }
  return { ...body };
}

function normalizeMediaInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.asset_id || raw.assetId) return validateMediaAsset(raw);
  if (raw.ref && !String(raw.ref).startsWith('worker-preview:')) {
    return {
      type: raw.type === 'video' || String(raw.mime || '').startsWith('video/') ? 'video' : 'image',
      mime: raw.mime || (raw.type === 'video' ? 'video/mp4' : 'image/png'),
      name: raw.name || '',
      size: Number(raw.size || 0),
      url: raw.url || raw.ref,
      preview: raw.preview || raw.url || raw.ref
    };
  }
  return null;
}

function itemDecisionReason(item, fallback = '') {
  return String(item.decision_reason || item.statusReason || item.rationale || fallback || '');
}

function ensurePostShape(item, config) {
  const post = item.post && typeof item.post === 'object' ? { ...item.post } : {};
  post.should_post = true;
  if (!post.post_html) post.post_html = item.text || '';
  if (!Array.isArray(post.source_urls)) post.source_urls = Array.isArray(item.sourceUrls) ? item.sourceUrls : [];
  const cover = post.cover && typeof post.cover === 'object' ? { ...post.cover } : {};
  cover.headline = cover.headline || item.headline || post.topic_fingerprint || 'FinAl';
  post.cover = cover;
  post.visual_format = post.visual_format || item.visualFormat || guessVisualFormat(post);
  post.rubric = post.rubric || item.rubric || 'market_fintech';
  post.rubric_label = post.rubric_label || rubricLabelFromConfig(config, post.rubric);
  post.topic_fingerprint = post.topic_fingerprint || item.headline || cover.headline;
  item.post = post;
  item.headline = String(item.headline || cover.headline || 'FinAl').slice(0, 200);
  item.text = stripHtml(post.post_html);
  item.textPreview = item.text.slice(0, 400);
  item.rubric = post.rubric;
  item.rubricLabel = post.rubric_label;
  item.visualFormat = post.visual_format;
  item.sourceUrls = post.source_urls;
  return item;
}

/**
 * A manual content edit invalidates the previous automated verification.
 * Keep this in sync with control._clear_verification_fields so a corrected
 * post edited directly through the Pages Function can be published.
 */
function clearVerificationFields(item, post) {
  for (const key of ['verifier_passed', 'verifier_errors', 'verifier_report', 'nli']) {
    delete item[key];
    if (post) delete post[key];
  }
  delete item.qualityGate;
  if (item.errorType === 'quality_gate' || item.errorType === 'publish_blocked') {
    delete item.errorType;
    item.lastError = null;
  }
}

function makeSummary(store, state, config) {
  return summarizeStore(store, state, config, new Date());
}

function flattenResult(store, state, config, item, extra = {}) {
  return {
    ok: true,
    item: item ? enrichItem(item, { now: new Date() }) : null,
    summary: makeSummary(store, state, config),
    ...extra
  };
}

async function dispatchHeavy(env, action, data, requestId) {
  const normalizedAction = action === 'publish_item' ? 'publish_now' : action;
  const inputs = {
    action: normalizedAction,
    request_id: requestId,
    item_id: String(data.itemId || data.id || data.item_id || ''),
    payload: JSON.stringify({
      ...data,
      action: normalizedAction,
      itemId: data.itemId || data.id || data.item_id || undefined
    })
  };
  if (data.model) inputs.model = String(data.model);
  if (data.target) inputs.target = String(data.target);
  if (data.channel) inputs.channel = String(data.channel);
  await dispatchWorkflow(env, 'final-control.yml', inputs);
  return json(
    {
      ok: true,
      dispatched: true,
      workflow: 'final-control.yml',
      request_id: requestId,
      action: normalizedAction
    },
    200
  );
}

async function actionCreateManual(env, ctx, data) {
  const { store, state, config, nowIso } = ctx;
  const headline = String(data.headline || data.title || '').trim().slice(0, 200);
  const rawText = String(data.text || '').trim();
  const rawHtml = String(data.text_html || data.textHtml || '').trim();
  if (!headline) return fail('Укажите заголовок поста', 400);
  if (!rawText && !rawHtml) return fail('Укажите текст поста', 400);
  const itemId = makeItemId('manual');
  let media = normalizeMediaInput(data.media);
  if (!media && (data.asset_id || data.assetId)) {
    media = validateMediaAsset({ asset_id: data.asset_id || data.assetId, type: data.mediaType || data.media_type, mime: data.mime, name: data.mediaName, size: data.mediaSize });
  }
  media = media || {};
  const postHtml = rawHtml || plainTextToTelegramHtml(rawText);
  const textError = validatePostText(postHtml);
  if (textError) return fail(textError, 400);
  let rubric = String(data.rubric || 'market_fintech').trim() || 'market_fintech';
  if (data.visualFormat === 'poll' && !data.poll) rubric = rubric || 'poll_interactive';
  let visual = String(data.visualFormat || data.visual_format || '').trim();
  if (!visual) {
    if (media.type === 'video') visual = 'video_chart';
    else if (media.type === 'image') visual = 'kpi_card';
    else if (rubric === 'poll_interactive') visual = 'poll';
    else visual = 'plain_text';
  }
  const coverInput = data.cover && typeof data.cover === 'object' ? data.cover : {};
  const cover = {
    headline: String(coverInput.headline || headline).slice(0, 200),
    subheadline: String(coverInput.subheadline || data.subheadline || ''),
    kpis: Array.isArray(coverInput.kpis) ? coverInput.kpis : (Array.isArray(data.kpis) ? data.kpis : []),
    chart: coverInput.chart && typeof coverInput.chart === 'object' ? coverInput.chart : (data.chart && typeof data.chart === 'object' ? data.chart : { enabled: false, title: '', labels: [], values: [] }),
    image_prompt_en: String(coverInput.image_prompt_en || '')
  };
  const sourceUrls = Array.isArray(data.source_urls) ? data.source_urls : Array.isArray(data.sourceUrls) ? data.sourceUrls : [];
  const post = {
    should_post: true,
    rubric,
    rubric_label: rubricLabelFromConfig(config, rubric),
    topic_fingerprint: String(data.topic_fingerprint || headline),
    post_html: postHtml,
    source_urls: sourceUrls.filter((u) => typeof u === 'string' && u.trim()),
    cover,
    visual_format: visual,
    signal_score: data.signalScore != null ? Number(data.signalScore) : null,
    signal_breakdown: data.signal_breakdown || data.signalBreakdown || null,
    verifier_report: data.verifier_report || null,
    modelUsed: null
  };
  if (data.poll && typeof data.poll === 'object') post.poll = data.poll;
  const reason = 'Черновик создан вручную в FinAl Studio';
  const item = normalizeItem({
    id: itemId,
    status: 'draft',
    origin: 'manual',
    createdAt: nowIso,
    updatedAt: nowIso,
    headline,
    statusReason: reason,
    decision_reason: reason,
    rationale: reason,
    post,
    text: stripHtml(postHtml),
    textPreview: stripHtml(postHtml).slice(0, 400),
    media,
    rubric,
    rubricLabel: post.rubric_label,
    visualFormat: visual,
    sourceUrls: post.source_urls,
    signalScore: post.signal_score,
    signal_breakdown: post.signal_breakdown,
    verifier_report: post.verifier_report,
    history: []
  });
  item.history = [];
  recordHistory(item, 'draft', reason, nowIso);
  store.items.push(item);
  const target = String(data.target || 'draft').toLowerCase();
  if (target === 'queue' || target === 'queued') {
    const slotKey = data.slotKey || null;
    const customScheduled = data.scheduledFor || data.scheduled_at || data.scheduledAt || data.scheduled_for || null;
    if (customScheduled && !slotKey) {
      const dt = parseIsoSafe(customScheduled);
      if (!dt) return fail('Некорректная дата scheduled_at', 400);
      const iso = dt.toISOString();
      applySlotToItem(item, {
        slotKey: makeSlotKey(iso, item.id),
        label: 'Ручной слот',
        kind: item.post.rubric === 'poll_interactive' || item.post.visual_format === 'poll' ? 'poll' : 'main',
        rubric: item.rubric,
        scheduledFor: iso,
        scheduledLabel: dt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
      });
    } else {
      const slot = assignSlot(store, state, item, slotKey, new Date(nowIso));
      applySlotToItem(item, slot);
    }
    item.status = 'queued';
    item.queuedFrom = 'panel_manual';
    item.updatedAt = nowIso;
    item.statusReason = `В очереди на ${item.scheduledLabel || item.slotKey}`;
    item.decision_reason = item.statusReason;
    recordHistory(item, 'queued', item.statusReason, nowIso);
  } else if (['publish', 'publish_now', 'now'].includes(target)) {
    await savePanelStore(env, store, `chore(final): create manual item ${itemId}`);
    if (target === 'publish') {
      // Publish to test/main can still be a heavy workflow operation.
      const requestId = randomId('final');
      return dispatchHeavy(env, 'publish_now', { itemId, target: data.target || 'main' }, requestId);
    }
    const requestId = randomId('final');
    return dispatchHeavy(env, 'publish_now', { itemId, target: data.channel || data.target || 'main' }, requestId);
  }
  await savePanelStore(env, store, `chore(final): create manual item ${itemId}`);
  const enriched = enrichItem(item, { now: new Date() });
  return json(flattenResult(store, state, config, item), 200);
}

async function actionEditItem(env, ctx, data) {
  const { store, state, config, nowIso } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  ensurePostShape(item, config);
  const post = item.post;
  let changed = false;
  let verificationStale = false;
  let textChanged = false;
  if (data.headline != null) {
    const headline = String(data.headline).trim().slice(0, 200);
    if (!headline) return fail('Заголовок не может быть пустым', 400);
    item.headline = headline;
    post.cover = { ...(post.cover || {}), headline };
    post.topic_fingerprint = post.topic_fingerprint && !data.updateFingerprint ? post.topic_fingerprint : headline;
    changed = true;
    verificationStale = true;
  }
  if (data.text_html != null || data.textHtml != null) {
    post.post_html = String(data.text_html != null ? data.text_html : data.textHtml).trim();
    changed = true;
    verificationStale = true;
    textChanged = true;
  } else if (data.text != null) {
    post.post_html = plainTextToTelegramHtml(String(data.text));
    changed = true;
    verificationStale = true;
    textChanged = true;
  }
  if (textChanged) {
    const textError = validatePostText(post.post_html);
    if (textError) return fail(textError, 400);
  }
  if (data.rubric) {
    post.rubric = String(data.rubric).trim() || post.rubric;
    post.rubric_label = rubricLabelFromConfig(config, post.rubric);
    item.rubric = post.rubric;
    item.rubricLabel = post.rubric_label;
    changed = true;
    verificationStale = true;
  }
  if (data.visualFormat || data.visual_format) {
    post.visual_format = String(data.visualFormat || data.visual_format).trim();
    item.visualFormat = post.visual_format;
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'media')) {
    const media = normalizeMediaInput(data.media);
    item.media = media || {};
    if (media && media.type === 'video') {
      post.visual_format = 'video_chart';
      item.visualFormat = 'video_chart';
    } else if (!media && item.visualFormat === 'video_chart') {
      post.visual_format = 'plain_text';
      item.visualFormat = 'plain_text';
    }
    changed = true;
  }
  if (data.poll !== undefined) {
    if (data.poll && typeof data.poll === 'object') post.poll = data.poll;
    else delete post.poll;
    changed = true;
    verificationStale = true;
  }
  if (Array.isArray(data.source_urls)) {
    post.source_urls = data.source_urls.filter((u) => typeof u === 'string' && u.trim());
    item.sourceUrls = post.source_urls;
    changed = true;
  }
  if (data.cover && typeof data.cover === 'object') {
    post.cover = { ...(post.cover || {}), ...data.cover };
    changed = true;
  }
  const scheduledValue = data.scheduledFor || data.scheduled_at || data.scheduledAt || data.scheduled_for || null;
  const slotKey = data.slotKey || data.slot_key || null;
  let queueReason = '';
  if (scheduledValue || slotKey) {
    try {
      if (scheduledValue && !slotKey) {
        const dt = parseIsoSafe(scheduledValue);
        if (!dt) return fail('Некорректная дата scheduled_at', 400);
        const iso = dt.toISOString();
        applySlotToItem(item, {
          slotKey: makeSlotKey(iso, item.id),
          label: 'Ручной слот',
          kind: post.rubric === 'poll_interactive' || post.visual_format === 'poll' ? 'poll' : 'main',
          rubric: item.rubric || post.rubric,
          scheduledFor: iso,
          scheduledLabel: dt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
        });
      } else {
        const slot = assignSlot(store, state, item, slotKey, new Date(nowIso));
        applySlotToItem(item, slot);
      }
      clearQueueState(item);
      const currentStatus = normalizeStatus(item.status);
      if (['proposal', 'draft', 'skipped', 'failed'].includes(currentStatus)) {
        item.status = 'queued';
        item.queuedFrom = item.origin || 'manual';
      }
      queueReason = `В очереди на ${item.scheduledLabel || item.slotKey}`;
      changed = true;
    } catch (error) {
      return fail(error && error.message ? error.message : 'Не удалось назначить слот', 409);
    }
  }
  if (verificationStale) clearVerificationFields(item, post);
  ensurePostShape(item, config);
  item.text = stripHtml(post.post_html);
  item.textPreview = item.text.slice(0, 400);
  item.updatedAt = nowIso;
  if (queueReason && normalizeStatus(item.status) === 'queued') {
    item.statusReason = queueReason;
  } else {
    item.statusReason = changed ? 'Отредактировано в FinAl Studio' : 'Сохранено без изменений';
  }
  item.decision_reason = item.statusReason;
  recordHistory(item, canonicalStatusForHistory(item.status), item.statusReason, nowIso);
  await savePanelStore(env, store, `chore(final): edit item ${item.id}`);
  return json(flattenResult(store, state, config, item), 200);
}

function canonicalStatusForHistory(status) {
  const value = normalizeStatus(status);
  return value || 'draft';
}

async function actionQueueItem(env, ctx, data) {
  const { store, state, config, nowIso } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  const status = normalizeStatus(item.status);
  if (['published', 'publishing'].includes(status)) {
    return fail('Этот пост уже опубликован или публикуется', 409);
  }
  ensurePostShape(item, config);
  if (status === 'skipped') item.status = 'draft';
  const slotKey = data.slotKey || data.slot_key || null;
  const customScheduled = data.scheduledFor || data.scheduled_at || data.scheduledAt || data.scheduled_for || null;
  try {
    if (customScheduled && !slotKey) {
      const dt = parseIsoSafe(customScheduled);
      if (!dt) return fail('Некорректная дата scheduled_at', 400);
      const iso = dt.toISOString();
      applySlotToItem(item, {
        slotKey: makeSlotKey(iso, item.id),
        label: 'Ручной слот',
        kind: item.post.rubric === 'poll_interactive' || item.post.visual_format === 'poll' ? 'poll' : 'main',
        rubric: item.rubric,
        scheduledFor: iso,
        scheduledLabel: dt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
      });
    } else {
      const slot = assignSlot(store, state, item, slotKey, new Date(nowIso));
      applySlotToItem(item, slot);
    }
  } catch (error) {
    return fail(error && error.message ? error.message : 'Не удалось назначить слот', 409);
  }
  item.status = 'queued';
  item.queuedFrom = item.queuedFrom || item.origin || 'manual';
  item.updatedAt = nowIso;
  item.statusReason = `В очереди на ${item.scheduledLabel || item.slotKey}`;
  item.decision_reason = item.statusReason;
  clearQueueState(item);
  resetPublishState(item);
  recordHistory(item, 'queued', item.statusReason, nowIso);
  await savePanelStore(env, store, `chore(final): queue item ${item.id} ${item.slotKey}`);
  return json(flattenResult(store, state, config, item), 200);
}

async function actionUnqueueItem(env, ctx, data) {
  const { store, state, config, nowIso } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  if (normalizeStatus(item.status) === 'publishing') {
    return fail('Пост сейчас публикуется — дождитесь завершения', 409);
  }
  const previous = item.slotLabel || item.slotKey || item.scheduledFor;
  clearSlotFromItem(item);
  clearQueueState(item);
  item.queuedFrom = null;
  item.status = item.origin === 'manual' ? 'draft' : 'proposal';
  item.updatedAt = nowIso;
  item.statusReason = 'Возвращён в черновики' + (previous ? ` (слот ${previous})` : '');
  item.decision_reason = item.statusReason;
  recordHistory(item, item.status, item.statusReason, nowIso);
  await savePanelStore(env, store, `chore(final): unqueue item ${item.id}`);
  return json(flattenResult(store, state, config, item), 200);
}

async function actionSkipItem(env, ctx, data) {
  const { store, state, config, nowIso } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  const reason = String(data.reason || 'Отклонено в FinAl Studio').trim().slice(0, 500) || 'Отклонено в FinAl Studio';
  item.status = 'skipped';
  item.statusReason = reason;
  item.decision_reason = reason;
  item.updatedAt = nowIso;
  clearQueueState(item);
  recordHistory(item, 'skipped', reason, nowIso);
  const slotKey = item.slotKey || null;
  if (slotKey) {
    if (!state.slots || typeof state.slots !== 'object') state.slots = {};
    const existing = state.slots[slotKey];
    if (!existing || !['published', 'skipped', 'failed'].includes(normalizeStatus(existing.status))) {
      state.slots[slotKey] = {
        slotKey,
        label: item.slotLabel || item.id,
        kind: item.slotKind || 'main',
        rubric: item.rubric || null,
        scheduledFor: item.scheduledFor || null,
        scheduledLabel: item.scheduledLabel || null,
        status: 'skipped',
        reason,
        updatedAt: nowIso,
        origin: item.origin || 'manual',
        channel: 'main'
      };
      await saveAppState(env, state, `chore(final): skip slot ${slotKey}`);
    }
  }
  await savePanelStore(env, store, `chore(final): skip item ${item.id}`);
  return json(flattenResult(store, state, config, item), 200);
}

async function actionRemoveItem(env, ctx, data) {
  const { store, state, config } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  const status = normalizeStatus(item.status);
  if (['published', 'publishing'].includes(status)) {
    return fail('Нельзя удалить опубликованный пост или пост в публикации', 409);
  }
  store.items = store.items.filter((entry) => !entry || entry.id !== itemId);
  await savePanelStore(env, store, `chore(final): remove item ${itemId}`);
  return json({ ok: true, removed: itemId, summary: makeSummary(store, state, config) }, 200);
}

async function actionReorderItem(env, ctx, data) {
  const { store, state, config } = ctx;
  const itemId = String(data.itemId || data.id || data.item_id || '').trim();
  const item = findItemInStore(store, itemId);
  if (!item) return fail(`Пост ${itemId || '(не указан)'} не найден`, 404);
  const queueItems = store.items
    .filter((entry) => entry && ['queued', 'draft', 'proposal'].includes(normalizeStatus(entry.status)))
    .sort((a, b) => {
      const ao = a.order != null ? Number(a.order) : 0;
      const bo = b.order != null ? Number(b.order) : 0;
      if (ao !== bo) return ao - bo;
      return String(a.scheduledFor || a.createdAt || '').localeCompare(String(b.scheduledFor || b.createdAt || ''));
    });
  const index = queueItems.findIndex((entry) => entry.id === itemId);
  if (index < 0) return fail('Пост не входит в очередь/черновики', 409);
  let newIndex = index;
  if (data.direction === 'up' || data.direction === 'down') {
    newIndex = data.direction === 'up' ? index - 1 : index + 1;
  } else if (data.position != null) {
    newIndex = Number(data.position);
  } else if (data.beforeId) {
    const beforeIdx = queueItems.findIndex((entry) => entry.id === data.beforeId);
    if (beforeIdx >= 0) newIndex = beforeIdx;
  }
  if (!Number.isFinite(newIndex)) return fail('Некорректная позиция', 400);
  newIndex = Math.max(0, Math.min(queueItems.length - 1, newIndex));
  const [moved] = queueItems.splice(index, 1);
  queueItems.splice(newIndex, 0, moved);
  queueItems.forEach((entry, idx) => {
    entry.order = idx;
    entry.updatedAt = idx === newIndex ? isoNow() : entry.updatedAt;
  });
  await savePanelStore(env, store, `chore(final): reorder panel item ${itemId}`);
  return json(flattenResult(store, state, config, item), 200);
}

async function actionUpdateSettings(env, ctx, data) {
  const { store, state, config } = ctx;
  const incoming = data.settings && typeof data.settings === 'object' ? data.settings : data;
  const current = store.settings && typeof store.settings === 'object' ? { ...store.settings } : {};
  const allowed = [
    'autopostEnabled',
    'autoPublishMinutes',
    'autoCancelMinutes',
    'highlightThreshold',
    'editor',
    'composer',
    'theme'
  ];
  for (const key of allowed) {
    if (incoming[key] !== undefined) {
      if (['autopostEnabled'].includes(key)) current[key] = Boolean(incoming[key]);
      else if (['autoPublishMinutes', 'autoCancelMinutes', 'highlightThreshold'].includes(key)) {
        const num = Number(incoming[key]);
        if (Number.isFinite(num) && num > 0) current[key] = num;
      } else if (incoming[key] && typeof incoming[key] === 'object') {
        current[key] = { ...(current[key] && typeof current[key] === 'object' ? current[key] : {}), ...incoming[key] };
      } else {
        current[key] = incoming[key];
      }
    }
  }
  store.settings = current;
  await savePanelStore(env, store, 'chore(final): update panel settings');
  return json({ ok: true, settings: (makeSummary(store, state, config).settings), summary: makeSummary(store, state, config) }, 200);
}

export async function onRequestPost({ request, env }) {
  const unauthorized = await requireSession(request, env);
  if (unauthorized) return unauthorized;
  try {
    const body = await readBody(request);
    if (!body) return fail('Invalid JSON body', 400);
    const data = extractData(body);
    const action = String(body.action || data.action || '').trim().toLowerCase();
    if (!action) return fail('action is required', 400);
    const requestId = String(body.request_id || data.request_id || '').trim() || randomId('final');

    if (HEAVY_ACTIONS.has(action)) {
      if (action === 'ai_edit' && !String(data.instruction || data.prompt || '').trim()) {
        return fail('Опишите, что нужно изменить в посте', 400);
      }
      if (['regenerate_cover', 'regenerate_video', 'ai_edit', 'regenerate_text'].includes(action)) {
        if (!String(data.itemId || data.id || data.item_id || '').trim()) {
          return fail('itemId is required', 400);
        }
      }
      try {
        return await dispatchHeavy(env, action, data, requestId);
      } catch (error) {
        return json({ ok: false, error: error && error.message ? error.message : 'Dispatch failed', request_id: requestId }, 502);
      }
    }

    if (!IMMEDIATE_ACTIONS.has(action)) {
      return fail(`Неизвестное действие: ${action}`, 400);
    }

    const [store, state, config] = await Promise.all([
      loadPanelStore(env),
      loadAppState(env),
      loadConfig(env)
    ]);
    const ctx = { store, state, config, nowIso: isoNow() };

    if (action === 'refresh') {
      return json({ ok: true, summary: makeSummary(store, state, config) }, 200);
    }
    if (action === 'create_manual') return actionCreateManual(env, ctx, data);
    if (action === 'edit_item') return actionEditItem(env, ctx, data);
    if (action === 'queue_item') return actionQueueItem(env, ctx, data);
    if (action === 'unqueue_item') return actionUnqueueItem(env, ctx, data);
    if (action === 'skip_item') return actionSkipItem(env, ctx, data);
    if (action === 'remove_item') return actionRemoveItem(env, ctx, data);
    if (action === 'reorder_item' || action === 'move_item') return actionReorderItem(env, ctx, data);
    if (action === 'update_settings') return actionUpdateSettings(env, ctx, data);
    return fail(`Неизвестное действие: ${action}`, 400);
  } catch (error) {
    return json({ ok: false, error: error && error.message ? error.message : 'Action failed' }, 502);
  }
}

export async function onRequest(context) {
  if (context.request.method === 'POST') return onRequestPost(context);
  return json({ ok: false, error: 'Method Not Allowed' }, 405);
}
