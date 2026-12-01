import { t, convertWeather, depthNumber, weatherUnit } from '/lib/i18n.mjs';
import { METRICS, snowRange } from '/lib/forecast.mjs';
import { localParts, formatDate, formatTime, SNOW_OPEN_HOUR, SNOW_CLOSE_HOUR } from '/lib/time.mjs';
import { finite } from '/lib/conditions.mjs';
import { escape, amount, linePattern, forecastGapLabel } from './live-view.mjs';

export function metricValue(value, metric) {
  if (!finite(value)) return t('Unavailable');
  if (metric === 'snow') return escape(snowRange({min:value,max:value}));
  const unit = METRICS[metric].unit;
  const displayValue = metric === 'level' ? Math.round(value / 100) * 100 : amount(convertWeather(value, unit), unit === 'in' ? 2 : 0);
  return `${displayValue} ${weatherUnit(unit)}`;
}

export function comparisonReading(line, index, metric) {
  const value = line.values[index], hourly = line.hourlyValues?.[index];
  const covered = line.coveredHours?.[index];
  if (!finite(hourly) || covered === index) return metricValue(value, metric);
  return t('{0} this hour · {1} subtotal · {2}/{3} hours',
    `${depthNumber(hourly)} ${weatherUnit('in')}`, metricValue(value, metric), covered, index);
}

