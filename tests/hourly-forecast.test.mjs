import test from 'node:test';
import assert from 'node:assert/strict';
import { hourlyForecast } from '../src/hourly-forecast.mjs';
import { RESORTS } from '../src/config.mjs';
import { HOUR } from '../src/time.mjs';

const start = Date.parse('2026-11-28T04:00Z'); // Friday 8 PM at Brooks
function dashboard(at = start) {
  const points = Array.from({ length: 37 }, (_, i) => ({
    time: at + i * HOUR, snowIn: 0, precipIn: 0, temperatureF: 36, windMph: i, cloudPct: i,
  }));
  return {
    resort: RESORTS[0],
    models: [
      { id: 'gfs_global', points: points.map(p => ({ ...p, snowIn: 10, windMph: 95 })) },
      { id: 'ecmwf_ifs025', points },
    ],
  };
}

test('ECMWF amounts end each displayed hour while temperature, wind and cloud start it', () => {
  const data = dashboard();
  const points = data.models[1].points;
  points[0].snowIn = 9;
  points[0].temperatureF = -4.5;
  points[1].temperatureF = 0;
  points[1].snowIn = 0.08;
  points[36].snowIn = 1.25;
  const { hours, totalSnowIn } = hourlyForecast(data, start - 31 * 60_000);
  assert.equal(hours.length, 36);
  assert.deepEqual(hours.map(h => h.time), Array.from({ length: 36 }, (_, i) => start + i * HOUR));
  assert.deepEqual(hours.slice(0, 2).map(h => [h.snowIn, h.windMph, h.cloudPct]), [[0.08, 0, 0], [0, 1, 1]]);
  assert.deepEqual(hours.slice(0, 2).map(h => h.temperatureF), [-4.5, 0]);
  assert.equal(hours.at(-1).snowIn, 1.25);
  assert.equal(totalSnowIn, 1.33);
  assert.equal(hourlyForecast(data, start).hours[0].time, start);
});

test('missing coverage stays independent by field and model', () => {
  const data = dashboard();
  assert.equal(hourlyForecast(data, start).totalSnowIn, 0);
  data.models[1].points[1].windMph = null;
  data.models[1].points[1].temperatureF = null;
  data.models[1].points[3].snowIn = null;
  let result = hourlyForecast(data, start);
  assert.equal(result.hours[1].windMph, null);
  assert.equal(result.hours[1].temperatureF, null);
  assert.equal(result.hours[1].cloudPct, 1);
  assert.equal(result.hours[2].snowIn, null);
  assert.equal(result.totalSnowIn, null);
  data.models.pop();
  result = hourlyForecast(data, start);
  assert.ok(result.hours.every(h => h.temperatureF === null));
  assert.ok(result.hours.every(h => h.snowIn === null && h.windMph === null && h.weather === 'unknown'));
});

test('estimated snow-level bands use whole feet relative to each resort', () => {
  const offsets = [-2001, -2000, -1999, -301, -300, 0, 100, 300, 301];
  const points = offsets.map((offset, i) => ({
    time: start + i * HOUR,
    wetBulbF: 32.9 + (offset + 0.01) * 1.8 * 0.0065 * 0.3048,
  }));
  const models = [{ id: 'ecmwf_ifs025', points }, { id: 'gfs_hrrr', points }];
  for (const resort of RESORTS) {
    const { hours } = hourlyForecast({ resort, models }, start);
    assert.deepEqual(hours.slice(0, 10).map(h => h.estimatedLevelBand),
      ['blue', 'blue', 'neutral', 'neutral', 'purple', 'purple', 'purple', 'purple', 'green', 'missing']);
  }
});

test('estimated snow level blends matching HRRR and IFS hours at each resort forecast elevation', () => {
  const data = dashboard();
  [27.9, 32.9, 36.9, null, 0, 30].forEach((wetBulbF, i) => { data.models[1].points[i].wetBulbF = wetBulbF; });
  data.models.push({
    id: 'gfs_hrrr',
    points: [[0, 37.9], [1, 36.9], [3, 30], [4, 0], [5, NaN]]
      .map(([i, wetBulbF]) => ({ time: start + i * HOUR, wetBulbF })),
  });
  for (const resort of RESORTS) {
    const { hours } = hourlyForecast({ ...data, resort }, start);
    assert.deepEqual(hours.slice(0, 6).map(h => h.estimatedSnowLevelFt),
      [resort.elevationFt, resort.elevationFt + 600, null, null, 0, null]);
    assert.deepEqual(hours.slice(0, 6).map(h => h.estimatedLevelBand),
      ['purple', 'green', 'missing', 'missing', 'blue', 'missing']);
  }
});

test('weather uses the stored precipitation phase first and distinguishes day, night and gaps', () => {
  const data = dashboard();
  const points = data.models[1].points;
  points[1].snowIn = 1;
  points[2].precipIn = 0.1;
  points[2].temperatureF = 31;
  points[3].precipIn = 0.1;
  points[4].precipIn = null;
  points[4].cloudPct = 95;
  points[5].cloudPct = 70;
  points[6].cloudPct = 40;
  points[7].cloudPct = 0;
  points[8].cloudPct = 20;
  points[14].cloudPct = 40; // 10 AM Saturday
  points[15].cloudPct = 10;
  points[16].cloudPct = 0;
  const { hours } = hourlyForecast(data, start);
  assert.deepEqual(hours.slice(0, 9).map(h => h.weather),
    ['snow', 'rain', 'precipitation', 'unknown', 'cloudy', 'mostly-cloudy', 'partly-cloudy-night', 'clear', 'mostly-clear']);
  assert.deepEqual(hours.slice(14, 17).map(h => h.weather), ['partly-cloudy-day', 'mostly-sunny', 'sunny']);
});
