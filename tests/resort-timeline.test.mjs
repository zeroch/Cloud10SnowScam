import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setDisplayLanguage, setDisplayUnits } from '../src/i18n.mjs';
import * as comparison from '../src/resort-comparison.mjs';
import { comparisonReturnUrl, forecastDetailUrl } from '../src/navigation.mjs';
import { HOUR } from '../src/time.mjs';
import zh from '../public/clone/zh-CN.mjs';
import { mondaySnowfallFixture, MONDAY_NOW, resortTimelineFixture, TIMELINE_NOW as NOW } from './fixtures/resort-comparison.mjs';

function timeline(entries = resortTimelineFixture(), now = NOW, options = {}) {
  assert.equal(typeof comparison.buildResortTimeline, 'function', 'the comparison exposes a 15-day view');
  return comparison.buildResortTimeline(entries, now, options);
}

const view = await readFile(new URL('../public/clone/resort-comparison-view.mjs', import.meta.url), 'utf8');
const resolved = view.replaceAll(/from '\/lib\/([^']+)'/g, (_, file) => "from '" + new URL('../src/' + file, import.meta.url).href + "'");
const { renderComparison, renderTimelineDetail } = await import('data:text/javascript;base64,' + Buffer.from(resolved).toString('base64'));

test('Today and Overview use one page heading and switch outside the forecast panels', async () => {
  const shell = await readFile(new URL('../public/clone/resort-comparison.html', import.meta.url), 'utf8');
  const today = renderComparison(comparison.buildResortComparison(resortTimelineFixture(), NOW));
  const overview = renderComparison(timeline());
  assert.match(shell, /<header class="compare-title club-landscape">\s*<h1 id="comparison-heading">Compare resorts<\/h1>[\s\S]*?data-compare-view="am"[\s\S]*?data-compare-view="15d"[\s\S]*?<\/header>\s*<div id="resort-comparison">/);
  assert.doesNotMatch(today + overview, /id="comparison-heading"|data-compare-view=/);
  assert.doesNotMatch(today, /Choose a forecast window|data-compare-days=/);
  for (const panel of [today, overview]) {
    assert.match(panel, /class="resort-name">(?:<a[^>]+>)?Crystal Mountain/);
    assert.match(panel, /class="resort-point"[^>]*>5,600 ft/);
  }
});

test('each five-day subtotal uses the color with the most snowfall inches', () => {
  const { rows } = timeline();
  assert.deepEqual(rows.map(row => row.blocks.map(block => [block.blendedIn, block.category])), [
    [[15, 'heavy'], [6, 'good'], [2, 'neutral']],
    [[24, 'good'], [8, 'good'], [3, 'good']],
    [[7, 'wet'], [2, 'wet'], [0, 'neutral']],
    [[28, 'good'], [12, 'good'], [7, 'good']],
  ]);
  const dayColors = rows[0].days.slice(0, 5).map(day => day.category);
  assert.deepEqual(dayColors, ['rain', 'wet', 'wet', 'heavy', 'neutral']);
  assert.equal(rows[3].days[2].category, 'good', 'exactly seven inches stays blue');
});

test('the blend retains unrounded totals, uses a strict seven-inch threshold, and caps only bar fill', () => {
  const entries = resortTimelineFixture(NOW, { stevenspass: [7.01, .4, .4, .4, 13] });
  const row = timeline(entries).rows[0];
  assert.equal(row.days[0].category, 'heavy');
  assert.equal(row.days[0].blendedIn, 7.01);
  assert.equal(row.days[4].fraction, 1);
  assert.equal(row.days[4].blendedIn, 13);
  assert.equal(row.blocks[0].blendedIn, 21.21);
});