export function drawComparison(container, chart, metric, index, inspect) {
  const spec = METRICS[metric];
  const width = Math.max(260, Math.min(1400, container.clientWidth)), small = width < 600;
  const height = small ? 260 : 300, left = 10, right = 55, top = 25, bottom = 45;
  const plotW = width - left - right, plotH = height - top - bottom;
  const plotValue = value => convertWeather(value, spec.unit);
  const values = chart.lines.flatMap(line => line.values).filter(finite).map(plotValue);
  const rawMin = metric === 'temperature' ? Math.min(...values, plotValue(30)) : 0;
  const rawMax = metric === 'cloud' ? 100 : metric === 'level' ? Math.max(...values, 6000) : metric === 'temperature' ? Math.max(...values, plotValue(40)) : Math.max(...values, plotValue(metric === 'snow' ? 1 : spec.unit === 'in' ? 0.1 : 20));
  const roughStep = (rawMax - rawMin) / 4, magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const niceStep = [1, 2, 2.5, 5, 10].find(factor => factor * magnitude >= roughStep) * magnitude;
  const step = metric === 'snow' ? Math.ceil(niceStep) : niceStep;
  const min = Math.floor(rawMin / step) * step, max = Math.ceil(rawMax / step) * step;
  const ticks = Math.round((max - min) / step);
  const x = i => left + i / (chart.times.length - 1) * plotW;
  const y = value => top + (1 - (value - min) / (max - min || 1)) * plotH;
  let markup = '', coverageMarkers = '';
  for (let i = 0; i < chart.times.length - 1; i++) {
    const h = localParts(chart.times[i]).hour;
    if (h >= SNOW_CLOSE_HOUR || h < SNOW_OPEN_HOUR) markup += `<rect x="${x(i)}" y="${top}" width="${plotW / (chart.times.length - 1) + 0.1}" height="${plotH}" fill="#f3f5f7"/>`;
  }
  for (let i = 0; i <= ticks; i++) {
    const value = min + step * i;
    markup += `<line x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}" stroke="#b6c0ca" stroke-dasharray="3 4"/><text x="${width - right + 8}" y="${y(value) + 4}" fill="#677480" font-size="12">${metric === 'level' ? amount(value / 1000, 1) + 'k' : value.toLocaleString('en-US', { maximumFractionDigits: 4 })}</text>`;
  }
  const tickCount = small ? 2 : 4;
  const showDates = chart.times.length > 7 * 24 + 1;
  for (let i = 0; i <= tickCount; i++) {
    const step = Math.round(i * (chart.times.length - 1) / tickCount);
    const time = chart.times[step];
    const label = showDates ? formatDate(time, { weekday: small ? undefined : 'short' }) : formatTime(time, { weekday: 'short', minute: undefined });
    markup += `<text x="${x(step)}" y="${height - 14}" text-anchor="${i === 0 ? 'start' : i === tickCount ? 'end' : 'middle'}" fill="#677480" font-size="12">${escape(label)}</text>`;
  }
  if (metric === 'level') for (const [i, feet] of (chart.references || []).entries()) markup += `<line x1="${left}" x2="${width - right}" y1="${y(feet)}" y2="${y(feet)}" stroke="${i === 0 ? '#127b83' : '#b5763e'}" stroke-dasharray="8 5"/><text x="${left + 6}" y="${y(feet) - 6}" font-size="11" fill="#677480">${t('{0} ft', feet.toLocaleString())}</text>`;
  for (const line of chart.lines) {
    let path = '', subtotalPath = '', connected = false;
    line.values.forEach((value, i) => {
      if (!finite(value)) { connected = false; return; }
      const cx = x(i), cy = y(plotValue(value));
      const point = `${connected ? 'L' : 'M'}${cx},${cy} `;
      if (line.coveredHours?.[i] < i) {
        subtotalPath += point;
        if (!connected && !finite(line.values[i + 1])) coverageMarkers += `<circle cx="${cx}" cy="${cy}" r="2.5" fill="${line.color}"/>`;
      } else {
        path += point;
      }
      connected = true;
    });
    markup += `<path data-model-line="${line.id}" d="${path}" fill="none" stroke="${line.color}" stroke-width="2.5" stroke-dasharray="${linePattern(line.id)}" stroke-linecap="round"/>`;
    if (subtotalPath) markup += `<path data-model-subtotal="${line.id}" d="${subtotalPath}" fill="none" stroke="${line.color}" stroke-width="2.5" stroke-dasharray="4 3"/>`;
    for (const gap of line.gaps ?? []) {
      const at = gap.afterIndex;
      if (finite(line.values[at])) coverageMarkers += `<circle data-coverage-end="gap" cx="${x(at)}" cy="${y(plotValue(line.values[at]))}" r="4" fill="white" stroke="${line.color}" stroke-width="2"><title>${escape(line.label)} · ${escape(forecastGapLabel(gap, chart.times))}</title></circle>`;
    }
    const last = line.lastAvailableIndex;
    if (last > 0 && last < chart.times.length - 1) coverageMarkers += `<circle data-coverage-end="horizon" cx="${x(last)}" cy="${y(plotValue(line.values[last]))}" r="4" fill="${line.color}"/>`;
  }
  markup += coverageMarkers;
  if (!values.length) markup += `<text x="${left + plotW / 2}" y="${top + plotH / 2}" text-anchor="middle" fill="#677480">${chart.lines.length ? t('No data for this window') : t('Select a model to compare')}</text>`;
  else if (spec.mode === 'cumulative' && chart.lines.every(line => line.values.length === chart.times.length && line.values.every(finite)) && Math.max(...values) === 0) markup += `<text x="${left + plotW / 2}" y="${top + plotH / 2}" text-anchor="middle" fill="#677480">${t('No measurable {0} forecast', metric === 'snow' ? t('snow') : t('precipitation'))}</text>`;
  const title = metric === 'level' ? t('NWS snow-level forecast, independent of selected models') : t('{0} model comparison', t(spec.label));
  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(title)}" aria-describedby="live-chart-caption"><title>${escape(title)}</title>${markup}<text x="${width - right + 8}" y="14" fill="#677480" font-size="12">${weatherUnit(spec.unit)}</text><line class="live-crosshair" x1="${x(index)}" x2="${x(index)}" y1="${top}" y2="${top + plotH}" stroke="#2b3e50" stroke-dasharray="4 4" opacity=".5"/></svg>`;
  const svg = container.querySelector('svg');
  const move = event => {
    const box = svg.getBoundingClientRect();
    inspect(Math.round(Math.max(0, Math.min(1, ((event.clientX - box.left) * width / box.width - left) / plotW)) * (chart.times.length - 1)), event.type === 'click');
  };
  svg.addEventListener('pointermove', move); svg.addEventListener('click', move);
  return value => { const line = svg.querySelector('.live-crosshair'); line.setAttribute('x1', x(value)); line.setAttribute('x2', x(value)); };
}
