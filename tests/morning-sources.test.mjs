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
    if (url.includes('/stevens-pass-brooks')) return stationPage('50', [[clock, failStation ? -2 : 12, failStation ? null : 32, failStation ? null : 5]]);
    if (url.includes('TravelInfoMtPassReports')) return failRoad ? new Response('', { status: 503 }) : Response.json(roads);
    return new Response('', { status: 503 });
  };
  const runtime = createRuntime({ databasePath: ':memory:', resorts: RESORTS.slice(0, 1), now: () => clock, fetchFn, morningEnabled: true });
  t.after(() => runtime.stop());
  await runtime.collectOnce();

  failRoad = true;
  const firstBatch = calls.length;
  clock += 6 * H - 1;
  await runtime.collectOnce();
  assert.equal(calls.length, firstBatch);
  clock++;
  await runtime.collectOnce();
  const roadFailure = ageSnapshot(await runtime.loadDashboard({ resortId: 'stevenspass' }), clock);
  assert.equal(roadFailure.sources.find(s => s.id === 'wsdot').status, 'stale');
  assert.equal(roadFailure.sources.find(s => s.id === 'wsdot').fetchedAt, NOW);
  assert.equal(roadFailure.sources.find(s => s.id === 'nwac')?.status, 'cached');
  assert.equal(roadFailure.morning.road.reportState, 'unknown');
  assert.equal(roadFailure.morning.road.condition, '<b>icy</b>');
  assert.equal(roadFailure.morning.station.depth.value, 12);

  failRoad = false;
  failStation = true;
  clock += 6 * H;
  await runtime.collectOnce();
  const stationFailure = ageSnapshot(await runtime.loadDashboard({ resortId: 'stevenspass' }), clock);
  assert.equal(stationFailure.sources.find(s => s.id === 'wsdot').status, 'cached');
  assert.equal(stationFailure.sources.find(s => s.id === 'nwac')?.status, 'stale');
  assert.equal(stationFailure.sources.find(s => s.id === 'nwac').fetchedAt, NOW + 6 * H);
  assert.deepEqual(stationFailure.morning.station.depth, { value: 12, observedAt: NOW + 6 * H, state: 'stale' });
  assert.deepEqual(stationFailure.morning.station.snowfall24h, { value: 5, observedAt: NOW + 6 * H, state: 'stale' });
});
