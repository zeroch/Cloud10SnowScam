import { MORNING_RESORTS, RESORT, stationUrl } from './config.mjs';
import { finite, round } from './conditions.mjs';
import { fetchText, parseNwac } from './provider-core.mjs';
import { COLLECTION_INTERVAL, HOUR, NWAC_COLLECTION_INTERVAL } from './time.mjs';

const passNames = new Set(Object.values(MORNING_RESORTS).map(item => item.road.passName));
const text = value => typeof value === 'string' ? value.trim().slice(0, 2000) : '';
const MAX_HOURLY_DEPTH_CHANGE_IN = 12;

// The default table has 24 readings. A 24-hour window needs both endpoints.
export const stationHistoryUrl = station => stationUrl(station) + '?range=table&period=48h';

function depthGain(rows, { value, observedAt }) {
  const currentIndex = rows.findIndex(row => row.time === observedAt);
  let minimum = value, previous = value;
  for (let hours = 1; hours <= 24; hours++) {
    const row = rows[currentIndex + hours];
    // One anomalously low reading can dominate the minimum.
    if (row?.time !== observedAt - hours * HOUR || !finite(row.depthIn) ||
        Math.abs(row.depthIn - previous) > MAX_HOURLY_DEPTH_CHANGE_IN) return null;
    minimum = Math.min(minimum, row.depthIn);
    previous = row.depthIn;
  }
  return { value: round(value - minimum, 2), observedAt };
}

export function parseMorningStation(html, station, now, { includeHistory = false } = {}) {
  const [observation] = parseNwac(html, { slug: station.slug, stations: [station] });
  const rows = observation.rows.filter(row => row.time <= now + 5 * 60_000);
  const latest = field => {
    const row = rows.find(row => finite(row[field]));
    return row ? { value: row[field], observedAt: row.time } : null;
  };
  const depth = latest('depthIn'), temperature = latest('temperatureF');
  // Legacy API field for the raw NWAC 24Sno board reading.
  const snowfall24h = observation.hasSnowBoard && !observation.snowBlocked ? latest('boardIn') : null;
  if (!depth && !temperature && !snowfall24h) throw new Error('NWAC station returned no usable measurements');
  const depthGain24h = depth && !observation.snowBlocked ? depthGain(rows, depth) : null;
  const readings = { depth, temperature, snowfall24h, depthGain24h };
  return includeHistory ? { ...readings, stations: [observation] } : readings;
}

export function parseRoadReports(payload) {
  if (!Array.isArray(payload?.features)) throw new Error('Road report response is invalid');
  const result = {};
  for (const feature of payload.features) {
    const row = feature?.attributes || {};
    if (!passNames.has(row.PassName)) continue;
    const directions = [1, 2].map(index => ({ direction: text(row[`TravelDirection${index}`]), message: text(row[`PublicMessage${index}`]) }))
      .filter(item => item.direction && item.message);
    result[row.PassName] = { passName: row.PassName, condition: text(row.RoadCondition), weather: text(row.Weather), directions,
      issuedAt: finite(row.DisplayDate) && row.DisplayDate > 0 ? row.DisplayDate : null };
  }
  return result;
}

const roadsUrl = () => {
  const params = new URLSearchParams({ where: '1=1', outFields: 'OBJECTID,PassName,RoadCondition,Weather,DisplayDate,TravelDirection1,PublicMessage1,TravelDirection2,PublicMessage2', returnGeometry: 'false', f: 'json' });
  return `https://data.wsdot.wa.gov/arcgis/rest/services/TravelInformation/TravelInfoMtPassReports/FeatureServer/0/query?${params}`;
};

export function createMorningSources(store, {
  fetchFn = fetch, now = Date.now, resortIds = Object.keys(MORNING_RESORTS), includeBrooksHistory = false,
} = {}) {
  const stationJobs = new Map(resortIds.map(resortId => {
    const station = MORNING_RESORTS[resortId].station;
    const url = stationUrl(station);
    const includeHistory = includeBrooksHistory && resortId === RESORT.id;
    return [resortId, {
      id: 'nwac', key: `morning-nwac-${station.stid}`, name: `NWAC · ${station.name}`, url,
      interval: NWAC_COLLECTION_INTERVAL,
      load: async timestamp => parseMorningStation(await fetchText(stationHistoryUrl(station), fetchFn, timestamp), station, timestamp, { includeHistory }),
    }];
  }));
  const roadJob = {
    id: 'wsdot', key: 'morning-wsdot', name: 'WSDOT pass reports', url: 'https://wsdot.com/travel/real-time/mountainpasses',
    interval: COLLECTION_INTERVAL,
    load: async timestamp => parseRoadReports(JSON.parse(await fetchText(roadsUrl(), fetchFn, timestamp))),
  };
  const jobs = [...stationJobs.values(), roadJob];

  function readBrooksHistory(timestamp) {
    const { key, interval } = stationJobs.get(RESORT.id);
    const settings = { now: timestamp, minAttemptIntervalMs: interval };
    const latest = store.read(key, interval, settings);
    // Retain the old history until the first shared collection succeeds.
    return latest.data?.stations ? latest : store.read('brooks', interval, settings);
  }

  function read(resortId, timestamp = now()) {
    const stationJob = stationJobs.get(resortId);
    if (!stationJob) throw new Error('Unknown resort');
    const config = MORNING_RESORTS[resortId];
    const outcomes = [stationJob, roadJob].map(job => ({ job, result: store.read(job.key, job.interval, { now: timestamp }) }));
    const [station, roads] = outcomes.map(({ result }) => result.data);
    const road = roads?.[config.road.passName];
    return {
      morning: {
        station: {
          ...config.station,
          snowfall24h: station?.snowfall24h ?? null,
          depth: station?.depth ?? null,
          depthGain24h: station?.depthGain24h ?? null,
          temperature: station?.temperature ?? null,
        },
        road: road ? { ...road, url: config.road.url } : null,
        roadLink: config.road.url,
      },
      sources: outcomes.map(({ job, result }) => ({ id: job.id, name: job.name, url: job.url, status: result.status, fetchedAt: result.fetchedAt, refreshAfterMs: job.interval, error: result.error, snapshotId: result.snapshotId ?? null })),
    };
  }

  async function collect() {
    const timestamp = now();
    return Promise.all(jobs.map(job => store.get(job.key, () => job.load(timestamp), job.interval, {
      now: timestamp, provider: job.id, minAttemptIntervalMs: job.interval,
    })));
  }
  return { read, collect, readBrooksHistory };
}
