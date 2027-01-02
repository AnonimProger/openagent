/* Theme bootstrap (replaces the former inline head script). */
(() => {
  try {
    const saved = localStorage.getItem('site_theme');
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    document.documentElement.dataset.theme = saved === 'light' || saved === 'dark' ? saved : (prefersLight ? 'light' : 'dark');
  } catch (e) {
    document.documentElement.dataset.theme = 'dark';
  }
})();

/* Progressive Web App: register the static-shell service worker. */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

/* FinAl / OpenAgent frontend bundle. OpenAgent scripts below keep their original behavior; the FinAl Studio App Shell is appended at the end. */
    (() => {
      const HISTORY_KEYS = {
        chat: 'ai_chat_history_v1',
        edit: 'ai_task_history_v1'
      };
      const DRAFT_KEYS = {
        chat: 'ai_draft_chat',
        edit: 'ai_draft_task'
      };
      const ACTIVE_TASK_KEY = 'ai_active_task_v1';
      const MAX_HISTORY = 100;
      const MAX_CONTEXT_MESSAGES = 20;
      const ACTIVE_TASK_TTL_MS = 12 * 60 * 1000;
      const MAX_CLIENT_RETRIES = 2;
      const FAVORITE_MODELS_KEY = 'ai_favorite_models_v1';
      const FAVORITE_AGENTS_KEY = 'ai_favorite_agents_v1';
      const SELECTED_MODEL_KEYS = {
        chat: 'ai_selected_model_chat',
        edit: 'ai_selected_model_task'
      };
      const SELECTED_AGENT_KEYS = {
        chat: 'ai_selected_agent_chat',
        edit: 'ai_selected_agent_task'
      };
      const MODELS_CACHE_KEY = 'ai_models_cache_v1';
      const MODEL_PICKER_SIZE_KEY = 'ai_model_picker_size_v1';
      const MODEL_PICKER_MIN_WIDTH = 220;
      const MODEL_PICKER_MIN_HEIGHT = 220;
      const DEFAULT_MODEL = 'opencode/deepseek-v4.1-flash-free';
      const DEFAULT_AGENT = 'build';
      const CANCEL_HARD_FALLBACK_MS = 14000;

      const panel = document.getElementById('chat-history');
      const backdrop = document.getElementById('agent-backdrop');
      const launcher = document.getElementById('agent-launcher');
      const historyList = document.getElementById('history-list');
      const historyCount = document.getElementById('history-count');
      const historyClear = document.getElementById('history-clear');
      const historyPrompt = document.getElementById('history-prompt');
      const historySend = document.getElementById('history-send');
      const historyStatus = document.getElementById('history-status');
      const taskStatus = document.getElementById('task-status');
      const taskStatusText = document.getElementById('task-status-text');
      const taskStatusStop = document.getElementById('task-status-stop');
      const modeButtons = Array.from(document.querySelectorAll('[data-agent-mode]'));
      const warmBadge = document.getElementById('warm-badge');
      const warmCountdown = document.getElementById('warm-countdown');
      const warmSleepBtn = document.getElementById('warm-sleep-btn');
      const agentFoot = document.getElementById('agent-foot');
      const contextToggle = document.getElementById('history-context-toggle');
      const contextLabel = document.getElementById('history-context-label');
      const selfImproveToggle = document.getElementById('self-improve-toggle');
      const apiRateLimit = document.getElementById('api-rate-limit');
      const modelPickerToggle = document.getElementById('model-picker-toggle');
      const modelPickerCurrent = document.getElementById('model-picker-current');
      const modelsRefreshBtn = document.getElementById('models-refresh-btn');
      const favoriteChips = document.getElementById('favorite-chips');
      const modelWarning = document.getElementById('model-warning');
      const modelWarningText = document.getElementById('model-warning-text');
      const modelResetBtn = document.getElementById('model-reset-btn');
      const modelPicker = document.getElementById('model-picker');
      const modelPickerResizeHandles = Array.from(document.querySelectorAll('[data-picker-resize]'));
      const modelSearchInput = document.getElementById('model-search-input');
      const modelsSyncBtn = document.getElementById('models-sync-btn');
      const modelsUpgradeBtn = document.getElementById('models-upgrade-btn');
      const modelPickerClose = document.getElementById('model-picker-close');
      const modelTabs = Array.from(document.querySelectorAll('[data-model-tab]'));
      const mobilePickerSections = Array.from(document.querySelectorAll('[data-picker-section]'));
      const providerStatus = document.getElementById('provider-status');
      const modelList = document.getElementById('model-list');
      const agentList = document.getElementById('agent-list');
      const modelsSyncStatusEl = document.getElementById('models-sync-status');
      const commitsLock = document.getElementById('commits-lock');
      const commitsContent = document.getElementById('commits-content');
      const commitsLockBtn = document.getElementById('commits-lock-btn');
      const commitsList = document.getElementById('commits-list');
      const commitsRefresh = document.getElementById('commits-refresh');
      const agentOptions = document.getElementById('agent-options');
      const agentOptionsBackdrop = document.getElementById('agent-options-backdrop');
      const agentOptionsToggles = Array.from(document.querySelectorAll('[data-agent-options]'));
      const agentOptionsClosers = Array.from(document.querySelectorAll('[data-agent-options-close]'));
      const agentModeBadge = document.getElementById('agent-mode-badge');
      const composerOptionsLabel = document.getElementById('composer-options-label');
      const composerOptionsDot = document.querySelector('.composer-options-dot');

      const gate = document.getElementById('agent-gate');
      const gateForm = document.getElementById('agent-gate-form');
      const gateSecret = document.getElementById('agent-gate-secret');
      const gateError = document.getElementById('agent-gate-error');
      const gateSubmit = document.getElementById('agent-gate-submit');
      const gateClose = document.getElementById('agent-gate-close');
      const gateReveal = document.getElementById('agent-gate-reveal');

      const revertDialog = document.getElementById('revert-dialog');
      const revertForm = document.getElementById('revert-form');
      const revertCommitName = document.getElementById('revert-commit-name');
      const revertError = document.getElementById('revert-error');
      const revertConfirm = document.getElementById('revert-confirm');
      const revertCancel = document.getElementById('revert-cancel');
      const revertDialogClose = document.getElementById('revert-dialog-close');

      let openPanelAfterGate = true;

      let secret = '';
      let unlocked = false;
      let sending = false;
      let pendingUnlockCallbacks = [];
      let agentMode = 'chat';
      try {
        const savedMode = localStorage.getItem('ai_agent_mode');
        if (savedMode === 'chat' || savedMode === 'edit') agentMode = savedMode;
      } catch (e) {}
      let selfImproveEnabled = false;
      try {
        selfImproveEnabled = agentMode === 'edit' && localStorage.getItem('ai_self_improve') === '1';
      } catch (e) {}

      let activePollGen = 0;
      let pollTimer = null;
      let cancelFallbackTimer = null;
      let latestReportRequested = false;
      let toastTimer = null;
      const deployTrackers = new Map();

      let serverOffset = 0;
      let warmSession = { active: false, warmUntil: null, runId: null, state: '', activeRequestId: null };
      let warmPollBusy = false;
      let activeTask = null;
      let restoredTask = null;

      let modelsCatalog = null;
      let modelsSyncStatus = null;
      let modelPickerOpen = false;
      let agentOptionsOpen = false;
      let modelPickerSize = readModelPickerSize();
      let modelPickerResizeState = null;
      let modelTab = 'free';
      let modelSearch = '';
      let mobilePickerSection = 'models';
      let viewportBaselineHeight = 0;
      let lastViewportHeight = 0;
      let lastViewportWidth = 0;
      let lastKeyboardOpen = false;
      let historyAutoScrollTimer = 0;
      let modelsSyncing = false;
      let syncPollTimer = null;
      let syncPollGen = 0;
      let syncAbortController = null;
      let selectedModels = {
        chat: readStoredValue(SELECTED_MODEL_KEYS.chat),
        edit: readStoredValue(SELECTED_MODEL_KEYS.edit)
      };
      let selectedAgents = {
        chat: readStoredValue(SELECTED_AGENT_KEYS.chat),
        edit: readStoredValue(SELECTED_AGENT_KEYS.edit)
      };
      let favoriteModels = readStoredArray(FAVORITE_MODELS_KEY);
      let favoriteAgents = readStoredArray(FAVORITE_AGENTS_KEY);
      let editingState = null;
      let editFlowGen = 0;
      let commitsData = [];
      let commitsLoading = false;
      let expandedCommitSha = null;
      const commitDetails = new Map();
      const commitLoading = new Set();
      let pendingRevertCommit = null;
      let reverting = false;

      function normalizeMode(mode) {
        return mode === 'edit' ? 'edit' : 'chat';
      }

      function isPhoneViewport() {
        // The compact full-screen agent layout is shared by phones and
        // portrait tablets (the app shell switches at 900px as well).
        return Boolean(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
      }

      function isEditableElement(el) {
        return Boolean(el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable));
      }

      function readStoredValue(key) {
        try {
          return localStorage.getItem(key) || '';
        } catch (e) {
          return '';
        }
      }

      function readStoredArray(key) {
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || '[]');
          return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : [];
        } catch (e) {
          return [];
        }
      }

      function writeStoredArray(key, values) {
        try {
          localStorage.setItem(key, JSON.stringify(Array.from(new Set(values.filter(Boolean)))));
        } catch (e) {}
      }

      function generateUid() {
        try {
          if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
        } catch (e) {}
        return `uid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      }

      function nowServer() {
        return Date.now() + serverOffset;
      }

      function loadHistoryForMode(mode) {
        const key = HISTORY_KEYS[normalizeMode(mode)];
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || '[]');
          if (Array.isArray(parsed)) {
            return parsed
              .filter((m) => m && typeof m.text === 'string' && ['user', 'assistant', 'error'].includes(m.role))
              .map((m) => {
                if (!m.uid) m.uid = generateUid();
                return m;
              });
          }
        } catch (e) {}
        return [];
      }

      const histories = {
        chat: loadHistoryForMode('chat'),
        edit: loadHistoryForMode('edit')
      };

      function getHistory(mode) {
        return histories[normalizeMode(mode || agentMode)];
      }

      function getAllHistories() {
        return histories.chat.concat(histories.edit);
      }

      function plural(n, forms) {
        const mod10 = n % 10;
        const mod100 = n % 100;
        if (mod10 === 1 && mod100 !== 11) return forms[0];
        if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
        return forms[2];
      }

      function saveHistory(mode) {
        const targetMode = normalizeMode(mode || agentMode);
        histories[targetMode] = histories[targetMode].slice(-MAX_HISTORY);
        try {
          localStorage.setItem(HISTORY_KEYS[targetMode], JSON.stringify(histories[targetMode]));
        } catch (e) {}
      }

      function formatTime(ts) {
        const d = new Date(ts || Date.now());
        if (Number.isNaN(d.getTime())) return '';
        try {
          return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        } catch (e) {
          return d.toLocaleString();
        }
      }

      function formatDuration(ms) {
        const value = Number(ms);
        if (!Number.isFinite(value) || value < 0) return '';
        const totalSeconds = Math.round(value / 1000);
        if (totalSeconds < 60) return `${totalSeconds} с`;
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes} мин ${seconds} с`;
      }

      function formatClock(totalSeconds) {
        const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      }

      function loadDraft(mode) {
        try {
          return localStorage.getItem(DRAFT_KEYS[normalizeMode(mode)]) || '';
        } catch (e) {
          return '';
        }
      }

      function saveDraft(mode, value) {
        const key = DRAFT_KEYS[normalizeMode(mode)];
        try {
          if (value) localStorage.setItem(key, value);
          else localStorage.removeItem(key);
        } catch (e) {}
      }

      function normalizeCatalog(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const models = (Array.isArray(raw.models) ? raw.models : [])
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const id = String(item.id || '').trim();
            if (!id) return null;
            const provider = String(item.provider || id.split('/')[0] || '').trim();
            const name = String(item.name || id.slice(id.indexOf('/') + 1) || id).trim();
            return {
              id,
              provider,
              name,
              isFree: Boolean(item.isFree),
              providerConfigured: Boolean(item.providerConfigured)
            };
          })
          .filter(Boolean);
        const agents = (Array.isArray(raw.agents) ? raw.agents : [])
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const id = String(item.id || '').trim();
            if (!id) return null;
            return {
              id,
              name: String(item.name || id).trim() || id,
              description: String(item.description || '').trim()
            };
          })
          .filter(Boolean);
        const configuredProviders = (Array.isArray(raw.configuredProviders) ? raw.configuredProviders : [])
          .map((item) => String(item || '').trim())
          .filter(Boolean);
        return {
          version: Number(raw.version) || 1,
          syncId: raw.syncId != null ? String(raw.syncId) : '',
          updatedAt: raw.updatedAt != null ? String(raw.updatedAt) : '',
          cliVersion: raw.cliVersion != null ? String(raw.cliVersion) : '',
          defaultModel: raw.defaultModel != null && String(raw.defaultModel).trim() ? String(raw.defaultModel).trim() : DEFAULT_MODEL,
          defaultAgent: raw.defaultAgent != null && String(raw.defaultAgent).trim() ? String(raw.defaultAgent).trim() : DEFAULT_AGENT,
          configuredProviders,
          models,
          agents,
          lastSyncError: raw.lastSyncError ? String(raw.lastSyncError) : null
        };
      }

      function normalizeSyncStatus(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const status = String(raw.status || '').trim().toLowerCase();
        if (!status) return null;
        return {
          status: status === 'ok' ? 'ok' : 'error',
          syncId: raw.syncId != null ? String(raw.syncId) : '',
          updatedAt: raw.updatedAt != null ? String(raw.updatedAt) : '',
          cliVersion: raw.cliVersion != null ? String(raw.cliVersion) : '',
          modelCount: Number.isFinite(Number(raw.modelCount)) ? Number(raw.modelCount) : 0,
          error: raw.error ? String(raw.error) : null
        };
      }

      function loadModelsCache() {
        try {
          const raw = localStorage.getItem(MODELS_CACHE_KEY);
          if (!raw) return;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object') return;
          const catalogSource = parsed.catalog != null ? parsed.catalog : (Array.isArray(parsed.models) ? parsed : null);
          const catalog = normalizeCatalog(catalogSource);
          if (catalog) modelsCatalog = catalog;
          const sync = normalizeSyncStatus(parsed.syncStatus || (catalogSource && catalogSource.syncStatus));
          if (sync) modelsSyncStatus = sync;
        } catch (e) {}
      }

      function saveModelsCache() {
        try {
          localStorage.setItem(MODELS_CACHE_KEY, JSON.stringify({
            catalog: modelsCatalog,
            syncStatus: modelsSyncStatus,
            savedAt: Date.now()
          }));
        } catch (e) {}
      }

      function getSelectedModel(mode) {
        const target = normalizeMode(mode || agentMode);
        return selectedModels[target]
          || (modelsCatalog && modelsCatalog.defaultModel)
          || DEFAULT_MODEL;
      }

      function getSelectedAgent(mode) {
        const target = normalizeMode(mode || agentMode);
        return selectedAgents[target]
          || (modelsCatalog && modelsCatalog.defaultAgent)
          || DEFAULT_AGENT;
      }

      function setSelectedModel(mode, modelId) {
        const target = normalizeMode(mode || agentMode);
        selectedModels[target] = String(modelId || '').trim();
        try {
          if (selectedModels[target]) localStorage.setItem(SELECTED_MODEL_KEYS[target], selectedModels[target]);
          else localStorage.removeItem(SELECTED_MODEL_KEYS[target]);
        } catch (e) {}
        renderModelUI();
      }

      function setSelectedAgent(mode, agentId) {
        const target = normalizeMode(mode || agentMode);
        selectedAgents[target] = String(agentId || '').trim();
        try {
          if (selectedAgents[target]) localStorage.setItem(SELECTED_AGENT_KEYS[target], selectedAgents[target]);
          else localStorage.removeItem(SELECTED_AGENT_KEYS[target]);
        } catch (e) {}
        renderModelUI();
      }

      function toggleFavoriteModel(modelId) {
        const id = String(modelId || '').trim();
        if (!id) return;
        const set = new Set(favoriteModels);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        favoriteModels = Array.from(set);
        writeStoredArray(FAVORITE_MODELS_KEY, favoriteModels);
        renderModelUI();
      }

      function toggleFavoriteAgent(agentId) {
        const id = String(agentId || '').trim();
        if (!id) return;
        const set = new Set(favoriteAgents);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        favoriteAgents = Array.from(set);
        writeStoredArray(FAVORITE_AGENTS_KEY, favoriteAgents);
        renderModelUI();
      }

      function getMissingSelectionInfo(mode) {
        if (!modelsCatalog) return null;
        const target = normalizeMode(mode || agentMode);
        const savedModel = selectedModels[target];
        const savedAgent = selectedAgents[target];
        const missingModel = savedModel && !modelsCatalog.models.some((m) => m.id === savedModel) ? savedModel : '';
        const missingAgent = savedAgent && !modelsCatalog.agents.some((a) => a.id === savedAgent) ? savedAgent : '';
        if (!missingModel && !missingAgent) return null;
        const parts = [];
        if (missingModel) parts.push(`модель ${missingModel}`);
        if (missingAgent) parts.push(`агент ${missingAgent}`);
        return { missingModel, missingAgent, text: `Выбранные ${parts.join(' и ')} отсутствуют в каталоге.` };
      }

      function readModelPickerSize() {
        try {
          const parsed = JSON.parse(localStorage.getItem(MODEL_PICKER_SIZE_KEY) || 'null');
          if (!parsed || typeof parsed !== 'object') return { width: 0, height: 0 };
          return {
            width: Number.isFinite(parsed.width) && parsed.width > 0 ? Math.round(parsed.width) : 0,
            height: Number.isFinite(parsed.height) && parsed.height > 0 ? Math.round(parsed.height) : 0
          };
        } catch (e) {
          return { width: 0, height: 0 };
        }
      }

      function saveModelPickerSize() {
        try {
          localStorage.setItem(MODEL_PICKER_SIZE_KEY, JSON.stringify(modelPickerSize));
        } catch (e) {}
      }

      function getModelPickerAvailableWidth() {
        const container = (agentOptions && agentOptions.querySelector('.agent-sheet-body')) || agentFoot;
        if (!container) return MODEL_PICKER_MIN_WIDTH;
        const style = getComputedStyle(container);
        const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        return Math.max(140, container.clientWidth - padding);
      }

      function getModelPickerMaxHeight() {
        if (!panel || !modelPicker) return MODEL_PICKER_MIN_HEIGHT;
        const sheetBody = agentOptions ? agentOptions.querySelector('.agent-sheet-body') : null;
        if (sheetBody) {
          return Math.max(MODEL_PICKER_MIN_HEIGHT, sheetBody.clientHeight - 120);
        }
        const head = panel.querySelector('.agent-head');
        const headHeight = head ? head.offsetHeight : 0;
        const otherFooterHeight = agentFoot ? Math.max(0, agentFoot.offsetHeight - modelPicker.offsetHeight) : 0;
        return Math.max(MODEL_PICKER_MIN_HEIGHT, panel.clientHeight - headHeight - otherFooterHeight - 8);
      }

      function applyModelPickerSize() {
        if (!modelPicker || !modelPickerOpen) return;
        // On phones the picker is a full-width single-scroll section; never
        // apply desktop resize dimensions saved from a previous session.
        if (isPhoneViewport()) {
          modelPicker.style.removeProperty('width');
          modelPicker.style.removeProperty('height');
          return;
        }
        const availableWidth = getModelPickerAvailableWidth();
        const minWidth = Math.min(MODEL_PICKER_MIN_WIDTH, availableWidth);
        if (modelPickerSize.width) {
          const width = Math.max(minWidth, Math.min(modelPickerSize.width, availableWidth));
          modelPicker.style.width = `${width}px`;
        } else {
          modelPicker.style.removeProperty('width');
        }
        const maxHeight = getModelPickerMaxHeight();
        if (modelPickerSize.height) {
          const height = Math.max(MODEL_PICKER_MIN_HEIGHT, Math.min(modelPickerSize.height, maxHeight));
          modelPicker.style.height = `${height}px`;
        } else {
          modelPicker.style.removeProperty('height');
          if (modelPicker.getBoundingClientRect().height > maxHeight) {
            modelPicker.style.height = `${maxHeight}px`;
          }
        }
      }

      function startModelPickerResize(axis, event) {
        if (!modelPicker || !modelPickerOpen || isPhoneViewport()) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        const rect = modelPicker.getBoundingClientRect();
        const availableWidth = getModelPickerAvailableWidth();
        modelPickerResizeState = {
          pointerId: event.pointerId,
          axis,
          startX: event.clientX,
          startY: event.clientY,
          startWidth: rect.width,
          startHeight: rect.height,
          minWidth: Math.min(MODEL_PICKER_MIN_WIDTH, availableWidth),
          maxWidth: availableWidth,
          minHeight: MODEL_PICKER_MIN_HEIGHT,
          maxHeight: getModelPickerMaxHeight()
        };
        try {
          if (event.currentTarget && typeof event.currentTarget.setPointerCapture === 'function') {
            event.currentTarget.setPointerCapture(event.pointerId);
          }
        } catch (e) {}
        document.body.classList.add(axis === 'right' ? 'picker-resize-ew' : 'picker-resize-ns');
      }

      function onModelPickerResizeMove(event) {
        const state = modelPickerResizeState;
        if (!state || !modelPicker || event.pointerId !== state.pointerId) return;
        event.preventDefault();
        if (state.axis === 'right') {
          const width = Math.max(state.minWidth, Math.min(state.startWidth + (event.clientX - state.startX), state.maxWidth));
          modelPickerSize.width = Math.round(width);
          modelPicker.style.width = `${modelPickerSize.width}px`;
        } else {
          const height = Math.max(state.minHeight, Math.min(state.startHeight - (event.clientY - state.startY), state.maxHeight));
          modelPickerSize.height = Math.round(height);
          modelPicker.style.height = `${modelPickerSize.height}px`;
        }
      }

      function stopModelPickerResize(event) {
        if (!modelPickerResizeState) return;
        if (event && event.pointerId !== undefined && event.pointerId !== modelPickerResizeState.pointerId) return;
        modelPickerResizeState = null;
        document.body.classList.remove('picker-resize-ns', 'picker-resize-ew');
        saveModelPickerSize();
      }

      function closeModelPicker() {
        if (!modelPickerOpen) return;
        modelPickerOpen = false;
        renderModelUI();
      }

      function setAgentOptionsOpen(open) {
        const next = Boolean(open);
        if (agentOptionsOpen === next) return;
        agentOptionsOpen = next;
        if (agentOptions) agentOptions.hidden = !next;
        if (agentPanelBackdropForSheet()) agentPanelBackdropForSheet().hidden = !next;
        if (panel) panel.classList.toggle('sheet-open', next);
        agentOptionsToggles.forEach((btn) => btn.setAttribute('aria-expanded', String(next)));
        if (!next && modelPickerOpen) closeModelPicker();
        if (next && agentOptions) {
          // Free the screen space: an open keyboard must not cover the settings sheet.
          const active = document.activeElement;
          if (isPhoneViewport() && active && panel && panel.contains(active) && isEditableElement(active)) {
            try { active.blur(); } catch (e) {}
          }
          const body = agentOptions.querySelector('.agent-sheet-body');
          if (body) body.scrollTop = 0;
          syncAgentViewportHeight();
        }
      }

      function agentPanelBackdropForSheet() {
        return document.getElementById('agent-options-backdrop');
      }

      function resizeHistoryPrompt() {
        if (!historyPrompt) return;
        historyPrompt.style.height = 'auto';
        const max = 160;
        const next = Math.min(Math.max(historyPrompt.scrollHeight, 40), max);
        historyPrompt.style.height = `${next}px`;
        historyPrompt.style.overflowY = historyPrompt.scrollHeight > max ? 'auto' : 'hidden';
      }

      function updateAgentChrome() {
        const isEdit = agentMode === 'edit';
        if (agentModeBadge) {
          agentModeBadge.textContent = isEdit
            ? (selfImproveEnabled ? 'Автономно' : 'Задача')
            : 'Чат';
          agentModeBadge.classList.toggle('is-edit', isEdit);
        }
        if (composerOptionsDot) composerOptionsDot.classList.toggle('is-edit', isEdit);
        if (composerOptionsLabel) {
          const model = getSelectedModel(agentMode);
          const shortModel = model.includes('/') ? model.split('/').pop() : model;
          const modeLabel = isEdit ? (selfImproveEnabled ? 'Изменить систему' : 'Задача') : 'Чат';
          composerOptionsLabel.textContent = `${modeLabel} · ${shortModel}`;
        }
      }

      function syncAgentViewportHeight() {
        if (!panel) return;
        const vv = window.visualViewport;
        const height = Math.round(
          vv && Number.isFinite(vv.height) && vv.height > 0
            ? vv.height
            : (window.innerHeight || document.documentElement.clientHeight || 0)
        );
        if (!height) return;
        const width = Math.round(
          vv && Number.isFinite(vv.width) && vv.width > 0
            ? vv.width
            : (window.innerWidth || document.documentElement.clientWidth || 0)
        );
        const top = Math.max(0, Math.round(vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0));
        const left = Math.max(0, Math.round(vv && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0));
        panel.style.setProperty('--agent-vh', `${height}px`);
        if (width > 0) panel.style.setProperty('--agent-vw', `${width}px`);
        panel.style.setProperty('--agent-vv-top', `${top}px`);
        panel.style.setProperty('--agent-vv-left', `${left}px`);

        const phone = isPhoneViewport();
        if (!phone) {
          viewportBaselineHeight = 0;
          lastViewportHeight = height;
          lastViewportWidth = width;
          lastKeyboardOpen = false;
          document.body.classList.remove('agent-keyboard-open');
          return;
        }

        const orientationChanged = lastViewportWidth > 0 && Math.abs(width - lastViewportWidth) > 80;
        if (orientationChanged || !viewportBaselineHeight || height > viewportBaselineHeight) {
          viewportBaselineHeight = height;
        }
        lastViewportWidth = width;

        const active = document.activeElement;
        const editableFocused = Boolean(active && panel.contains(active) && isEditableElement(active));
        // Works for both iOS overlay keyboard (layout viewport unchanged) and
        // Android resizes-content (innerHeight shrinks together with visualViewport).
        const keyboardOpen = Boolean(
          editableFocused
          && viewportBaselineHeight
          && height < viewportBaselineHeight - 120
        );
        const heightChanged = lastViewportHeight > 0 && Math.abs(height - lastViewportHeight) > 1;
        const keyboardChanged = keyboardOpen !== lastKeyboardOpen;
        lastViewportHeight = height;
        lastKeyboardOpen = keyboardOpen;
        document.body.classList.toggle('agent-keyboard-open', keyboardOpen && isPanelOpen());

        if (isPanelOpen() && (keyboardOpen || keyboardChanged) && (heightChanged || keyboardChanged)) {
          if (historyAutoScrollTimer) clearTimeout(historyAutoScrollTimer);
          historyAutoScrollTimer = setTimeout(() => {
            historyAutoScrollTimer = 0;
            scrollHistoryToBottom();
          }, 60);
        }
      }

      function renderModelBar() {
        if (!modelPickerToggle) return;
        const model = getSelectedModel(agentMode);
        const agent = getSelectedAgent(agentMode);
        modelPickerCurrent.textContent = `${model} · ${agent}`;
        modelPickerToggle.setAttribute('aria-expanded', String(modelPickerOpen));
        if (modelPicker) {
          modelPicker.hidden = !modelPickerOpen;
          if (modelPickerOpen) applyModelPickerSize();
        }
        if (modelsRefreshBtn) modelsRefreshBtn.disabled = modelsSyncing || !unlocked;
        if (modelsSyncBtn) modelsSyncBtn.disabled = modelsSyncing || !unlocked;
        if (modelsUpgradeBtn) modelsUpgradeBtn.disabled = modelsSyncing || !unlocked;
      }

      function renderFavoriteChips() {
        if (!favoriteChips) return;
        favoriteChips.innerHTML = '';
        const items = [];
        favoriteModels.forEach((id) => items.push({ type: 'model', id, label: id, active: id === getSelectedModel(agentMode) }));
        favoriteAgents.forEach((id) => items.push({ type: 'agent', id, label: `@${id}`, active: id === getSelectedAgent(agentMode) }));
        if (!items.length) {
          favoriteChips.hidden = true;
          return;
        }
        favoriteChips.hidden = false;
        items.forEach((item) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `favorite-chip${item.active ? ' active' : ''}`;
          btn.title = item.type === 'model' ? 'Выбрать избранную модель' : 'Выбрать избранного агента';
          btn.innerHTML = '<span aria-hidden="true">★</span>';
          const label = document.createElement('span');
          label.textContent = item.label;
          btn.append(label);
          btn.addEventListener('click', () => {
            if (item.type === 'model') setSelectedModel(agentMode, item.id);
            else setSelectedAgent(agentMode, item.id);
          });
          favoriteChips.append(btn);
        });
      }

      function renderModelWarning() {
        if (!modelWarning) return;
        const info = getMissingSelectionInfo(agentMode);
        if (!info) {
          modelWarning.hidden = true;
          modelWarningText.textContent = '';
          return;
        }
        modelWarning.hidden = false;
        modelWarningText.textContent = `${info.text} Выбор сброшен на модель по умолчанию или выберите другую.`;
      }

      function renderProviderStatus() {
        if (!providerStatus) return;
        providerStatus.innerHTML = '';
        if (!modelsCatalog) {
          const span = document.createElement('span');
          span.textContent = 'Каталог моделей ещё не загружен.';
          providerStatus.append(span);
          return;
        }
        const configured = new Set(modelsCatalog.configuredProviders || []);
        const providers = new Set(configured);
        modelsCatalog.models.forEach((m) => { if (m.provider) providers.add(m.provider); });
        if (!providers.size) {
          const span = document.createElement('span');
          span.textContent = 'Провайдеры не определены.';
          providerStatus.append(span);
          return;
        }
        const maxShow = 8;
        Array.from(providers).slice(0, maxShow).forEach((provider) => {
          const on = configured.has(provider);
          const pill = document.createElement('span');
          pill.className = `provider-pill ${on ? 'on' : 'off'}`;
          pill.textContent = `${provider}: ${on ? 'ключ найден' : 'не настроен'}`;
          pill.title = on ? 'Переменная окружения провайдера присутствует в раннере' : 'Переменная окружения провайдера не найдена';
          providerStatus.append(pill);
        });
        if (providers.size > maxShow) {
          const more = document.createElement('span');
          more.className = 'provider-pill off';
          more.textContent = `+${providers.size - maxShow}`;
          providerStatus.append(more);
        }
      }

      function renderModelPicker() {
        if (!modelPickerOpen) return;
        updateMobilePickerSection();
        renderProviderStatus();
        if (!modelList || !agentList) return;
        modelList.innerHTML = '';
        agentList.innerHTML = '';
        const query = modelSearch.trim().toLowerCase();
        const allModels = modelsCatalog ? modelsCatalog.models : [];
        const filteredModels = allModels.filter((model) => {
          if (modelTab === 'favorites' && !favoriteModels.includes(model.id)) return false;
          if (modelTab === 'free' && !model.isFree) return false;
          if (!query) return true;
          return `${model.id} ${model.provider} ${model.name}`.toLowerCase().includes(query);
        });

        if (!filteredModels.length) {
          const empty = document.createElement('div');
          empty.className = 'model-empty';
          empty.textContent = modelsCatalog
            ? (modelTab === 'favorites' ? 'В избранном пока нет моделей — отметьте ★ в списке «Все» или «Бесплатные».' : 'Модели не найдены.')
            : 'Каталог моделей не загружен. Нажмите «Обновить» после входа.';
          modelList.append(empty);
        } else {
          const current = getSelectedModel(agentMode);
          filteredModels.forEach((model) => {
            const row = document.createElement('div');
            row.className = `model-row${model.id === current ? ' selected' : ''}`;
            row.setAttribute('role', 'button');
            row.tabIndex = 0;
            const main = document.createElement('div');
            main.className = 'model-row-main';
            const title = document.createElement('div');
            title.className = 'model-row-title';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = model.name || model.id;
            title.append(nameSpan);
            if (model.isFree) {
              const badge = document.createElement('span');
              badge.className = 'model-badge free';
              badge.textContent = 'FREE';
              title.append(badge);
            }
            const sub = document.createElement('div');
            sub.className = `model-row-sub${model.providerConfigured ? '' : ' warn'}`;
            sub.textContent = `${model.id} · ${model.providerConfigured ? 'провайдер настроен' : 'провайдер не настроен'}`;
            main.append(title, sub);
            const star = document.createElement('button');
            star.type = 'button';
            const isFav = favoriteModels.includes(model.id);
            star.className = `model-star${isFav ? ' on' : ''}`;
            star.textContent = isFav ? '★' : '☆';
            star.title = isFav ? 'Убрать из избранного' : 'Добавить в избранное';
            star.setAttribute('aria-label', star.title);
            star.addEventListener('click', (event) => {
              event.stopPropagation();
              toggleFavoriteModel(model.id);
            });
            row.append(main, star);
            const select = () => setSelectedModel(agentMode, model.id);
            row.addEventListener('click', select);
            row.addEventListener('keydown', (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                select();
              }
            });
            modelList.append(row);
          });
        }

        const allAgents = modelsCatalog ? modelsCatalog.agents : [];
        const filteredAgents = allAgents.filter((agent) => {
          if (!query) return true;
          return `${agent.id} ${agent.name} ${agent.description}`.toLowerCase().includes(query);
        });
        if (!filteredAgents.length) {
          const empty = document.createElement('div');
          empty.className = 'model-empty';
          empty.textContent = modelsCatalog ? 'Агенты не найдены.' : 'Каталог агентов не загружен.';
          agentList.append(empty);
        } else {
          const currentAgent = getSelectedAgent(agentMode);
          filteredAgents.forEach((agent) => {
            const row = document.createElement('div');
            row.className = `model-row${agent.id === currentAgent ? ' selected' : ''}`;
            row.setAttribute('role', 'button');
            row.tabIndex = 0;
            const main = document.createElement('div');
            main.className = 'model-row-main';
            const title = document.createElement('div');
            title.className = 'model-row-title';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = `${agent.name} · ${agent.id}`;
            title.append(nameSpan);
            const sub = document.createElement('div');
            sub.className = 'model-row-sub';
            sub.textContent = agent.description || 'Без описания';
            main.append(title, sub);
            const star = document.createElement('button');
            star.type = 'button';
            const isFav = favoriteAgents.includes(agent.id);
            star.className = `model-star${isFav ? ' on' : ''}`;
            star.textContent = isFav ? '★' : '☆';
            star.title = isFav ? 'Убрать агента из избранного' : 'Добавить агента в избранное';
            star.setAttribute('aria-label', star.title);
            star.addEventListener('click', (event) => {
              event.stopPropagation();
              toggleFavoriteAgent(agent.id);
            });
            row.append(main, star);
            const select = () => setSelectedAgent(agentMode, agent.id);
            row.addEventListener('click', select);
            row.addEventListener('keydown', (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                select();
              }
            });
            agentList.append(row);
          });
        }

        modelTabs.forEach((tab) => {
          const active = tab.dataset.modelTab === modelTab;
          tab.classList.toggle('active', active);
          tab.setAttribute('aria-selected', String(active));
        });

        if (modelsSyncStatusEl) {
          if (modelsSyncing) {
            modelsSyncStatusEl.className = 'models-sync-status';
            modelsSyncStatusEl.textContent = 'Синхронизация каталога через раннер…';
          } else if (modelsSyncStatus) {
            const isError = modelsSyncStatus.status === 'error';
            modelsSyncStatusEl.className = `models-sync-status${isError ? ' error' : ''}`;
            const parts = [];
            if (isError) parts.push(`Ошибка синхронизации: ${modelsSyncStatus.error || 'неизвестная ошибка'}`);
            else parts.push(`Каталог обновлён: ${formatTime(modelsSyncStatus.updatedAt || Date.now())} · моделей: ${modelsSyncStatus.modelCount || (modelsCatalog ? modelsCatalog.models.length : 0)}`);
            if (modelsCatalog && modelsCatalog.cliVersion) parts.push(`CLI ${modelsCatalog.cliVersion}`);
            modelsSyncStatusEl.textContent = parts.join(' · ');
          } else {
            modelsSyncStatusEl.className = 'models-sync-status';
            modelsSyncStatusEl.textContent = modelsCatalog
              ? `В каталоге ${modelsCatalog.models.length} моделей · CLI ${modelsCatalog.cliVersion || '—'}`
              : '';
          }
        }
      }

      function updateMobilePickerSection() {
        if (modelPicker) modelPicker.dataset.mobileSection = mobilePickerSection;
        mobilePickerSections.forEach((button) => {
          const active = button.dataset.pickerSection === mobilePickerSection;
          button.classList.toggle('active', active);
          button.setAttribute('aria-selected', String(active));
        });
      }

      function renderModelUI() {
        renderModelBar();
        renderFavoriteChips();
        renderModelWarning();
        updateAgentChrome();
        updateMobilePickerSection();
        if (modelPickerOpen) renderModelPicker();
      }

      async function fetchModelsCatalog(showToastOnError) {
        if (!unlocked || !secret) return;
        try {
          const res = await fetch('/api/models', {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${secret}`
            },
            cache: 'no-store'
          });
          if (res.status === 401 || res.status === 403) {
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          const catalogSource = Object.prototype.hasOwnProperty.call(data, 'catalog') ? data.catalog : data;
          const catalog = catalogSource ? normalizeCatalog(catalogSource) : null;
          modelsCatalog = catalog || null;
          const sync = normalizeSyncStatus(data.syncStatus);
          if (sync) modelsSyncStatus = sync;
          saveModelsCache();
          renderModelUI();
        } catch (e) {
          if (showToastOnError) showToast(`Не удалось загрузить каталог моделей: ${e && e.message ? e.message : 'ошибка сети'}`);
          renderModelUI();
        }
      }

      function stopModelsSyncPolling() {
        syncPollGen += 1;
        if (syncPollTimer) {
          clearTimeout(syncPollTimer);
          syncPollTimer = null;
        }
        if (syncAbortController) {
          try { syncAbortController.abort(); } catch (e) {}
          syncAbortController = null;
        }
        modelsSyncing = false;
      }

      function finishModelsSync(status, message) {
        modelsSyncStatus = status;
        modelsSyncing = false;
        saveModelsCache();
        renderModelUI();
        if (message) showToast(message);
      }

      function startModelsSyncPolling(syncId, forceUpgrade, startedAt) {
        stopModelsSyncPolling();
        const gen = syncPollGen;
        const deadline = Date.now() + (forceUpgrade ? 180000 : 100000);
        modelsSyncing = true;
        renderModelUI();

        const poll = async () => {
          if (gen !== syncPollGen) return;
          if (Date.now() > deadline) {
            finishModelsSync({ status: 'error', syncId, updatedAt: new Date().toISOString(), modelCount: 0, error: 'Превышено время ожидания синхронизации' }, 'Синхронизация каталога не завершилась вовремя.');
            return;
          }
          try {
            const res = await fetch('/api/models', {
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${secret}`
              },
              cache: 'no-store'
            });
            if (gen !== syncPollGen) return;
            if (res.status === 401 || res.status === 403) {
              stopModelsSyncPolling();
              invalidateSecret('Неверный пароль. Введите пароль заново.');
              return;
            }
            if (res.ok) {
              let data = {};
              try { data = await res.json(); } catch (e) {}
              const catalogSource = Object.prototype.hasOwnProperty.call(data, 'catalog') ? data.catalog : data;
              const catalog = catalogSource ? normalizeCatalog(catalogSource) : null;
              modelsCatalog = catalog || null;
              saveModelsCache();
              renderModelUI();
              const sync = normalizeSyncStatus(data.syncStatus);
              if (sync && sync.syncId === syncId && (sync.status === 'ok' || sync.status === 'error')) {
                finishModelsSync(
                  sync,
                  sync.status === 'ok'
                    ? `Каталог моделей обновлён: ${sync.modelCount || (catalog ? catalog.models.length : 0)} моделей.`
                    : `Ошибка синхронизации каталога: ${sync.error || 'неизвестная ошибка'}`
                );
                return;
              }
              if (catalog && catalog.syncId === syncId && catalog.updatedAt && Date.parse(catalog.updatedAt) >= startedAt - 5000) {
                const status = catalog.lastSyncError
                  ? { status: 'error', syncId, updatedAt: catalog.updatedAt, cliVersion: catalog.cliVersion, modelCount: catalog.models.length, error: catalog.lastSyncError }
                  : { status: 'ok', syncId, updatedAt: catalog.updatedAt, cliVersion: catalog.cliVersion, modelCount: catalog.models.length, error: null };
                finishModelsSync(
                  status,
                  status.status === 'ok'
                    ? `Каталог моделей обновлён: ${status.modelCount} моделей.`
                    : `Ошибка синхронизации каталога: ${status.error}`
                );
                return;
              }
            }
          } catch (e) {
            if (gen !== syncPollGen) return;
          }
          if (gen !== syncPollGen) return;
          syncPollTimer = setTimeout(poll, 2500);
        };

        syncPollTimer = setTimeout(poll, 1800);
      }

      async function requestModelsSync(forceUpgrade) {
        if (modelsSyncing || !unlocked || !secret) return;
        modelsSyncing = true;
        renderModelUI();
        const startedAt = Date.now();
        try {
          const res = await fetch('/api/models', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${secret}`
            },
            body: JSON.stringify({ forceUpgrade: Boolean(forceUpgrade) })
          });
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (res.status === 401 || res.status === 403) {
            stopModelsSyncPolling();
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          if (res.status === 409) {
            modelsSyncing = false;
            renderModelUI();
            showToast(data.error || 'Раннер занят — синхронизация невозможна.');
            return;
          }
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          const syncId = data.syncId || data.requestId || '';
          showToast(forceUpgrade ? 'Обновление CLI и синхронизация каталога запущены' : 'Синхронизация каталога запущена');
          startModelsSyncPolling(syncId, Boolean(forceUpgrade), startedAt);
        } catch (e) {
          modelsSyncing = false;
          renderModelUI();
          showToast(`Не удалось запустить синхронизацию: ${e && e.message ? e.message : 'ошибка сети'}`);
        }
      }

      function generateRequestId() {
        try {
          if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
          }
        } catch (e) {}
        return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      }

      function escapeHtml(text) {
        return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        }[ch]));
      }

      function sanitizeHtml(html) {
        const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
        doc.querySelectorAll('script, style, iframe, object, embed, form, meta, link, base').forEach((node) => node.remove());
        doc.querySelectorAll('*').forEach((node) => {
          [...node.attributes].forEach((attr) => {
            const name = attr.name.toLowerCase();
            const value = attr.value.trim();
            if (name.startsWith('on')) node.removeAttribute(attr.name);
            if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^(javascript:|data:text\/html)/i.test(value)) {
              node.removeAttribute(attr.name);
            }
          });
        });
        return doc.body.innerHTML;
      }

      function renderMarkdown(text) {
        if (window.marked && typeof window.marked.parse === 'function') {
          try {
            return sanitizeHtml(window.marked.parse(String(text || '')));
          } catch (e) {}
        }
        return escapeHtml(text).replace(/\n/g, '<br>');
      }

      async function copyText(text) {
        const value = String(text == null ? '' : text);
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(value);
            return true;
          }
        } catch (e) {}
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        let ok = false;
        try {
          ok = document.execCommand('copy');
        } catch (e) {}
        area.remove();
        return ok;
      }

      function enhanceCodeBlocks(container) {
        container.querySelectorAll('pre').forEach((pre) => {
          if (pre.querySelector('.code-copy-btn')) return;
          const code = pre.querySelector('code') || pre;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'code-copy-btn';
          btn.textContent = 'Копировать';
          btn.title = 'Копировать блок кода';
          btn.addEventListener('click', async (event) => {
            event.stopPropagation();
            const ok = await copyText(code.textContent || '');
            btn.textContent = ok ? 'Скопировано' : 'Ошибка';
            btn.classList.toggle('copied', ok);
            setTimeout(() => {
              btn.textContent = 'Копировать';
              btn.classList.remove('copied');
            }, 1600);
          });
          pre.append(btn);
        });
      }

      const COPY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

      function makeCopyButton(text) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'history-copy';
        btn.title = 'Копировать сообщение';
        btn.setAttribute('aria-label', 'Копировать сообщение');
        btn.innerHTML = `${COPY_ICON}<span>Копировать</span>`;
        let resetTimer = null;
        btn.addEventListener('click', async (event) => {
          event.stopPropagation();
          const ok = await copyText(text);
          const label = btn.querySelector('span');
          if (label) label.textContent = ok ? 'Скопировано' : 'Ошибка';
          btn.classList.toggle('copied', ok);
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            if (label) label.textContent = 'Копировать';
            btn.classList.remove('copied');
          }, 1600);
        });
        return btn;
      }

      function showToast(message) {
        let toast = document.getElementById('report-toast');
        if (!toast) {
          toast = document.createElement('div');
          toast.id = 'report-toast';
          toast.className = 'report-toast';
          toast.setAttribute('role', 'status');
          toast.setAttribute('aria-live', 'polite');
          document.body.append(toast);
        }
        toast.textContent = message;
        requestAnimationFrame(() => toast.classList.add('show'));
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove('show'), 4200);
      }

      function scrollHistoryToBottom() {
        requestAnimationFrame(() => {
          historyList.scrollTop = historyList.scrollHeight;
        });
      }

      function getContextMessages(previous) {
        return previous
          .filter((m) => m && m.text && m.text.trim())
          .slice(-MAX_CONTEXT_MESSAGES);
      }

      function buildPromptWithContext(previous, prompt) {
        const included = getContextMessages(previous);
        if (!included.length) return prompt;

        const context = included
          .map((m) => {
            const author = m.role === 'user' ? 'Пользователь' : m.role === 'error' ? 'Система (ошибка)' : 'Агент';
            return `${author}: ${m.text}`;
          })
          .join('\n');

        return `Контекст предыдущей переписки:\n${context}\n\nНовое сообщение пользователя:\n${prompt}`;
      }

      function findLastUserPrompt(mode) {
        const list = getHistory(mode);
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const m = list[i];
          if (m && m.role === 'user' && typeof m.text === 'string' && m.text.trim()) return m.text;
        }
        return '';
      }

      function addMessage(role, text, extra, mode) {
        const targetMode = normalizeMode(mode || agentMode);
        const message = Object.assign({}, extra || {}, {
          role,
          text,
          ts: extra && extra.ts != null ? extra.ts : Date.now()
        });
        histories[targetMode].push(message);
        saveHistory(targetMode);
        if (targetMode === agentMode) renderHistory();
        return message;
      }

      function normalizeReport(raw) {
        if (raw == null) return null;
        let data = raw;
        if (typeof data === 'string') {
          const trimmed = data.trim();
          if (!trimmed) return null;
          try {
            data = JSON.parse(trimmed);
          } catch (e) {
            return {
              id: '', mode: '', reply: trimmed, changedFiles: [], note: '', runUrl: '',
              ts: null, durationMs: null, isFallback: false, status: '', errorType: '', attemptsUsed: null, runId: null
            };
          }
          if (typeof data === 'string') {
            const reply = data.trim();
            return reply
              ? {
                  id: '', mode: '', reply, changedFiles: [], note: '', runUrl: '',
                  ts: null, durationMs: null, isFallback: false, status: '', errorType: '', attemptsUsed: null, runId: null
                }
              : null;
          }
        }
        if (!data || typeof data !== 'object') return null;

        const replyRaw = data.reply != null ? data.reply
          : data.message != null ? data.message
          : data.content != null ? data.content
          : '';
        let reply = '';
        if (typeof replyRaw === 'string') reply = replyRaw.trim();
        else if (replyRaw != null) {
          try {
            reply = JSON.stringify(replyRaw);
          } catch (e) {
            reply = String(replyRaw);
          }
        }
        if (!reply) return null;

        const rawId = data.id != null ? data.id : data.requestId != null ? data.requestId : data.request_id;
        const id = rawId != null ? String(rawId).trim() : '';

        const rawMode = String(data.mode || data.agent_mode || '').trim().toLowerCase();
        const mode = rawMode === 'chat' || rawMode === 'чат'
          ? 'chat'
          : rawMode === 'edit' || rawMode === 'редактирование'
            ? 'edit'
            : '';

        const rawFiles = data.changed_files != null ? data.changed_files : data.changedFiles;
        let changedFiles = [];
        if (Array.isArray(rawFiles)) {
          changedFiles = rawFiles
            .map((item) => (typeof item === 'string' ? item : item && (item.filename || item.path || item.name)))
            .filter(Boolean)
            .map(String);
        }

        const runUrl = typeof data.runUrl === 'string' ? data.runUrl
          : typeof data.run_url === 'string' ? data.run_url
          : '';
        const rawTs = data.ts != null ? data.ts
          : data.timestamp != null ? data.timestamp
          : data.created_at != null ? data.created_at
          : data.updated_at;
        let ts = null;
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) ts = rawTs;
        else if (typeof rawTs === 'string' && rawTs.trim()) {
          const parsedTs = Date.parse(rawTs);
          if (Number.isFinite(parsedTs)) ts = parsedTs;
        }
        const durationNumber = Number(data.durationMs);
        const durationMs = Number.isFinite(durationNumber) && durationNumber >= 0 ? durationNumber : null;
        const note = typeof data.note === 'string' ? data.note.trim() : '';
        const statusRaw = String(data.status || '').trim().toLowerCase();
        const status = ['ok', 'error', 'cancelled'].includes(statusRaw) ? statusRaw : '';
        const errorType = typeof data.errorType === 'string' ? data.errorType.trim() : '';
        const attemptsUsed = Number.isFinite(Number(data.attemptsUsed)) ? Number(data.attemptsUsed) : null;
        const runId = data.runId != null && Number.isFinite(Number(data.runId)) ? Number(data.runId) : null;
        const reportModel = data.model != null ? String(data.model).trim() : '';
        const reportAgent = data.agent != null ? String(data.agent).trim() : '';
        const branch = typeof data.branch === 'string' ? data.branch.trim() : '';
        const rawVerification = data.verification && typeof data.verification === 'object' ? data.verification : null;
        const verification = rawVerification ? {
          status: String(rawVerification.status || ''),
          summary: String(rawVerification.summary || ''),
          reviewer: rawVerification.reviewer && typeof rawVerification.reviewer === 'object'
            ? {
                verdict: String(rawVerification.reviewer.verdict || ''),
                detail: String(rawVerification.reviewer.detail || '')
              }
            : null
        } : null;

        return {
          id,
          mode,
          reply,
          changedFiles,
          note,
          runUrl,
          ts,
          durationMs,
          isFallback: Boolean(data.isFallback),
          status,
          errorType,
          attemptsUsed,
          runId,
          model: reportModel,
          agent: reportAgent,
          selfImprove: Boolean(data.selfImprove),
          branch,
          verification,
          merged: Boolean(data.merged)
        };
      }

      function extractReportData(data) {
        if (!data) return null;
        if (typeof data === 'string') return normalizeReport(data);
        const source = data.replyData != null ? data.replyData
          : data.report != null ? data.report
          : data.reply != null ? data.reply
          : data.content;
        return normalizeReport(source);
      }

      function extractReply(data) {
        const report = extractReportData(data);
        return report ? report.reply : '';
      }

      function updateDeployState(messageId, state) {
        let changed = false;
        ['chat', 'edit'].forEach((mode) => {
          const list = histories[mode];
          const message = list.find((item) => item && String(item.id || '') === String(messageId));
          if (!message) return;
          message.deployState = state;
          saveHistory(mode);
          changed = true;
        });
        if (changed) renderHistory();
      }

      function startDeployTracking(requestId, messageId) {
        if (!requestId) return;
        const key = String(requestId);
        const existing = deployTrackers.get(key);
        if (existing && existing.timer) clearTimeout(existing.timer);

        const startedAt = Date.now();
        const maxDuration = 2 * 60 * 1000;
        const interval = 4000;
        let attempts = 0;
        const tracker = { timer: null };

        const finish = (stateName) => {
          if (tracker.timer) clearTimeout(tracker.timer);
          deployTrackers.delete(key);
          updateDeployState(messageId, stateName);
        };

        const checkSite = async () => {
          if (Date.now() - startedAt >= maxDuration || attempts >= 30) {
            finish('timeout');
            return;
          }
          attempts += 1;
          try {
            const res = await fetch(`/last_reply.json?v=${Date.now()}`, { cache: 'no-store' });
            if (res.ok) {
              let json = null;
              try {
                json = await res.json();
              } catch (e) {}
              const siteId = json && json.id != null ? String(json.id).trim()
                : json && json.requestId != null ? String(json.requestId).trim()
                : '';
              if (siteId && siteId === key) {
                finish('done');
                return;
              }
            }
          } catch (e) {}

          if (Date.now() - startedAt >= maxDuration || attempts >= 30) {
            finish('timeout');
            return;
          }
          tracker.timer = setTimeout(checkSite, interval);
          deployTrackers.set(key, tracker);
        };

        tracker.timer = setTimeout(checkSite, interval);
        deployTrackers.set(key, tracker);
      }

      function isMessageOfActiveTask(message) {
        if (!activeTask || !message) return false;
        if (message.uid && activeTask.userMessageUid && String(message.uid) === String(activeTask.userMessageUid)) return true;
        if (message.requestId && String(message.requestId) === String(activeTask.requestId)) return true;
        return false;
      }

      function startEditingMessage(message) {
        if (!message || message.role !== 'user' || message.serviceAction) return;
        if (!message.uid) {
          message.uid = generateUid();
          saveHistory(agentMode);
          renderHistory();
        }
        const isActiveEdit = Boolean(activeTask && isMessageOfActiveTask(message));
        if (activeTask && !isActiveEdit) {
          editingState = {
            messageUid: message.uid,
            mode: agentMode,
            draft: String(message.text || ''),
            saving: false,
            awaitingCancel: false,
            activeEdit: false,
            blocked: true,
            error: 'Сейчас выполняется другая задача. Дождитесь её завершения или остановите её, затем повторите редактирование.',
            needsFocus: true
          };
        } else {
          editingState = {
            messageUid: message.uid,
            mode: agentMode,
            draft: String(message.text || ''),
            saving: false,
            awaitingCancel: false,
            activeEdit: isActiveEdit,
            blocked: false,
            error: '',
            needsFocus: true
          };
        }
        renderHistory();
      }

      async function saveMessageEdit() {
        const state = editingState;
        if (!state || state.saving || state.blocked) return;
        const draft = String(state.draft || '').trim();
        if (!draft) {
          state.error = 'Введите текст сообщения.';
          renderHistory();
          return;
        }
        if (!unlocked || !secret) {
          openGate('Введите пароль, чтобы отправить изменённое сообщение.');
          return;
        }
        const mode = normalizeMode(state.mode);
        const list = getHistory(mode);
        const index = list.findIndex((m) => m && String(m.uid) === String(state.messageUid));
        if (index < 0) {
          state.error = 'Сообщение не найдено в истории.';
          renderHistory();
          return;
        }

        if (activeTask) {
          const targetMessage = list[index];
          if (!isMessageOfActiveTask(targetMessage)) {
            state.blocked = true;
            state.error = 'Сейчас выполняется другая задача. Дождитесь её завершения или остановите её.';
            renderHistory();
            return;
          }
          state.saving = true;
          state.awaitingCancel = true;
          state.error = '';
          state.cancelObserved = false;
          state.cancelledResend = false;
          renderHistory();

          const cancelResult = await cancelActiveTask({ mode: 'soft' });
          if (!cancelResult || !cancelResult.ok) {
            if (editingState === state) {
              state.saving = false;
              state.awaitingCancel = false;
              state.error = 'Не удалось остановить текущую задачу.';
              renderHistory();
            }
            return;
          }

          const deadline = Date.now() + 38000;
          while (activeTask && Date.now() < deadline && editingState === state && !state.cancelObserved && !state.cancelledResend) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          if (editingState !== state) return;
          if (state.cancelledResend) {
            state.saving = false;
            state.awaitingCancel = false;
            renderHistory();
            return;
          }
          if (activeTask) {
            state.saving = false;
            state.awaitingCancel = false;
            state.error = 'Отмена текущей задачи ещё не подтверждена. Дождитесь остановки и попробуйте снова.';
            renderHistory();
            return;
          }
        } else {
          state.saving = true;
          state.error = '';
          renderHistory();
        }

        if (mode !== agentMode) {
          applyMode(mode);
        }

        const snapshot = getHistory(mode).map((m) => Object.assign({}, m));
        const currentList = getHistory(mode);
        let currentIndex = currentList.findIndex((m) => m && String(m.uid) === String(state.messageUid));
        if (currentIndex < 0) currentIndex = index;
        histories[mode] = currentList.slice(0, currentIndex);
        saveHistory(mode);
        if (mode === agentMode) renderHistory();

        const result = await submitPrompt(draft, {
          mode,
          addUserMessage: true,
          forceNewRun: false,
          useContext: true,
          preserveDraft: true,
          userMessageUid: generateUid(),
          model: getSelectedModel(mode),
          agent: getSelectedAgent(mode)
        });

        if (result && result.ok) {
          if (editingState === state) editingState = null;
          if (mode === agentMode) renderHistory();
          showToast('Сообщение изменено и отправлено.');
        } else {
          histories[mode] = snapshot;
          saveHistory(mode);
          state.saving = false;
          state.awaitingCancel = false;
          state.error = `Не удалось отправить изменённое сообщение: ${result && result.error ? result.error : 'ошибка сети'}`;
          if (mode === agentMode) renderHistory();
        }
      }

      function cancelMessageEdit() {
        const state = editingState;
        if (!state) return;
        if (state.awaitingCancel) {
          state.cancelledResend = true;
          state.awaitingCancel = false;
          state.saving = false;
          state.error = 'Переотправка отменена.';
          showToast('Переотправка отменена.');
          renderHistory();
          return;
        }
        if (state.saving) return;
        editingState = null;
        renderHistory();
      }

      function renderMessageEditor(message) {
        const state = editingState;
        const box = document.createElement('div');
        box.className = 'message-editor';
        const area = document.createElement('textarea');
        area.value = state.draft;
        area.setAttribute('aria-label', 'Редактирование сообщения');
        area.addEventListener('input', () => {
          if (editingState === state) editingState.draft = area.value;
        });
        area.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            saveMessageEdit();
          }
        });
        box.append(area);

        const list = getHistory(state.mode);
        const index = list.findIndex((item) => item && String(item.uid) === String(state.messageUid));
        const warnings = [];
        if (index >= 0 && index < list.length - 1) {
          warnings.push('Все сообщения после редактируемого будут заменены новым запросом и ответом.');
        }
        if (normalizeMode(state.mode) === 'edit') {
          warnings.push('Уже сделанные агентом коммиты в Git не откатятся автоматически — изменения в репозитории останутся.');
        }
        if (state.activeEdit) {
          warnings.push('Текущая задача будет мягко остановлена, после чего изменённый запрос отправится заново с новым requestId.');
        }
        warnings.forEach((warningText) => {
          const warning = document.createElement('div');
          warning.className = 'edit-warning';
          warning.textContent = warningText;
          box.append(warning);
        });

        const actions = document.createElement('div');
        actions.className = 'edit-actions';
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'edit-save';
        save.textContent = state.saving
          ? (state.awaitingCancel ? 'Останавливаю задачу…' : 'Отправляю…')
          : 'Сохранить и отправить';
        save.disabled = Boolean(state.saving || state.blocked);
        save.addEventListener('click', saveMessageEdit);
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'edit-cancel';
        cancel.textContent = state.awaitingCancel ? 'Отменить переотправку' : 'Отмена';
        cancel.disabled = Boolean(state.saving && !state.awaitingCancel);
        cancel.addEventListener('click', cancelMessageEdit);
        actions.append(save, cancel);
        box.append(actions);

        if (state.error) {
          const error = document.createElement('div');
          error.className = 'edit-warning';
          error.textContent = state.error;
          box.append(error);
        }

        if (state.needsFocus) {
          state.needsFocus = false;
          setTimeout(() => {
            if (editingState === state && area.isConnected) {
              area.focus();
              try { area.setSelectionRange(area.value.length, area.value.length); } catch (e) {}
            }
          }, 0);
        }
        return box;
      }

      function renderMessage(message) {
        const isReport = Boolean(
          message && (
            message.report ||
            message.id ||
            message.mode ||
            (Array.isArray(message.changedFiles) && message.changedFiles.length)
          )
        );
        const isErrorCard = message.role === 'error' || message.status === 'error';
        const isCancelled = message.status === 'cancelled';
        const isEditingMessage = Boolean(editingState && message && message.role === 'user' && String(editingState.messageUid) === String(message.uid));
        const item = document.createElement('div');
        item.className = `history-item ${isErrorCard ? 'error' : message.role}${isReport ? ' report' : ''}${isCancelled ? ' cancelled' : ''}`;
        if (message.id) item.dataset.messageId = String(message.id);

        const copyBtn = makeCopyButton(message.text);

        if (isReport) {
          const head = document.createElement('div');
          head.className = 'report-head';
          const main = document.createElement('div');
          main.className = 'report-head-main';

          const mode = document.createElement('span');
          mode.className = 'report-mode';
          const modeLabel = message.mode === 'chat' ? 'Чат' : 'Задача';
          const statusSuffix = message.status === 'error' ? ' · Ошибка' : message.status === 'cancelled' ? ' · Отменено' : '';
          mode.textContent = modeLabel + statusSuffix;
          main.append(mode);
          if (message.model || message.agent) {
            const modelBadge = document.createElement('span');
            modelBadge.className = 'report-model';
            modelBadge.textContent = [message.model, message.agent].filter(Boolean).join(' · ');
            modelBadge.title = 'Модель и агент, выполнившие запрос';
            main.append(modelBadge);
          }

          const timeParts = [formatTime(message.ts), formatDuration(message.durationMs)].filter(Boolean);
          if (timeParts.length) {
            const time = document.createElement('span');
            time.className = 'report-time';
            time.textContent = timeParts.join(' · ');
            main.append(time);
          }

          if (message.runUrl && /^https?:\/\//i.test(String(message.runUrl))) {
            const link = document.createElement('a');
            link.className = 'report-link';
            link.href = String(message.runUrl);
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Запуск в GitHub Actions';
            main.append(link);
          }

          head.append(main, copyBtn);
          item.append(head);
        } else {
          const meta = document.createElement('div');
          meta.className = 'history-meta';
          const author = document.createElement('span');
          author.textContent = message.role === 'user' ? 'Вы' : message.role === 'error' ? 'Ошибка' : 'Агент';
          const right = document.createElement('span');
          right.className = 'history-meta-right';
          const time = document.createElement('span');
          time.textContent = formatTime(message.ts);
          right.append(time);
          if (message.role === 'user' && !message.serviceAction && !isEditingMessage) {
            if (!message.uid) message.uid = generateUid();
            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'history-copy history-edit';
            editBtn.title = 'Редактировать сообщение';
            editBtn.setAttribute('aria-label', 'Редактировать сообщение');
            editBtn.textContent = 'Изменить';
            editBtn.addEventListener('click', (event) => {
              event.stopPropagation();
              startEditingMessage(message);
            });
            right.append(editBtn);
          }
          right.append(copyBtn);
          meta.append(author, right);
          item.append(meta);
        }

        const text = document.createElement('div');
        if (isReport) {
          text.className = 'history-text report-body markdown-body';
          text.innerHTML = renderMarkdown(message.text);
          text.querySelectorAll('a').forEach((link) => {
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
          });
          enhanceCodeBlocks(text);
        } else {
          text.className = 'history-text';
          text.textContent = message.text;
        }
        if (isEditingMessage) {
          text.hidden = true;
          item.append(text, renderMessageEditor(message));
        } else {
          item.append(text);
        }

        if (isReport) {
          if (message.isFallback) {
            const note = document.createElement('div');
            note.className = 'report-note';
            note.textContent = 'Отчёт сформирован автоматически по последнему коммиту.';
            item.append(note);
          }
          if (message.note) {
            const note = document.createElement('div');
            note.className = 'report-note';
            note.textContent = `Заметка: ${message.note}`;
            item.append(note);
          }
          if (message.selfImprove || message.branch || message.verification) {
            const pipeline = document.createElement('div');
            pipeline.className = 'report-note report-pipeline';
            const parts = [];
            if (message.selfImprove) parts.push('Автономное изменение системы');
            if (message.branch) parts.push(`Ветка: ${message.branch}`);
            const verification = message.verification && typeof message.verification === 'object'
              ? message.verification
              : null;
            if (verification) {
              if (verification.status) {
                parts.push(verification.status === 'passed' ? 'Проверки пройдены' : `Проверки: ${verification.status}`);
              }
              if (verification.reviewer && verification.reviewer.verdict) {
                parts.push(`Ревью: ${verification.reviewer.verdict}`);
              }
            }
            if (message.merged) parts.push('Merge в main выполнен');
            pipeline.textContent = parts.join(' · ');
            if (parts.length) item.append(pipeline);
          }

          const files = Array.isArray(message.changedFiles) ? message.changedFiles.filter(Boolean) : [];
          if (files.length) {
            const details = document.createElement('details');
            details.className = 'report-files';
            const summary = document.createElement('summary');
            summary.textContent = `Изменённые файлы (${files.length})`;
            const list = document.createElement('ul');
            files.forEach((file) => {
              const li = document.createElement('li');
              li.textContent = String(file);
              list.append(li);
            });
            details.append(summary, list);
            item.append(details);
          }

          if (message.deployState) {
            const deploy = document.createElement('div');
            deploy.className = `report-deploy ${message.deployState}`;
            const main = document.createElement('span');
            main.className = 'report-deploy-main';
            const dot = document.createElement('span');
            dot.className = 'report-deploy-dot';
            dot.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');

            if (message.deployState === 'done') {
              label.textContent = 'Сайт обновлён';
              main.append(dot, label);
              const refresh = document.createElement('button');
              refresh.type = 'button';
              refresh.textContent = 'Обновить страницу';
              refresh.addEventListener('click', () => window.location.reload());
              deploy.append(main, refresh);
            } else if (message.deployState === 'timeout') {
              label.textContent = 'Публикация занимает больше времени. Обновите страницу позже.';
              main.append(dot, label);
              const refresh = document.createElement('button');
              refresh.type = 'button';
              refresh.textContent = 'Обновить страницу';
              refresh.addEventListener('click', () => window.location.reload());
              deploy.append(main, refresh);
            } else {
              label.textContent = 'Код обновлён, ждём публикацию сайта...';
              main.append(dot, label);
              deploy.append(main);
            }
            item.append(deploy);
          }
        }

        if (isErrorCard || isCancelled) {
          const wrap = document.createElement('div');
          wrap.className = 'retry-wrap';
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'retry-btn';
          retry.textContent = 'Повторить';
          retry.addEventListener('click', (event) => {
            event.stopPropagation();
            retryFromMessage(message);
          });
          wrap.append(retry);
          item.append(wrap);
        }

        return item;
      }

      function renderHistory() {
        const list = getHistory(agentMode);
        historyList.innerHTML = '';
        historyCount.textContent = `${list.length} ${plural(list.length, ['сообщение', 'сообщения', 'сообщений'])}`;
        updateContextLabel();

        if (!list.length) {
          const empty = document.createElement('div');
          empty.className = 'history-empty';
          empty.textContent = agentMode === 'chat'
            ? 'История чата пуста. Задайте первый вопрос — история чата и задач хранится раздельно.'
            : 'История задач пуста. Опишите первое изменение — история чата и задач хранится раздельно.';
          historyList.append(empty);
          return;
        }

        list.forEach((message) => {
          historyList.append(renderMessage(message));
        });

        scrollHistoryToBottom();
      }

      async function fetchStaticLatestReport() {
        const res = await fetch(`/last_reply.json?v=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!text || !text.trim()) throw new Error('Пустой last_reply.json');
        return JSON.parse(text);
      }

      async function fetchApiLatestReport() {
        if (!unlocked || !secret) return null;
        const res = await fetch('/api/status?latest=1', {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${secret}`
          },
          cache: 'no-store'
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (!data) return null;
        if (data.replyData != null) return data.replyData;
        if (data.reply != null) return data.reply;
        if (data.content != null) return data.content;
        return null;
      }

      async function loadLatestReport(allowApiFallback) {
        let raw = null;
        try {
          raw = await fetchStaticLatestReport();
        } catch (e) {
          if (!allowApiFallback) return;
          try {
            raw = await fetchApiLatestReport();
          } catch (apiError) {
            return;
          }
        }

        const report = normalizeReport(raw);
        if (!report || !report.id || !report.reply) return;

        const exists = getAllHistories().some((message) => String(message.id || message.requestId || '') === report.id);
        if (exists) return;

        const reportMode = normalizeMode(report.mode || 'edit');
        const isError = report.status === 'error';
        const isCancelled = report.status === 'cancelled';
        const extra = {
          id: report.id,
          report: true,
          mode: reportMode,
          status: report.status || (isError ? 'error' : 'ok'),
          errorType: report.errorType || '',
          changedFiles: report.changedFiles,
          note: report.note,
          runUrl: report.runUrl,
          durationMs: report.durationMs,
          model: report.model || '',
          agent: report.agent || '',
          selfImprove: Boolean(report.selfImprove),
          branch: report.branch || '',
          verification: report.verification || null,
          merged: Boolean(report.merged),
          ts: report.ts || Date.now(),
          isFallback: report.isFallback,
          deployState: isError || isCancelled ? '' : ''
        };
        if (isError) {
          extra.retryMode = reportMode;
          extra.retryPrompt = findLastUserPrompt(reportMode);
          addMessage('error', report.reply, extra, reportMode);
        } else if (isCancelled) {
          addMessage('error', report.reply, extra, reportMode);
        } else {
          addMessage('assistant', report.reply, extra, reportMode);
        }
        showToast('Показан отчёт о последнем обновлении');
      }

      function isPanelOpen() {
        return panel.classList.contains('open');
      }

      function openPanel() {
        renderHistory();
        setAgentOptionsOpen(false);
        panel.classList.add('open');
        panel.setAttribute('aria-hidden', 'false');
        backdrop.classList.add('open');
        document.body.classList.add('agent-open');
        launcher.setAttribute('aria-expanded', 'true');
        resizeHistoryPrompt();
        syncAgentViewportHeight();
        if (unlocked && secret) {
          refreshWarmSession();
          if (!modelsCatalog) fetchModelsCatalog(false);
        }
        // On phones opening the panel should let the user read history first;
        // auto-focusing would summon the keyboard and hide most of the screen.
        if (!isPhoneViewport()) {
          setTimeout(() => {
            if (isPanelOpen()) historyPrompt.focus();
          }, 380);
        } else {
          setTimeout(scrollHistoryToBottom, 80);
        }
      }

      function closePanel() {
        setAgentOptionsOpen(false);
        if (modelPickerOpen) closeModelPicker();
        panel.classList.remove('open');
        panel.setAttribute('aria-hidden', 'true');
        backdrop.classList.remove('open');
        document.body.classList.remove('agent-open', 'agent-keyboard-open');
        launcher.setAttribute('aria-expanded', 'false');
        try {
          launcher.focus({ preventScroll: true });
        } catch (e) {}
      }

      function openGate(errorMessage, openPanelAfterUnlock = true) {
        openPanelAfterGate = openPanelAfterUnlock !== false;
        gateError.textContent = errorMessage || '';
        gateSecret.value = '';
        gateSecret.type = 'password';
        gateReveal.setAttribute('aria-pressed', 'false');
        if (typeof gate.showModal === 'function') {
          if (!gate.open) gate.showModal();
        } else {
          gate.setAttribute('open', '');
        }
        setTimeout(() => gateSecret.focus(), 60);
      }

      function closeGate() {
        if (typeof gate.close === 'function' && gate.open) gate.close();
        else gate.removeAttribute('open');
      }

      async function verifySecret(value) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const res = await fetch('/api/agent', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${value}`
            },
            body: JSON.stringify({ prompt: '' }),
            signal: controller.signal
          });
          clearTimeout(timer);
          if (res.status === 401 || res.status === 403) return false;
          return true;
        } catch (e) {
          clearTimeout(timer);
          return false;
        }
      }

      function requestUnlock(message, callback) {
        if (unlocked && secret) {
          if (typeof callback === 'function') callback(secret);
          return;
        }
        if (typeof callback === 'function') pendingUnlockCallbacks.push(callback);
        openGate(message, false);
      }

      function notifyLocked() {
        window.dispatchEvent(new CustomEvent('openagent:locked'));
      }

      async function unlockWithSecret(value) {
        const ok = await verifySecret(value);
        if (!ok) return false;
        secret = value;
        unlocked = true;
        const callbacks = pendingUnlockCallbacks.splice(0);
        window.dispatchEvent(new CustomEvent('openagent:unlock'));
        callbacks.forEach((callback) => {
          try {
            callback(secret);
          } catch (e) {}
        });
        setTimeout(() => {
          loadLatestReport(true);
          refreshWarmSession();
          restoreActiveTaskAfterUnlock();
          fetchModelsCatalog(false);
        }, 0);
        renderModelUI();
        return true;
      }

      function clearUnlockState() {
        stopPolling();
        stopModelsSyncPolling();
        modelPickerOpen = false;
        stopCancelFallback();
        if (activeTask) {
          saveActiveTask();
          restoredTask = Object.assign({}, activeTask);
        } else {
          const stored = loadStoredActiveTask();
          if (stored) restoredTask = stored;
        }
        activeTask = null;
        clearTaskStatus();
        unlocked = false;
        secret = '';
        pendingUnlockCallbacks = [];
        updateWarmSession({ active: false, warmUntil: null, runId: null });
        renderModelUI();
        notifyLocked();
      }

      function invalidateSecret(message) {
        const wasOpen = isPanelOpen();
        clearUnlockState();
        closePanel();
        openGate(message || 'Введите пароль заново.', wasOpen);
      }

      function lockAccess() {
        clearUnlockState();
        closePanel();
      }

      window.OpenAgentBridge = {
        isUnlocked: () => unlocked && Boolean(secret),
        requestUnlock,
        unlock: unlockWithSecret,
        lock: lockAccess,
        invalidate: invalidateSecret
      };

      function updateContextLabel() {
        const count = getContextMessages(getHistory(agentMode)).length;
        contextLabel.textContent = `Учитывать историю (${count}/${MAX_CONTEXT_MESSAGES})`;
      }

      function applyMode(mode, options = {}) {
        const nextMode = mode === 'edit' ? 'edit' : 'chat';
        if (nextMode === 'chat') selfImproveEnabled = false;
        if (!options.initial && nextMode !== agentMode) {
          saveDraft(agentMode, historyPrompt.value);
          agentMode = nextMode;
          historyPrompt.value = loadDraft(agentMode);
        } else {
          agentMode = nextMode;
          if (options.loadDraft) historyPrompt.value = loadDraft(agentMode);
        }

        modeButtons.forEach((button) => {
          const active = button.dataset.agentMode === agentMode;
          button.setAttribute('aria-checked', String(active));
        });
        if (selfImproveToggle) selfImproveToggle.checked = Boolean(selfImproveEnabled);
        historyPrompt.placeholder = agentMode === 'chat'
          ? 'Задайте вопрос агенту…'
          : (selfImproveEnabled
            ? 'Опишите автономное изменение системы…'
            : 'Опишите, что нужно изменить…');
        try {
          localStorage.setItem('ai_agent_mode', agentMode);
          localStorage.setItem('ai_self_improve', selfImproveEnabled ? '1' : '0');
        } catch (e) {}
        updateContextLabel();
        updateAgentChrome();
        renderModelUI();
        renderHistory();
      }

      function showStaticTaskStatus(state, text) {
        taskStatus.hidden = !text;
        taskStatus.className = `task-status${state ? ` ${state}` : ''}`;
        taskStatusText.textContent = text || '';
        taskStatusStop.hidden = true;
        taskStatusStop.disabled = true;
      }

      function clearTaskStatus() {
        taskStatus.hidden = true;
        taskStatus.className = 'task-status';
        taskStatusText.textContent = '';
        taskStatusStop.hidden = true;
        taskStatusStop.disabled = true;
      }

      function renderLiveTask() {
        if (!activeTask) return;
        const task = activeTask;
        const attemptCurrent = Number(task.attempt && task.attempt.current) || 1;
        const attemptMax = Number(task.attempt && task.attempt.max) || 3;
        const attemptLabel = `Попытка ${attemptCurrent}/${attemptMax}${attemptCurrent > 1 ? ' (смена раннера/IP)' : ''}`;
        const state = task.state || 'queued';
        const now = nowServer();
        const manualActive = task.manualText && (!task.manualUntil || Date.now() < task.manualUntil);
        let text = '';

        if (manualActive) {
          text = `${attemptLabel} · ${task.manualText}`;
        } else if (state === 'in_progress') {
          const startedMs = Date.parse(task.runStartedAt || '');
          const baseMs = Number.isFinite(startedMs) ? startedMs : (Date.parse(task.dispatchedAt || '') || now);
          const sec = Math.max(0, Math.floor((now - baseMs) / 1000));
          const stepName = task.currentStep && task.currentStep.name ? `Шаг: ${task.currentStep.name} · ` : '';
          text = `${attemptLabel} · ${stepName}В работе: ${formatClock(sec)}`;
        } else if (state === 'starting') {
          const baseMs = Date.parse(task.dispatchedAt || '') || now;
          const sec = Math.max(0, Math.floor((now - baseMs) / 1000));
          text = `${attemptLabel} · Подготовка раннера: ${formatClock(sec)}`;
        } else if (state === 'completed' || state === 'failed' || state === 'cancelled') {
          text = `${attemptLabel} · Завершение…`;
        } else {
          const baseMs = Date.parse(task.dispatchedAt || '') || now;
          const sec = Math.max(0, Math.floor((now - baseMs) / 1000));
          text = `${attemptLabel} · В очереди: ${formatClock(sec)}`;
        }

        const visualState = state === 'in_progress' ? 'in_progress' : (state === 'failed' || state === 'cancelled') ? 'failed' : 'queued';
        taskStatus.hidden = false;
        taskStatus.className = `task-status ${visualState}`;
        taskStatusText.textContent = text;
        taskStatusStop.hidden = false;
        taskStatusStop.disabled = Boolean(task.cancelling);
        taskStatusStop.textContent = task.cancelling ? 'Останавливаю…' : 'Остановить';
        taskStatusStop.title = task.cancelling
          ? 'Запрос на остановку отправлен'
          : (task.runId ? 'Остановить задачу' : 'Отменить задачу до запуска');
      }

      function saveActiveTask() {
        if (!activeTask) return;
        const stored = {
          requestId: activeTask.requestId,
          mode: normalizeMode(activeTask.mode),
          prompt: activeTask.prompt,
          dispatchedAt: activeTask.dispatchedAt,
          runId: activeTask.runId || null,
          via: activeTask.via || 'dispatch',
          clientRetryCount: Number(activeTask.clientRetryCount || 0),
          model: activeTask.model || '',
          agent: activeTask.agent || '',
          selfImprove: Boolean(activeTask.selfImprove),
          userMessageUid: activeTask.userMessageUid || ''
        };
        try {
          localStorage.setItem(ACTIVE_TASK_KEY, JSON.stringify(stored));
        } catch (e) {}
      }

      function loadStoredActiveTask() {
        try {
          const raw = localStorage.getItem(ACTIVE_TASK_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || !parsed.requestId || !parsed.prompt || !parsed.dispatchedAt) {
            localStorage.removeItem(ACTIVE_TASK_KEY);
            return null;
          }
          const ts = Date.parse(parsed.dispatchedAt);
          if (!Number.isFinite(ts) || Date.now() - ts > ACTIVE_TASK_TTL_MS) {
            localStorage.removeItem(ACTIVE_TASK_KEY);
            return null;
          }
          return {
            requestId: String(parsed.requestId),
            mode: normalizeMode(parsed.mode),
            prompt: String(parsed.prompt),
            dispatchedAt: String(parsed.dispatchedAt),
            runId: parsed.runId != null ? parsed.runId : null,
            via: parsed.via === 'warm_runner' ? 'warm_runner' : 'dispatch',
            clientRetryCount: Number(parsed.clientRetryCount || 0),
            model: parsed.model ? String(parsed.model) : '',
            agent: parsed.agent ? String(parsed.agent) : '',
            selfImprove: Boolean(parsed.selfImprove),
            userMessageUid: parsed.userMessageUid ? String(parsed.userMessageUid) : ''
          };
        } catch (e) {
          return null;
        }
      }

      function clearActiveTask(keepStatus) {
        activeTask = null;
        try {
          localStorage.removeItem(ACTIVE_TASK_KEY);
        } catch (e) {}
        stopPolling();
        stopCancelFallback();
        if (!keepStatus) clearTaskStatus();
      }

      function stopPolling() {
        activePollGen += 1;
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
      }

      function stopCancelFallback() {
        if (cancelFallbackTimer) {
          clearTimeout(cancelFallbackTimer);
          cancelFallbackTimer = null;
        }
      }

      function updateWarmSession(next) {
        const info = next || {};
        warmSession = {
          active: Boolean(info.active),
          warmUntil: info.warmUntil || null,
          runId: info.runId != null ? info.runId : null,
          state: info.state || '',
          activeRequestId: info.activeRequestId || null
        };
        renderWarmBadge();
      }

      function renderWarmBadge() {
        if (!warmBadge || !warmCountdown) return;
        if (!unlocked) {
          warmBadge.hidden = true;
          return;
        }
        const untilMs = warmSession.warmUntil ? Date.parse(warmSession.warmUntil) : NaN;
        const remaining = Number.isFinite(untilMs) ? Math.floor((untilMs - nowServer()) / 1000) : 0;
        if (!warmSession.active || remaining <= 0) {
          warmBadge.hidden = true;
          return;
        }
        warmBadge.hidden = false;
        warmCountdown.textContent = `Раннер готов: ${formatClock(remaining)}`;
      }

      function applyStatusMeta(data) {
        if (!data || typeof data !== 'object') return;
        if (data.serverTime) {
          const ms = Date.parse(data.serverTime);
          if (Number.isFinite(ms)) serverOffset = ms - Date.now();
        }
        if (data.rateLimitRemaining != null && data.rateLimitRemaining !== '') {
          const value = Number(data.rateLimitRemaining);
          if (Number.isFinite(value)) apiRateLimit.textContent = `API: ${value}`;
        }
        if (data.warmSession) updateWarmSession(data.warmSession);
        const nextSync = normalizeSyncStatus(data.syncStatus);
        if (nextSync) {
          const prev = modelsSyncStatus;
          const changed = !prev
            || prev.status !== nextSync.status
            || prev.syncId !== nextSync.syncId
            || prev.updatedAt !== nextSync.updatedAt
            || prev.error !== nextSync.error;
          if (changed) {
            modelsSyncStatus = nextSync;
            saveModelsCache();
            renderModelUI();
          }
        }
      }

      async function refreshWarmSession() {
        if (!unlocked || !secret || warmPollBusy) return;
        warmPollBusy = true;
        try {
          const res = await fetch(`/api/status?mode=${agentMode}`, {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${secret}`
            },
            cache: 'no-store'
          });
          if (res.ok) {
            let data = {};
            try {
              data = await res.json();
            } catch (e) {}
            applyStatusMeta(data);
          }
        } catch (e) {
        } finally {
          warmPollBusy = false;
        }
      }

      async function waitForAvailableRunner(mode) {
        const started = Date.now();
        const expiryWaitMs = 30000;
        while (true) {
          let res;
          try {
            res = await fetch(`/api/status?mode=${normalizeMode(mode)}`, {
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${secret}`
              },
              cache: 'no-store'
            });
          } catch (e) {
            return { ok: true };
          }
          if (!res.ok) return { ok: true };
          let data = {};
          try {
            data = await res.json();
          } catch (e) {
            return { ok: true };
          }
          applyStatusMeta(data);
          const warm = data.warmSession || {};
          const warmState = String(warm.state || '');
          if (warmState === 'busy') {
            return { ok: true };
          }
          if (warmState === 'warm' && warm.active === true) {
            const untilMs = warm.warmUntil ? Date.parse(warm.warmUntil) : NaN;
            const remainingMs = Number.isFinite(untilMs) ? untilMs - nowServer() : 0;
            if (remainingMs <= 22000) {
              if (Date.now() - started >= expiryWaitMs) return { ok: true };
              historyStatus.textContent = 'Тёплая сессия завершается, готовим новый запуск…';
              await new Promise((resolve) => setTimeout(resolve, 800));
              continue;
            }
          }
          return { ok: true };
        }
      }

      async function postAgentTask(mode, prompt, requestId, forceNewRun, taskSecret, model, agent, selfImprove) {
        const body = {
          prompt,
          mode,
          requestId,
          forceNewRun: Boolean(forceNewRun)
        };
        if (model) body.model = model;
        if (agent) body.agent = agent;
        if (selfImprove) body.selfImprove = true;
        const res = await fetch('/api/agent', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${taskSecret}`
          },
          body: JSON.stringify(body)
        });
        let data = {};
        try {
          data = await res.json();
        } catch (e) {}
        return { res, data };
      }

      function handleTaskReport(report, data, selectedMode, requestId, dispatchedAt) {
        const task = activeTask || {};
        const reportMode = normalizeMode(report.mode || selectedMode);
        const reportId = requestId || report.id || `report-${Date.now()}`;
        const explicitError = report.status === 'error';
        const isCancelledReport = report.status === 'cancelled' || data.conclusion === 'cancelled';
        const failed = !isCancelledReport && (explicitError || (data.conclusion && !['success', 'neutral'].includes(data.conclusion)));
        const existing = getHistory(reportMode).find((m) => m && m.report && String(m.id || '') === String(reportId));
        const reportModel = report.model || (task && task.model) || '';
        const reportAgent = report.agent || (task && task.agent) || '';

        const durationValue = report.durationMs != null
          ? report.durationMs
          : Number.isFinite(Number(data.durationMs))
            ? Number(data.durationMs)
            : dispatchedAt && Number.isFinite(Date.parse(dispatchedAt))
              ? Math.max(0, Date.now() - Date.parse(dispatchedAt))
              : null;

        if (isCancelledReport) {
          if (!existing) {
            addMessage('error', report.reply || 'Задача отменена пользователем.', {
              id: reportId,
              report: true,
              mode: reportMode,
              status: 'cancelled',
              errorType: report.errorType || '',
              changedFiles: report.changedFiles,
              note: report.note,
              runUrl: report.runUrl || data.runUrl || '',
              durationMs: durationValue,
              model: reportModel,
              agent: reportAgent,
              selfImprove: Boolean(report.selfImprove),
              branch: report.branch || '',
              verification: report.verification || null,
              ts: Date.now()
            }, reportMode);
          }
          historyStatus.textContent = 'Задача отменена пользователем.';
          showStaticTaskStatus('cancelled', 'Задача отменена пользователем.');
          clearActiveTask(true);
          stopPolling();
          refreshWarmSession();
          onActiveTaskCancelledForEdit();
          return;
        }

        if (failed) {
          if (!existing) {
            addMessage('error', report.reply, {
              id: reportId,
              report: true,
              mode: reportMode,
              status: 'error',
              errorType: report.errorType || '',
              changedFiles: report.changedFiles,
              note: report.note,
              runUrl: report.runUrl || data.runUrl || '',
              durationMs: durationValue,
              isFallback: Boolean(data.isFallback || report.isFallback),
              model: reportModel,
              agent: reportAgent,
              selfImprove: Boolean(report.selfImprove),
              branch: report.branch || '',
              verification: report.verification || null,
              retryPrompt: task.prompt || findLastUserPrompt(reportMode),
              retryMode: reportMode,
              ts: Date.now()
            }, reportMode);
          }
          historyStatus.textContent = 'Задача завершилась с ошибкой.';
          showStaticTaskStatus('failed', 'Задача завершилась с ошибкой.');
          clearActiveTask(true);
          refreshWarmSession();
          return;
        }

        if (!existing) {
          addMessage('assistant', report.reply, {
            id: reportId,
            report: true,
            mode: reportMode,
            status: 'ok',
            changedFiles: report.changedFiles,
            note: report.note,
            runUrl: report.runUrl || data.runUrl || '',
            durationMs: durationValue,
            isFallback: Boolean(data.isFallback || report.isFallback),
            model: reportModel,
            agent: reportAgent,
            selfImprove: Boolean(report.selfImprove),
            branch: report.branch || '',
            verification: report.verification || null,
            merged: Boolean(report.merged || data.merged),
            deployState: reportMode === 'edit' ? 'waiting' : '',
            ts: Date.now()
          }, reportMode);
        }
        if (reportMode === 'edit') startDeployTracking(reportId, reportId);
        historyStatus.textContent = 'Задача выполнена.';
        showStaticTaskStatus('completed', 'Задача выполнена.');
        clearActiveTask(true);
        refreshWarmSession();
      }

      async function resendActiveTask(reason, forceNewRun, newRetryCount) {
        if (!activeTask || !unlocked || !secret) return;
        const task = activeTask;
        if (task.autoRetrying) return;
        task.autoRetrying = true;
        const selectedMode = normalizeMode(task.mode);
        const rawPrompt = task.prompt;
        const requestId = generateRequestId();
        const retries = newRetryCount != null ? Number(newRetryCount) : Number(task.clientRetryCount || 0) + 1;

        stopPolling();
        task.manualText = reason;
        task.manualUntil = Date.now() + 12000;
        task.state = 'queued';
        task.attempt = { current: 1, max: 3, jobName: '' };
        task.currentStep = null;
        task.runStartedAt = null;
        task.runId = null;
        task.cancelling = false;
        renderLiveTask();
        historyStatus.textContent = reason;
        sending = true;
        historySend.disabled = true;

        try {
          const { res, data } = await postAgentTask(selectedMode, rawPrompt, requestId, Boolean(forceNewRun), secret, task.model || getSelectedModel(selectedMode), task.agent || getSelectedAgent(selectedMode), Boolean(task.selfImprove));
          if (res.ok) {
            const via = data.via || 'dispatch';
            const newTask = {
              requestId: data.requestId || requestId,
              mode: selectedMode,
              prompt: rawPrompt,
              dispatchedAt: data.dispatchedAt || new Date().toISOString(),
              runId: data.runId || null,
              via,
              clientRetryCount: retries,
              state: 'queued',
              attempt: { current: 1, max: 3, jobName: '' },
              currentStep: null,
              runStartedAt: null,
              timing: {},
              manualText: via === 'warm_runner' ? 'Передано в активный раннер...' : reason,
              manualUntil: Date.now() + 9000,
              cancelling: false,
              warmWatchdogUsed: Boolean(task.warmWatchdogUsed),
              autoRetrying: false,
              model: task.model || getSelectedModel(selectedMode),
              agent: task.agent || getSelectedAgent(selectedMode),
              selfImprove: Boolean(task.selfImprove || data.selfImprove),
              userMessageUid: task.userMessageUid || ''
            };
            if (newTask.userMessageUid) {
              const linked = getHistory(selectedMode).find((m) => m && m.role === 'user' && String(m.uid) === String(newTask.userMessageUid));
              if (linked) {
                linked.requestId = newTask.requestId;
                saveHistory(selectedMode);
              }
            }
            activeTask = newTask;
            saveActiveTask();
            renderLiveTask();
            startStatusPolling(secret, newTask.dispatchedAt, {
              requestId: newTask.requestId,
              mode: selectedMode,
              prompt: rawPrompt
            });
            return;
          }

          if (res.status === 401 || res.status === 403) {
            clearActiveTask(false);
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }

          const errorText = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${res.status}`;
          historyStatus.textContent = `Ошибка повтора: ${errorText}`;
          addMessage('error', `Не удалось повторить задачу: ${errorText}`, {
            status: 'error',
            retryPrompt: rawPrompt,
            retryMode: selectedMode,
            ts: Date.now()
          }, selectedMode);
          showStaticTaskStatus('failed', 'Не удалось повторить задачу.');
          clearActiveTask(true);
        } catch (e) {
          historyStatus.textContent = 'Ошибка сети при повторной отправке.';
          addMessage('error', 'Не удалось повторить задачу: ошибка сети.', {
            status: 'error',
            retryPrompt: rawPrompt,
            retryMode: selectedMode,
            ts: Date.now()
          }, selectedMode);
          showStaticTaskStatus('failed', 'Не удалось повторить задачу.');
          clearActiveTask(true);
        } finally {
          sending = false;
          historySend.disabled = false;
        }
      }

      async function maybeAutoRetry(data, taskState, selectedMode, allowWarmWatchdog) {
        if (!activeTask) return false;
        if (activeTask.cancelling || activeTask.cancelRequested || activeTask.cancelledByUser) return false;
        const retries = Number(activeTask.clientRetryCount || 0);
        if (retries >= MAX_CLIENT_RETRIES) return false;

        if (allowWarmWatchdog !== false && activeTask.via === 'warm_runner' && !activeTask.warmWatchdogUsed) {
          const dispatchedMs = Date.parse(activeTask.dispatchedAt || '');
          const elapsed = Number.isFinite(dispatchedMs) ? Date.now() - dispatchedMs : 0;
          const warmInfo = data.warmSession || {};
          const pickedUp = warmInfo.state === 'busy'
            && warmInfo.activeRequestId
            && String(warmInfo.activeRequestId) === String(activeTask.requestId);
          const runnerIdleOrDone = warmInfo.state === 'warm'
            || warmInfo.state === 'idle'
            || ['completed', 'failed', 'cancelled'].includes(taskState);
          const runnerStillActive = warmInfo.active === true || warmInfo.state === 'busy';
          if (!pickedUp && !runnerStillActive && elapsed >= 25000 && runnerIdleOrDone) {
            activeTask.warmWatchdogUsed = true;
            await resendActiveTask('Тёплый раннер не подхватил задачу — переотправляю с новым запуском…', true, retries + 1);
            return true;
          }
        }

        const attemptCurrent = Number((data.attempt && data.attempt.current) || 1);
        if ((taskState === 'failed' || taskState === 'cancelled') && attemptCurrent < 3) {
          await resendActiveTask(`Запуск прервался на попытке ${attemptCurrent}/3 — переотправляю автоматически…`, true, retries + 1);
          return true;
        }
        return false;
      }

      function startStatusPolling(taskSecret, dispatchedAt, taskOptions) {
        stopPolling();
        const token = activePollGen;
        let attempts = 0;
        const maxAttempts = 200;
        const requestId = taskOptions && taskOptions.requestId
          ? String(taskOptions.requestId)
          : (activeTask ? activeTask.requestId : '');
        const selectedMode = normalizeMode((taskOptions && taskOptions.mode) || (activeTask && activeTask.mode) || agentMode);

        if (activeTask) renderLiveTask();

        const poll = async () => {
          if (token !== activePollGen) return;
          attempts += 1;
          const params = new URLSearchParams();
          if (dispatchedAt) params.set('since', dispatchedAt);
          if (requestId) params.set('requestId', requestId);
          params.set('mode', selectedMode);
          if (activeTask && activeTask.runId) params.set('runId', String(activeTask.runId));

          try {
            const res = await fetch(`/api/status?${params.toString()}`, {
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${taskSecret}`
              },
              cache: 'no-store'
            });
            if (token !== activePollGen) return;

            if (res.status === 401 || res.status === 403) {
              stopPolling();
              showStaticTaskStatus('failed', 'Не удалось проверить статус: нужен пароль администратора.');
              return;
            }

            let data = {};
            try {
              data = await res.json();
            } catch (e) {}

            if (!res.ok) {
              if (attempts < 8) {
                pollTimer = setTimeout(poll, 4000);
                return;
              }
              const message = `Ошибка проверки статуса: ${data.error || `HTTP ${res.status}`}`;
              historyStatus.textContent = message;
              showStaticTaskStatus('failed', message);
              if (activeTask) {
                addMessage('error', message, {
                  status: 'error',
                  retryPrompt: activeTask.prompt,
                  retryMode: selectedMode,
                  ts: Date.now()
                }, selectedMode);
                clearActiveTask(true);
              }
              return;
            }

            applyStatusMeta(data);

            if (!activeTask) {
              stopPolling();
              return;
            }

            const taskState = data.state || (
              data.status === 'completed'
                ? (data.conclusion === 'success' ? 'completed' : data.conclusion === 'cancelled' ? 'cancelled' : 'failed')
                : (data.status || 'queued')
            );

            activeTask.state = taskState;
            if (data.attempt && typeof data.attempt === 'object') {
              activeTask.attempt = {
                current: Number(data.attempt.current) || 1,
                max: Number(data.attempt.max) || 3,
                jobName: data.attempt.jobName || ''
              };
            }
            activeTask.currentStep = data.currentStep || null;
            if (data.runId) activeTask.runId = data.runId;
            if (activeTask.via === 'warm_runner') activeTask.runStartedAt = activeTask.dispatchedAt;
            else if (data.timing && data.timing.runStartedAt) activeTask.runStartedAt = data.timing.runStartedAt;
            else if (data.startedAt) activeTask.runStartedAt = data.startedAt;
            saveActiveTask();

            const report = data.replyReady ? extractReportData(data) : null;
            const isErrorReport = Boolean(report && report.status === 'error');
            const isCancelledReport = Boolean(report && report.status === 'cancelled') || data.conclusion === 'cancelled';
            if ((!data.replyReady || isErrorReport) && !isCancelledReport && !(activeTask && activeTask.cancelling)) {
              const retriedNow = await maybeAutoRetry(data, isErrorReport ? 'failed' : taskState, selectedMode, !data.replyReady);
              if (retriedNow) return;
              if (!activeTask) return;
            }

            if (report && (data.replyReady || isCancelledReport)) {
              handleTaskReport(report, data, selectedMode, requestId, dispatchedAt);
              return;
            }

            if (taskState === 'failed' || taskState === 'cancelled' || taskState === 'completed') {
              const text = taskState === 'cancelled'
                ? 'Задача остановлена.'
                : taskState === 'completed'
                  ? 'Задача выполнена, но отчёт о результате не найден.'
                  : `Задача завершилась с ошибкой (${data.conclusion || 'failure'}).`;
              const statusKind = taskState === 'cancelled' ? 'cancelled' : 'error';
              addMessage('error', text, {
                status: statusKind,
                retryPrompt: activeTask.prompt,
                retryMode: selectedMode,
                runUrl: data.runUrl || '',
                ts: Date.now()
              }, selectedMode);
              historyStatus.textContent = text;
              showStaticTaskStatus(taskState === 'cancelled' ? 'cancelled' : 'failed', text);
              clearActiveTask(true);
              if (taskState === 'cancelled') {
                stopPolling();
                onActiveTaskCancelledForEdit();
              }
              refreshWarmSession();
              return;
            }

            renderLiveTask();

            if (attempts >= maxAttempts) {
              const text = 'Превышено время ожидания ответа агента.';
              historyStatus.textContent = text;
              showStaticTaskStatus('failed', text);
              addMessage('error', text, {
                status: 'error',
                retryPrompt: activeTask.prompt,
                retryMode: selectedMode,
                ts: Date.now()
              }, selectedMode);
              clearActiveTask(true);
              return;
            }

            pollTimer = setTimeout(poll, 4000);
          } catch (e) {
            if (token !== activePollGen) return;
            if (attempts < 40) {
              pollTimer = setTimeout(poll, 5000);
            } else {
              const text = 'Ошибка сети при проверке статуса.';
              historyStatus.textContent = text;
              showStaticTaskStatus('failed', text);
              if (activeTask) {
                addMessage('error', text, {
                  status: 'error',
                  retryPrompt: activeTask.prompt,
                  retryMode: selectedMode,
                  ts: Date.now()
                }, selectedMode);
                clearActiveTask(true);
              }
            }
          }
        };

        pollTimer = setTimeout(poll, 1500);
      }

      function restoreActiveTaskAfterUnlock() {
        if (!unlocked || !secret) return;
        if (!restoredTask) restoredTask = loadStoredActiveTask();
        if (!restoredTask) return;
        if (activeTask) return;
        const stored = restoredTask;
        restoredTask = null;
        const ts = Date.parse(stored.dispatchedAt);
        if (!Number.isFinite(ts) || Date.now() - ts > ACTIVE_TASK_TTL_MS) {
          try {
            localStorage.removeItem(ACTIVE_TASK_KEY);
          } catch (e) {}
          return;
        }
        const mode = normalizeMode(stored.mode);
        // Never force the visible chat/task tab from a restored background task:
        // the user may be typing in Chat while an older Task is still finishing.
        let linkedUid = stored.userMessageUid || '';
        const linkedMessage = getHistory(mode).find((m) => m && m.role === 'user' && (
          (linkedUid && String(m.uid) === String(linkedUid))
          || (m.requestId && String(m.requestId) === String(stored.requestId))
        ));
        if (linkedMessage) {
          if (!linkedMessage.uid) linkedMessage.uid = generateUid();
          linkedMessage.requestId = stored.requestId;
          linkedUid = linkedMessage.uid;
          saveHistory(mode);
        }
        activeTask = {
          requestId: stored.requestId,
          mode,
          prompt: stored.prompt,
          dispatchedAt: stored.dispatchedAt,
          runId: stored.runId || null,
          via: stored.via || 'dispatch',
          clientRetryCount: Number(stored.clientRetryCount || 0),
          state: 'queued',
          attempt: { current: 1, max: 3, jobName: '' },
          currentStep: null,
          runStartedAt: null,
          timing: {},
          manualText: 'Восстановление задачи после перезагрузки…',
          manualUntil: Date.now() + 6000,
          cancelling: false,
          warmWatchdogUsed: false,
          autoRetrying: false,
          model: stored.model || getSelectedModel(mode),
          agent: stored.agent || getSelectedAgent(mode),
          selfImprove: Boolean(stored.selfImprove),
          userMessageUid: linkedUid || ''
        };
        saveActiveTask();
        historyStatus.textContent = 'Задача восстановлена после перезагрузки страницы.';
        renderLiveTask();
        startStatusPolling(secret, activeTask.dispatchedAt, {
          requestId: activeTask.requestId,
          mode,
          prompt: activeTask.prompt
        });
      }

      async function submitPrompt(rawPrompt, options = {}) {
        if (sending) return;
        if (!unlocked || !secret) {
          openGate('Введите пароль, чтобы отправить задачу.');
          return;
        }
        if (activeTask) {
          historyStatus.textContent = 'Дождитесь завершения текущей задачи или остановите её.';
          return;
        }
        let mode = normalizeMode(options.mode || agentMode);
        const trimmed = String(rawPrompt || '').trim();
        if (!trimmed) {
          historyStatus.textContent = mode === 'chat' ? 'Задайте вопрос агенту.' : 'Опишите, что нужно изменить.';
          historyPrompt.focus();
          return;
        }
        let selfImprove = options.selfImprove !== undefined
          ? Boolean(options.selfImprove)
          : Boolean(selfImproveEnabled && mode === 'edit');

        const requestId = options.requestId || generateRequestId();
        const useHistory = options.useContext !== undefined
          ? Boolean(options.useContext)
          : Boolean(contextToggle && contextToggle.checked);
        const previous = getHistory(mode).slice();
        const promptToSend = useHistory ? buildPromptWithContext(previous, trimmed) : trimmed;
        const forceNewRun = Boolean(options.forceNewRun);
        const clientRetryCount = options.clientRetryCount != null ? Number(options.clientRetryCount) : 0;
        const modelToSend = options.model || getSelectedModel(mode);
        const agentToSend = options.agent || getSelectedAgent(mode);
        const preserveDraft = Boolean(options.preserveDraft);
        let userMessageUid = options.userMessageUid || '';

        historyStatus.textContent = 'Отправка задачи…';
        sending = true;
        historySend.disabled = true;
        let authFailed = false;
        let sendOk = false;
        let sendError = '';

        try {
          if (!forceNewRun) {
            const readiness = await waitForAvailableRunner(mode);
            if (!readiness.ok) {
              historyStatus.textContent = readiness.message;
              sendError = readiness.message || 'Раннер недоступен';
              return { ok: false, error: sendError };
            }
          }
          if (options.addUserMessage !== false) {
            if (!userMessageUid) userMessageUid = generateUid();
            addMessage('user', trimmed, {
              uid: userMessageUid,
              requestId,
              model: modelToSend,
              agent: agentToSend
            }, mode);
            historyStatus.textContent = 'Отправка задачи…';
          }
          const { res, data } = await postAgentTask(mode, promptToSend, requestId, forceNewRun, secret, modelToSend, agentToSend, selfImprove);

          if (res.ok) {
            sendOk = true;
            if (!preserveDraft) {
              if (mode === agentMode) {
                historyPrompt.value = '';
                resizeHistoryPrompt();
                saveDraft(mode, '');
              } else {
                saveDraft(mode, '');
              }
            }

            const via = data.via || 'dispatch';
            const dispatchedAt = data.dispatchedAt || new Date().toISOString();
            const serverRequestId = data.requestId || requestId;
            const sentModel = data.model || modelToSend;
            const sentAgent = data.agent || agentToSend;
            const effectiveSelfImprove = Boolean(data.selfImprove || selfImprove);
            const effectiveMode = normalizeMode(data.mode || mode);
            if (effectiveMode !== mode) {
              const oldList = getHistory(mode);
              const userIndex = oldList.findIndex((m) => m && m.role === 'user' && String(m.uid) === String(userMessageUid));
              if (userIndex >= 0) {
                const moved = oldList.splice(userIndex, 1)[0];
                getHistory(effectiveMode).push(moved);
                saveHistory(mode);
                saveHistory(effectiveMode);
                if (agentMode !== effectiveMode) applyMode(effectiveMode);
              }
              mode = effectiveMode;
            }
            const replyText = via === 'warm_runner'
              ? 'Передано в активный раннер...'
              : (effectiveMode === 'chat'
                ? 'Вопрос отправлен агенту. Ответ появится в чате после завершения.'
                : (effectiveSelfImprove
                  ? 'Автономное изменение системы запущено: ветка, проверки, ревью и merge в main только при успехе.'
                  : 'Задача запущена. Агент обновит сайт в течение 1–2 минут.'));
            historyStatus.textContent = replyText;
            if (options.addUserMessage !== false) addMessage('assistant', replyText, null, effectiveMode);

            if (userMessageUid) {
              const linked = getHistory(effectiveMode).find((m) => m && m.role === 'user' && String(m.uid) === String(userMessageUid));
              if (linked) {
                linked.requestId = serverRequestId;
                saveHistory(effectiveMode);
              }
            }

            activeTask = {
              requestId: serverRequestId,
              mode: effectiveMode,
              prompt: trimmed,
              dispatchedAt,
              runId: data.runId || null,
              via,
              clientRetryCount,
              state: 'queued',
              attempt: { current: 1, max: 3, jobName: '' },
              currentStep: null,
              runStartedAt: null,
              timing: {},
              manualText: via === 'warm_runner' ? 'Передано в активный раннер...' : '',
              manualUntil: via === 'warm_runner' ? Date.now() + 9000 : 0,
              cancelling: false,
              warmWatchdogUsed: false,
              autoRetrying: false,
              model: sentModel,
              agent: sentAgent,
              selfImprove: effectiveSelfImprove,
              userMessageUid: userMessageUid || ''
            };
            saveActiveTask();
            if (via === 'warm_runner') {
              updateWarmSession({
                active: true,
                warmUntil: warmSession.warmUntil,
                runId: warmSession.runId,
                state: warmSession.state,
                activeRequestId: warmSession.activeRequestId
              });
            }
            renderLiveTask();
            startStatusPolling(secret, dispatchedAt, { requestId: serverRequestId, mode: effectiveMode, prompt: trimmed });
          } else {
            let errorText = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${res.status}`;
            if (res.status === 401 || res.status === 403) {
              errorText = 'Неверный пароль или нет доступа.';
              authFailed = true;
            }
            sendError = errorText;
            historyStatus.textContent = `Ошибка: ${errorText}`;
            addMessage('error', `Не удалось отправить задачу: ${errorText}`, {
              status: 'error',
              retryPrompt: trimmed,
              retryMode: mode,
              ts: Date.now()
            }, mode);
          }
        } catch (e) {
          sendError = 'ошибка сети';
          historyStatus.textContent = 'Ошибка сети.';
          addMessage('error', 'Не удалось отправить задачу: ошибка сети.', {
            status: 'error',
            retryPrompt: trimmed,
            retryMode: mode,
            ts: Date.now()
          }, mode);
        } finally {
          sending = false;
          historySend.disabled = false;
          if (!authFailed && !preserveDraft) historyPrompt.focus();
        }

        if (authFailed) {
          invalidateSecret('Неверный пароль. Введите пароль заново.');
        }
        return { ok: sendOk, error: sendError, requestId };
      }

      async function sendPrompt() {
        if (sending) return;
        if (!unlocked || !secret) {
          openGate('Введите пароль, чтобы отправить задачу.');
          return;
        }
        const prompt = historyPrompt.value.trim();
        if (!prompt) {
          historyStatus.textContent = agentMode === 'chat' ? 'Задайте вопрос агенту.' : 'Опишите, что нужно изменить.';
          historyPrompt.focus();
          return;
        }
        setAgentOptionsOpen(false);
        await submitPrompt(prompt, {
          mode: agentMode,
          selfImprove: Boolean(selfImproveEnabled && agentMode === 'edit'),
          addUserMessage: true,
          forceNewRun: false,
          useContext: Boolean(contextToggle && contextToggle.checked)
        });
      }

      async function retryFromMessage(message) {
        if (sending) return;
        if (!unlocked || !secret) {
          openGate('Введите пароль, чтобы повторить задачу.');
          return;
        }
        const mode = normalizeMode((message && (message.retryMode || message.mode)) || agentMode);
        const rawPrompt = (message && message.retryPrompt) || findLastUserPrompt(mode);
        if (!rawPrompt || !rawPrompt.trim()) {
          historyStatus.textContent = 'Не найден исходный запрос для повтора.';
          return;
        }
        if (agentMode !== mode) applyMode(mode);
        await submitPrompt(rawPrompt.trim(), {
          mode,
          selfImprove: Boolean(message && message.selfImprove),
          addUserMessage: true,
          forceNewRun: false,
          clientRetryCount: 0,
          useContext: Boolean(contextToggle && contextToggle.checked)
        });
      }

      function formatCommitDate(date) {
        if (!date) return '';
        const d = new Date(date);
        if (Number.isNaN(d.getTime())) return '';
        try {
          return d.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          });
        } catch (e) {
          return d.toLocaleString();
        }
      }

      function renderDiff(patch) {
        const box = document.createElement('div');
        box.className = 'diff-box';
        const lines = String(patch || '').split('\n');
        lines.forEach((line) => {
          const row = document.createElement('span');
          row.className = 'diff-line';
          if (line.startsWith('@@')) row.classList.add('hunk');
          else if (line.startsWith('+') && !line.startsWith('+++')) row.classList.add('add');
          else if (line.startsWith('-') && !line.startsWith('---')) row.classList.add('del');
          row.textContent = line || ' ';
          box.append(row);
        });
        return box;
      }

      function closeRevertDialog() {
        pendingRevertCommit = null;
        if (!revertDialog) return;
        if (typeof revertDialog.close === 'function' && revertDialog.open) revertDialog.close();
        else revertDialog.removeAttribute('open');
      }

      function openRevertDialog(commit) {
        if (!commit || reverting) return;
        if (!unlocked || !secret) {
          openGate('Введите пароль, чтобы откатить коммит.');
          return;
        }
        pendingRevertCommit = commit;
        revertError.textContent = '';
        revertCommitName.textContent = `${commit.shortSha || String(commit.sha || '').slice(0, 7)} · ${commit.message || ''}`;
        revertConfirm.disabled = false;
        revertCancel.disabled = false;
        revertConfirm.textContent = 'Откатить через агента';
        if (typeof revertDialog.showModal === 'function') {
          if (!revertDialog.open) revertDialog.showModal();
        } else {
          revertDialog.setAttribute('open', '');
        }
      }

      function startRevertTask(data, commit) {
        const mode = 'edit';
        if (agentMode !== mode) applyMode(mode);
        const shortSha = commit.shortSha || String(commit.sha || '').slice(0, 7);
        const rawPrompt = `Безопасно откатить изменения коммита ${shortSha} (${commit.sha}). Отмени изменения новым коммитом (git revert), не переписывая историю. Разрешено менять любые файлы проекта; откат выполняется в отдельной ветке, проверки и merge в main выполнит раннер. После завершения запиши отчёт в last_reply.json.`;
        const requestId = data.requestId || generateRequestId();
        const dispatchedAt = data.dispatchedAt || new Date().toISOString();
        const userText = `Откатить коммит ${shortSha}: ${commit.message || ''}`.trim();
        const revertUser = addMessage('user', userText, {
          uid: generateUid(),
          requestId,
          serviceAction: true,
          model: getSelectedModel(mode),
          agent: getSelectedAgent(mode)
        }, mode);
        addMessage('assistant', 'Задача отката запущена. Агент отменит изменения коммита и запишет отчёт в историю задач.', { serviceAction: true }, mode);
        historyStatus.textContent = 'Задача отката запущена. Отчёт появится после завершения.';

        activeTask = {
          requestId,
          mode,
          prompt: rawPrompt,
          dispatchedAt,
          runId: data.runId || null,
          via: data.via || 'dispatch',
          clientRetryCount: 0,
          state: 'queued',
          attempt: { current: 1, max: 3, jobName: '' },
          currentStep: null,
          runStartedAt: null,
          timing: {},
          manualText: '',
          manualUntil: 0,
          cancelling: false,
          warmWatchdogUsed: false,
          autoRetrying: false,
          model: getSelectedModel(mode),
          agent: getSelectedAgent(mode),
          selfImprove: false,
          userMessageUid: revertUser && revertUser.uid ? revertUser.uid : ''
        };
        saveActiveTask();
        renderLiveTask();
        startStatusPolling(secret, dispatchedAt, { requestId, mode, prompt: rawPrompt });
      }

      function renderCommits() {
        if (!commitsList) return;
        commitsList.innerHTML = '';
        if (commitsLoading && !commitsData.length) {
          const loading = document.createElement('div');
          loading.className = 'commits-empty';
          loading.textContent = 'Загрузка коммитов…';
          commitsList.append(loading);
          return;
        }
        if (!commitsData.length) {
          const empty = document.createElement('div');
          empty.className = 'commits-empty';
          empty.textContent = 'Не удалось получить коммиты или список пуст.';
          commitsList.append(empty);
          return;
        }

        commitsData.forEach((commit) => {
          const item = document.createElement('div');
          item.className = 'commit-item';

          const head = document.createElement('button');
          head.type = 'button';
          head.className = 'commit-head';
          const sha = document.createElement('span');
          sha.className = 'commit-sha';
          sha.textContent = commit.shortSha || String(commit.sha || '').slice(0, 7);
          const main = document.createElement('span');
          main.className = 'commit-main';
          const msg = document.createElement('span');
          msg.className = 'commit-msg';
          msg.textContent = commit.message || 'Без описания';
          const meta = document.createElement('span');
          meta.className = 'commit-meta';
          meta.textContent = [commit.author, formatCommitDate(commit.date)].filter(Boolean).join(' · ');
          main.append(msg, meta);
          head.append(sha, main);
          head.addEventListener('click', () => {
            expandedCommitSha = expandedCommitSha === commit.sha ? null : commit.sha;
            if (expandedCommitSha && !commitDetails.has(commit.sha) && !commitLoading.has(commit.sha)) {
              loadCommitDetail(commit.sha);
            }
            renderCommits();
          });
          item.append(head);

          if (expandedCommitSha === commit.sha) {
            const detail = document.createElement('div');
            detail.className = 'commit-detail';
            if (commitLoading.has(commit.sha) && !commitDetails.has(commit.sha)) {
              detail.append(Object.assign(document.createElement('div'), {
                className: 'commits-empty',
                textContent: 'Загрузка изменений…'
              }));
            } else if (commitDetails.has(commit.sha)) {
              const info = commitDetails.get(commit.sha);
              const files = Array.isArray(info.files) ? info.files : [];
              if (!files.length) {
                detail.append(Object.assign(document.createElement('div'), {
                  className: 'commits-empty',
                  textContent: 'В коммите нет изменённых файлов.'
                }));
              } else {
                const list = document.createElement('ul');
                list.className = 'commit-files';
                files.forEach((file) => {
                  const li = document.createElement('li');
                  li.textContent = file.filename;
                  const stats = document.createElement('span');
                  stats.className = 'commit-file-meta';
                  stats.textContent = ` +${file.additions || 0} −${file.deletions || 0}`;
                  li.append(stats);
                  list.append(li);
                });
                detail.append(list);
                files.forEach((file) => {
                  if (!file.patch) return;
                  const title = document.createElement('span');
                  title.className = 'diff-file-title';
                  title.textContent = `${file.filename} (+${file.additions || 0} / −${file.deletions || 0})`;
                  detail.append(title, renderDiff(file.patch));
                });
              }
              const actions = document.createElement('div');
              actions.className = 'commit-actions';
              const revertBtn = document.createElement('button');
              revertBtn.type = 'button';
              revertBtn.textContent = 'Откатить через агента';
              revertBtn.addEventListener('click', () => openRevertDialog(commit));
              actions.append(revertBtn);
              detail.append(actions);
            } else {
              detail.append(Object.assign(document.createElement('div'), {
                className: 'commits-empty',
                textContent: 'Не удалось загрузить изменения коммита.'
              }));
            }
            item.append(detail);
          }

          commitsList.append(item);
        });
      }

      async function loadCommitDetail(sha) {
        if (!sha || commitLoading.has(sha) || commitDetails.has(sha)) return;
        commitLoading.add(sha);
        if (expandedCommitSha === sha) renderCommits();
        try {
          const res = await fetch(`/api/commits?sha=${encodeURIComponent(sha)}`, {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${secret}`
            },
            cache: 'no-store'
          });
          if (res.status === 401 || res.status === 403) {
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (res.ok && Array.isArray(data.files)) {
            commitDetails.set(sha, { files: data.files });
            if (expandedCommitSha === sha) renderCommits();
          }
        } catch (e) {
          // Повторная попытка при следующем открытии коммита.
        } finally {
          commitLoading.delete(sha);
          renderCommits();
        }
      }

      async function loadCommits(force) {
        if (!unlocked || !secret) return;
        if (commitsLoading) return;
        if (commitsData.length && !force) {
          renderCommits();
          return;
        }
        commitsLoading = true;
        if (commitsRefresh) commitsRefresh.disabled = true;
        renderCommits();
        try {
          const res = await fetch('/api/commits', {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${secret}`
            },
            cache: 'no-store'
          });
          if (res.status === 401 || res.status === 403) {
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          commitsData = Array.isArray(data.commits) ? data.commits : [];
          commitDetails.clear();
        } catch (e) {
          if (!commitsData.length) commitsData = [];
          showToast(`Не удалось загрузить коммиты: ${e && e.message ? e.message : 'ошибка сети'}`);
        } finally {
          commitsLoading = false;
          if (commitsRefresh) commitsRefresh.disabled = false;
          renderCommits();
        }
      }

      function updateCommitsAccess() {
        const canView = Boolean(unlocked && secret);
        if (commitsLock) commitsLock.hidden = canView;
        if (commitsContent) commitsContent.hidden = !canView;
        if (!canView) {
          if (commitsList) commitsList.innerHTML = '';
          return;
        }
        loadCommits(false);
      }

      async function sleepWarmRunner() {
        if (!unlocked || !secret) return;
        warmSleepBtn.disabled = true;
        try {
          const res = await fetch('/api/cancel', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${secret}`
            },
            body: JSON.stringify({ action: 'sleep_runner', runId: warmSession.runId })
          });
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (res.status === 401 || res.status === 403) {
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          updateWarmSession({ active: false, warmUntil: null, runId: null, state: 'idle' });
          showToast('Команда усыпления раннера отправлена');
        } catch (e) {
          showToast(`Не удалось усыпить раннер: ${e && e.message ? e.message : 'ошибка сети'}`);
        } finally {
          warmSleepBtn.disabled = false;
        }
      }

      function onActiveTaskCancelledForEdit() {
        if (editingState && editingState.awaitingCancel) {
          editingState.cancelObserved = true;
        }
      }

      function finalizeLocalCancellation(task) {
        if (!activeTask || activeTask !== task) return;
        const durationMs = task.dispatchedAt && Number.isFinite(Date.parse(task.dispatchedAt))
          ? Math.max(0, Date.now() - Date.parse(task.dispatchedAt))
          : null;
        handleTaskReport({
          id: task.requestId,
          mode: task.mode,
          status: 'cancelled',
          reply: 'Задача отменена пользователем.',
          changedFiles: [],
          durationMs,
          model: task.model || '',
          agent: task.agent || ''
        }, { conclusion: 'cancelled', durationMs }, task.mode, task.requestId, task.dispatchedAt);
      }

      async function sendCancelRequest(task, cancelMode) {
        const body = {
          action: 'cancel_message',
          requestId: task.requestId,
          cancelMode
        };
        if (task.runId) body.runId = task.runId;
        const res = await fetch('/api/cancel', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${secret}`
          },
          body: JSON.stringify(body)
        });
        let data = {};
        try {
          data = await res.json();
        } catch (e) {}
        return { res, data };
      }

      function startCancelPendingPolling(task, initialMode) {
        stopPolling();
        const token = activePollGen;
        const startedAt = Date.now();
        let hardFallbackSent = false;
        const maxMs = 30000;
        const hardFallbackMs = CANCEL_HARD_FALLBACK_MS;
        stopCancelFallback();

        const localFallback = () => {
          if (activeTask === task) finalizeLocalCancellation(task);
        };

        cancelFallbackTimer = setTimeout(async () => {
          if (token !== activePollGen || activeTask !== task) return;
          // Отмена ожидающей задачи привязана к её requestId и не должна
          // превращаться в жёсткую остановку общего тёплого раннера.
          if (initialMode === 'pending') return;
          if (task.runId) {
            hardFallbackSent = true;
            try {
              task.manualText = 'Отмена через раннер не подтверждена — принудительно останавливаю запуск…';
              renderLiveTask();
              const { res } = await sendCancelRequest(task, 'hard');
              if (res.status === 401 || res.status === 403) {
                invalidateSecret('Неверный пароль. Введите пароль заново.');
                return;
              }
            } catch (e) {}
          } else {
            localFallback();
          }
        }, hardFallbackMs);

        const poll = async () => {
          if (token !== activePollGen || activeTask !== task) return;
          if (Date.now() - startedAt > maxMs) {
            localFallback();
            return;
          }
          const params = new URLSearchParams();
          if (task.dispatchedAt) params.set('since', task.dispatchedAt);
          if (task.requestId) params.set('requestId', task.requestId);
          params.set('mode', normalizeMode(task.mode));
          if (task.runId) params.set('runId', String(task.runId));
          try {
            const res = await fetch(`/api/status?${params.toString()}`, {
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${secret}`
              },
              cache: 'no-store'
            });
            if (token !== activePollGen || activeTask !== task) return;
            if (res.status === 401 || res.status === 403) {
              stopPolling();
              invalidateSecret('Неверный пароль. Введите пароль заново.');
              return;
            }
            if (res.ok) {
              let data = {};
              try { data = await res.json(); } catch (e) {}
              applyStatusMeta(data);
              if (activeTask !== task) return;
              if (data.runId) task.runId = data.runId;
              if (data.state) task.state = data.state;
              saveActiveTask();
              renderLiveTask();
              const report = data.replyReady ? extractReportData(data) : null;
              if (report) {
                handleTaskReport(report, data, normalizeMode(task.mode), task.requestId, task.dispatchedAt);
                return;
              }
              if (data.state === 'cancelled' || data.conclusion === 'cancelled') {
                finalizeLocalCancellation(task);
                return;
              }
              if (data.state === 'completed' || data.state === 'failed') {
                handleTaskReport({
                  id: task.requestId,
                  mode: task.mode,
                  status: data.state === 'failed' ? 'error' : 'ok',
                  reply: data.state === 'failed'
                    ? 'Задача завершилась с ошибкой.'
                    : 'Задача завершилась до применения отмены.',
                  changedFiles: [],
                  model: task.model || '',
                  agent: task.agent || ''
                }, data, normalizeMode(task.mode), task.requestId, task.dispatchedAt);
                return;
              }
            }
          } catch (e) {
            if (token !== activePollGen) return;
          }
          if (token !== activePollGen || activeTask !== task) return;
          if (!hardFallbackSent && Date.now() - startedAt >= hardFallbackMs && !task.runId) {
            localFallback();
            return;
          }
          pollTimer = setTimeout(poll, 2500);
        };

        pollTimer = setTimeout(poll, 1500);
      }

      async function cancelActiveTask(options = {}) {
        if (!activeTask || !unlocked || !secret) return { ok: false };
        const task = activeTask;
        const explicitMode = typeof options === 'string' ? options : (options && options.mode) || '';
        if (task.cancelling && explicitMode !== 'hard') {
          return { ok: true, cancelMode: task.cancelMode || 'pending' };
        }
        task.cancelling = true;
        task.cancelRequested = true;
        task.cancelledByUser = true;
        task.manualText = 'Останавливаю задачу…';
        task.manualUntil = Date.now() + 20000;
        renderLiveTask();
        stopPolling();

        let cancelMode = explicitMode;
        if (!cancelMode) cancelMode = task.state === 'in_progress' ? 'soft' : 'pending';
        if (cancelMode === 'soft' && task.state !== 'in_progress') cancelMode = 'pending';
        task.cancelMode = cancelMode;

        try {
          const { res, data } = await sendCancelRequest(task, cancelMode);
          if (res.status === 401 || res.status === 403) {
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return { ok: false };
          }
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          const actualMode = data.mode || cancelMode;
          task.cancelMode = actualMode;
          if (data.runId && !task.runId) task.runId = data.runId;
          task.manualText = actualMode === 'hard'
            ? 'Запуск останавливается принудительно…'
            : (actualMode === 'pending'
              ? 'Отмена запроса в очереди…'
              : 'Останавливаю задачу…');
          historyStatus.textContent = 'Запрос на остановку отправлен.';
          renderLiveTask();
          startCancelPendingPolling(task, actualMode);
          return { ok: true, cancelMode: actualMode };
        } catch (e) {
          task.cancelling = false;
          task.cancelRequested = false;
          task.cancelledByUser = false;
          task.manualText = '';
          task.manualUntil = 0;
          renderLiveTask();
          showToast(`Не удалось остановить задачу: ${e && e.message ? e.message : 'ошибка сети'}`);
          startStatusPolling(secret, task.dispatchedAt, {
            requestId: task.requestId,
            mode: normalizeMode(task.mode),
            prompt: task.prompt
          });
          return { ok: false };
        }
      }



      function renderLiveStatusTick() {
        if (activeTask) renderLiveTask();
        renderWarmBadge();
      }

      modeButtons.forEach((button) => {
        button.addEventListener('click', () => {
          applyMode(button.dataset.agentMode);
          historyPrompt.focus();
        });
      });

      commitsLockBtn.addEventListener('click', () => {
        requestUnlock('', updateCommitsAccess);
      });

      commitsRefresh.addEventListener('click', () => loadCommits(true));

      contextToggle.addEventListener('change', () => {
        updateContextLabel();
      });

      if (selfImproveToggle) {
        selfImproveToggle.addEventListener('change', () => {
          selfImproveEnabled = Boolean(selfImproveToggle.checked);
          if (selfImproveEnabled && agentMode === 'chat') applyMode('edit');
          try {
            localStorage.setItem('ai_self_improve', selfImproveEnabled ? '1' : '0');
          } catch (e) {}
          historyPrompt.placeholder = agentMode === 'chat'
            ? 'Задайте вопрос агенту…'
            : (selfImproveEnabled
              ? 'Опишите автономное изменение системы…'
              : 'Опишите, что нужно изменить…');
          historyStatus.textContent = selfImproveEnabled
            ? 'Включено автономное изменение системы: ветка, проверки, ревью и merge в main только при успехе.'
            : (agentMode === 'chat' ? 'Обычный режим чата: только вопросы.' : 'Обычный режим задач.');
          updateAgentChrome();
        });
      }

      historyPrompt.addEventListener('input', () => {
        saveDraft(agentMode, historyPrompt.value);
        resizeHistoryPrompt();
      });

      taskStatusStop.addEventListener('click', () => cancelActiveTask());
      warmSleepBtn.addEventListener('click', sleepWarmRunner);

      if (modelPickerToggle) {
        modelPickerToggle.addEventListener('click', () => {
          if (!unlocked) {
            openGate('Введите пароль для выбора модели.');
            return;
          }
          modelPickerOpen = !modelPickerOpen;
          renderModelUI();
        });
      }
      if (modelPickerClose) {
        modelPickerClose.addEventListener('click', () => {
          closeModelPicker();
        });
      }
      modelPickerResizeHandles.forEach((handle) => {
        handle.addEventListener('pointerdown', (event) => {
          startModelPickerResize(handle.dataset.pickerResize === 'right' ? 'right' : 'top', event);
        });
      });
      window.addEventListener('pointermove', onModelPickerResizeMove, { passive: false });
      window.addEventListener('pointerup', stopModelPickerResize);
      window.addEventListener('pointercancel', stopModelPickerResize);
      window.addEventListener('resize', () => {
        if (modelPickerOpen) applyModelPickerSize();
      });
      document.addEventListener('click', (event) => {
        if (!modelPickerOpen) return;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const target = event.target;
        if (modelPicker && (path.includes(modelPicker) || (target instanceof Node && modelPicker.contains(target)))) return;
        if (modelPickerToggle && (path.includes(modelPickerToggle) || (target instanceof Node && modelPickerToggle.contains(target)))) return;
        closeModelPicker();
      });
      if (modelSearchInput) {
        modelSearchInput.addEventListener('input', () => {
          modelSearch = modelSearchInput.value || '';
          renderModelPicker();
        });
      }
      modelTabs.forEach((tab) => {
        tab.addEventListener('click', () => {
          modelTab = tab.dataset.modelTab || 'free';
          renderModelPicker();
        });
      });
      mobilePickerSections.forEach((button) => {
        button.addEventListener('click', () => {
          mobilePickerSection = button.dataset.pickerSection === 'agents' ? 'agents' : 'models';
          updateMobilePickerSection();
          if (modelPicker) {
            const body = agentOptions ? agentOptions.querySelector('.agent-sheet-body') : null;
            if (body) body.scrollTop = 0;
          }
        });
      });
      if (modelsRefreshBtn) {
        modelsRefreshBtn.addEventListener('click', () => fetchModelsCatalog(true));
      }
      if (modelsSyncBtn) {
        modelsSyncBtn.addEventListener('click', () => requestModelsSync(false));
      }
      if (modelsUpgradeBtn) {
        modelsUpgradeBtn.addEventListener('click', () => requestModelsSync(true));
      }
      if (modelResetBtn) {
        modelResetBtn.addEventListener('click', () => {
          setSelectedModel(agentMode, (modelsCatalog && modelsCatalog.defaultModel) || DEFAULT_MODEL);
          setSelectedAgent(agentMode, (modelsCatalog && modelsCatalog.defaultAgent) || DEFAULT_AGENT);
          showToast('Выбор модели и агента сброшен на значения по умолчанию.');
        });
      }

      revertCancel.addEventListener('click', closeRevertDialog);
      revertDialogClose.addEventListener('click', closeRevertDialog);
      revertDialog.addEventListener('close', () => {
        pendingRevertCommit = null;
        revertError.textContent = '';
      });

      revertForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const commit = pendingRevertCommit;
        if (!commit || reverting) return;
        if (activeTask) {
          revertError.textContent = 'Дождитесь завершения текущей задачи или остановите её.';
          return;
        }
        if (!unlocked || !secret) {
          closeRevertDialog();
          openGate('Введите пароль, чтобы откатить коммит.');
          return;
        }
        reverting = true;
        revertError.textContent = '';
        revertConfirm.disabled = true;
        revertCancel.disabled = true;
        revertConfirm.textContent = 'Запускаю откат…';
        try {
          const res = await fetch('/api/commits', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${secret}`
            },
            body: JSON.stringify({ action: 'revert', sha: commit.sha })
          });
          let data = {};
          try {
            data = await res.json();
          } catch (e) {}
          if (res.status === 401 || res.status === 403) {
            closeRevertDialog();
            invalidateSecret('Неверный пароль. Введите пароль заново.');
            return;
          }
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          closeRevertDialog();
          if (!isPanelOpen()) openPanel();
          startRevertTask(data, commit);
        } catch (e) {
          revertError.textContent = `Не удалось запустить откат: ${e && e.message ? e.message : 'ошибка сети'}.`;
        } finally {
          reverting = false;
          revertConfirm.disabled = false;
          revertCancel.disabled = false;
          revertConfirm.textContent = 'Откатить через агента';
        }
      });

      launcher.addEventListener('click', () => {
        if (!unlocked) {
          openGate();
          return;
        }
        if (isPanelOpen()) closePanel();
        else openPanel();
      });

      if (backdrop) {
        backdrop.addEventListener('click', (event) => {
          if (modelPickerOpen) {
            event.stopPropagation();
            closeModelPicker();
            return;
          }
          closePanel();
        });
      }
      document.querySelectorAll('[data-close-agent]').forEach((node) => {
        if (node === backdrop) return;
        node.addEventListener('click', closePanel);
      });

      gateClose.addEventListener('click', closeGate);

      gateReveal.addEventListener('click', () => {
        const show = gateSecret.type === 'password';
        gateSecret.type = show ? 'text' : 'password';
        gateReveal.setAttribute('aria-pressed', String(show));
        gateReveal.setAttribute('aria-label', show ? 'Скрыть пароль' : 'Показать пароль');
        gateSecret.focus();
      });

      gate.addEventListener('close', () => {
        gateError.textContent = '';
        if (!unlocked) pendingUnlockCallbacks = [];
      });

      gateForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const value = gateSecret.value.trim();
        if (!value) {
          gateError.textContent = 'Введите пароль администратора.';
          gateSecret.focus();
          return;
        }

        gateError.textContent = '';
        const originalLabel = gateSubmit.textContent;
        gateSubmit.disabled = true;
        gateSubmit.textContent = 'Проверяю пароль…';

        const ok = await unlockWithSecret(value);

        gateSubmit.disabled = false;
        gateSubmit.textContent = originalLabel;

        if (!ok) {
          gateError.textContent = 'Неверный пароль. Попробуйте снова.';
          gateSecret.select();
          return;
        }

        closeGate();
        if (openPanelAfterGate) openPanel();
      });

      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (modelPickerOpen) {
          closeModelPicker();
          return;
        }
        if (revertDialog.open) {
          closeRevertDialog();
          return;
        }
        if (gate.open) {
          closeGate();
          return;
        }
        if (isPanelOpen()) closePanel();
      });

      historyClear.addEventListener('click', () => {
        histories[agentMode] = [];
        saveHistory(agentMode);
        renderHistory();
        historyStatus.textContent = agentMode === 'chat' ? 'История чата очищена.' : 'История задач очищена.';
        historyPrompt.focus();
      });

      historySend.addEventListener('click', sendPrompt);
      historyPrompt.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          sendPrompt();
        }
      });

      window.addEventListener('openagent:unlock', () => {
        updateCommitsAccess();
      });
      window.addEventListener('openagent:locked', () => {
        closeRevertDialog();
        expandedCommitSha = null;
        updateCommitsAccess();
      });

      agentOptionsToggles.forEach((btn) => {
        btn.addEventListener('click', () => setAgentOptionsOpen(!agentOptionsOpen));
      });
      agentOptionsClosers.forEach((el) => {
        el.addEventListener('click', () => setAgentOptionsOpen(false));
      });
      if (agentOptionsBackdrop) {
        agentOptionsBackdrop.addEventListener('click', () => setAgentOptionsOpen(false));
      }
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (agentOptionsOpen) {
          event.preventDefault();
          setAgentOptionsOpen(false);
        } else if (modelPickerOpen) {
          event.preventDefault();
          closeModelPicker();
        }
      });
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', syncAgentViewportHeight);
        window.visualViewport.addEventListener('scroll', syncAgentViewportHeight);
      }
      window.addEventListener('resize', syncAgentViewportHeight);
      window.addEventListener('orientationchange', () => {
        setTimeout(syncAgentViewportHeight, 120);
      });
      historyPrompt.addEventListener('focus', () => {
        if (isPhoneViewport()) {
          panel.classList.add('is-composing');
          syncAgentViewportHeight();
          setTimeout(syncAgentViewportHeight, 60);
          setTimeout(() => {
            syncAgentViewportHeight();
            scrollHistoryToBottom();
          }, 320);
        }
      });
      historyPrompt.addEventListener('blur', () => {
        panel.classList.remove('is-composing');
        if (isPhoneViewport()) {
          setTimeout(syncAgentViewportHeight, 60);
          setTimeout(syncAgentViewportHeight, 260);
        }
      });

      loadModelsCache();
      applyMode(agentMode, { initial: true, loadDraft: true });
      updateAgentChrome();
      resizeHistoryPrompt();
      renderModelUI();
      updateCommitsAccess();
      syncAgentViewportHeight();

      setInterval(renderLiveStatusTick, 1000);
      setInterval(() => {
        if (unlocked && secret && !warmPollBusy) refreshWarmSession();
      }, 15000);

      renderHistory();

      window.addEventListener('load', () => {
        renderHistory();
        if (unlocked && secret) {
          refreshWarmSession();
          fetchModelsCatalog(false);
        }
      });

      if (!latestReportRequested) {
        latestReportRequested = true;
        loadLatestReport(false);
      }
    })();

    (() => {
      const root = document.documentElement;
      const toggle = document.getElementById('theme-toggle');
      if (!toggle) return;

      function syncThemeButton() {
        const isLight = root.dataset.theme === 'light';
        const label = isLight ? 'Включить тёмную тему' : 'Включить светлую тему';
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute('title', label);
      }

      toggle.addEventListener('click', () => {
        const next = root.dataset.theme === 'light' ? 'dark' : 'light';
        root.dataset.theme = next;
        try {
          localStorage.setItem('site_theme', next);
        } catch (e) {}
        syncThemeButton();
      });

      syncThemeButton();
    })();

    (() => {
      const OWNER = 'AnonimProger';
      const REPO = 'openagent';
      const BRANCH = 'main';
      const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
      const RAW = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}`;

      const FALLBACK_FILES = [
        { path: 'files/welcome.md', name: 'welcome.md', size: null },
        { path: 'files/notes.txt', name: 'notes.txt', size: null },
        { path: 'files/openagent-cover.svg', name: 'openagent-cover.svg', size: null }
      ];

      const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'];
      const TEXT_EXT = ['txt', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'ini', 'conf', 'env'];
      const CODE_EXT = ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'html', 'htm', 'css', 'scss', 'less', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'bash', 'sql', 'vue', 'svelte', 'toml'];
      const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'];
      const VIDEO_EXT = ['mp4', 'webm', 'mov', 'mkv', 'ogv'];

      const listEl = document.getElementById('file-list');
      const countEl = document.getElementById('file-count');
      const searchEl = document.getElementById('file-search');
      const refreshBtn = document.getElementById('file-refresh');
      const previewNameEl = document.getElementById('preview-name');
      const previewActionsEl = document.getElementById('preview-actions');
      const previewContentEl = document.getElementById('preview-content');
      const sourceEl = document.getElementById('file-source');
      const explorerEl = document.getElementById('file-explorer');
      const dropOverlayEl = document.getElementById('explorer-drop');
      const uploadBtn = document.getElementById('file-upload-btn');
      const uploadInput = document.getElementById('file-upload-input');
      const uploadStatusEl = document.getElementById('upload-status');
      const lockPanelEl = document.getElementById('explorer-lock');
      const explorerContentEl = document.getElementById('explorer-content');
      const lockForm = document.getElementById('file-lock-form');
      const lockSecret = document.getElementById('file-lock-secret');
      const lockSubmit = document.getElementById('file-lock-submit');
      const lockError = document.getElementById('file-lock-error');
      const lockBtn = document.getElementById('file-lock-btn');
      const deleteDialog = document.getElementById('delete-dialog');
      const deleteForm = document.getElementById('delete-form');
      const deleteFileName = document.getElementById('delete-file-name');
      const deleteError = document.getElementById('delete-error');
      const deleteConfirm = document.getElementById('delete-confirm');
      const deleteCancel = document.getElementById('delete-cancel');
      const deleteDialogClose = document.getElementById('delete-dialog-close');

      const MAX_UPLOAD_FILES = 8;
      const MAX_FILE_BYTES = 2 * 1024 * 1024;
      const PLACEHOLDER_ICON = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>';

      let files = [];
      let activePath = null;
      let previewToken = 0;
      let dragDepth = 0;
      let uploading = false;
      let uploadRefreshTimer = null;
      let filesUnlocked = false;
      let filesLoaded = false;
      let deleteTarget = null;
      let deleting = false;

      const extOf = (name) => {
        const i = name.lastIndexOf('.');
        return i > 0 ? name.slice(i + 1).toLowerCase() : '';
      };

      const kindOf = (ext) => {
        if (IMAGE_EXT.includes(ext)) return 'image';
        if (ext === 'pdf') return 'pdf';
        if (ext === 'docx') return 'docx';
        if (['doc', 'rtf', 'odt', 'pages'].includes(ext)) return 'document';
        if (['md', 'markdown'].includes(ext)) return 'markdown';
        if (TEXT_EXT.includes(ext)) return 'text';
        if (CODE_EXT.includes(ext)) return 'code';
        if (AUDIO_EXT.includes(ext)) return 'audio';
        if (VIDEO_EXT.includes(ext)) return 'video';
        return 'other';
      };

      const badgeOf = (ext) => {
        if (!ext) return 'FILE';
        const map = { markdown: 'MD', jpeg: 'JPG', docx: 'DOCX', webp: 'WEBP' };
        return map[ext] || ext.slice(0, 4).toUpperCase();
      };

      const formatSize = (bytes) => {
        if (bytes == null || Number.isNaN(bytes)) return '';
        if (bytes < 1024) return `${bytes} Б`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
      };

      const rawUrl = (path) => `${RAW}/${path.split('/').map(encodeURIComponent).join('/')}`;

      const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
      };

      const svgIcon = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

      function setActions(file) {
        previewActionsEl.innerHTML = '';
        if (!file) return;
        const url = rawUrl(file.path);
        const openLink = el('a', 'link-btn');
        openLink.href = url;
        openLink.target = '_blank';
        openLink.rel = 'noopener';
        openLink.innerHTML = `${svgIcon('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>')}<span>Открыть</span>`;
        const downloadLink = el('a', 'link-btn');
        downloadLink.href = url;
        downloadLink.download = file.name;
        downloadLink.target = '_blank';
        downloadLink.rel = 'noopener';
        downloadLink.innerHTML = `${svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>')}<span>Скачать</span>`;
        const deleteBtn = el('button', 'link-btn danger');
        deleteBtn.type = 'button';
        deleteBtn.title = 'Удалить файл из files/';
        deleteBtn.innerHTML = `${svgIcon('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5"/><path d="M14 11v5"/>')}<span>Удалить</span>`;
        deleteBtn.addEventListener('click', () => openDeleteDialog(file));
        previewActionsEl.append(openLink, downloadLink, deleteBtn);
      }

      function renderList() {
        const query = (searchEl.value || '').trim().toLowerCase();
        const visible = files.filter((f) => !query || f.path.toLowerCase().includes(query));
        listEl.innerHTML = '';
        countEl.textContent = String(files.length);

        if (!visible.length) {
          listEl.append(el('div', 'empty-list', query ? 'Ничего не найдено' : 'В папке files/ пока нет файлов'));
          return;
        }

        visible.forEach((file) => {
          const ext = extOf(file.name);
          const kind = kindOf(ext);
          const btn = el('button', 'file-item');
          btn.type = 'button';
          btn.dataset.path = file.path;
          btn.setAttribute('role', 'option');
          btn.setAttribute('aria-selected', String(file.path === activePath));
          if (file.path === activePath) btn.classList.add('active');

          const badge = el('span', `file-ext kind-${kind}`, badgeOf(ext));
          const meta = el('span', 'file-meta');
          meta.append(el('span', 'file-name', file.name));
          const subParts = [ext ? ext.toUpperCase() : 'FILE'];
          if (file.size != null) subParts.push(formatSize(file.size));
          meta.append(el('span', 'file-sub', subParts.join(' · ')));
          btn.append(badge, meta);
          btn.addEventListener('click', () => selectFile(file.path));
          listEl.append(btn);
        });
      }

      function showPlaceholder(iconPaths, text) {
        previewContentEl.innerHTML = '';
        const wrap = el('div', 'preview-placeholder');
        const icon = el('div', 'ph-icon');
        icon.innerHTML = svgIcon(iconPaths);
        wrap.append(icon, el('span', '', text));
        previewContentEl.append(wrap);
      }

      function showError(message, file) {
        previewContentEl.innerHTML = '';
        const box = el('div', 'preview-msg');
        box.textContent = message + ' ';
        if (file) {
          const link = el('a', '', 'Скачать файл');
          link.href = rawUrl(file.path);
          link.target = '_blank';
          link.rel = 'noopener';
          box.append(link);
        }
        previewContentEl.append(box);
      }

      function showDownloadCard(file, note) {
        previewContentEl.innerHTML = '';
        const ext = extOf(file.name);
        const card = el('div', 'download-card');
        card.append(el('div', 'big-ext', badgeOf(ext)));
        card.append(el('strong', '', file.name));
        card.append(el('p', '', note || 'Предпросмотр для этого формата недоступен, но файл можно открыть или скачать.'));
        const link = el('a', 'btn btn-primary', 'Скачать файл');
        link.href = rawUrl(file.path);
        link.download = file.name;
        link.target = '_blank';
        link.rel = 'noopener';
        card.append(link);
        previewContentEl.append(card);
      }

      function sanitizeHtml(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('script, style, iframe, object, embed, form, meta, link, base').forEach((n) => n.remove());
        doc.querySelectorAll('*').forEach((node) => {
          [...node.attributes].forEach((attr) => {
            const name = attr.name.toLowerCase();
            const value = attr.value.trim();
            if (name.startsWith('on')) node.removeAttribute(attr.name);
            if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^(javascript:|data:text\/html)/i.test(value)) {
              node.removeAttribute(attr.name);
            }
          });
        });
        return doc.body.innerHTML;
      }

      function setSafeHtml(container, html) {
        container.innerHTML = sanitizeHtml(html);
        container.querySelectorAll('a').forEach((a) => {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        });
      }

      function loadScript(src, globalName) {
        return new Promise((resolve, reject) => {
          if (window[globalName]) return resolve(window[globalName]);
          const existing = document.querySelector(`script[data-lib="${globalName}"]`);
          if (existing) {
            existing.addEventListener('load', () => resolve(window[globalName]));
            existing.addEventListener('error', () => reject(new Error('Не удалось загрузить модуль')));
            return;
          }
          const script = document.createElement('script');
          script.src = src;
          script.async = true;
          script.dataset.lib = globalName;
          script.onload = () => resolve(window[globalName]);
          script.onerror = () => reject(new Error('Не удалось загрузить модуль'));
          document.head.append(script);
        });
      }

      async function renderTextPreview(file, kind, token) {
        const res = await fetch(rawUrl(file.path), { cache: 'no-store' });
        if (!res.ok) throw new Error(`Не удалось загрузить файл (${res.status})`);
        const text = await res.text();
        if (token !== previewToken) return;

        if (kind === 'markdown') {
          const box = el('div', 'markdown-body');
          if (window.marked && typeof window.marked.parse === 'function') {
            try {
              setSafeHtml(box, window.marked.parse(text, { gfm: true, breaks: false }));
            } catch (e) {
              box.append(el('pre', 'preview-pre', text));
            }
          } else {
            box.append(el('pre', 'preview-pre', text));
          }
          previewContentEl.innerHTML = '';
          previewContentEl.append(box);
        } else {
          previewContentEl.innerHTML = '';
          previewContentEl.append(el('pre', 'preview-pre', text));
        }
      }

      async function renderDocxPreview(file, token) {
        previewContentEl.innerHTML = '';
        previewContentEl.append(el('div', 'empty-list', 'Открываю документ Word…'));
        try {
          const mammothLib = await loadScript('https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js', 'mammoth');
          const res = await fetch(rawUrl(file.path), { cache: 'no-store' });
          if (!res.ok) throw new Error(`Не удалось загрузить файл (${res.status})`);
          const arrayBuffer = await res.arrayBuffer();
          if (token !== previewToken) return;
          const result = await mammothLib.convertToHtml({ arrayBuffer });
          if (token !== previewToken) return;
          const box = el('div', 'markdown-body');
          setSafeHtml(box, result.value || '');
          previewContentEl.innerHTML = '';
          if (!result.value || !result.value.trim()) {
            showDownloadCard(file, 'Документ пуст или не содержит текста. Его можно скачать.');
          } else {
            previewContentEl.append(box);
          }
        } catch (err) {
          if (token !== previewToken) return;
          showDownloadCard(file, 'Не удалось показать документ Word в браузере. Его можно открыть или скачать.');
        }
      }

      async function renderPreview(file) {
        const token = ++previewToken;
        const ext = extOf(file.name);
        const kind = kindOf(ext);
        previewNameEl.textContent = file.path;
        setActions(file);
        previewContentEl.innerHTML = '';
        previewContentEl.append(el('div', 'empty-list', 'Загрузка предпросмотра…'));

        try {
          if (kind === 'image') {
            const img = el('img', 'preview-image');
            img.src = rawUrl(file.path);
            img.alt = file.name;
            img.loading = 'lazy';
            img.onload = () => { if (token === previewToken) { previewContentEl.innerHTML = ''; previewContentEl.append(img); } };
            img.onerror = () => { if (token === previewToken) showError('Не удалось открыть изображение.', file); };
            return;
          }

          if (kind === 'pdf') {
            const frame = document.createElement('iframe');
            frame.className = 'preview-pdf';
            frame.src = rawUrl(file.path);
            frame.title = file.name;
            previewContentEl.innerHTML = '';
            previewContentEl.append(frame);
            return;
          }

          if (kind === 'audio' || kind === 'video') {
            const media = document.createElement(kind);
            media.className = 'media-player';
            media.src = rawUrl(file.path);
            media.controls = true;
            previewContentEl.innerHTML = '';
            previewContentEl.append(media);
            return;
          }

          if (kind === 'markdown' || kind === 'text' || kind === 'code') {
            await renderTextPreview(file, kind, token);
            return;
          }

          if (kind === 'docx') {
            await renderDocxPreview(file, token);
            return;
          }

          showDownloadCard(file);
        } catch (err) {
          if (token !== previewToken) return;
          showError(err.message || 'Не удалось открыть файл.', file);
        }
      }

      function selectFile(path) {
        const file = files.find((f) => f.path === path);
        if (!file) return;
        activePath = path;
        listEl.querySelectorAll('.file-item').forEach((item) => {
          const active = item.dataset.path === path;
          item.classList.toggle('active', active);
          item.setAttribute('aria-selected', String(active));
        });
        renderPreview(file);
      }

      function setLockError(message) {
        lockError.textContent = message || '';
      }

      function resetPreview(message) {
        previewToken += 1;
        previewNameEl.textContent = 'Файл не выбран';
        previewActionsEl.innerHTML = '';
        if (message) {
          showPlaceholder(PLACEHOLDER_ICON, message);
        } else {
          previewContentEl.innerHTML = '';
          const wrap = el('div', 'preview-placeholder');
          const icon = el('div', 'ph-icon');
          icon.innerHTML = svgIcon(PLACEHOLDER_ICON);
          wrap.append(icon, el('span', '', 'Выберите файл слева, чтобы открыть его здесь'));
          previewContentEl.append(wrap);
        }
      }

      function lockFiles() {
        filesUnlocked = false;
        filesLoaded = false;
        files = [];
        activePath = null;
        previewToken += 1;
        clearTimeout(uploadRefreshTimer);
        hideDropOverlay();
        if (deleteDialog.open) closeDeleteDialog();
        deleteTarget = null;
        explorerContentEl.hidden = true;
        lockPanelEl.hidden = false;
        lockSecret.value = '';
        lockSubmit.disabled = false;
        lockSubmit.textContent = 'Открыть доступ';
        setLockError('');
        clearPanelState();
      }

      function clearPanelState() {
        uploading = false;
        uploadBtn.disabled = false;
        refreshBtn.disabled = false;
        uploadInput.value = '';
        searchEl.value = '';
        setUploadStatus('', false);
        listEl.innerHTML = '';
        listEl.append(el('div', 'empty-list', 'Загрузка списка файлов…'));
        countEl.textContent = '…';
        sourceEl.textContent = `Источник: ${OWNER}/${REPO}`;
        resetPreview();
      }

      function unlockFiles() {
        if (filesUnlocked) return;
        filesUnlocked = true;
        lockPanelEl.hidden = true;
        explorerContentEl.hidden = false;
        setLockError('');
        lockSecret.value = '';
        if (!filesLoaded) loadFiles();
      }

      function requestUnlockedSecret(callback, message) {
        if (!window.OpenAgentBridge) {
          setLockError('Проверка пароля недоступна. Обновите страницу.');
          return;
        }
        if (window.OpenAgentBridge.isUnlocked()) {
          window.OpenAgentBridge.requestUnlock('', callback);
          return;
        }
        if (message) setUploadStatus(message, false);
        window.OpenAgentBridge.requestUnlock(message || 'Введите пароль администратора.', callback);
      }

      function openDeleteDialog(file) {
        if (!file || !filesUnlocked || !window.OpenAgentBridge || !window.OpenAgentBridge.isUnlocked()) {
          lockFiles();
          return;
        }
        deleteTarget = file;
        deleteError.textContent = '';
        deleteFileName.textContent = file.path;
        deleteConfirm.disabled = false;
        deleteCancel.disabled = false;
        deleteConfirm.textContent = 'Удалить';
        if (typeof deleteDialog.showModal === 'function') {
          if (!deleteDialog.open) deleteDialog.showModal();
        } else {
          deleteDialog.setAttribute('open', '');
        }
      }

      function closeDeleteDialog() {
        if (typeof deleteDialog.close === 'function' && deleteDialog.open) {
          deleteDialog.close();
        } else {
          deleteDialog.removeAttribute('open');
        }
      }

      async function deleteFile(file, secret) {
        if (!file || deleting) return;
        deleting = true;
        deleteConfirm.disabled = true;
        deleteCancel.disabled = true;
        deleteConfirm.textContent = 'Удаляю…';
        deleteError.textContent = '';

        try {
          const res = await fetch('/api/files', {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${secret}`
            },
            body: JSON.stringify({
              path: file.path,
              sha: file.sha || undefined,
              message: `Delete ${file.name} via file explorer`
            })
          });

          let data = {};
          try {
            data = await res.json();
          } catch (e) {}

          if (!res.ok) {
            if (res.status === 401 || res.status === 403) {
              deleteError.textContent = 'Сессия истекла. Введите пароль и повторите удаление.';
              closeDeleteDialog();
              if (window.OpenAgentBridge) {
                window.OpenAgentBridge.invalidate('Сессия истекла. Введите пароль и повторите удаление.');
              }
              throw new Error('нужен пароль администратора');
            }
            const reason = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${res.status}`;
            throw new Error(reason);
          }

          closeDeleteDialog();
          activePath = null;
          setUploadStatus(`Файл ${file.name} удалён из files/.`, false);
          if (filesUnlocked) await loadFilesWithSecret(secret);
        } catch (err) {
          deleteError.textContent = `Не удалось удалить: ${err && err.message ? err.message : 'ошибка сети'}.`;
        } finally {
          deleting = false;
          deleteConfirm.disabled = false;
          deleteCancel.disabled = false;
          deleteConfirm.textContent = 'Удалить';
        }
      }

      function loadFiles() {
        if (!filesUnlocked) return;
        requestUnlockedSecret((secret) => loadFilesWithSecret(secret), '');
      }

      async function loadFilesWithSecret(secret) {
        if (!filesUnlocked) return;
        refreshBtn.disabled = true;
        sourceEl.textContent = 'Обновление списка…';
        let usedFallback = false;
        try {
          const res = await fetch('/api/files', {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${secret}`
            },
            cache: 'no-store'
          });
          if (res.status === 401 || res.status === 403) {
            if (window.OpenAgentBridge) {
              window.OpenAgentBridge.invalidate('Сессия истекла. Введите пароль заново.');
            } else {
              lockFiles();
            }
            return;
          }
          if (!res.ok) throw new Error(`API файлов ${res.status}`);
          const data = await res.json();
          const items = (Array.isArray(data.files) ? data.files : [])
            .filter((item) => item && typeof item.path === 'string' && item.path.startsWith('files/'))
            .map((item) => ({
              path: item.path,
              name: item.name || item.path.split('/').pop(),
              size: typeof item.size === 'number' ? item.size : null,
              sha: item.sha || null
            }));
          if (!filesUnlocked) return;
          files = items.sort((a, b) => a.path.localeCompare(b.path, 'ru'));
          sourceEl.textContent = `Источник: ${OWNER}/${REPO} · папка files/`;
        } catch (err) {
          if (!filesUnlocked) return;
          usedFallback = true;
          files = FALLBACK_FILES.slice();
          sourceEl.textContent = 'Источник: локальный список файлов';
        }

        if (!filesUnlocked) return;
        filesLoaded = true;
        renderList();

        if (!files.length) {
          previewNameEl.textContent = 'Файл не выбран';
          previewActionsEl.innerHTML = '';
          showPlaceholder(PLACEHOLDER_ICON, 'В папке files/ пока нет файлов. Загрузите первый файл в репозиторий.');
          refreshBtn.disabled = false;
          return;
        }

        const preferred = files.find((f) => f.name === 'welcome.md') || files[0];
        if (!activePath || !files.some((f) => f.path === activePath)) {
          selectFile(preferred.path);
        } else {
          selectFile(activePath);
        }
        refreshBtn.disabled = false;
      }

      function setUploadStatus(message, isError) {
        uploadStatusEl.textContent = message || '';
        uploadStatusEl.classList.toggle('is-error', Boolean(isError));
      }

      function safeFileName(name) {
        let base = String(name || '').split(/[\\/]/).pop() || 'file';
        base = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
        base = base.replace(/^\.+/, '');
        return (base || 'file').slice(0, 120);
      }

      function toBase64(bytes) {
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      }

      async function uploadFiles(accepted, skipped, secret) {
        if (uploading) {
          setUploadStatus('Дождитесь завершения предыдущей загрузки.', true);
          return;
        }
        uploading = true;
        uploadBtn.disabled = true;
        const total = accepted.length;
        let uploaded = 0;
        const failed = [];

        try {
          for (let index = 0; index < total; index += 1) {
            const entry = accepted[index];
            setUploadStatus(`Загружено ${uploaded} из ${total}…`);
            try {
              const buffer = await entry.file.arrayBuffer();
              const contentBase64 = toBase64(new Uint8Array(buffer));
              const res = await fetch('/api/files', {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${secret}`
                },
                body: JSON.stringify({
                  path: `files/${entry.name}`,
                  contentBase64,
                  message: `Upload ${entry.name} via file explorer`
                })
              });

              let data = {};
              try {
                data = await res.json();
              } catch (e) {}

              if (!res.ok) {
                if (res.status === 401 || res.status === 403) {
                  if (window.OpenAgentBridge) {
                    window.OpenAgentBridge.invalidate('Сессия истекла. Введите пароль и повторите загрузку.');
                  }
                  throw new Error('нужен пароль администратора');
                }
                const reason = data && (data.error || data.message) ? String(data.error || data.message) : `HTTP ${res.status}`;
                throw new Error(reason);
              }
              uploaded += 1;
              setUploadStatus(`Загружено ${uploaded} из ${total}…`);
            } catch (err) {
              failed.push(`${entry.name} (${err && err.message ? err.message : 'ошибка сети'})`);
            }
          }

          let message = `Загружено ${uploaded} из ${total} файлов в files/.`;
          if (failed.length) message += ` Не удалось: ${failed.join('; ')}.`;
          if (skipped.length) message += ` Пропущено: ${skipped.join('; ')}.`;
          setUploadStatus(message, failed.length > 0);
          if (uploaded > 0 && filesUnlocked) await loadFilesWithSecret(secret);
        } catch (err) {
          let message = `Не удалось загрузить: ${err && err.message ? err.message : 'ошибка сети'}.`;
          if (skipped.length) message += ` Пропущено: ${skipped.join('; ')}.`;
          setUploadStatus(message, true);
        } finally {
          uploading = false;
          uploadBtn.disabled = false;
        }
      }

      function handleDroppedFiles(fileList) {
        if (!filesUnlocked) {
          lockFiles();
          return;
        }
        const incoming = Array.from(fileList || []).filter((file) => file && typeof file.name === 'string');
        if (!incoming.length) return;

        if (uploading) {
          setUploadStatus('Дождитесь завершения предыдущей загрузки.', true);
          return;
        }

        const accepted = [];
        const skipped = [];

        incoming.forEach((file) => {
          const name = safeFileName(file.name);
          if (accepted.length >= MAX_UPLOAD_FILES) {
            skipped.push(`${name} (максимум ${MAX_UPLOAD_FILES} файлов)`);
            return;
          }
          if (accepted.some((entry) => entry.name === name)) {
            skipped.push(`${name} (дубликат имени)`);
            return;
          }
          if (file.size > MAX_FILE_BYTES) {
            skipped.push(`${name} (больше 2 МБ)`);
            return;
          }
          accepted.push({ file, name });
        });

        if (!accepted.length) {
          setUploadStatus(`Файлы не добавлены: ${skipped.join('; ')}.`, true);
          return;
        }

        const run = (secret) => {
          uploadFiles(accepted, skipped, secret);
        };

        requestUnlockedSecret(run, 'Введите пароль, чтобы загрузить файлы в files/.');
      }

      function hasDraggedFiles(event) {
        const dt = event.dataTransfer;
        if (!dt || !dt.types) return false;
        for (let i = 0; i < dt.types.length; i += 1) {
          if (dt.types[i] === 'Files') return true;
        }
        return false;
      }

      function showDropOverlay() {
        explorerEl.classList.add('drag-active');
        dropOverlayEl.setAttribute('aria-hidden', 'false');
      }

      function hideDropOverlay() {
        explorerEl.classList.remove('drag-active');
        dropOverlayEl.setAttribute('aria-hidden', 'true');
        dragDepth = 0;
      }

      explorerEl.addEventListener('dragenter', (event) => {
        if (!filesUnlocked || !hasDraggedFiles(event)) return;
        event.preventDefault();
        dragDepth += 1;
        showDropOverlay();
      });

      explorerEl.addEventListener('dragover', (event) => {
        if (!filesUnlocked || !hasDraggedFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        showDropOverlay();
      });

      explorerEl.addEventListener('dragleave', () => {
        dragDepth -= 1;
        if (dragDepth <= 0) hideDropOverlay();
      });

      explorerEl.addEventListener('drop', (event) => {
        if (!filesUnlocked || !hasDraggedFiles(event)) return;
        event.preventDefault();
        hideDropOverlay();
        if (event.dataTransfer && event.dataTransfer.files) {
          handleDroppedFiles(event.dataTransfer.files);
        }
      });

      window.addEventListener('dragover', (event) => {
        if (filesUnlocked && hasDraggedFiles(event)) event.preventDefault();
      });
      window.addEventListener('drop', (event) => {
        if (!hasDraggedFiles(event)) return;
        event.preventDefault();
        hideDropOverlay();
      });

      uploadBtn.addEventListener('click', () => {
        if (!filesUnlocked) {
          lockFiles();
          return;
        }
        uploadInput.click();
      });

      uploadInput.addEventListener('change', () => {
        const selected = uploadInput.files;
        uploadInput.value = '';
        if (filesUnlocked && selected && selected.length) handleDroppedFiles(selected);
      });

      searchEl.addEventListener('input', () => {
        if (filesUnlocked) renderList();
      });
      refreshBtn.addEventListener('click', () => {
        if (!filesUnlocked) return;
        activePath = null;
        loadFiles();
      });

      lockBtn.addEventListener('click', () => {
        if (window.OpenAgentBridge) window.OpenAgentBridge.lock();
        else lockFiles();
      });

      lockForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const value = lockSecret.value.trim();
        if (!value) {
          setLockError('Введите пароль администратора.');
          lockSecret.focus();
          return;
        }
        if (!window.OpenAgentBridge || typeof window.OpenAgentBridge.unlock !== 'function') {
          setLockError('Не удалось проверить пароль. Обновите страницу.');
          return;
        }
        setLockError('');
        const originalLabel = lockSubmit.textContent;
        lockSubmit.disabled = true;
        lockSubmit.textContent = 'Проверяю пароль…';
        let ok = false;
        try {
          ok = await window.OpenAgentBridge.unlock(value);
        } catch (e) {
          ok = false;
        }
        lockSubmit.disabled = false;
        lockSubmit.textContent = originalLabel;
        if (!ok) {
          setLockError('Неверный пароль. Попробуйте снова.');
          lockSecret.select();
          return;
        }
        lockSecret.value = '';
        if (filesUnlocked) loadFiles();
      });

      deleteCancel.addEventListener('click', closeDeleteDialog);
      deleteDialogClose.addEventListener('click', closeDeleteDialog);
      deleteDialog.addEventListener('close', () => {
        deleteTarget = null;
        deleteError.textContent = '';
      });

      deleteForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const file = deleteTarget;
        if (!file || deleting) return;
        if (!window.OpenAgentBridge || !window.OpenAgentBridge.isUnlocked()) {
          closeDeleteDialog();
          lockFiles();
          return;
        }
        requestUnlockedSecret((secret) => deleteFile(file, secret));
      });

      window.addEventListener('openagent:unlock', () => {
        if (!filesUnlocked) unlockFiles();
      });

      window.addEventListener('openagent:locked', () => {
        lockFiles();
      });

      lockFiles();
    })();

