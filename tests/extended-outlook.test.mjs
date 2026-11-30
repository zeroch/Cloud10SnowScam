import test from 'node:test';
import assert from 'node:assert/strict';
import * as forecast from '../src/forecast.mjs';
import * as time from '../src/time.mjs';
import { forecastRequestUrl } from '../src/provider-core.mjs';
import { setDisplayUnits } from '../src/i18n.mjs';

const H = 3_600_000;
const NOW = Date.parse('2026-11-03T20:30:00Z'); // Nov 3, 12:30 Pacific
const START = Date.parse('2026-11-03T00:00:00Z'); // Nov 2, 4 pm Pacific
const MIDNIGHT = Date.parse('2026-11-03T08:00:00Z');
const makeModel = (id, hours, value = () => 0, start = START) => ({ id, label: id, points: Array.from({ length: hours + 1 }, (_, i) => ({ time: start + i * H, snowIn: value(i) })) });

test('15-day outlook keeps the preceding night when the labeled day is in progress', () => {
  const result = forecast.fifteenDayForecast({ models: [makeModel('a', 400, () => 0.25)] }, NOW);
  assert.equal(result.days.length, 15);
  assert.equal(result.days[0].calendarStart, MIDNIGHT);
  assert.equal(result.days[0].start, START);
  assert.equal(result.days[0].end, Date.parse('2026-11-04T00:00:00Z'));
  assert.equal(result.days[0].blendedIn, 6);
  assert.equal(result.days[0].median, 6);
  assert.deepEqual(result.blocks.map(x => [x.firstDay, x.lastDay]), [[1,5],[6,10],[11,15]]);
});

test('ski-day boundaries count all actual snowfall hours across both Pacific clock changes', () => {
  for (const [startAt, openAt, closeAt, nightHours] of [
    ['2026-03-08T00:00Z', '2026-03-08T15:00Z', '2026-03-08T23:00Z', 15],
    ['2026-10-31T23:00Z', '2026-11-01T16:00Z', '2026-11-02T00:00Z', 17],
  ]) {
    const start = Date.parse(startAt), open = Date.parse(openAt), close = Date.parse(closeAt);
    const model = makeModel('a', 400, () => 1, start);
    const periods = forecast.forecastPeriods(start, close + H);
    assert.deepEqual(periods.map(p => [p.kind, p.start, p.end]), [
      ['Night', start, open], ['Day', open, close], ['Night', close, close + H],
    ]);
    assert.deepEqual(periods.map(p => forecast.intervalTotal(model.points, p.start, p.end, 'snowIn').total), [nightHours, 8, 1]);
    const { days } = forecast.fifteenDayForecast({ models: [model] }, open);
    assert.equal(days[0].calendarStart, time.localDayStart(open));
    assert.equal(days[0].blendedIn, nightHours + 8);
    assert.equal(days[1].start, close);
    assert.equal(forecast.fifteenDayForecast({ models: [model] }, close).days[0].start, close);
  }
});

test('block median uses complete model totals, not a sum of daily medians', () => {
  const models = [1,2,3].map(day => makeModel(`m${day}`, 400, i => i > (day - 1) * 24 && i <= day * 24 ? 1 / 24 : 0));
  const result = forecast.fifteenDayForecast({ models }, MIDNIGHT);
  assert.equal(result.days.slice(0, 3).reduce((a, d) => a + d.median, 0), 0);
  assert.equal(result.blocks[0].count, 3);
  assert.ok(Math.abs(result.blocks[0].median - 1) < 1e-10);
});

test('short and missing model coverage remains unavailable rather than zero', () => {
  const full = makeModel('full', 400, () => 0.1);
  const short = makeModel('short', 168, () => 0.2);
  const result = forecast.fifteenDayForecast({ models: [full, short] }, MIDNIGHT);
  assert.equal(result.days[0].count, 2);
  assert.equal(result.blocks[2].count, 1);
  assert.equal(result.blocks[2].min, result.blocks[2].max);
  const old = forecast.fifteenDayForecast({ models: [short] }, MIDNIGHT);
  assert.equal(old.days[14].median, null);
  assert.equal(old.blocks[2].count, 0);
});

test('the outlook moves to the next 15 dates at 4 pm Pacific and regroups their subtotals', () => {
  const close = Date.parse('2026-11-04T00:00:00Z');
  const model = makeModel('full', 400, hour => {
    if (hour === 24) return 10; // Ends at today's close.
    if (hour === 25) return .32; // The first hour of tomorrow's forecast.
    if (hour === 6 * 24) return 1.1; // Enters Days 1–5 at the cutoff.
    return 0;
  });
  const outlook = now => forecast.fifteenDayForecast({ models: [model] }, now);
  const before = outlook(close - 1);
  assert.equal(before.days[0].calendarStart, MIDNIGHT);
  assert.equal(forecast.roundedSnowfallBlock(before.blocks[0], before.days).total, 11);

  const { days, blocks } = outlook(close);
  assert.equal(days.length, 15);
  assert.equal(days[0].calendarStart, Date.parse('2026-11-04T08:00:00Z'));
  assert.equal(days[0].start, close);
  assert.equal(days[0].blendedIn, .32);
  assert.equal(days[14].calendarStart, Date.parse('2026-11-18T08:00:00Z'));
  assert.deepEqual(blocks.map(block => block.coveredDays), [5, 5, 5]);
  assert.deepEqual(blocks.map(block => forecast.roundedSnowfallBlock(block, days).total), [3, 0, 0]);
  assert.equal(outlook(Date.parse('2026-11-04T07:30:00Z')).days[0].calendarStart, days[0].calendarStart);
  assert.equal(outlook(Date.parse('2026-11-04T08:30:00Z')).days[0].calendarStart, days[0].calendarStart);
});

