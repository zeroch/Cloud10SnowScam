import test from 'node:test';
import assert from 'node:assert/strict';
import { MORNING_RESORTS, RESORTS } from '../src/config.mjs';
import { createRuntime } from '../src/runtime.mjs';
import { ageSnapshot } from '../src/display.mjs';
import { parseRoadReports } from '../src/morning-sources.mjs';

const H = 3_600_000;
const NOW = Date.parse('2026-07-01T20:30:00Z');
const roads = { features: [{ attributes: { OBJECTID: 10, PassName: 'Stevens Pass US 2', RoadCondition: '<b>icy</b>', DisplayDate: null, TravelDirection1: 'Eastbound', PublicMessage1: 'Chains required', TravelDirection2: 'Westbound', PublicMessage2: 'No restrictions' } }] };

function stationPage(stid, observations, notice = '') {
  const temperatureKey = 'nwac:' + stid + '_air_temp';
  const depthKey = 'nwac:' + stid + '_snow_depth';
  const boardKey = 'nwac:' + stid + '_snow_depth_24h';
  const columns = [
    { key: temperatureKey, stid, source: 'nwac', variable: 'air_temp', unit: '°F' },
    { key: depthKey, stid, source: 'nwac', variable: 'snow_depth', unit: 'in' },
  ];
  if (observations.some(row => row.length > 3)) columns.push({ key: boardKey, stid, source: 'nwac', variable: 'snow_depth_24h', unit: 'in' });
  const rows = observations.map(([timestamp, depth, temperature, board]) => ({
    timestamp, values: { [temperatureKey]: temperature, [depthKey]: depth, [boardKey]: board },
  }));
  const frame = '1:' + JSON.stringify(['$', 'div', null, { columns, rows }]) + '\n';
  const notes = notice ? `<aside aria-label="Station notes">${notice}</aside>` : '';
  return new Response(notes + '<script>self.__next_f.push(' + JSON.stringify([1, frame]) + ')</script>');
}

test('WSDOT report retains missing issue time and does not infer a safe route', () => {
  const result = parseRoadReports(roads)['Stevens Pass US 2'];
  assert.equal(result.issuedAt, null);
  assert.equal(result.condition, '<b>icy</b>');
  assert.deepEqual(result.directions, [{ direction: 'Eastbound', message: 'Chains required' }, { direction: 'Westbound', message: 'No restrictions' }]);
  assert.equal(result.safe, undefined);
  assert.throws(() => parseRoadReports({ error: {} }), /road/i);
});

test('each resort selects its NWAC station and corridor, and sensor ages are independent', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(MORNING_RESORTS).map(([id, entry]) => [id, entry.station.stid])), {
    stevenspass: '50', crystalmountain: '54', summitcentral: '23', mtbaker: '5',
  });
  assert.equal(new Set(Object.values(MORNING_RESORTS).map(r => r.road.passName)).size, 4);
  const data = { sources: [{ id: 'nwac', status: 'cached', fetchedAt: NOW, refreshAfterMs: H }, { id: 'wsdot', status: 'cached', fetchedAt: NOW, refreshAfterMs: H }], stations: [], models: [], snowLevels: [], morning: {
    station: { snowfall24h: { value: 3, observedAt: NOW - 2 * H }, depth: { value: 12, observedAt: NOW - 4 * H }, temperature: { value: 34, observedAt: NOW - H } }, road: { issuedAt: null },
  } };
  const aged = ageSnapshot(data, NOW);
  assert.equal(aged.morning.station.snowfall24h?.state, 'fresh');
  assert.equal(aged.morning.station.depthGain24h, null);
  assert.equal(aged.morning.station.depth.state, 'stale');
  assert.equal(aged.morning.station.temperature.state, 'fresh');
  assert.equal(aged.morning.road.reportState, 'unknown');
  assert.equal(ageSnapshot(data, NOW + 2 * H).morning.station.temperature.state, 'stale');
});