test('Monday includes Sunday night and the comparison subtotal adds the rounded days', () => {
  const board = timeline(mondaySnowfallFixture(), MONDAY_NOW);
  const row = board.rows[0];
  assert.deepEqual(row.days.slice(0, 2).map(day => [day.blendedIn, day.min, day.max]), [[3.7, 3.7, 3.7], [.2, .2, .2]]);
  assert.deepEqual([row.blocks[0].blendedIn, row.blocks[0].min, row.blocks[0].max], [4.3, 4.3, 4.3]);
  const html = renderComparison(board);
  assert.match(html, /Days 1–5 · 4 inches/);
  assert.match(html, /Mon, Nov 30 · 4 inches/);
  assert.match(html, /Tue, Dec 1 · 0 inches/);
  assert.equal(row.days[1].fraction, 0);
  const detail = renderTimelineDetail(board, { resortId: row.resort.id, index: 0 });
  assert.match(detail, /Sun, Nov 29 4:00 PM PT → Mon, Nov 30 4:00 PM PT/);
});

test('every resort uses matching Pacific dates, including the month rollover and DST-day length', () => {
  const result = timeline();
  assert.equal(result.rows.length, 4);
  assert.ok(result.rows.every(row => row.days.length === 15));
  assert.equal(result.days[0].start, Date.parse('2026-11-27T00:00Z'));
  assert.equal(result.days[4].calendarStart, Date.parse('2026-12-01T08:00Z'));
  assert.equal(result.days[1].weekend, true);
  assert.equal(result.days[3].weekend, false);
  const close = Date.parse('2026-10-31T23:00Z'); // Oct 31, 4 pm Pacific
  const first = timeline({}, close - 1).days;
  assert.equal(first[0].calendarStart, Date.parse('2026-10-31T07:00Z'));
  assert.equal(first[1].calendarStart, Date.parse('2026-11-01T07:00Z'));
  assert.equal(first[1].end - first[1].start, 25 * HOUR);
  const atClose = timeline({}, close);
  assert.ok(atClose.rows.every(row => row.days[0].calendarStart === first[1].calendarStart));
  const html = renderComparison(atClose);
  assert.match(html, /data-timeline-date="\d+" data-weekend title="Sun, Nov 1"/);
  assert.doesNotMatch(html, /data-timeline-date="\d+" data-weekend title="Sat, Oct 31"/);
});

test('zero, missing coverage, and stale observations keep separate evidence behind their amounts', () => {
  const entries = resortTimelineFixture();
  entries.stevenspass.data.models.forEach(m => {
    m.points = m.points.filter(p => p.time !== Date.parse('2026-11-30T18:00Z'));
  });
  entries.summitcentral.data.models = [];
  const { rows } = timeline(entries);
  assert.equal(rows[0].days[3].blendedIn, null);
  assert.equal(rows[0].blocks[0].blendedIn, 5);
  assert.equal(rows[0].blocks[0].coveredDays, 4);
  assert.equal(rows[0].blocks[0].category, 'wet');
  assert.equal(rows[0].observation.reading.value, 1);
  assert.equal(rows[1].observation.reading.value, 0);
  assert.equal(rows[2].observation.reading, null);
  assert.equal(rows[2].days[0].blendedIn, null);
  assert.equal(rows[3].observation.reading.state, 'stale');
  assert.equal(rows[3].observation.reading.value, 2);
  const html = renderComparison(timeline(entries));
  assert.match(html, /Days 1–5 · 5 inches · 4 of 5 days available/);
  assert.match(html, /aria-hidden="true">5 <span class="compare-unit">in<\/span>\*<\/span>/);
  assert.doesNotMatch(html, /Daily amounts under|An asterisk marks a subtotal/);
  assert.match(html, /Forecast unavailable/);
  assert.match(html, /data-observation-state="unavailable"[^>]*No usable 24h snow-depth record[^>]*>\s*<span[^>]*>[^<]*<\/span>\s*<span class="timeline-reading-amount" aria-hidden="true">—<\/span>/);
  assert.match(html, /Stale/);
  assert.match(html, /data-available="false"[^>]*aria-label="[^"]*Incomplete snowfall coverage[^"]*"[^>]*>\s*<span[^>]*>\s*<span[^>]*><\/span><span class="timeline-day-value">—<\/span>/);
});

