import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MORNING_RESORTS, RESORTS, resortCacheKey, stationUrl } from '../../src/config.mjs';

const { collectProduction, handleProduction, runScheduled } = await import(pathToFileURL(resolve(process.argv[2])));
const sql = new DatabaseSync(':memory:');
for (const file of ['../cloudflare-pilot/schema.sql', './schema.sql']) sql.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
function prepare(query, args = []) {
  const statement = sql.prepare(query);
  return { bind: (...values) => prepare(query, values), first: () => statement.get(...args),
    run: () => statement.run(...args), all: () => ({ results: statement.all(...args) }) };
}
const db = { prepare, batch: statements => {
  sql.exec('BEGIN');
  try { const values = statements.map(item => item.run()); sql.exec('COMMIT'); return values; }
  catch (error) { sql.exec('ROLLBACK'); throw error; }
} };
const start = Date.parse('2026-11-26T05:52:18Z'), minute = 60_000, hour = 60 * minute;
sql.prepare('INSERT INTO pilot_window VALUES(1,?)').run(start);
const run = (time, upstream) => collectProduction(db, time, upstream, () => time);
const hourlyStations = (time, upstream) => runScheduled({ cron: '31-34 * * * *', scheduledTime: time }, db, upstream, () => time);
let calls = 0;
const limited = () => { calls++; return new Response('busy', { status: 429, headers: { 'Retry-After': '3600' } }); };
await run(start, limited);
assert.equal(calls, 0);

const stationTime = start + 39 * minute;
const stid = '50', key = 'nwac:50_snow_depth';
const columns = [{ key, stid, source: 'nwac', variable: 'snow_depth', unit: 'in' },
  { key: 'air', stid, source: 'nwac', variable: 'air_temp', unit: '°F' }];
let requestedStationUrl;
const station = (observedAt, earlierDepth) => url => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ timestamp: observedAt - i * hour, values: { [key]: i === 0 ? 12 : earlierDepth, air: 32 } }));
  const frame = '1:' + JSON.stringify({ columns, rows }) + '\n';
  requestedStationUrl = url;
  return new Response('<script>self.__next_f.push(' + JSON.stringify([1, frame]) + ')</script>');
};
await run(stationTime, station(stationTime, 11));
assert.equal(new URL(requestedStationUrl).searchParams.get('period'), '48h');
const env = { DB: db, ASSETS: { fetch: request => new Response(new URL(request.url).pathname) } };
const get = (path, now = stationTime) => handleProduction(new Request('https://release.example' + path), env, now);
sql.prepare('INSERT INTO pilot_cycles(slot,scheduled_ms,finished_ms) VALUES(0,?,?)').run(start, start + 1000);
const health = await (await get('/api/health')).json();
assert.equal(health.collector.running, true);
assert.equal(health.collector.lastScheduledAt, start);
assert.equal(health.collector.productionLastScheduledAt, stationTime);
const reading = await (await get('/api/dashboard')).json();
assert.deepEqual(reading.morning.station.depth, { value: 12, observedAt: stationTime });
assert.deepEqual(reading.morning.station.depthGain24h, { value: 1, observedAt: stationTime });
assert.equal(reading.morning.station.snowfall24h, null);

const nextStationTime = stationTime + hour;
await hourlyStations(nextStationTime, station(nextStationTime, 12));
const nextReading = await (await get('/api/dashboard', nextStationTime)).json();
assert.deepEqual(nextReading.morning.station.depthGain24h, { value: 0, observedAt: nextStationTime });
assert.equal(nextReading.sources.find(source => source.id === 'nwac').refreshAfterMs, hour);
assert.equal(nextReading.sources.find(source => source.id === 'wsdot').refreshAfterMs, 6 * hour);

let failedStationRequests = 0;
const throttleStation = () => {
  failedStationRequests++;
  return new Response('busy', { status: 429, headers: { 'Retry-After': '7200' } });
};
const failureTime = nextStationTime + hour;
await hourlyStations(failureTime, throttleStation);
await hourlyStations(failureTime + hour, throttleStation);
assert.equal(failedStationRequests, 1, 'NWAC cooldown skips the next hourly request');
const failedReading = await (await get('/api/dashboard', failureTime + hour)).json();
assert.deepEqual(failedReading.morning.station.depthGain24h, { value: 0, observedAt: nextStationTime });
assert.equal(failedReading.sources.find(source => source.id === 'nwac').status, 'stale');