test('a saved snapshot missing the preceding night keeps the available days in the subtotal', () => {
  const model = makeModel('old', 400, () => 0, MIDNIGHT);
  const { days, blocks } = forecast.fifteenDayForecast({ models: [model] }, NOW);
  assert.equal(days[0].blendedIn, null);
  assert.equal(days[0].count, 0);
  assert.equal(days[0].contributingCount, 1);
  assert.equal(days[1].blendedIn, 0);
  assert.equal(blocks[0].blendedIn, 0);
  assert.equal(blocks[0].count, 1);
  assert.equal(blocks[0].coveredDays, 4);
  assert.equal(blocks[1].blendedIn, 0);
  assert.equal(blocks[1].coveredDays, 5);
});

test('partial subtotals sum the displayed daily snowfall for the same available days as the model range', ctx => {
  ctx.after(() => setDisplayUnits({}));
  const models = [
    makeModel('a', 400, i => i % 24 === 0 ? [0, .4, 99, .4, .3, 1][i / 24] ?? 0 : 0),
    makeModel('b', 400, i => i % 24 === 0 ? [0, .6, 99, .6, .5, 1][i / 24] ?? 0 : 0),
    makeModel('short', 24, i => i === 24 ? .5 : 0),
  ];
  for (const model of models) model.points = model.points.filter(point => point.time !== START + 25 * H);
  const { days, blocks: [block] } = forecast.fifteenDayForecast({ models }, NOW);
  assert.deepEqual(days.slice(0, 5).map(day => day.blendedIn), [.5, null, .5, .4, 1]);
  assert.equal(block.coveredDays, 4);
  assert.equal(block.blendedIn, 2.4);
  assert.deepEqual([block.min, block.max, block.count, block.contributingCount], [2.1, 2.7, 2, 3]);
  assert.deepEqual(block.models.map(model => [model.covered, model.expected]), [[96, 96], [96, 96], [24, 96]]);
  assert.deepEqual(forecast.roundedSnowfallBlock(block, days), { total: 4, modelRange: '4 in' });

  setDisplayUnits({ depth: 'cm' });
  assert.deepEqual(forecast.roundedSnowfallBlock(block, days), { total: 9, modelRange: '8–9 cm' });

  const unavailable = forecast.fifteenDayForecast({ models: [] }, NOW);
  const [missing] = unavailable.blocks;
  assert.equal(missing.coveredDays, 0);
  assert.equal(missing.blendedIn, null);
  assert.deepEqual(forecast.roundedSnowfallBlock(missing, unavailable.days), { total: null, modelRange: null });
});

test('daily forecasts use a strict 0.3-inch cutoff before rounding in either display unit', ctx => {
  ctx.after(() => setDisplayUnits({}));
  const forecasts = [null, 0, .2999, .3, 1.01];
  const amounts = () => forecasts.map(value => forecast.roundedDailySnowfall(value));
  assert.deepEqual(amounts(), [null, 0, 0, 1, 2]);
  assert.equal(forecast.dailySnowRange({ min: .1, max: .29 }), '0 in');
  setDisplayUnits({ depth: 'cm' });
  assert.deepEqual(amounts(), [null, 0, 0, 1, 3]);
  assert.equal(forecast.roundedDailySnowfall(.4, 'in'), 1);
});

test('forecast provider also requests past UTC dates for the preceding night', () => {
  const { searchParams } = new URL(forecastRequestUrl());
  assert.equal(searchParams.get('past_days'), '2');
  assert.equal(searchParams.get('forecast_days'), '16');
  assert.equal(searchParams.get('timezone'), 'UTC');
});

test('five-day totals include short-range HRRR hours and sum the unrounded daily blends', () => {
  const models = [makeModel('ecmwf_ifs025', 360, () => 1), makeModel('gfs_hrrr', 6, () => 3), makeModel('gfs_global', 360)];
  const {days, blocks} = forecast.fifteenDayForecast({ models }, MIDNIGHT);
  assert.equal(days[0].blendedIn, 24);
  assert.equal(blocks[0].blendedIn, 100.8);
  assert.equal(blocks[0].contributingCount, 3);
  assert.equal(blocks[0].count, 2);
  for (const block of blocks) {
    const sum = days.slice(block.firstDay - 1, block.lastDay).reduce((value, day) => value + day.blendedIn, 0);
    assert.ok(Math.abs(block.blendedIn - sum) < 1e-10);
  }
  assert.equal(blocks[2].blendedIn, 96);
});
