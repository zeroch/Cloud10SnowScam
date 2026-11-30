import { displayLanguage } from './i18n.mjs';

export const HOUR = 3_600_000;
export const COLLECTION_INTERVAL = 6 * HOUR;
export const NWAC_COLLECTION_INTERVAL = HOUR;
export const SNOW_OPEN_HOUR = 8;
export const SNOW_CLOSE_HOUR = 16;
export const ZONE = 'America/Los_Angeles';
const formatter = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

export function localParts(value) {
  return Object.fromEntries(formatter.formatToParts(new Date(value)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

function localInstant(date, hour) {
  const desired = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour);
  let result = desired;
  for (let i = 0; i < 4; i++) {
    const p = localParts(result);
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = desired - represented;
    result += delta;
    if (!delta) break;
  }
  return result;
}

function calendarDate(value, offsetDays) {
  const p = localParts(value);
  return new Date(Date.UTC(p.year, p.month - 1, p.day + offsetDays));
}

function shiftDate(date, offsetDays) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + offsetDays));
}

// Calendar boundaries, rather than 24-hour additions, preserve 23/25-hour
// Pacific dates when daylight-saving time changes.
export function localDayStart(value, offsetDays = 0) {
  return localInstant(calendarDate(value, offsetDays), 0);
}

export function snowfallDayWindow(value, offsetDays = 0) {
  const date = calendarDate(value, offsetDays);
  return {
    calendarStart: localInstant(date, 0),
    start: localInstant(shiftDate(date, -1), SNOW_CLOSE_HOUR),
    daytimeStart: localInstant(date, SNOW_OPEN_HOUR),
    end: localInstant(date, SNOW_CLOSE_HOUR),
  };
}

export function nightWindow(value, offsetDays = 0, { startHour = 18, endHour = 6 } = {}) {
  const date = calendarDate(value, offsetDays);
  return {
    start: localInstant(date, startHour),
    end: localInstant(shiftDate(date, 1), endHour),
  };
}

export function observedNight(value) {
  return nightWindow(value, localParts(value).hour < 18 ? -1 : 0);
}

export function formatTime(value, options = {}) {
  return new Intl.DateTimeFormat(displayLanguage === 'en' ? 'en-US' : displayLanguage, { timeZone: ZONE, hour: 'numeric', minute: '2-digit', ...options }).format(new Date(value));
}

export function formatDate(value, options = {}) {
  return new Intl.DateTimeFormat(displayLanguage === 'en' ? 'en-US' : displayLanguage, { timeZone: ZONE, weekday: 'short', month: 'short', day: 'numeric', ...options }).format(new Date(value));
}

export function isPacificWeekend(value) {
  const { year, month, day } = localParts(value);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday === 0 || weekday === 6;
}
