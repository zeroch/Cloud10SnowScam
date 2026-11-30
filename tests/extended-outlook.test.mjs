import test from 'node:test';
import assert from 'node:assert/strict';
import * as forecast from '../src/forecast.mjs';
import * as time from '../src/time.mjs';
import { forecastRequestUrl } from '../src/provider-core.mjs';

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

test('Today keeps its completed ski-day total until Pacific midnight', () => {
  const now = Date.parse('2026-11-04T07:30:00Z'); // 11:30 pm Pacific
  const result = forecast.fifteenDayForecast({ models: [makeModel('full', 400)] }, now);
  assert.equal(result.days[0].median, 0);
  assert.equal(result.days[0].blendedIn, 0);
  assert.equal(result.days[0].count, 1);
});

test('a saved snapshot missing the preceding night leaves the first day and five-day total incomplete', () => {
  const model = makeModel('old', 400, () => 0, MIDNIGHT);
  const { days, blocks } = forecast.fifteenDayForecast({ models: [model] }, NOW);
  for (const incomplete of [days[0], blocks[0]]) {
    assert.equal(incomplete.blendedIn, null);
    assert.equal(incomplete.count, 0);
    assert.equal(incomplete.contributingCount, 1);
  }
  assert.equal(days[1].blendedIn, 0);
  assert.equal(blocks[1].blendedIn, 0);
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