test('scheduled collection reads NWAC stations independently and dashboard reads only the cache', async t => {
  const urls = [];
  const fetchFn = async input => {
    const url = String(input); urls.push(url);
    if (url.includes('/stevens-pass-brooks')) return stationPage('50', [
      [NOW + H, 20, 35, 12],
      [NOW, -2, 34.5, -1],
      [NOW - H / 2, 0, 34, 0],
    ]);
    if (url.includes('/crystal-mt-green-valley')) return stationPage('54', [[NOW, 11, 28, 7]], 'The 24-hour snow board was removed.');
    if (url.includes('/snoqualmie-pass')) return stationPage('23', [[NOW, 4, 33]]);
    if (url.includes('TravelInfoMtPassReports')) return Response.json(roads);
    return new Response('', { status: 503 });
  };
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 3), now: () => NOW, fetchFn, morningEnabled: true });
  t.after(() => runtime.stop());
  const before = await runtime.loadDashboard({ resortId: 'stevenspass' });
  assert.equal(urls.length, 0);
  assert.equal(before.morning.station.depth, null);
  await runtime.collectOnce();

  assert.equal(urls.filter(url => url.startsWith('https://nwac.us/weather/stations/')).length, 3);
  assert.ok(urls.filter(url => url.startsWith('https://nwac.us/weather/stations/'))
    .every(url => new URL(url).searchParams.get('period') === '48h'));
  assert.equal(urls.filter(url => url.includes('TravelInfoMtPassReports')).length, 1);
  assert.ok(urls.every(url => !url.includes('awdbRestApi')));
  const count = urls.length;
  const stevens = await runtime.loadDashboard({ resortId: 'stevenspass' });
  const crystal = await runtime.loadDashboard({ resortId: 'crystalmountain' });
  const summit = await runtime.loadDashboard({ resortId: 'summitcentral' });
  assert.equal(urls.length, count);
  assert.deepEqual(stevens.morning.station.snowfall24h, { value: 0, observedAt: NOW - H / 2 });
  assert.deepEqual(stevens.morning.station.depth, { value: 0, observedAt: NOW - H / 2 });
  assert.deepEqual(stevens.morning.station.temperature, { value: 34.5, observedAt: NOW });
  assert.equal(stevens.morning.road.passName, 'Stevens Pass US 2');
  assert.equal(crystal.morning.station.name, 'Campbell Basin');
  assert.equal(crystal.morning.station.depth.value, 11);
  assert.equal(crystal.morning.station.snowfall24h, null);
  assert.equal(summit.morning.station.depth.value, 4);
  assert.equal(summit.morning.station.snowfall24h, null);
  assert.equal(crystal.morning.road, null);
});

