import { forecastRequestUrl, parseForecast } from './provider-core.mjs';
import { RESORT, getResort } from './config.mjs';
import { HOUR } from './time.mjs';

const TTL = 30 * 60_000;
const CACHE_KEY = 'clould10-browser-forecast-v1';
function browserStorage() {
  try { return globalThis.localStorage; } catch { return null; }
}

function restoreDryEcmwfHours(data) {
  const model = Array.isArray(data.models) && data.models.find(model => model?.id === 'ecmwf_ifs025');
  const points = model?.points;
  if (!Array.isArray(points)) return data;

  // Older snapshots can store trace-negative snowfall as missing. Recover
  // only a full ECMWF interval with zero precipitation and dry hours on both sides.
  const stepHours = 6;
  const stepMs = stepHours * HOUR;
  let restored;
  for (let i = 0; i + stepHours + 1 < points.length; i++) {
    const before = points[i], after = points[i + stepHours + 1];
    if (before?.snowIn !== 0 || before.time % stepMs !== 0 ||
        after?.snowIn !== 0 || after.time !== before.time + stepMs + HOUR) continue;
    const gap = points.slice(i + 1, i + stepHours + 1);
    if (!gap.every((point, j) => point?.snowIn === null && point.precipIn === 0 &&
        point.time === before.time + (j + 1) * HOUR)) continue;
    restored ??= points.slice();
    for (const [j, point] of gap.entries()) restored[i + 1 + j] = { ...point, snowIn: 0 };
  }
  return restored
    ? { ...data, models: data.models.map(item => item === model ? { ...model, points: restored } : item) }
    : data;
}

// Personal hosted Sites use the provider's supported CORS API from the device.
// No user location, authentication cookie, or Site credential is sent upstream.
export function createDashboardClient({ resortId = RESORT.id, fetchFn = (...args) => fetch(...args), storage = browserStorage(), now = Date.now } = {}) {
  const resort = getResort(resortId);
  if (!resort) throw new Error('Unknown resort');
  const cacheKey = resortId === RESORT.id ? CACHE_KEY : `${CACHE_KEY}-${resortId}`;
  let saved;
  const url = forecastRequestUrl(resort);
  function restore() {
    if (saved) return;
    try {
      const entry = JSON.parse(storage?.getItem(cacheKey) || 'null');
      if (entry?.url === url && (!entry.data || (Number.isFinite(entry.fetchedAt) &&
          Array.isArray(entry.data.models) && entry.data.models.every(m => Array.isArray(m.points))))) saved = entry;
    } catch { /* Missing or damaged browser storage is a cache miss. */ }
  }
  function persist() {
    try { storage?.setItem(cacheKey, JSON.stringify(saved)); } catch { /* In-memory data still works with storage disabled. */ }
  }
  async function forecast(force) {
    restore();
    const timestamp = now();
    if (saved?.retryAt > timestamp) return { ...saved, status: saved.data ? 'stale' : 'unavailable' };
    const age = saved?.data ? timestamp - saved.fetchedAt : Infinity;
    if (age >= 0 && age < (force ? 60_000 : TTL)) return { ...saved, status: 'cached', error: null };
    let retryAt = timestamp + 5 * 60_000;
    try {
      const response = await fetchFn(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        const header = response.headers.get('Retry-After');
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - timestamp;
        if (Number.isFinite(delay)) retryAt = Math.max(retryAt, timestamp + delay);
        throw new Error(`Forecast source responded HTTP ${response.status}. Refresh will retry after the provider cooldown.`);
      }
      const data = parseForecast(await response.json());
      saved = { url, data, fetchedAt: timestamp, retryAt: 0, error: null };
      persist();
      return { ...saved, status: 'fresh' };
    } catch (error) {
      saved = { url, data: saved?.data ?? null, fetchedAt: saved?.fetchedAt ?? null, retryAt,
        error: String(error.message || 'Forecast source unavailable').slice(0, 180) };
      persist();
      return { ...saved, status: saved.data ? 'stale' : 'unavailable' };
    }
  }
  return async function load(force = false) {
    const path = resortId === RESORT.id ? '/api/dashboard' : `/api/resorts/${resortId}/dashboard`;
    const response = await fetchFn(path + (force ? '?refresh=1' : ''), { signal: AbortSignal.timeout(25_000) });
    if (!response.ok) throw new Error('Dashboard refresh failed');
    const data = await response.json();
    if (data.resort?.id !== resortId) throw new Error('Dashboard resort does not match the selected resort');
    if (data.forecastTransport !== 'browser') return restoreDryEcmwfHours(data);
    const result = await forecast(force);
    return restoreDryEcmwfHours({ ...data, models: result.data?.models || [], forecastGrid: result.data?.grid || null,
      sources: data.sources.map(source => source.id !== 'forecast' ? source : {
        ...source, name: 'Open-Meteo · 5 models · this device', status: result.status,
        fetchedAt: result.fetchedAt, refreshAfterMs: TTL, error: result.error,
      }),
    });
  };
}

export const fetchDashboard = createDashboardClient();