assert.equal((await get('/?resort=mtbaker')).headers.get('content-type'), 'text/html; charset=utf-8');
assert.equal(await (await get('/?resort=mtbaker')).text(), '/pages/favorites-mtbaker.body');
assert.equal(await (await get('/location/mtbaker/snow-summary')).text(), '/pages/detail-mtbaker.body');
assert.equal((await get('/lib/forecast.mjs')).headers.get('content-type'), 'text/javascript; charset=utf-8');
assert.equal((await get('/location/unknown/snow-summary')).status, 404);

const handoff = Math.floor(start / minute) * minute + 24 * hour;
const productionStart = handoff + 30 * minute;
const trialStations = time => runScheduled({ cron: '31-34 * 26,27 NOV *', scheduledTime: time }, db, limited, () => time);
await trialStations(start);
await trialStations(stationTime + 24 * hour);
await trialStations(stationTime + 365 * 24 * hour);
assert.equal(calls, 0, 'finite station schedule never collects forecasts or operates beyond its deadline');
await run(productionStart - 6 * hour, limited);
assert.equal(calls, 0);
const historical = sql.prepare('INSERT INTO pilot_attempts (slot,provider,source_key,request_ms,status,outcome,retry_until) VALUES(47,?,?,?,?,?,?)');
historical.run('open-meteo','stevenspass-forecast-v2',handoff - 30 * minute,429,'http',productionStart + 30_000);
await run(productionStart + 1000, limited);
assert.equal(calls, 0, 'provider cooldown survives handoff to the first production cycle');
await run(productionStart + 61_000, limited);
await run(productionStart + 61_000, limited);
await run(productionStart + 121_000, limited);
assert.equal(calls, 1, 'one accepted request, despite replay and a second resort');
assert.equal(sql.prepare('SELECT count(*) n FROM pilot_attempts').get().n, 1, 'production leaves pilot telemetry intact');

const hosts = [];
const unavailable = url => {
  hosts.push(new URL(url).hostname);
  return new Response(null, { status: 503 });
};
for (const offset of [30 * minute, 38 * minute, hour, hour + 8 * minute]) {
  await run(productionStart + offset, unavailable);
}
assert.deepEqual(hosts, [], 'old forecast, road and station cron ticks make no upstream requests');

const saveForecast = sql.prepare('INSERT INTO pilot_latest (source_key,slot,fetched_ms,payload) VALUES (?,?,?,?)');
const saveAttempt = sql.prepare("INSERT INTO production_attempts (slot,provider,source_key,request_ms,status,outcome) VALUES (48,'open-meteo',?,?,200,'ok')");
for (const resort of RESORTS) {
  const sourceKey = resortCacheKey(resort, 'forecast');
  saveForecast.run(sourceKey, 48, productionStart, '{"models":[],"grid":null}');
  saveAttempt.run(sourceKey, productionStart);
}
const betweenCycles = productionStart + 5 * hour;
await run(Math.floor(betweenCycles / hour) * hour, unavailable);
assert.equal((await get('/api/health', betweenCycles)).status, 200);
const forecast = (await (await get('/api/resorts/mtbaker/dashboard', betweenCycles)).json()).sources.find(source => source.id === 'forecast');
assert.equal(forecast.status, 'cached');
assert.equal(forecast.refreshAfterMs, 6 * hour);

const stationPaths = RESORTS.map(resort => new URL(stationUrl(MORNING_RESORTS[resort.id].station)).pathname);
for (const offset of [hour, 2 * hour]) {
  const collected = [];
  const track = url => {
    collected.push(new URL(url).pathname);
    return new Response(null, { status: 503 });
  };
  for (let phase = 0; phase < 13; phase++) {
    await hourlyStations(productionStart + offset + phase * minute, track);
  }
  await run(productionStart + offset + 9 * minute, track);
  assert.deepEqual(collected, stationPaths, 'only the four NWAC stations are requested in intervening hours, with duplicates suppressed');
}

