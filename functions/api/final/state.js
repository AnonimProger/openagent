import {
  json,
  requireSession,
  loadPanelStore,
  loadAppState,
  loadConfig,
  summarizeStore
} from './_shared.js';

export async function onRequestGet({ request, env }) {
  const unauthorized = await requireSession(request, env);
  if (unauthorized) return unauthorized;
  try {
    const [store, state, config] = await Promise.all([
      loadPanelStore(env),
      loadAppState(env),
      loadConfig(env)
    ]);
    const payload = summarizeStore(store, state, config, new Date());
    payload.runsEndpoint = '/api/final/runs';
    payload.mediaEndpoint = '/api/final/media';
    return json(payload, 200);
  } catch (error) {
    return json({ ok: false, error: error && error.message ? error.message : 'Failed to load state' }, 502);
  }
}