test('snow board colors follow depth gain and the visible note gives the observation time', ctx => {
  ctx.after(() => setDisplayUnits({}));
  const entries = resortTimelineFixture();
  entries.stevenspass.data.morning.station.depthGain24h.value = 7.01;
  entries.crystalmountain.data.morning.station.depthGain24h.value = 7;
  entries.mtbaker.data.morning.station.depthGain24h.value = 0;

  const readings = () => [...renderComparison(timeline(entries)).matchAll(/<div class="timeline-reading"[^>]*>[\s\S]*?<\/div>/g)]
    .map(([markup]) => markup);
  const cells = readings();
  const colors = cells => cells.map(markup => markup.match(/data-observation-accumulation="([^"]*)"/)?.[1]);
  assert.deepEqual(colors(cells), ['heavy', 'snow', 'unavailable', 'none']);
  const notes = cells.flatMap(markup => [...markup.matchAll(/<small[^>]*>([^<]*)<\/small>/g)].map(([, text]) => text));
  assert.deepEqual(notes, ['2p', '2p', '9:30a · Stale']);

  setDisplayUnits({ depth: 'cm' });
  const metric = readings();
  assert.deepEqual(colors(metric), colors(cells));
  assert.match(metric[0], />17\.8054 <span class="compare-unit">cm<\/span>/);
});

test('the 15-day view renders one date axis and localized units at an equivalent bar scale', () => {
  const result = timeline();
  const html = renderComparison(result);
  assert.match(html, /Days 1–5/);
  assert.match(html, /Days 6–10/);
  assert.match(html, /Days 11–15/);
  assert.equal((html.match(/data-timeline-date=/g) || []).length, 15);
  assert.match(html, /4 pm the previous day to 4 pm/);
  assert.match(html, /15 <span class="compare-unit">in<\/span>/);
  assert.match(html, /10 in/);
  assert.match(html, /class="timeline-observed-label">Snow board<\/span>/);
  assert.match(html, /NWAC snow-board accumulation · Brooks · 1 inch · 24h estimate/);
  assert.doesNotMatch(html, /since last clear/);
  try {
    setDisplayLanguage('zh-CN', zh);
    setDisplayUnits({ depth: 'cm' });
    const translated = renderComparison(result);
    assert.match(translated, /第 6 至 10 天/);
    assert.match(translated, /class="timeline-observed-label">测雪板<\/span>/);
    assert.match(translated, /25\.4 厘米/);
    assert.match(translated, /40 <span class="compare-unit">厘米<\/span>/);
    const heights = page => [...page.matchAll(/--timeline-bar-height:([\d.]+)%/g)].map(match => match[1]);
    assert.equal(heights(html).length, 60);
    assert.deepEqual(heights(translated), heights(html));
  } finally {
    setDisplayLanguage('en');
    setDisplayUnits({});
  }
});

test('opening a resort outlook and returning restores the comparison stage', () => {
  const { rows } = timeline(undefined, NOW, { stage: 3 });
  const detail = new URL(rows[1].href, 'https://example.test');
  assert.equal(detail.pathname, '/location/crystalmountain/snow-summary');
  assert.equal(detail.hash, '#live-extended');
  assert.equal(comparisonReturnUrl(detail), '/user/favorites/locations/snow-summary?view=15d&stage=3#live-overnight');
  const onward = forecastDetailUrl(detail, '#live-daily', 'crystalmountain');
  assert.equal(comparisonReturnUrl(onward), comparisonReturnUrl(detail));
  detail.searchParams.set('compareStage', '999');
  assert.equal(comparisonReturnUrl(detail), '/user/favorites/locations/snow-summary?view=15d#live-overnight');
});