for (let phase = 0; phase < 13; phase++) {
  await run(productionStart + 6 * hour + phase * minute, unavailable);
}
assert.deepEqual(hosts, [
  ...Array(4).fill('api.open-meteo.com'),
  ...Array(4).fill('api.weather.gov'),
  'data.wsdot.wa.gov',
  ...Array(4).fill('nwac.us'),
], 'the next six-hour cycle collects every feed once');
const overdue = productionStart + 7 * hour;
await run(Math.floor(overdue / hour) * hour, unavailable);
assert.equal((await get('/api/health', overdue)).status, 503, 'missed refreshes eventually fail health');
const { triggers } = JSON.parse(readFileSync(new URL('./wrangler.example.jsonc', import.meta.url), 'utf8'));
assert.deepEqual(triggers.crons, ['0 * * * *', '22-30 */6 * * *', '31-34 * * * *']);
const refreshAt = overdue + 7 * hour;
const weather = JSON.parse(readFileSync(new URL('../../tests/fixtures/forecast.json', import.meta.url), 'utf8'));
const firstHour = Math.floor(refreshAt / hour) * hour - 48 * hour;
for (const [field, values] of Object.entries(weather.hourly)) {
  weather.hourly[field] = Array.from({length: 432}, (_, i) =>
    field === 'time' ? (firstHour + i * hour) / 1000 : values[i % values.length]);
  if (field.endsWith('_gfs_global')) {
    const hrrr = field.replace('_gfs_global', '_gfs_hrrr');
    weather.hourly[hrrr] = weather.hourly[field].map((value, i) => i < 96 ? value : null);
    weather.hourly_units[hrrr] = weather.hourly_units[field];
  }
}
for (const id of ['ecmwf_ifs025', 'gfs_hrrr']) {
  const field = 'wet_bulb_temperature_2m_' + id;
  weather.hourly_units[field] = '°F';
  weather.hourly[field] = weather.hourly.time.map((_, i) => id === 'gfs_hrrr' && i >= 96 ? null : 30);
}

const token = 'a'.repeat(64);
const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const stagingEnv = {...env, FORECAST_REFRESH_HASH: hash, FORECAST_REFRESH_EXPIRES_MS: String(refreshAt + 10 * hour)};
const stageOrigin = 'https://1234abcd-cloud10-forecast.test-account.workers.dev';
let fieldSet, refreshRequests = 0;
const visibleDeadline = time => Math.min(time + 6 * hour, Math.ceil(time / hour) * hour + 5 * hour);
const stagedWeather = url => {
  fieldSet = new URL(url).searchParams.get('hourly').split(',').sort().join(',');
  refreshRequests++;
  return Response.json(weather);
};
const prepareForecast = (resort, {origin = stageOrigin, bearer = token, clock = refreshAt, upstream = stagedWeather} = {}) => {
  const request = new Request(origin + '/_stage/forecast-refresh/' + resort.id, {
    method: 'POST', headers: {Authorization: 'Bearer ' + bearer},
  });
  return handleProduction(request, stagingEnv, clock, { upstream, clock: () => clock });
};

await run(Math.floor(refreshAt / hour) * hour, unavailable);
assert.equal((await prepareForecast(RESORTS[0], {origin: 'https://forecast.cloud10snow.com'})).status, 404);
assert.equal((await prepareForecast(RESORTS[0], {origin: 'https://staging-cloud10-forecast.test-account.workers.dev'})).status, 404);
assert.equal((await prepareForecast(RESORTS[0], {bearer: 'b'.repeat(64)})).status, 404);
assert.equal((await prepareForecast(RESORTS[0], {clock: refreshAt + 10 * hour})).status, 404);
assert.equal(refreshRequests, 0);

const noWetBulb = structuredClone(weather);
delete noWetBulb.hourly.wet_bulb_temperature_2m_gfs_hrrr;
const previousCycle = Math.floor(refreshAt / (6 * hour)) * 6 * hour + 22 * minute;
const deferred = await prepareForecast(RESORTS[2], {clock: previousCycle});
assert.equal(deferred.status, 503);
assert.equal(deferred.headers.get('Retry-After'), '240');
assert.equal(refreshRequests, 0, 'the scheduled forecast window is reserved');
await run(previousCycle, () => Response.json(noWetBulb));
const delayedDelivery = previousCycle + 4 * minute + 1000;
const delayed = await prepareForecast(RESORTS[2], {clock: delayedDelivery});
assert.equal(delayed.status, 503);
assert.equal(delayed.headers.get('Retry-After'), '60');
assert.equal(refreshRequests, 0);
for (let phase = 1; phase < RESORTS.length; phase++) {
  await collectProduction(db, previousCycle + phase * minute, () => Response.json(noWetBulb), () => delayedDelivery);
}
const settled = await prepareForecast(RESORTS[2], {clock: delayedDelivery, upstream: () => Response.json(noWetBulb)});
assert.match((await settled.json()).reason, /wet-bulb/, 'staging resumes once the scheduled requests settle');