/* ============================================================
   FinAl Studio App Shell (hash routing, Cloudflare Pages Functions)
   ============================================================ */
(() => {
  'use strict';

  const FINAL_SECTIONS = ['overview', 'proposals', 'queue', 'composer', 'history', 'settings'];
  const DROP_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript', 'svg', 'math', 'link', 'meta', 'form', 'input', 'textarea', 'select', 'button']);
  const ALLOWED_TAGS = new Set(['b', 'i', 'code', 'a', 'blockquote', 'u', 's']);
  const STATUS_RU = {
    proposal: 'Предложение ИИ',
    draft: 'Черновик',
    queued: 'В очереди',
    publishing: 'Публикуется',
    published: 'Опубликован',
    skipped: 'Отклонён',
    failed: 'Ошибка'
  };
  const RUBRICS = [
    ['market_fintech', 'Финтех и рынок'],
    ['it_hype', 'IT и технологии'],
    ['deep_signal', 'Глубокий разбор'],
    ['light_irony', 'Лёгкая ирония'],
    ['poll_interactive', 'Опрос'],
    ['weekly_digest', 'Дайджест']
  ];
  const VISUAL_FORMATS = [
    ['plain_text', 'Только текст'],
    ['kpi_card', 'KPI-карточка'],
    ['image_chart', 'PNG-график'],
    ['video_chart', 'Видео-график MP4'],
    ['poll', 'Нативный опрос']
  ];
  const LEGACY_ANCHORS = new Set(['top', 'features', 'how', 'files', 'commits', 'start']);

  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(value) {
    const url = String(value || '').trim();
    if (/^https?:\/\//i.test(url)) return url;
    if (/^\/api\/final\/media\?/i.test(url)) return url;
    return '';
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtDate(value) {
    if (!value) return '—';
    const dt = new Date(value);
    if (!Number.isFinite(dt.getTime())) return String(value);
    try {
      const parts = new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
      }).formatToParts(dt);
      const map = {};
      for (const part of parts) map[part.type] = part.value;
      return `${map.day}.${map.month} ${map.hour}:${map.minute} МСК`;
    } catch (e) {
      return dt.toISOString().slice(11, 16) + ' UTC';
    }
  }

  function statusLabel(status) { return STATUS_RU[status] || status || '—'; }

  function statusClass(status) {
    return ({
      published: 'is-ok', queued: 'is-accent', proposal: 'is-warn', draft: '',
      publishing: 'is-accent', skipped: 'is-bad', failed: 'is-bad'
    })[status] || '';
  }

  function slotClass(status) {
    return ({ published: 'is-ok', queued: 'is-accent', due: 'is-warn', upcoming: '', missed: 'is-bad', skipped: 'is-bad', failed: 'is-bad' })[status] || '';
  }

  function relevanceClass(level) {
    return ({ actual: 'is-ok', aging: 'is-warn', stale: 'is-bad' })[level] || '';
  }

  /* ---------- Strict Telegram HTML sanitizer ---------- */
  function sanitizeNode(node) {
    if (!node) return '';
    if (node.nodeType === 3) return escapeHtml(node.nodeValue || '');
    if (node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toLowerCase();
    if (DROP_TAGS.has(tag)) return '';
    const children = Array.from(node.childNodes || []).map(sanitizeNode).join('');
    if (!ALLOWED_TAGS.has(tag)) return children;
    if (tag === 'a') {
      const href = String(node.getAttribute('href') || '').trim();
      if (!/^https?:\/\//i.test(href)) return children;
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${children}</a>`;
    }
    return `<${tag}>${children}</${tag}>`;
  }

  function sanitizeTelegramHtml(raw) {
    const input = String(raw == null ? '' : raw);
    if (!input.trim()) return '';
    if (typeof DOMParser === 'undefined') return escapeHtml(input);
    try {
      const doc = new DOMParser().parseFromString(`<body>${input}</body>`, 'text/html');
      if (!doc || !doc.body) return escapeHtml(input);
      return Array.from(doc.body.childNodes).map(sanitizeNode).join('');
    } catch (e) {
      return escapeHtml(input);
    }
  }

  if (typeof window !== 'undefined') {
    window.FinAlStudio = Object.assign(window.FinAlStudio || {}, {
      sanitizeTelegramHtml,
      escapeHtml
    });
  }
  if (typeof document === 'undefined') return;

  function visibleLength(raw) {
    const cleaned = sanitizeTelegramHtml(raw);
    try {
      const doc = new DOMParser().parseFromString(`<body>${cleaned}</body>`, 'text/html');
      return String((doc.body && doc.body.textContent) || '').replace(/\s+/g, ' ').trim().length;
    } catch (e) {
      return cleaned.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().length;
    }
  }

  /* ---------- Theme sync with the existing OpenAgent toggle ---------- */
  function syncThemeButtons() {
    const light = document.documentElement.dataset.theme === 'light';
    const appButton = $('app-theme-toggle');
    if (appButton) {
      appButton.textContent = light ? 'Тёмная тема' : 'Светлая тема';
      appButton.setAttribute('aria-label', light ? 'Включить тёмную тему' : 'Включить светлую тему');
    }
    const legacy = $('theme-toggle');
    if (legacy) {
      const label = light ? 'Включить тёмную тему' : 'Включить светлую тему';
      legacy.setAttribute('aria-label', label);
      legacy.setAttribute('title', label);
    }
  }

  function initThemeControls() {
    const appButton = $('app-theme-toggle');
    if (appButton) {
      appButton.addEventListener('click', () => {
        const root = document.documentElement;
        const next = root.dataset.theme === 'light' ? 'dark' : 'light';
        root.dataset.theme = next;
        try { localStorage.setItem('site_theme', next); } catch (e) {}
        syncThemeButtons();
      });
    }
    const legacy = $('theme-toggle');
    if (legacy) legacy.addEventListener('click', () => window.setTimeout(syncThemeButtons, 0));
    syncThemeButtons();
  }

  /* ---------- State ---------- */
  const state = {
    authenticated: false,
    authChecked: false,
    authExpiresAt: null,
    currentRoute: 'agent',
    currentItemId: null,
    summary: null,
    runs: [],
    pendingRuns: [],
    loading: false,
    actionBusy: false,
    runsTimer: null,
    proposalFilter: 'all',
    historyFilter: 'all',
    expandedTextItems: new Set(),
    composer: {
      itemId: null,
      loadedKey: null,
      dirty: false,
      media: null,
      busy: false
    }
  };

  function toast(message, isError) {
    const el = $('final-toast');
    if (!el) return;
    el.textContent = String(message || '');
    el.classList.toggle('is-error', Boolean(isError));
    el.classList.add('is-visible');
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(() => el.classList.remove('is-visible'), 4200);
  }

  function setStatus(id, message) {
    const el = $(id);
    if (el) el.textContent = String(message || '');
  }

  function parseHash() {
    const raw = String(window.location.hash || '').replace(/^#/, '');
    if (!raw) return { route: 'agent', legacy: 'top' };
    if (!raw.startsWith('/')) return { route: 'agent', legacy: raw };
    const split = raw.split('?');
    const pathPart = split[0];
    const query = new URLSearchParams(split[1] || '');
    const parts = pathPart.split('/').filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch (e) { return part; }
    });
    if (parts[0] === 'agent') return { route: 'agent' };
    if (parts[0] === 'final') {
      const section = FINAL_SECTIONS.includes(parts[1]) ? parts[1] : 'overview';
      let itemId = null;
      if (section === 'composer') {
        itemId = query.get('item') || (parts[2] ? parts.slice(2).join('/') : null);
      }
      return { route: `final/${section}`, section, itemId };
    }
    return { route: 'agent' };
  }

  function showOnlyScreen(screen) {
    document.querySelectorAll('[data-screen]').forEach((el) => {
      const active = el.getAttribute('data-screen') === screen;
      el.hidden = !active;
      el.classList.toggle('is-active', active);
    });
  }

  function updateNav(route) {
    document.querySelectorAll('.app-nav-link[data-route]').forEach((link) => {
      const active = link.getAttribute('data-route') === route;
      link.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }

  function updateSessionPill() {
    const pill = $('final-session-pill');
    if (!pill) return;
    pill.classList.toggle('is-ok', state.authenticated);
    pill.textContent = state.authenticated
      ? (state.authExpiresAt ? `FinAl: вход до ${fmtDate(state.authExpiresAt)}` : 'FinAl: вход выполнен')
      : 'FinAl: требуется вход';
  }

  async function checkAuth() {
    try {
      const res = await fetch('/api/final/auth', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => null);
      state.authenticated = Boolean(res.ok && data && data.authenticated);
      state.authExpiresAt = data && data.expiresAt ? data.expiresAt : null;
    } catch (e) {
      state.authenticated = false;
      state.authExpiresAt = null;
    }
    state.authChecked = true;
    updateSessionPill();
  }

  function clearFinalDom() {
    [
      'final-overview-stats', 'final-overview-schedule', 'final-overview-runs', 'final-overview-history',
      'final-proposals-list', 'final-queue-list', 'final-queue-schedule', 'final-history-list',
      'final-history-list', 'composer-status-meta', 'composer-history', 'composer-media-preview',
      'composer-upload-status', 'composer-action-status', 'final-media-cleanup-status'
    ].forEach((id) => {
      const el = $(id);
      if (el) el.innerHTML = '';
    });
    const warning = $('final-proposals-warning');
    if (warning) {
      warning.textContent = '';
      warning.hidden = true;
    }
    const ids = ['final-proposals-status', 'final-queue-status', 'final-queue-list-status'];
    ids.forEach((id) => setStatus(id, ''));
    ['composer-headline', 'composer-text', 'composer-source-urls', 'composer-instruction', 'composer-file', 'final-login-password'].forEach((id) => {
      const el = $(id);
      if (el) el.value = '';
    });
    const preview = $('composer-preview');
    if (preview) preview.innerHTML = '<span class="tg-preview-placeholder">Превью появится здесь. HTML очищается строгим санитайзером.</span>';
    const meter = $('composer-length');
    if (meter) meter.textContent = '0 символов';
    const uploadBar = $('composer-upload-bar');
    if (uploadBar) uploadBar.style.width = '0%';
    const settingsIds = ['settings-autopost', 'settings-highlight', 'settings-auto-publish', 'settings-auto-cancel'];
    settingsIds.forEach((id) => {
      const el = $(id);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = false;
      else el.value = '';
    });
    const sessionInfo = $('final-session-info');
    if (sessionInfo) sessionInfo.textContent = '';
  }

  function closePendingTimer() {
    if (state.runsTimer) {
      window.clearInterval(state.runsTimer);
      state.runsTimer = null;
    }
  }

  function handleSessionLost(showToast) {
    state.authenticated = false;
    state.authChecked = true;
    state.authExpiresAt = null;
    state.summary = null;
    state.runs = [];
    state.pendingRuns = [];
    state.expandedTextItems = new Set();
    state.composer = { itemId: null, loadedKey: null, dirty: false, media: null, busy: false };
    closePendingTimer();
    clearFinalDom();
    updateSessionPill();
    updateNav(state.currentRoute || 'agent');
    if (String(state.currentRoute || '').startsWith('final/')) showOnlyScreen('final/login');
    else showOnlyScreen('agent');
    if (showToast) toast('Сессия истекла — войдите снова', true);
  }

  async function loadState(options) {
    const opts = options || {};
    if (!state.authenticated) return false;
    if (state.loading && opts.silent) return false;
    state.loading = true;
    try {
      const res = await fetch('/api/final/state', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (res.status === 401) { handleSessionLost(); return false; }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok === false) throw new Error((data && data.error) || `HTTP ${res.status}`);
      state.summary = data;
      if (!state.summary.runsEndpoint) state.summary.runsEndpoint = '/api/final/runs';
      if (!state.summary.mediaEndpoint) state.summary.mediaEndpoint = '/api/final/media';
      return true;
    } catch (e) {
      if (!opts.silent) toast('Не удалось загрузить состояние: ' + (e && e.message ? e.message : e), true);
      return false;
    } finally {
      state.loading = false;
    }
  }

  function updatePendingFromRuns(runs) {
    if (!state.pendingRuns.length) return false;
    let finished = false;
    for (const pending of state.pendingRuns) {
      if (pending.resolved) continue;
      const match = (runs || []).find((run) => (
        (run.request_id && run.request_id === pending.request_id) ||
        (run.display_title && String(run.display_title).includes(pending.request_id))
      ));
      if (!match) continue;
      pending.run = match;
      pending.status = match.status;
      pending.conclusion = match.conclusion;
      pending.html_url = match.html_url || null;
      if (match.status === 'completed') {
        pending.resolved = true;
        finished = true;
        const ok = match.conclusion === 'success';
        toast(`Задача ${pending.action || pending.request_id}: ${ok ? 'выполнена' : 'завершилась с ошибкой'}`, !ok);
      }
    }
    return finished;
  }

  async function loadRuns() {
    if (!state.authenticated) return [];
    try {
      const res = await fetch('/api/final/runs?limit=25', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (res.status === 401) { handleSessionLost(); return []; }
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        state.runs = Array.isArray(data.runs) ? data.runs : [];
        updatePendingFromRuns(state.runs);
      }
    } catch (e) {}
    return state.runs;
  }

  async function refreshRuns() {
    await loadRuns();
    if (state.currentRoute === 'final/overview') renderOverview();
  }

  function addPendingRun(requestId, action) {
    if (!requestId) return;
    state.pendingRuns = state.pendingRuns.filter((item) => item.request_id !== requestId);
    state.pendingRuns.unshift({
      request_id: requestId, action: action || '', status: 'dispatched', conclusion: null,
      created_at: new Date().toISOString(), html_url: null, resolved: false
    });
    ensureRunsPolling();
  }

  function ensureRunsPolling() {
    if (state.runsTimer) return;
    state.runsTimer = window.setInterval(async () => {
      if (!state.authenticated || document.hidden) return;
      const active = state.pendingRuns.filter((item) => !item.resolved);
      if (!active.length) { closePendingTimer(); return; }
      await loadRuns();
      if (!state.authenticated) return;
      if (state.currentRoute === 'final/overview') {
        renderOverview();
      } else if (state.currentRoute === 'final/composer') {
        renderComposerExtras();
      } else {
        renderCurrent();
      }
      if (!state.pendingRuns.some((item) => !item.resolved)) closePendingTimer();
    }, 6000);
  }

  async function callAction(action, payload) {
    const res = await fetch('/api/final/action', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(Object.assign({ action }, payload || {}))
    });
    if (res.status === 401) { handleSessionLost(); throw new Error('Сессия истекла — войдите снова'); }
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || data.ok === false) throw new Error((data && data.error) || `HTTP ${res.status}`);
    if (data.summary && Array.isArray(data.summary.items)) state.summary = data.summary;
    return data;
  }

  async function dispatchHeavy(action, payload, statusId, label) {
    const data = await callAction(action, payload);
    if (data.dispatched) {
      addPendingRun(data.request_id, action);
      const message = `${label || action}: запущено (request_id ${data.request_id})`;
      if (statusId) setStatus(statusId, message);
      toast(message + '. Статус появится в разделе «Обзор».');
    } else {
      toast(label || action);
    }
    return data;
  }

  /* ---------- Rendering helpers ---------- */
  function mediaHtml(item) {
    const media = (item && item.media) || {};
    const src = safeUrl(media.url || media.preview || (media.asset_id ? `/api/final/media?asset_id=${encodeURIComponent(media.asset_id)}` : ''));
    if (!src) return '';
    if (media.type === 'video') {
      return `<div class="final-media-meta"><a class="final-media-link" href="${escapeHtml(src)}" target="_blank" rel="noopener">Видео: ${escapeHtml(media.name || media.asset_id || 'медиа')}</a></div>`;
    }
    return `<div class="final-media-preview"><img src="${escapeHtml(src)}" alt="Медиа поста" loading="lazy"></div>`;
  }

  function renderItemExplain(item) {
    const breakdown = item.signal_breakdown || (item.post && item.post.signal_breakdown) || null;
    const report = item.verifier_report || (item.post && item.post.verifier_report) || null;
    const reportNli = report && report.nli && typeof report.nli === 'object' ? report.nli : null;
    const reportErrors = report && Array.isArray(report.errors)
      ? report.errors.map((err) => (
        typeof err === 'string'
          ? err
          : [err && err.code, err && err.message].filter(Boolean).join(': ')
      )).filter(Boolean)
      : [];
    const reportState = report
      ? (report.passed === false ? 'не пройдена' : report.passed === true ? 'пройдена' : 'есть отчёт')
      : 'нет отчёта';
    const lastError = String(item.lastError || '').trim();
    const attempts = Number(item.publishAttempts || 0) || 0;
    const queueState = String(item.queueState || '').trim();
    const queueReason = String(item.queueReason || '').trim();
    const rel = item.relevance || {};
    const urls = (Array.isArray(item.sourceUrls) ? item.sourceUrls : (Array.isArray(item.post && item.post.source_urls) ? item.post.source_urls : []))
      .map((u) => safeUrl(u)).filter(Boolean);
    const history = Array.isArray(item.history) ? item.history : [];
    const historyHtml = history.slice(-6).reverse().map((ev) => (
      `<div class="final-reason"><strong>${escapeHtml(statusLabel(ev.status))}</strong> · ${escapeHtml(fmtDate(ev.at))}<br>${escapeHtml(ev.reason || '—')}</div>`
    )).join('');
    return `<details class="final-explain">
      <summary>Почему такое решение · сигнал, верификатор, актуальность</summary>
      <div class="final-explain-body">
        <dl class="final-kv">
          <dt>Статус</dt><dd>${escapeHtml(item.statusLabel || statusLabel(item.status))}</dd>
          <dt>Причина</dt><dd>${escapeHtml(item.decision_reason || '—')}</dd>
          <dt>Актуальность</dt><dd>${escapeHtml(rel.label || '—')}${rel.reason ? ' — ' + escapeHtml(rel.reason) : ''}${rel.ageHours != null ? ` (${escapeHtml(String(rel.ageHours))} ч)` : ''}</dd>
          <dt>Рубрика</dt><dd>${escapeHtml(item.rubricLabel || item.rubric || '—')}</dd>
          <dt>Формат</dt><dd>${escapeHtml(item.visualFormat || '—')}</dd>
          <dt>SignalScore</dt><dd>${item.signalScore != null ? escapeHtml(String(item.signalScore)) : '—'}</dd>
          <dt>Слот</dt><dd>${escapeHtml(item.scheduledLabel || item.slotKey || '—')}</dd>
          <dt>Верификатор</dt><dd>${escapeHtml(reportState)}${reportNli ? ' · NLI: ' + escapeHtml(String(reportNli.verdict || (reportNli.skipped ? 'nli_skipped' : '—'))) : ''}</dd>
          <dt>Попытки публикации</dt><dd>${escapeHtml(String(attempts))}</dd>
          ${queueState || queueReason ? `<dt>Очередь</dt><dd>${escapeHtml(queueState || '—')}${queueReason ? ' — ' + escapeHtml(queueReason) : ''}</dd>` : ''}
          ${lastError ? `<dt>Последняя ошибка</dt><dd>${escapeHtml(lastError)}</dd>` : ''}
        </dl>
        ${breakdown ? `<div><strong>Signal breakdown</strong><pre class="final-code">${escapeHtml(JSON.stringify(breakdown, null, 2))}</pre></div>` : ''}
        ${report ? `<div><strong>Verifier report${reportNli ? ' · NLI Level 3' : ''} · ${escapeHtml(reportState)}</strong>${reportErrors.length ? `<ul class="final-diagnostics-list">${reportErrors.slice(0, 6).map((err) => `<li>${escapeHtml(err)}</li>`).join('')}</ul>` : ''}<pre class="final-code">${escapeHtml(JSON.stringify(report, null, 2))}</pre></div>` : ''}
        ${urls.length ? `<div><strong>Источники</strong><div>${urls.map((u) => `<a href="${escapeHtml(u)}" target="_blank" rel="noopener">${escapeHtml(u)}</a>`).join('<br>')}</div></div>` : ''}
        ${historyHtml ? `<div><strong>История причин</strong><div class="final-list">${historyHtml}</div></div>` : ''}
      </div>
    </details>`;
  }

  function toLocalDateTimeInput(value) {
    if (!value) return '';
    const dt = new Date(value);
    if (!Number.isFinite(dt.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }

  function datetimeLocalToIso(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const dt = new Date(raw);
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : '';
  }

  function updateProposalCountWarning() {
    const select = $('final-proposal-count');
    const box = $('final-proposals-warning');
    if (!box) return '';
    const count = Number(select ? select.value : 2) || 2;
    const message = count > 10
      ? `Внимание: выбрано ${count} предложений (больше 10) — генерация может занять заметно больше времени и лимитов ИИ.`
      : '';
    box.textContent = message;
    box.hidden = !message;
    return message;
  }

  function slotOptionsHtml() {
    const schedule = (state.summary && state.summary.schedule) || [];
    const free = schedule.filter((slot) => !slot.itemId && !['published', 'skipped', 'failed', 'queued'].includes(slot.status)).slice(0, 20);
    return `<option value="">Авто-слот</option>` + free.map((slot) => (
      `<option value="${escapeHtml(slot.slot_key)}">${escapeHtml(slot.scheduled_msk_label || slot.scheduledLabel || slot.slot_key)}</option>`
    )).join('');
  }

  const ITEM_TEXT_PREVIEW_LIMIT = 340;

  function truncateItemText(text) {
    const value = String(text || '');
    if (value.length <= ITEM_TEXT_PREVIEW_LIMIT) return value;
    return `${value.slice(0, ITEM_TEXT_PREVIEW_LIMIT).trimEnd()}…`;
  }

  function itemTextHtml(item) {
    const fullText = String(item.text || item.textPreview || '');
    if (!fullText.trim()) return '';
    const expanded = Boolean(item.id && state.expandedTextItems.has(item.id));
    const isLong = fullText.length > ITEM_TEXT_PREVIEW_LIMIT;
    const shown = isLong && !expanded ? truncateItemText(fullText) : fullText;
    if (!isLong) return `<div class="final-item-text">${escapeHtml(shown)}</div>`;
    return `<div class="final-item-text">${escapeHtml(shown)}</div>
      <button class="final-btn is-small is-ghost final-text-toggle" type="button" data-final-toggle-text="${escapeHtml(item.id)}" aria-expanded="${expanded ? 'true' : 'false'}">${expanded ? 'Свернуть текст' : 'Раскрыть текст'}</button>`;
  }

  function toggleItemText(button) {
    const itemId = button.getAttribute('data-final-toggle-text');
    if (!itemId) return;
    const expanding = !state.expandedTextItems.has(itemId);
    if (expanding) state.expandedTextItems.add(itemId);
    else state.expandedTextItems.delete(itemId);
    const item = findItem(itemId);
    const fullText = item ? String(item.text || item.textPreview || '') : '';
    const card = button.closest('.final-item');
    const textEl = card ? card.querySelector('.final-item-text') : null;
    if (textEl && fullText) {
      textEl.textContent = expanding ? fullText : truncateItemText(fullText);
    }
    button.textContent = expanding ? 'Свернуть текст' : 'Раскрыть текст';
    button.setAttribute('aria-expanded', expanding ? 'true' : 'false');
  }

  function itemCard(item, options) {
    const opts = options || {};
    const status = item.status || 'proposal';
    const rel = item.relevance || {};
    const canQueue = ['proposal', 'draft', 'skipped', 'failed'].includes(status);
    const canUnqueue = status === 'queued';
    const canSchedule = !['published', 'publishing'].includes(status);
    const canSkip = !['published', 'publishing'].includes(status);
    const canRemove = !['published', 'publishing'].includes(status);
    const canPublish = !['published', 'publishing'].includes(status);
    const actions = [];
    const scheduleInput = canSchedule
      ? `<input class="final-input final-inline-control" type="datetime-local" data-final-schedule-for="${escapeHtml(item.id)}" value="${escapeHtml(toLocalDateTimeInput(item.scheduledFor || item.scheduled_at || ''))}" aria-label="Дата и время публикации">`
      : '';
    actions.push(`<a class="final-btn is-small" href="#/final/composer?item=${encodeURIComponent(item.id)}">Редактировать</a>`);
    if (canQueue) {
      actions.push(`<select class="final-select final-inline-control" data-final-slot-for="${escapeHtml(item.id)}" aria-label="Слот для поста">${slotOptionsHtml()}</select>`);
      actions.push(scheduleInput);
      actions.push(`<button class="final-btn is-small is-accent" type="button" data-final-action="queue_item" data-item-id="${escapeHtml(item.id)}">В очередь</button>`);
    }
    if (canUnqueue) {
      actions.push(scheduleInput);
      actions.push(`<button class="final-btn is-small is-accent" type="button" data-final-action="reschedule_item" data-item-id="${escapeHtml(item.id)}">Перенести</button>`);
      actions.push(`<button class="final-btn is-small" type="button" data-final-action="unqueue_item" data-item-id="${escapeHtml(item.id)}">Снять с очереди</button>`);
    }
    if (opts.queueMode) {
      actions.push(`<button class="final-btn is-small" type="button" data-final-action="reorder_item" data-direction="up" data-item-id="${escapeHtml(item.id)}" title="Поднять выше">↑</button>`);
      actions.push(`<button class="final-btn is-small" type="button" data-final-action="reorder_item" data-direction="down" data-item-id="${escapeHtml(item.id)}" title="Опустить ниже">↓</button>`);
    }
    if (canPublish) {
      actions.push(`<button class="final-btn is-small is-primary" type="button" data-final-action="publish_now" data-item-id="${escapeHtml(item.id)}">Опубликовать сейчас</button>`);
    }
    if (canSkip) {
      actions.push(`<button class="final-btn is-small is-danger" type="button" data-final-action="skip_item" data-item-id="${escapeHtml(item.id)}">Отклонить</button>`);
    }
    if (canRemove) {
      actions.push(`<button class="final-btn is-small is-danger" type="button" data-final-action="remove_item" data-item-id="${escapeHtml(item.id)}">Удалить</button>`);
    }
    const lastError = String(item.lastError || '').trim();
    const attempts = Number(item.publishAttempts || 0) || 0;
    const queueState = String(item.queueState || '').trim();
    const queueReason = String(item.queueReason || '').trim();
    const reasonText = String(item.decision_reason || item.statusReason || '').trim();
    return `<article class="final-item" data-item-id="${escapeHtml(item.id)}">
      <div class="final-item-top">
        <div>
          <h4 class="final-item-title">${escapeHtml(item.headline || 'Без заголовка')}</h4>
          <div class="final-item-meta">
            <span class="final-pill ${statusClass(status)}">${escapeHtml(item.statusLabel || statusLabel(status))}</span>
            ${rel.level ? `<span class="final-chip ${relevanceClass(rel.level)}" title="${escapeHtml(rel.reason || '')}">${escapeHtml(rel.label || rel.level)}</span>` : ''}
            <span class="final-chip is-square">${escapeHtml(item.rubricLabel || item.rubric || '—')}</span>
            ${item.visualFormat ? `<span class="final-chip is-square">${escapeHtml(item.visualFormat)}</span>` : ''}
            <span class="final-chip is-square">${escapeHtml(item.origin || 'ai')}</span>
            ${item.signalScore != null ? `<span class="final-chip is-square">Signal ${escapeHtml(String(item.signalScore))}</span>` : ''}
            ${queueState ? `<span class="final-chip is-square">Очередь: ${escapeHtml(queueState)}</span>` : ''}
            ${attempts > 0 && status !== 'published' ? `<span class="final-chip ${attempts >= 2 ? 'is-bad' : 'is-warn'}">Попыток: ${escapeHtml(String(attempts))}</span>` : ''}
            ${lastError ? `<span class="final-chip is-bad">Есть ошибка</span>` : ''}
          </div>
        </div>
        <span class="final-hint">${escapeHtml(fmtDate(item.updatedAt || item.createdAt))}</span>
      </div>
      ${item.scheduledLabel || item.slotKey ? `<div class="final-item-meta"><span class="final-chip is-square">Слот: ${escapeHtml(item.scheduledLabel || item.slotKey)}</span>${item.slotKey ? `<span class="final-hint">${escapeHtml(item.slotKey)}</span>` : ''}</div>` : ''}
      ${itemTextHtml(item)}
      ${mediaHtml(item)}
      <div class="final-reason ${lastError ? 'is-error' : ''}"><strong>Причина решения:</strong> ${escapeHtml(reasonText || '—')}</div>
      ${queueReason && queueReason !== reasonText ? `<div class="final-reason"><strong>Очередь:</strong> ${escapeHtml(queueReason)}</div>` : ''}
      ${lastError && lastError !== reasonText ? `<div class="final-reason is-error"><strong>Последняя ошибка${attempts ? ' (попытка ' + escapeHtml(String(attempts)) + ')' : ''}:</strong> ${escapeHtml(lastError)}</div>` : ''}
      ${renderItemExplain(item)}
      <div class="final-actions">${actions.join('')}</div>
    </article>`;
  }

  function renderSlotCard(slot) {
    const link = slot.itemId
      ? `<a class="final-btn is-small" href="#/final/composer?item=${encodeURIComponent(slot.itemId)}">Открыть пост</a>`
      : '';
    const delta = slot.delta_minutes;
    const deltaLine = (
      delta != null && ['upcoming', 'due', 'queued'].includes(slot.status)
    )
      ? (delta < 0
        ? `До слота: ${Math.round(Math.abs(delta))} мин`
        : delta > 0
          ? `Слот наступил ${Math.round(delta)} мин назад`
          : 'Слот наступил сейчас')
      : '';
    return `<div class="final-slot ${slot.status === 'due' ? 'is-due' : ''}">
      <div class="final-slot-top">
        <strong>${escapeHtml(slot.scheduled_msk_label || slot.scheduledLabel || slot.slot_key || '')}</strong>
        <span class="final-pill ${slotClass(slot.status)}">${escapeHtml(slot.statusLabel || statusLabel(slot.status))}</span>
      </div>
      <small>${escapeHtml(slot.label || slot.slot_key || '')} · ${escapeHtml(slot.kind || '')}${slot.rubric ? ' · ' + escapeHtml(slot.rubric) : ''}</small>
      ${slot.reason ? `<small>${escapeHtml(slot.reason)}</small>` : ''}
      ${deltaLine ? `<small>${escapeHtml(deltaLine)}</small>` : ''}
      ${link ? `<div class="final-actions">${link}</div>` : ''}
    </div>`;
  }

  function historyEntryHtml(entry) {
    const status = entry.status || 'draft';
    return `<article class="final-item">
      <div class="final-item-top">
        <div>
          <h4 class="final-item-title">${escapeHtml(entry.headline || entry.itemId || 'Пост')}</h4>
          <div class="final-item-meta">
            <span class="final-pill ${statusClass(status)}">${escapeHtml(entry.statusLabel || statusLabel(status))}</span>
            ${entry.itemId ? `<span class="final-hint">${escapeHtml(entry.itemId)}</span>` : ''}
          </div>
        </div>
        <span class="final-hint">${escapeHtml(fmtDate(entry.at))}</span>
      </div>
      <div class="final-reason">${escapeHtml(entry.reason || '—')}</div>
      ${entry.itemId ? `<div class="final-actions"><a class="final-btn is-small" href="#/final/composer?item=${encodeURIComponent(entry.itemId)}">Открыть пост</a></div>` : ''}
    </article>`;
  }

  function runPillClass(run) {
    if (run.status === 'completed') {
      if (run.conclusion === 'success') return 'is-ok';
      if (run.conclusion === 'cancelled') return 'is-warn';
      return 'is-bad';
    }
    if (run.status === 'in_progress') return 'is-accent';
    if (run.status === 'queued') return 'is-warn';
    return '';
  }

  function runLabel(run) {
    if (run.status === 'completed') {
      if (run.conclusion === 'success') return 'Успешно';
      if (run.conclusion === 'cancelled') return 'Отменён';
      if (run.conclusion === 'skipped') return 'Пропущен';
      return 'Ошибка';
    }
    if (run.status === 'in_progress') return 'Выполняется';
    if (run.status === 'queued') return 'В очереди';
    if (run.status === 'dispatched') return 'Запущен';
    return run.status || 'Запущен';
  }

  function renderRunsList() {
    const box = $('final-overview-runs');
    if (!box) return;
    const rows = [];
    const seen = new Set();
    for (const pending of state.pendingRuns) {
      const run = pending.run || null;
      seen.add(pending.request_id);
      const url = safeUrl((run && run.html_url) || pending.html_url);
      rows.push(`<div class="final-run">
        <div>
          <strong>${escapeHtml(pending.action || 'workflow_dispatch')}</strong>
          <div class="final-hint">request_id: ${escapeHtml(pending.request_id)} · ${escapeHtml(fmtDate((run && run.created_at) || pending.created_at))}</div>
        </div>
        <div class="final-actions">
          <span class="final-pill ${runPillClass(run || pending)}">${escapeHtml(runLabel(run || pending))}</span>
          ${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">Открыть</a>` : ''}
        </div>
      </div>`);
    }
    for (const run of state.runs) {
      const reqId = run.request_id || '';
      if (reqId && seen.has(reqId)) continue;
      const url = safeUrl(run.html_url);
      rows.push(`<div class="final-run">
        <div>
          <strong>${escapeHtml(run.display_title || run.name || 'final-control.yml')}</strong>
          <div class="final-hint">${reqId ? 'request_id: ' + escapeHtml(reqId) + ' · ' : ''}${escapeHtml(fmtDate(run.created_at))}${run.run_number ? ' · #' + escapeHtml(String(run.run_number)) : ''}</div>
        </div>
        <div class="final-actions">
          <span class="final-pill ${runPillClass(run)}">${escapeHtml(runLabel(run))}</span>
          ${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">Открыть</a>` : ''}
        </div>
      </div>`);
    }
    box.innerHTML = rows.length ? rows.join('') : '<div class="final-empty">Запусков final-control.yml пока нет.</div>';
  }

  /* ---------- Screens ---------- */
  function renderOverview() {
    const summary = state.summary;
    const updated = $('final-overview-updated');
    if (updated) updated.textContent = summary && summary.generatedAt ? 'Обновлено: ' + fmtDate(summary.generatedAt) : 'Нет данных';
    if (!summary) {
      ['final-overview-stats', 'final-overview-schedule', 'final-overview-history'].forEach((id) => {
        const el = $(id);
        if (el) el.innerHTML = '<div class="final-empty">Данные ещё не загружены. Нажмите «Обновить».</div>';
      });
      const runsBox = $('final-overview-runs');
      if (runsBox) runsBox.innerHTML = '<div class="final-empty">Данные ещё не загружены.</div>';
      return;
    }
    const stats = summary.stats || {};
    const counts = stats.counts || {};
    const settings = summary.settings || {};
    const nextSlot = stats.nextSlot || null;
    const statsEl = $('final-overview-stats');
    if (statsEl) {
      statsEl.innerHTML = [
        ['Всего постов', stats.total || 0, 'в хранилище панели'],
        ['Предложения ИИ', counts.proposal || 0, 'ждут решения редактора'],
        ['Черновики', counts.draft || 0, 'готовы к правке'],
        ['В очереди', counts.queued || 0, stats.slotsTracked ? `слотов в state: ${stats.slotsTracked}` : 'запланированы к выходу'],
        ['Опубликовано', counts.published || 0, stats.lastPublishedAt ? 'последний: ' + fmtDate(stats.lastPublishedAt) : 'пока нет публикаций'],
        ['Отклонено', counts.skipped || 0, 'решение редактора'],
        ['Ошибки', counts.failed || 0, 'требуют внимания'],
        ['Автопостинг', settings.autopostEnabled ? 'Вкл' : 'Выкл', `порог ${settings.highlightThreshold || 70} · таймаут ${settings.autoPublishMinutes || 90} мин`],
        ['Следующий слот', nextSlot ? nextSlot.scheduled_msk_label : '—', nextSlot ? (nextSlot.label + ' · ' + (nextSlot.statusLabel || nextSlot.status)) : 'нет активных слотов']
      ].map((entry) => `<div class="final-stat"><span>${escapeHtml(entry[0])}</span><strong>${escapeHtml(String(entry[1]))}</strong><small>${escapeHtml(entry[2])}</small></div>`).join('');
    }
    const scheduleEl = $('final-overview-schedule');
    if (scheduleEl) {
      const schedule = (summary.schedule || []).filter((slot) => (
        ['due', 'queued'].includes(slot.status) ||
        (slot.status === 'upcoming' && slot.delta_minutes <= 0 && slot.delta_minutes >= -(3 * 24 * 60))
      )).slice(0, 3);
      scheduleEl.innerHTML = schedule.length ? schedule.map(renderSlotCard).join('') : '<div class="final-empty">Ближайших слотов в окне 3 дней нет.</div>';
    }
    renderRunsList();
    const historyEl = $('final-overview-history');
    if (historyEl) {
      const history = (summary.history || []).slice(0, 8);
      historyEl.innerHTML = history.length ? history.map(historyEntryHtml).join('') : '<div class="final-empty">Событий пока нет.</div>';
    }
  }

  function renderProposalsList() {
    const box = $('final-proposals-list');
    if (!box) return;
    const summary = state.summary;
    if (!summary) {
      box.innerHTML = '<div class="final-empty">Данные ещё не загружены. Нажмите «Обновить».</div>';
      return;
    }
    const filter = state.proposalFilter || 'all';
    const items = (summary.items || []).filter((item) => filter === 'all' || item.status === filter);
    box.innerHTML = items.length
      ? items.map((item) => itemCard(item, { queueMode: false })).join('')
      : `<div class="final-empty">Постов по фильтру «${escapeHtml(filter)}» нет. Сгенерируйте предложения ИИ или создайте черновик в редакторе.</div>`;
  }

  function renderQueue() {
    const listEl = $('final-queue-list');
    const scheduleEl = $('final-queue-schedule');
    const summary = state.summary;
    if (!summary) {
      if (listEl) listEl.innerHTML = '<div class="final-empty">Данные ещё не загружены.</div>';
      if (scheduleEl) scheduleEl.innerHTML = '<div class="final-empty">Данные ещё не загружены.</div>';
      return;
    }
    if (listEl) {
      const queue = summary.queue || [];
      listEl.innerHTML = queue.length
        ? queue.map((item) => itemCard(item, { queueMode: true })).join('')
        : '<div class="final-empty">Очередь и черновики пусты.</div>';
    }
    if (scheduleEl) {
      const schedule = (summary.schedule || []).filter((slot) => (
        ['due', 'queued'].includes(slot.status) ||
        (slot.status === 'upcoming' && slot.delta_minutes <= 3 * 24 * 60) ||
        (slot.status === 'missed' && slot.delta_minutes >= -720)
      )).slice(0, 30);
      scheduleEl.innerHTML = schedule.length ? schedule.map(renderSlotCard).join('') : '<div class="final-empty">Расписание пусто.</div>';
    }
  }

  function renderHistory() {
    const box = $('final-history-list');
    if (!box) return;
    const summary = state.summary;
    if (!summary) {
      box.innerHTML = '<div class="final-empty">Данные ещё не загружены.</div>';
      return;
    }
    const filter = state.historyFilter || 'all';
    const history = (summary.history || []).filter((entry) => filter === 'all' || entry.status === filter);
    box.innerHTML = history.length
      ? history.map(historyEntryHtml).join('')
      : '<div class="final-empty">История причин пока пуста.</div>';
  }

  function renderSettings() {
    const summary = state.summary;
    if (summary && summary.settings) {
      const settings = summary.settings;
      const auto = $('settings-autopost');
      if (auto) auto.checked = Boolean(settings.autopostEnabled);
      const highlight = $('settings-highlight');
      if (highlight) highlight.value = settings.highlightThreshold != null ? settings.highlightThreshold : 70;
      const publish = $('settings-auto-publish');
      if (publish) publish.value = settings.autoPublishMinutes != null ? settings.autoPublishMinutes : 90;
      const cancel = $('settings-auto-cancel');
      if (cancel) cancel.value = settings.autoCancelMinutes != null ? settings.autoCancelMinutes : 120;
    }
    const sessionInfo = $('final-session-info');
    if (sessionInfo) {
      sessionInfo.textContent = state.authExpiresAt
        ? `Текущая сессия действует до ${fmtDate(state.authExpiresAt)}.`
        : 'Сессия действует 24 часа с момента входа.';
    }
  }

  function renderFinalScreen(route) {
    if (route === 'final/overview') renderOverview();
    else if (route === 'final/proposals') { updateProposalCountWarning(); renderProposalsList(); }
    else if (route === 'final/queue') renderQueue();
    else if (route === 'final/history') renderHistory();
    else if (route === 'final/settings') renderSettings();
  }

  function renderCurrent() {
    const route = state.currentRoute;
    if (!route || !route.startsWith('final/') || !state.authenticated) return;
    if (route === 'final/composer') {
      renderComposerExtras();
      return;
    }
    renderFinalScreen(route);
  }

  /* ---------- Composer / editor ---------- */
  function findItem(itemId) {
    if (!itemId || !state.summary) return null;
    const pools = [state.summary.items, state.summary.queue];
    for (const pool of pools) {
      if (!Array.isArray(pool)) continue;
      const found = pool.find((item) => item && item.id === itemId);
      if (found) return found;
    }
    return null;
  }

  function setSelectValue(select, value) {
    if (!select) return;
    const val = String(value == null ? '' : value);
    if (val && !Array.from(select.options).some((option) => option.value === val)) {
      const option = document.createElement('option');
      option.value = val;
      option.textContent = val;
      select.appendChild(option);
    }
    select.value = val || (select.options[0] ? select.options[0].value : '');
  }

  function composerMediaFromItem(item) {
    if (!item || !item.media) return null;
    const media = item.media;
    if (!media.asset_id && !media.url) return null;
    return {
      asset_id: media.asset_id || null,
      type: media.type === 'video' ? 'video' : 'image',
      mime: media.mime || '',
      name: media.name || '',
      size: Number(media.size || 0),
      url: media.url || (media.asset_id ? `/api/final/media?asset_id=${encodeURIComponent(media.asset_id)}` : ''),
      preview: media.preview || media.url || ''
    };
  }

  function fillComposerFields(item) {
    const post = (item && item.post) || {};
    const title = $('composer-title');
    if (title) title.textContent = item ? 'Редактирование поста' : 'Новый пост';
    const headline = $('composer-headline');
    if (headline) headline.value = item ? (item.headline || '') : '';
    const rubric = $('composer-rubric');
    if (rubric) setSelectValue(rubric, item ? (post.rubric || item.rubric || 'market_fintech') : 'market_fintech');
    const visual = $('composer-visual');
    if (visual) setSelectValue(visual, item ? (post.visual_format || item.visualFormat || 'plain_text') : 'plain_text');
    const text = $('composer-text');
    if (text) text.value = item ? (post.post_html || item.text || '') : '';
    const sources = item && Array.isArray(post.source_urls) ? post.source_urls : (item && Array.isArray(item.sourceUrls) ? item.sourceUrls : []);
    const sourceEl = $('composer-source-urls');
    if (sourceEl) sourceEl.value = sources.join('\n');
    const scheduleEl = $('composer-schedule');
    if (scheduleEl) scheduleEl.value = item ? toLocalDateTimeInput(item.scheduledFor || item.scheduled_at || '') : '';
    const instruction = $('composer-instruction');
    if (instruction) instruction.value = '';
    state.composer.media = composerMediaFromItem(item);
    resetUploadUI();
    renderComposerMedia();
    updateComposerPreview();
    updateComposerMeter();
  }

  function renderComposerMedia() {
    const box = $('composer-media-preview');
    if (!box) return;
    const media = state.composer.media;
    if (!media || (!media.asset_id && !media.url)) { box.innerHTML = ''; return; }
    const rawSrc = media.url || (media.asset_id ? `/api/final/media?asset_id=${encodeURIComponent(media.asset_id)}` : '');
    const src = safeUrl(rawSrc);
    if (!src) { box.innerHTML = ''; return; }
    const preview = media.type === 'video'
      ? `<video src="${escapeHtml(src)}" controls preload="metadata"></video>`
      : `<img src="${escapeHtml(src)}" alt="Загруженное медиа">`;
    const sizeText = media.size ? ` · ${Math.round(Number(media.size) / 1024)} КБ` : '';
    box.innerHTML = `<div class="final-media-preview">${preview}</div>
      <div class="final-media-meta">
        <span class="final-hint">${escapeHtml(media.name || media.asset_id || 'медиа')} · ${escapeHtml(media.mime || media.type || '')}${escapeHtml(sizeText)}</span>
        <button class="final-btn is-small is-danger" type="button" data-final-action="remove_media">Убрать медиа</button>
      </div>`;
  }

  function renderComposerExtras() {
    const meta = $('composer-status-meta');
    const historyBox = $('composer-history');
    const item = findItem(state.composer.itemId);
    if (meta) {
      if (item) {
        const rel = item.relevance || {};
        meta.innerHTML = `<span class="final-pill ${statusClass(item.status)}">${escapeHtml(item.statusLabel || statusLabel(item.status))}</span>
          ${rel.level ? `<span class="final-chip ${relevanceClass(rel.level)}">${escapeHtml(rel.label || rel.level)}</span>` : ''}
          <span class="final-chip is-square">${escapeHtml(item.rubricLabel || item.rubric || '—')}</span>
          ${item.slotKey ? `<span class="final-chip is-square">Слот: ${escapeHtml(item.scheduledLabel || item.slotKey)}</span>` : ''}
          <span class="final-hint">${escapeHtml(item.id)}</span>`;
      } else {
        meta.innerHTML = '<span class="final-pill">Новый черновик</span><span class="final-hint">Сохраните, чтобы получить ID и историю причин.</span>';
      }
    }
    if (historyBox) {
      if (!item) {
        historyBox.innerHTML = '<p class="final-hint">Черновик ещё не сохранён — история решений и проверки появятся после сохранения.</p>';
      } else {
        const rel = item.relevance || {};
        historyBox.innerHTML = `<div class="final-reason ${item.lastError ? 'is-error' : ''}"><strong>Причина решения:</strong> ${escapeHtml(item.decision_reason || item.statusReason || '—')}</div>
          ${item.lastError ? `<div class="final-reason is-error"><strong>Последняя ошибка:</strong> ${escapeHtml(item.lastError)}</div>` : ''}
          ${item.queueReason ? `<div class="final-reason"><strong>Очередь:</strong> ${escapeHtml(item.queueReason)}</div>` : ''}
          ${rel.level ? `<div class="final-reason"><strong>Актуальность (${escapeHtml(rel.label || rel.level)}):</strong> ${escapeHtml(rel.reason || '—')}</div>` : ''}
          ${renderItemExplain(item)}`;
      }
    }
    renderComposerMedia();
  }

  async function openComposer(itemId) {
    let item = findItem(itemId);
    if (itemId && !item) {
      await loadState({ silent: true });
      item = findItem(itemId);
    }
    const key = itemId || '__new__';
    const comp = state.composer;
    if (comp.loadedKey === key && comp.dirty) {
      renderComposerExtras();
      return;
    }
    comp.itemId = itemId || null;
    state.currentItemId = comp.itemId;
    comp.loadedKey = key;
    comp.dirty = false;
    fillComposerFields(item);
    renderComposerExtras();
  }

  function updateComposerPreview() {
    const input = $('composer-text');
    const preview = $('composer-preview');
    if (!input || !preview) return;
    const cleaned = sanitizeTelegramHtml(input.value);
    if (!cleaned.trim()) {
      preview.innerHTML = '<span class="tg-preview-placeholder">Превью появится здесь. HTML очищается строгим санитайзером.</span>';
    } else {
      preview.innerHTML = cleaned;
    }
  }

  function updateComposerMeter() {
    const input = $('composer-text');
    const lenEl = $('composer-length');
    if (!input || !lenEl) return;
    const visible = visibleLength(input.value);
    const hasMedia = Boolean(state.composer.media && (state.composer.media.asset_id || state.composer.media.url));
    const limit = hasMedia ? 1000 : 4096;
    lenEl.textContent = `${visible} / ${limit} символов${hasMedia ? ' (с медиа)' : ''} · максимум 4096`;
    lenEl.classList.toggle('is-bad', visible > 4096);
    lenEl.classList.toggle('is-warn', visible <= 4096 && hasMedia && visible > 1000);
  }

  function validateComposer(payload) {
    if (!payload.headline) return { ok: false, error: 'Укажите заголовок поста' };
    if (payload._scheduleInvalid) return { ok: false, error: 'Некорректная дата и время публикации' };
    const visible = visibleLength(payload.text_html);
    if (!payload.text_html.trim() || !visible) return { ok: false, error: 'Укажите текст поста' };
    if (visible > 4096) return { ok: false, error: `Текст длиннее 4096 символов (${visible})` };
    if (payload.media && visible > 1000) return { ok: false, error: `С медиа лимит подписи 1000 символов (сейчас ${visible})` };
    return { ok: true };
  }

  function getComposerPayload() {
    const headlineEl = $('composer-headline');
    const textEl = $('composer-text');
    const rubricEl = $('composer-rubric');
    const visualEl = $('composer-visual');
    const sourceEl = $('composer-source-urls');
    const scheduleEl = $('composer-schedule');
    const media = state.composer.media;
    let mediaPayload = null;
    if (media && media.asset_id) {
      mediaPayload = {
        asset_id: media.asset_id,
        type: media.type === 'video' ? 'video' : 'image',
        mime: media.mime || '',
        name: media.name || '',
        size: Number(media.size || 0)
      };
    }
    const sourceUrls = String(sourceEl ? sourceEl.value : '').split(/\r?\n/)
      .map((line) => line.trim()).filter((line) => /^https?:\/\//i.test(line));
    const scheduleRaw = String(scheduleEl ? scheduleEl.value : '').trim();
    const scheduledFor = scheduleRaw ? datetimeLocalToIso(scheduleRaw) : '';
    return {
      headline: String(headlineEl ? headlineEl.value : '').trim(),
      text_html: String(textEl ? textEl.value : '').trim(),
      rubric: String(rubricEl ? rubricEl.value : 'market_fintech') || 'market_fintech',
      visualFormat: String(visualEl ? visualEl.value : 'plain_text') || 'plain_text',
      source_urls: sourceUrls,
      media: mediaPayload,
      scheduledFor: scheduledFor || undefined,
      _scheduleInvalid: Boolean(scheduleRaw && !scheduledFor)
    };
  }

  async function saveComposerDraft(target) {
    if (state.composer.busy) return null;
    const payload = getComposerPayload();
    const validation = validateComposer(payload);
    if (!validation.ok) {
      toast(validation.error, true);
      return null;
    }
    const outgoing = Object.assign({}, payload);
    delete outgoing._scheduleInvalid;
    if (!outgoing.scheduledFor || target !== 'queue') delete outgoing.scheduledFor;
    state.composer.busy = true;
    try {
      if (state.composer.itemId) {
        const data = await callAction('edit_item', Object.assign({ itemId: state.composer.itemId }, outgoing));
        const item = data.item || null;
        state.composer.dirty = false;
        if (item) {
          state.composer.media = composerMediaFromItem(item);
          fillComposerFields(item);
        }
        renderComposerExtras();
        setStatus('composer-action-status', 'Изменения сохранены');
        toast('Изменения сохранены');
        return item;
      }
      const data = await callAction('create_manual', Object.assign({}, outgoing, { target: target === 'queue' ? 'queue' : 'draft' }));
      const item = data.item || null;
      if (item) {
        state.composer.itemId = item.id;
        state.composer.loadedKey = item.id;
        state.composer.dirty = false;
        state.composer.media = composerMediaFromItem(item);
        state.currentItemId = item.id;
        try { window.history.replaceState(null, '', `#/final/composer?item=${encodeURIComponent(item.id)}`); } catch (e) {}
        fillComposerFields(item);
        renderComposerExtras();
        setStatus('composer-action-status', target === 'queue' ? 'Пост создан и поставлен в очередь' : 'Черновик создан');
        toast(target === 'queue' ? 'Пост создан и поставлен в очередь' : 'Черновик создан');
      }
      return item;
    } finally {
      state.composer.busy = false;
    }
  }

  async function ensureComposerSaved() {
    if (state.composer.itemId && !state.composer.dirty) return state.composer.itemId;
    const validation = validateComposer(getComposerPayload());
    if (!validation.ok) { toast(validation.error, true); return null; }
    const item = await saveComposerDraft('draft');
    return item ? item.id : null;
  }

  function setUploadProgress(percent) {
    const bar = $('composer-upload-bar');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  }

  function resetUploadUI() {
    setUploadProgress(0);
    setStatus('composer-upload-status', '');
  }

  function validateUploadFile(file) {
    const name = String(file && file.name || '');
    const type = String(file && file.type || '').toLowerCase();
    const ext = name.toLowerCase().split('.').pop();
    const isImage = ['image/jpeg', 'image/png', 'image/webp'].includes(type) || ['jpg', 'jpeg', 'png', 'webp'].includes(ext);
    const isVideo = ['video/mp4', 'video/quicktime', 'video/webm'].includes(type) || ['mp4', 'mov', 'webm'].includes(ext);
    if (!isImage && !isVideo) return { ok: false, error: 'Неподдерживаемый тип. Разрешены JPG/PNG/WEBP до 10 МБ и MP4/MOV/WEBM до 25 МБ.' };
    const max = isVideo ? 25 * 1024 * 1024 : 10 * 1024 * 1024;
    if (file.size > max) return { ok: false, error: `Файл слишком большой: максимум ${isVideo ? 25 : 10} МБ.` };
    return { ok: true, kind: isVideo ? 'video' : 'image' };
  }

  function uploadMediaFile(file) {
    const check = validateUploadFile(file);
    if (!check.ok) {
      setStatus('composer-upload-status', check.error);
      toast(check.error, true);
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/final/media');
      xhr.withCredentials = true;
      xhr.responseType = 'json';
      setUploadProgress(0);
      setStatus('composer-upload-status', `Загрузка «${file.name}»…`);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) setUploadProgress(Math.round((event.loaded / event.total) * 100));
      };
      xhr.onerror = () => {
        setStatus('composer-upload-status', 'Ошибка сети при загрузке медиа');
        toast('Не удалось загрузить медиа: ошибка сети', true);
        setUploadProgress(0);
        resolve(null);
      };
      xhr.onload = () => {
        let data = xhr.response;
        if (!data) { try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; } }
        if (xhr.status === 401) {
          handleSessionLost();
          resolve(null);
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
          const url = data.url || `/api/final/media?asset_id=${encodeURIComponent(String(data.asset_id))}`;
          state.composer.media = {
            asset_id: data.asset_id,
            type: data.type === 'video' ? 'video' : 'image',
            mime: data.mime || file.type || '',
            name: data.name || file.name || '',
            size: Number(data.size || file.size || 0),
            url,
            preview: data.preview || url
          };
          state.composer.dirty = true;
          setUploadProgress(100);
          setStatus('composer-upload-status', `Загружено: ${state.composer.media.name} (${state.composer.media.type === 'video' ? 'видео' : 'изображение'})`);
          renderComposerMedia();
          updateComposerMeter();
          toast('Медиа загружено в приватное хранилище');
          resolve(data);
        } else {
          const error = (data && data.error) || `HTTP ${xhr.status}`;
          setStatus('composer-upload-status', 'Ошибка загрузки: ' + error);
          toast('Не удалось загрузить медиа: ' + error, true);
          setUploadProgress(0);
          resolve(null);
        }
      };
      const form = new FormData();
      form.append('file', file, file.name || 'media');
      xhr.send(form);
    });
  }

  function applyFormat(tag) {
    const ta = $('composer-text');
    if (!ta) return;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    const value = ta.value;
    const selected = value.slice(start, end) || 'текст';
    let open = `<${tag}>`;
    const close = `</${tag}>`;
    if (tag === 'a') {
      const rawUrl = window.prompt('Введите URL ссылки (только http:// или https://)', 'https://');
      if (rawUrl == null) return;
      const url = rawUrl.trim();
      if (!/^https?:\/\//i.test(url)) {
        toast('Ссылка должна начинаться с http:// или https://', true);
        return;
      }
      open = `<a href="${url.replace(/"/g, '&quot;')}">`;
    }
    const insert = open + selected + close;
    ta.value = value.slice(0, start) + insert + value.slice(end);
    const cursor = start + insert.length;
    ta.focus();
    ta.setSelectionRange(cursor, cursor);
    state.composer.dirty = true;
    updateComposerPreview();
    updateComposerMeter();
  }

  function bindComposer() {
    const text = $('composer-text');
    if (text) {
      text.addEventListener('input', () => {
        state.composer.dirty = true;
        updateComposerPreview();
        updateComposerMeter();
      });
    }
    ['composer-headline', 'composer-rubric', 'composer-visual', 'composer-source-urls', 'composer-schedule'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => { state.composer.dirty = true; });
      el.addEventListener('change', () => { state.composer.dirty = true; });
    });
    document.querySelectorAll('[data-format]').forEach((btn) => {
      btn.addEventListener('click', () => applyFormat(btn.getAttribute('data-format')));
    });
    const drop = $('composer-drop');
    const fileInput = $('composer-file');
    if (drop && fileInput) {
      drop.addEventListener('dragover', (event) => {
        event.preventDefault();
        drop.classList.add('is-dragging');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('is-dragging'));
      drop.addEventListener('drop', (event) => {
        event.preventDefault();
        drop.classList.remove('is-dragging');
        const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
        if (file) uploadMediaFile(file);
      });
      drop.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          fileInput.click();
        }
      });
      fileInput.addEventListener('change', () => {
        const file = fileInput.files && fileInput.files[0];
        if (file) uploadMediaFile(file);
        fileInput.value = '';
      });
    }
  }

  /* ---------- Actions ---------- */
  async function composerQueue() {
    if (!state.composer.itemId) {
      await saveComposerDraft('queue');
      return;
    }
    const payload = getComposerPayload();
    const validation = validateComposer(payload);
    if (!validation.ok) {
      toast(validation.error, true);
      return;
    }
    const scheduledFor = payload.scheduledFor || '';
    const item = await saveComposerDraft('draft');
    if (!item) return;
    if (item.status === 'queued' && !scheduledFor) {
      renderComposerExtras();
      toast('Изменения сохранены, пост уже в очереди');
      return;
    }
    const queuePayload = { itemId: item.id };
    if (scheduledFor) queuePayload.scheduledFor = scheduledFor;
    const data = await callAction('queue_item', queuePayload);
    const updated = data.item || null;
    state.composer.dirty = false;
    if (updated) {
      state.composer.media = composerMediaFromItem(updated);
      fillComposerFields(updated);
    }
    renderComposerExtras();
    setStatus('composer-action-status', scheduledFor ? 'Пост поставлен в очередь на выбранные дату и время' : 'Пост поставлен в очередь');
    toast(scheduledFor ? 'Пост поставлен в очередь на выбранные дату и время' : 'Пост поставлен в очередь');
  }

  async function composerUnqueue() {
    const id = await ensureComposerSaved();
    if (!id) return;
    const data = await callAction('unqueue_item', { itemId: id });
    if (data.item) {
      state.composer.media = composerMediaFromItem(data.item);
      fillComposerFields(data.item);
    }
    renderComposerExtras();
    setStatus('composer-action-status', 'Пост снят с очереди');
    toast('Пост снят с очереди');
  }

  async function composerPublish() {
    if (!window.confirm('Опубликовать пост сейчас в основной канал?')) return;
    const id = await ensureComposerSaved();
    if (!id) return;
    await dispatchHeavy('publish_now', { itemId: id, target: 'main' }, 'composer-action-status', 'Публикация');
  }

  async function composerSkip() {
    const id = await ensureComposerSaved();
    if (!id) return;
    const rawReason = window.prompt('Причина отклонения', 'Отклонено в FinAl Studio');
    if (rawReason == null) return;
    const reason = rawReason.trim() || 'Отклонено в FinAl Studio';
    const data = await callAction('skip_item', { itemId: id, reason });
    if (data.item) {
      state.composer.media = composerMediaFromItem(data.item);
      fillComposerFields(data.item);
    }
    renderComposerExtras();
    setStatus('composer-action-status', 'Пост отклонён');
    toast('Пост отклонён');
  }

  async function composerRemove() {
    const id = state.composer.itemId;
    if (!id) {
      if (!window.confirm('Очистить несохранённую форму?')) return;
      state.composer.itemId = null;
      state.composer.loadedKey = '__new__';
      state.composer.dirty = false;
      fillComposerFields(null);
      renderComposerExtras();
      return;
    }
    if (!window.confirm('Удалить этот пост? Действие нельзя отменить.')) return;
    await callAction('remove_item', { itemId: id });
    state.composer.itemId = null;
    state.composer.loadedKey = null;
    state.composer.dirty = false;
    toast('Пост удалён');
    try { window.location.hash = '#/final/proposals'; } catch (e) { renderRoute(); }
  }

  async function composerAiEdit() {
    const instructionEl = $('composer-instruction');
    const instruction = String(instructionEl ? instructionEl.value : '').trim();
    if (!instruction) { toast('Опишите, что изменить в посте', true); return; }
    const id = await ensureComposerSaved();
    if (!id) return;
    await dispatchHeavy('ai_edit', { itemId: id, instruction }, 'composer-action-status', 'ИИ-доработка');
  }

  async function composerRegenerate(action, label) {
    const id = await ensureComposerSaved();
    if (!id) return;
    await dispatchHeavy(action, { itemId: id }, 'composer-action-status', label);
  }

  async function performAction(action, button) {
    if (action === 'refresh') {
      const ok = await loadState({ silent: true });
      if (state.authenticated) await loadRuns();
      renderCurrent();
      if (state.currentRoute === 'final/overview') renderOverview();
      toast(ok ? 'Данные обновлены' : 'Не удалось обновить данные', !ok);
      return;
    }
    if (action === 'logout') {
      try {
        await fetch('/api/final/auth', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ logout: true })
        });
      } catch (e) {}
      handleSessionLost(false);
      toast('Вы вышли из FinAl Studio');
      return;
    }
    if (action === 'cleanup_media') {
      const res = await fetch('/api/final/media', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action: 'cleanup' })
      });
      if (res.status === 401) { handleSessionLost(); throw new Error('Сессия истекла — войдите снова'); }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      const removed = (data.cleanup && data.cleanup.removed) || [];
      const msg = `Очистка завершена: удалено ${removed.length} осиротевших медиа (старше ${(data.cleanup && data.cleanup.maxAgeDays) || 14} дней)`;
      setStatus('final-media-cleanup-status', msg);
      toast(msg);
      return;
    }
    if (action === 'generate_proposals') {
      const countEl = $('final-proposal-count');
      const count = Number(countEl ? countEl.value : 2) || 2;
      await dispatchHeavy('generate_proposals', { count }, 'final-proposals-status', 'Генерация предложений');
      return;
    }

    const inComposer = Boolean(button && button.closest('#screen-final-composer'));
    const buttonItemId = button && (button.getAttribute('data-item-id') || (button.closest('[data-item-id]') && button.closest('[data-item-id]').getAttribute('data-item-id')));
    const itemId = buttonItemId || (inComposer ? state.composer.itemId : null);

    if (inComposer) {
      if (action === 'save_item') { await saveComposerDraft('draft'); return; }
      if (action === 'queue_item') { await composerQueue(); return; }
      if (action === 'unqueue_item') { await composerUnqueue(); return; }
      if (action === 'publish_now') { await composerPublish(); return; }
      if (action === 'skip_item') { await composerSkip(); return; }
      if (action === 'remove_item') { await composerRemove(); return; }
      if (action === 'remove_media') {
        state.composer.media = null;
        state.composer.dirty = true;
        renderComposerMedia();
        updateComposerMeter();
        setStatus('composer-action-status', 'Медиа убрано — сохраните пост, чтобы применить');
        return;
      }
      if (action === 'ai_edit') { await composerAiEdit(); return; }
      if (action === 'regenerate_text') { await composerRegenerate('regenerate_text', 'Перегенерация текста'); return; }
      if (action === 'regenerate_cover') { await composerRegenerate('regenerate_cover', 'Перегенерация обложки'); return; }
      if (action === 'regenerate_video') { await composerRegenerate('regenerate_video', 'Перегенерация видео'); return; }
    }

    if (action === 'queue_item' || action === 'reschedule_item') {
      if (!itemId) throw new Error('Не выбран пост');
      const card = button && button.closest('[data-item-id]');
      const select = card ? card.querySelector('[data-final-slot-for]') : null;
      const scheduleInput = card ? card.querySelector('[data-final-schedule-for]') : null;
      const scheduleRaw = scheduleInput ? String(scheduleInput.value || '').trim() : '';
      const scheduledFor = scheduleRaw ? datetimeLocalToIso(scheduleRaw) : '';
      if (scheduleRaw && !scheduledFor) throw new Error('Некорректная дата и время публикации');
      if (action === 'reschedule_item' && !scheduledFor) throw new Error('Укажите дату и время публикации');
      const slotKey = select && select.value ? select.value : '';
      const payload = { itemId };
      if (scheduledFor) payload.scheduledFor = scheduledFor;
      else if (slotKey) payload.slotKey = slotKey;
      await callAction('queue_item', payload);
      toast(scheduledFor ? 'Пост поставлен в очередь на выбранные дату и время' : 'Пост поставлен в очередь');
      renderCurrent();
      return;
    }
    if (action === 'unqueue_item') {
      if (!itemId) throw new Error('Не выбран пост');
      await callAction('unqueue_item', { itemId });
      toast('Пост снят с очереди');
      renderCurrent();
      return;
    }
    if (action === 'reorder_item') {
      if (!itemId) throw new Error('Не выбран пост');
      const direction = button.getAttribute('data-direction') || 'up';
      await callAction('reorder_item', { itemId, direction });
      toast('Порядок очереди обновлён');
      renderCurrent();
      return;
    }
    if (action === 'skip_item') {
      if (!itemId) throw new Error('Не выбран пост');
      const rawReason = window.prompt('Причина отклонения', 'Отклонено в FinAl Studio');
      if (rawReason == null) return;
      await callAction('skip_item', { itemId, reason: rawReason.trim() || 'Отклонено в FinAl Studio' });
      toast('Пост отклонён');
      renderCurrent();
      return;
    }
    if (action === 'remove_item') {
      if (!itemId) throw new Error('Не выбран пост');
      if (!window.confirm('Удалить пост? Действие нельзя отменить.')) return;
      await callAction('remove_item', { itemId });
      toast('Пост удалён');
      renderCurrent();
      return;
    }
    if (action === 'publish_now') {
      if (!itemId) throw new Error('Не выбран пост');
      if (!window.confirm('Опубликовать пост сейчас в основной канал?')) return;
      const statusId = state.currentRoute === 'final/queue' ? 'final-queue-status' : 'final-proposals-status';
      await dispatchHeavy('publish_now', { itemId, target: 'main' }, statusId, 'Публикация');
      renderCurrent();
      return;
    }
    toast(`Неизвестное действие: ${action}`, true);
  }

  async function runAction(action, button) {
    if (state.actionBusy) {
      toast('Дождитесь завершения текущей операции');
      return;
    }
    state.actionBusy = true;
    if (button) button.disabled = true;
    try {
      await performAction(action, button);
    } catch (e) {
      toast(e && e.message ? e.message : 'Действие не выполнено', true);
    } finally {
      state.actionBusy = false;
      if (button) button.disabled = false;
    }
  }

  function onDocumentClick(event) {
    const textToggle = event.target && event.target.closest ? event.target.closest('[data-final-toggle-text]') : null;
    if (textToggle) {
      event.preventDefault();
      toggleItemText(textToggle);
      return;
    }
    const button = event.target && event.target.closest ? event.target.closest('[data-final-action]') : null;
    if (!button || button.disabled) return;
    event.preventDefault();
    runAction(button.getAttribute('data-final-action'), button);
  }

  /* ---------- Login, settings, filters ---------- */
  function bindLogin() {
    const form = $('final-login-form');
    if (!form) return;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('final-login-password');
      const errorEl = $('final-login-error');
      const button = $('final-login-submit');
      const password = String(input ? input.value : '').trim();
      if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
      if (!password) {
        if (errorEl) { errorEl.textContent = 'Введите пароль администратора'; errorEl.hidden = false; }
        if (input) input.focus();
        return;
      }
      if (button) button.disabled = true;
      try {
        const res = await fetch('/api/final/auth', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ password })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.ok) {
          const raw = (data && (data.error || data.message)) || 'Не удалось войти';
          const message = /invalid password/i.test(raw) ? 'Неверный пароль администратора'
            : /required/i.test(raw) ? 'Введите пароль администратора'
            : /ADMIN_SECRET/i.test(raw) ? 'ADMIN_SECRET не настроен в Cloudflare Pages'
            : raw;
          throw new Error(message);
        }
        state.authenticated = true;
        state.authChecked = true;
        state.authExpiresAt = data.expiresAt || null;
        if (input) input.value = '';
        updateSessionPill();
        await loadState({ silent: true });
        await renderRoute();
        toast('Вход выполнен. FinAl Studio открыт.');
      } catch (e) {
        if (errorEl) { errorEl.textContent = e.message || 'Не удалось войти'; errorEl.hidden = false; }
      } finally {
        if (button) button.disabled = false;
      }
    });
  }

  async function submitSettings(event) {
    event.preventDefault();
    if (state.actionBusy) return;
    state.actionBusy = true;
    try {
      const payload = {
        autopostEnabled: Boolean($('settings-autopost') && $('settings-autopost').checked),
        autoPublishMinutes: Number($('settings-auto-publish') && $('settings-auto-publish').value) || 90,
        autoCancelMinutes: Number($('settings-auto-cancel') && $('settings-auto-cancel').value) || 120,
        highlightThreshold: Number($('settings-highlight') && $('settings-highlight').value) || 70
      };
      const data = await callAction('update_settings', { settings: payload });
      if (data.summary) state.summary = data.summary;
      toast('Настройки сохранены');
      renderSettings();
    } catch (e) {
      toast(e && e.message ? e.message : 'Не удалось сохранить настройки', true);
    } finally {
      state.actionBusy = false;
    }
  }

  function bindFilters() {
    const form = $('final-settings-form');
    if (form) form.addEventListener('submit', submitSettings);
    const proposalCount = $('final-proposal-count');
    if (proposalCount) {
      proposalCount.addEventListener('change', updateProposalCountWarning);
      updateProposalCountWarning();
    }
    const proposalsFilter = $('final-proposals-filter');
    if (proposalsFilter) {
      proposalsFilter.addEventListener('change', () => {
        state.proposalFilter = proposalsFilter.value || 'all';
        renderProposalsList();
      });
    }
    const historyFilter = $('final-history-filter');
    if (historyFilter) {
      historyFilter.addEventListener('change', () => {
        state.historyFilter = historyFilter.value || 'all';
        renderHistory();
      });
    }
  }

  /* ---------- Routing ---------- */
  async function renderRoute() {
    const parsed = parseHash();
    state.currentRoute = parsed.route;
    updateNav(parsed.route);
    if (!parsed.route.startsWith('final/')) {
      state.currentItemId = null;
      showOnlyScreen('agent');
      const anchor = parsed.legacy || 'top';
      if (LEGACY_ANCHORS.has(anchor)) {
        requestAnimationFrame(() => {
          if (anchor === 'top') {
            try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
          } else {
            const target = document.getElementById(anchor);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
      }
      return;
    }
    if (!state.authChecked) await checkAuth();
    if (!state.authenticated) {
      updateSessionPill();
      showOnlyScreen('final/login');
      return;
    }
    updateSessionPill();
    if (!state.summary) {
      const ok = await loadState({ silent: true });
      if (!ok && !state.authenticated) {
        showOnlyScreen('final/login');
        return;
      }
    }
    showOnlyScreen(parsed.route);
    if (parsed.route === 'final/composer') {
      await openComposer(parsed.itemId);
    } else if (parsed.section === 'settings') {
      renderSettings();
    } else {
      renderFinalScreen(parsed.route);
    }
    if (parsed.route === 'final/overview') {
      refreshRuns().catch(() => {});
    }
  }

  function initResponsiveChrome() {
    const appToggle = $('app-menu-toggle');
    const appNav = $('app-nav');
    if (appToggle && appNav) {
      const setAppMenu = (open) => {
        const next = Boolean(open);
        document.body.classList.toggle('app-menu-open', next);
        appToggle.setAttribute('aria-expanded', String(next));
        appToggle.setAttribute('aria-label', next ? 'Закрыть навигацию' : 'Открыть навигацию');
      };
      appToggle.addEventListener('click', () => setAppMenu(!document.body.classList.contains('app-menu-open')));
      appNav.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => setAppMenu(false)));
      document.addEventListener('click', (event) => {
        if (!document.body.classList.contains('app-menu-open')) return;
        if (appNav.contains(event.target) || appToggle.contains(event.target)) return;
        setAppMenu(false);
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && document.body.classList.contains('app-menu-open')) setAppMenu(false);
      });
    }
  }

  async function init() {
    initThemeControls();
    initResponsiveChrome();
    bindComposer();
    bindLogin();
    bindFilters();
    document.addEventListener('click', onDocumentClick);
    window.addEventListener('hashchange', () => {
      renderRoute().catch((e) => toast(e && e.message ? e.message : 'Ошибка навигации', true));
    });
    await checkAuth();
    await renderRoute();
    window.setInterval(() => {
      if (document.hidden || !state.authenticated || state.actionBusy || state.loading) return;
      if (!state.currentRoute || !state.currentRoute.startsWith('final/')) return;
      const active = document.activeElement;
      const tag = active && active.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
      if (state.currentRoute === 'final/composer' && state.composer.dirty) return;
      loadState({ silent: true }).then((ok) => {
        if (ok && state.authenticated) renderCurrent();
      });
    }, 60000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