test('the local collector refreshes station observations hourly and other feeds every six hours', async t => {
  let clock = NOW;
  const urls = [];
  const fetchFn = async input => {
    const url = new URL(input);
    urls.push(url);
    if (url.hostname === 'nwac.us') {
      const rows = Array.from({ length: 25 }, (_, i) => [clock - i * H, clock === NOW && i > 0 ? 11 : 12, 31, 12]);
      return stationPage('50', rows);
    }
    if (url.pathname.startsWith('/points/')) {
      return Response.json({ properties: { forecastGridData: 'https://api.weather.gov/gridpoints/SEW/123,45' } });
    }
    if (url.pathname.startsWith('/gridpoints/')) {
      return Response.json({ properties: { updateTime: new Date(clock).toISOString(), snowLevel: {
        uom: 'wmoUnit:ft', values: [{ validTime: new Date(clock).toISOString() + '/P7D', value: 2000 }],
      } } });
    }
    if (url.hostname === 'data.wsdot.wa.gov') return Response.json(roads);
    return new Response(null, { status: 503 });
  };
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => clock, fetchFn, morningEnabled: true });
  t.after(() => runtime.stop());
  await runtime.collectOnce();
  const initial = await runtime.loadDashboard();
  assert.equal(initial.morning.station.depthGain24h.value, 1);
  const intervals = Object.fromEntries(initial.sources.map(source => [source.id, source.refreshAfterMs]));
  assert.deepEqual([intervals.nwac, intervals.forecast, intervals.nws, intervals.wsdot], [H, 6 * H, 6 * H, 6 * H]);
  urls.length = 0;

  clock = NOW + H - 1;
  await runtime.collectOnce();
  assert.equal(urls.length, 0);
  for (const hour of [1, 2, 3, 4, 5]) {
    clock = NOW + hour * H;
    await Promise.all([runtime.collectOnce(), runtime.collectOnce()]);
    assert.deepEqual(urls.splice(0).map(url => url.hostname), ['nwac.us']);
    const saved = await runtime.loadDashboard();
    assert.deepEqual(saved.morning.station.depthGain24h, { value: 0, observedAt: clock });
    assert.equal(urls.length, 0);
  }
  clock = NOW + 6 * H;
  await runtime.collectOnce();
  assert.deepEqual(urls.map(url => url.hostname).sort(), ['api.open-meteo.com', 'api.weather.gov', 'data.wsdot.wa.gov', 'nwac.us']);
});

test('the optional Stevens Pass station views share the hourly Brooks collection', async t => {
  let clock = NOW;
  const brooksRequests = [];
  const fetchFn = async input => {
    const url = new URL(input);
    if (!url.pathname.endsWith('/stevens-pass-brooks')) return new Response(null, { status: 503 });
    brooksRequests.push(url);
    return stationPage('50', Array.from({ length: 25 }, (_, i) => [clock - i * H, 12, 31, 12]));
  };
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => clock,
    fetchFn, morningEnabled: true, nwacEnabled: true });
  t.after(() => runtime.stop());
  for (const hour of [0, 1]) {
    clock = NOW + hour * H;
    await runtime.collectOnce();
    assert.equal(brooksRequests.length, hour + 1);
    assert.equal(brooksRequests.at(-1).searchParams.get('period'), '48h');
    const data = await runtime.loadDashboard();
    const brooks = data.stations.find(station => station.id === 'brooks');
    assert.equal(brooks.rows[0].time, clock);
    assert.deepEqual(data.morning.station.depthGain24h, { value: 0, observedAt: clock });
  }
});

test('Brooks replay separates 24-hour SnoHt gain from the carried-over board reading', async t => {
  const observedAt = Date.parse('2026-11-27T18:00:00-08:00');
  // NWAC SnoHt, newest first, for the 25 inclusive hours in issue #28.
  const depths = [12, 12, 12, 12, 12, 12, 11, 11, 12, 11, 12, 12, 12, 12, 12, 12, 12, 12, 11, 12, 11, 12, 12, 12, 12];
  const observations = depths.map((depth, i) => [observedAt - i * H, depth, 31, 12]);
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => observedAt, morningEnabled: true,
    fetchFn: async url => url.includes('/stevens-pass-brooks')
      ? stationPage('50', [...observations, [observedAt - 25 * H, 5, 31, 12], [observedAt + H, 15, 31, 15]])
      : new Response(null, { status: 503 }),
  });
  t.after(() => runtime.stop());
  await runtime.collectOnce();
  const data = await runtime.loadDashboard({ resortId: 'stevenspass' });
  const { station } = ageSnapshot(data, observedAt).morning;
  assert.deepEqual(station.depthGain24h, { value: 1, observedAt, state: 'fresh' });
  assert.deepEqual(station.snowfall24h, { value: 12, observedAt, state: 'fresh' });
  assert.deepEqual(station.depth, { value: 12, observedAt, state: 'fresh' });
  assert.equal(ageSnapshot(data, observedAt + 3 * H).morning.station.depthGain24h.state, 'stale');
});