let rateLimitedRequests = 0;
const stageLimited = () => {
  rateLimitedRequests++;
  return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
};
const limitedAt = refreshAt - 90 * minute;
assert.equal((await prepareForecast(RESORTS[0], {clock: limitedAt, upstream: stageLimited})).status, 503);
assert.equal((await prepareForecast(RESORTS[1], {clock: limitedAt + minute, upstream: stageLimited})).status, 503);
assert.equal(rateLimitedRequests, 1, 'staging refreshes share the provider cooldown');
assert.equal(sql.prepare("SELECT count(*) n FROM production_attempts WHERE source_key LIKE '%-fields-%' AND outcome='cooldown'").get().n, 0,
  'a deferred refresh can retry in the same slot');

const failedRefreshAt = refreshAt - hour;
const incomplete = await prepareForecast(RESORTS[0], {clock: failedRefreshAt, upstream: () => Response.json(noWetBulb)});
assert.equal(incomplete.status, 503, 'scheduled metadata alone cannot declare weather inputs ready');
assert.match((await incomplete.json()).reason, /wet-bulb/);

for (const resort of RESORTS) {
  const response = await prepareForecast(resort);
  assert.equal(response.status, 200, 'stage prepared ' + resort.id);
  assert.deepEqual(await response.json(), { ready: true, refreshed: true, fieldSet, readyUntil: visibleDeadline(refreshAt) });
  const dashboard = await (await get('/api/resorts/' + resort.id + '/dashboard', refreshAt)).json();
  assert.equal(dashboard.forecastFieldSet, fieldSet);
  assert.equal(dashboard.models.find(model => model.id === 'gfs_hrrr').points[48].wetBulbF, 30);
  assert.equal((await prepareForecast(resort)).status, 200);
}
assert.equal(refreshRequests, RESORTS.length, 'a build with the same fields reuses fresh prepared snapshots');

const canonicalKey = resortCacheKey(RESORTS[0], 'forecast');
sql.prepare("UPDATE pilot_latest SET fetched_ms = ?, payload = '{\"models\":[],\"grid\":null}' WHERE source_key = ?")
  .run(refreshAt + minute, canonicalKey);
const stillReady = await (await get('/api/dashboard', refreshAt + 2 * minute)).json();
assert.equal(stillReady.forecastFieldSet, fieldSet, 'an old Worker can keep its schedule during staging');
assert.equal(stillReady.sources.find(source => source.id === 'forecast').fetchedAt, refreshAt);
const preparedHealth = await (await get('/api/health', refreshAt + 2 * minute)).json();
assert.equal(preparedHealth.currentForecasts, 4);
assert.equal(preparedHealth.resorts.stevenspass.forecast, refreshAt);
const stalePrepared = await (await get('/api/dashboard', refreshAt + 6 * hour)).json();
assert.equal(stalePrepared.forecastFieldSet, null, 'an expired prepared forecast gives way to the canonical forecast');


const regularRefresh = Math.ceil(refreshAt / (6 * hour)) * 6 * hour + 22 * minute;
await run(regularRefresh, stagedWeather);
const regularDashboard = await (await get('/api/dashboard', regularRefresh)).json();
assert.equal(regularDashboard.forecastFieldSet, fieldSet, 'scheduled collection saves the active field set');
assert.equal(regularDashboard.sources.find(source => source.id === 'forecast').fetchedAt, regularRefresh);
const previousRequests = refreshRequests;
const repeat = await prepareForecast(RESORTS[0], {clock: regularRefresh, upstream: stagedWeather});
assert.equal((await repeat.json()).refreshed, false);
assert.equal(refreshRequests, previousRequests, 'staging reuses a compatible canonical forecast');

const nearExpiry = refreshAt + 6 * hour - 10 * minute;
const renewed = await prepareForecast(RESORTS[3], {clock: nearExpiry});
assert.equal(renewed.status, 200);
assert.equal((await renewed.json()).readyUntil, visibleDeadline(nearExpiry), 'staging renews a forecast about to expire');

const sparseAt = refreshAt + 8 * hour;
const lastWetBulbHour = Math.ceil(sparseAt / hour) * hour;
const sparse = structuredClone(weather);
sparse.hourly.wet_bulb_temperature_2m_gfs_hrrr = sparse.hourly.time.map(time => time * 1000 === lastWetBulbHour ? 30 : null);
const sparsePrepared = await prepareForecast(RESORTS[2], {clock: sparseAt, upstream: () => Response.json(sparse)});
assert.equal(sparsePrepared.status, 200);
assert.equal((await sparsePrepared.json()).readyUntil, lastWetBulbHour, 'the deadline ends when the final wet-bulb hour passes');

sql.close();
console.log('Verified hourly NWAC and six-hour forecast and road collection, health, pilot handoff, and browser routes.');