test('SnoHt gain preserves zero and requires usable depth at each hour', async t => {
  const observedAt = NOW - H / 2;
  const rows = Array.from({ length: 25 }, (_, i) => [observedAt - i * H, 12, 32]);
  const cases = [
    ['zero gain ending at the last depth reading', [[observedAt + H, null, 33], ...rows], { value: 0, observedAt }],
    ['missing start hour', rows.slice(0, -1), null],
    ['missing interior hour', rows.filter((_, i) => i !== 12), null],
    ['invalid depth', rows.map((row, i) => i === 12 ? [row[0], -7999, 32] : row), null],
    ['abrupt one-hour drop', rows.map((row, i) => i === 12 ? [row[0], 0, 32] : [row[0], 20, 32]), null],
  ];
  for (const [name, observations, expected] of cases) {
    await t.test(name, async ctx => {
      const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => observedAt + H, morningEnabled: true,
        fetchFn: async url => url.includes('/stevens-pass-brooks') ? stationPage('50', observations) : new Response(null, { status: 503 }),
      });
      ctx.after(() => runtime.stop());
      await runtime.collectOnce();
      const { morning: { station } } = await runtime.loadDashboard({ resortId: 'stevenspass' });
      assert.deepEqual(station.depthGain24h, expected);
      assert.equal(station.snowfall24h, null);
    });
  }
});

test('a failed NWAC or WSDOT refresh keeps that feed’s last reading and timestamp', async t => {
  let clock = NOW, failStation = false, failRoad = false;
  const calls = [];
  const fetchFn = async input => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/stevens-pass-brooks')) return failStation
      ? new Response('', { status: 429, headers: { 'Retry-After': '7200' } })
      : stationPage('50', [[clock, 12, 32, 5]]);
    if (url.includes('TravelInfoMtPassReports')) return failRoad ? new Response('', { status: 503 }) : Response.json(roads);
    return new Response('', { status: 503 });
  };
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => clock, fetchFn, morningEnabled: true });
  t.after(() => runtime.stop());
  await runtime.collectOnce();

  failStation = true;
  clock += H;
  await runtime.collectOnce();
  const stationFailure = ageSnapshot(await runtime.loadDashboard({ resortId: 'stevenspass' }), clock);
  assert.equal(stationFailure.sources.find(s => s.id === 'wsdot')?.status, 'cached');
  assert.equal(stationFailure.sources.find(s => s.id === 'nwac')?.status, 'stale');
  assert.equal(stationFailure.sources.find(s => s.id === 'nwac').fetchedAt, NOW);
  assert.deepEqual(stationFailure.morning.station.depth, { value: 12, observedAt: NOW, state: 'stale' });
  assert.deepEqual(stationFailure.morning.station.snowfall24h, { value: 5, observedAt: NOW, state: 'stale' });

  failStation = false;
  const callsAtFailure = calls.length;
  clock += H;
  await runtime.collectOnce();
  assert.equal(calls.length, callsAtFailure, 'Retry-After skips the next hourly poll');
  clock += H;
  await runtime.collectOnce();
  assert.deepEqual(calls.slice(callsAtFailure).map(url => new URL(url).hostname), ['nwac.us']);

  failRoad = true;
  clock = NOW + 6 * H;
  await runtime.collectOnce();
  const roadFailure = ageSnapshot(await runtime.loadDashboard({ resortId: 'stevenspass' }), clock);
  assert.equal(roadFailure.sources.find(s => s.id === 'wsdot').status, 'stale');
  assert.equal(roadFailure.sources.find(s => s.id === 'wsdot').fetchedAt, NOW);
  assert.equal(roadFailure.sources.find(s => s.id === 'nwac')?.status, 'cached');
  assert.equal(roadFailure.morning.road.reportState, 'unknown');
  assert.equal(roadFailure.morning.road.condition, '<b>icy</b>');
  assert.equal(roadFailure.morning.station.depth.value, 12);
});
