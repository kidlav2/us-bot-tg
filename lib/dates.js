const MONTHS_RU = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

const MONTHS_EN = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function pad(value) {
  return String(value).padStart(2, '0');
}

function todayISO() {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function formatHumanDate(value) {
  if (!value) return 'не указана';
  const [year, month, day] = String(value).split('-');
  const monthName = MONTHS_RU[Number(month) - 1];
  if (!year || !monthName || !day) return value;
  return `${Number(day)} ${monthName} ${year}`;
}

/** Show instant in consulate-local time (not server UTC). */
function formatDateTime(value, timeZone = 'America/Vancouver') {
  if (!value) return 'ещё не проверял';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  const text = date.toLocaleString('ru-RU', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const shortTz = timeZone === 'America/Vancouver'
    ? 'Ванкувер'
    : timeZone === 'America/Toronto'
      ? 'Торонто'
      : timeZone;

  return `${text} (${shortTz})`;
}

function parseEnglishDate(text) {
  if (!text) return null;
  const normalized = String(text).replace(/\s+/g, ' ').trim();
  const match = normalized.match(
    /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})|([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/
  );
  if (!match) return null;

  let day;
  let monthName;
  let year;
  if (match[1]) {
    day = Number(match[1]);
    monthName = match[2];
    year = Number(match[3]);
  } else {
    monthName = match[4];
    day = Number(match[5]);
    year = Number(match[6]);
  }

  const month = MONTHS_EN[monthName.toLowerCase()];
  if (!month || !day || !year) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Strict YYYY-MM-DD check — string date comparisons are only safe in this shape. */
function isIsoDate(value) {
  const text = String(value || '');
  if (!ISO_DATE_RE.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

function emptyToNull(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text || text === '-' || text.toLowerCase() === 'пропустить') return null;
  if (text.toLowerCase() === 'сегодня') return todayISO();
  return text;
}

function filterWindow(dates, { minDate, maxDate, currentDate } = {}) {
  return (dates || [])
    .filter((date) => {
      if (currentDate && date >= currentDate) return false;
      if (minDate && date < minDate) return false;
      if (maxDate && date > maxDate) return false;
      return true;
    })
    .sort();
}

/** Canada AIS facility IDs → city + IANA timezone */
const CA_FACILITIES = {
  89: { name: 'Calgary', timeZone: 'America/Edmonton' },
  90: { name: 'Halifax', timeZone: 'America/Halifax' },
  91: { name: 'Montreal', timeZone: 'America/Toronto' },
  92: { name: 'Ottawa', timeZone: 'America/Toronto' },
  93: { name: 'Quebec City', timeZone: 'America/Toronto' },
  94: { name: 'Toronto', timeZone: 'America/Toronto' },
  95: { name: 'Vancouver', timeZone: 'America/Vancouver' },
};

function facilityInfo(facilityId) {
  const id = String(facilityId || '').trim();
  return CA_FACILITIES[id] || null;
}

function parseHHMM(value, fallback) {
  const text = String(value || fallback);
  const match = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return `${pad(hour)}:${pad(minute)}`;
}

function resolveWorkSchedule(config = {}) {
  const enabledRaw = config.WORK_HOURS_ENABLED ?? process.env.WORK_HOURS_ENABLED ?? 'true';
  const enabled = !['0', 'false', 'no', 'off'].includes(String(enabledRaw).toLowerCase());

  const facility = facilityInfo(config.FACILITY_ID || config.facilityId);
  const timeZone =
    config.WORK_TZ ||
    process.env.WORK_TZ ||
    facility?.timeZone ||
    'America/Vancouver';

  const start = parseHHMM(config.WORK_START || process.env.WORK_START, '06:00');
  const end = parseHHMM(config.WORK_END || process.env.WORK_END, '23:30');
  const daysRaw = config.WORK_DAYS || process.env.WORK_DAYS || '1,2,3,4,5,6,0';
  const days = String(daysRaw)
    .split(',')
    .map((d) => Number(d.trim()))
    .filter((d) => d >= 0 && d <= 6);

  return {
    enabled,
    timeZone,
    start,
    end,
    days: days.length ? days : [1, 2, 3, 4, 5],
    facilityName: facility?.name || null,
  };
}

function zonedDateParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
  );
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    weekday: weekdayMap[parts.weekday],
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    minutesOfDay: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

function hhmmToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function isWithinWorkHours(schedule, now = new Date()) {
  if (!schedule?.enabled) return true;
  const parts = zonedDateParts(now, schedule.timeZone);
  if (!schedule.days.includes(parts.weekday)) return false;
  const start = hhmmToMinutes(schedule.start);
  const end = hhmmToMinutes(schedule.end);
  return parts.minutesOfDay >= start && parts.minutesOfDay < end;
}

/** Sleep until next work window opens (ms). Min 30s so loop stays responsive. */
function msUntilNextWorkOpen(schedule, now = new Date()) {
  if (!schedule?.enabled || isWithinWorkHours(schedule, now)) return 0;

  // Probe forward in 15-minute steps up to 8 days, then binary-search the open edge.
  for (let step = 1; step <= 8 * 24 * 4; step += 1) {
    const candidate = new Date(now.getTime() + step * 15 * 60 * 1000);
    if (!isWithinWorkHours(schedule, candidate)) continue;

    let lo = now.getTime();
    let hi = candidate.getTime();
    while (hi - lo > 30_000) {
      const mid = Math.floor((lo + hi) / 2);
      if (isWithinWorkHours(schedule, new Date(mid))) hi = mid;
      else lo = mid;
    }
    return Math.max(30_000, hi - now.getTime());
  }

  return 60 * 60 * 1000;
}

function workHoursLabel(schedule) {
  if (!schedule?.enabled) return 'без ограничений по времени';
  const place = schedule.facilityName ? ` (${schedule.facilityName})` : '';
  const daySet = new Set(schedule.days);
  const days =
    daySet.size >= 7
      ? 'каждый день'
      : daySet.has(0) && daySet.has(6) && daySet.size === 7
        ? 'каждый день'
        : daySet.has(6) || daySet.has(0)
          ? 'пн–вс'
          : 'пн–пт';
  return `${days} ${schedule.start}–${schedule.end}${place}, ${schedule.timeZone}`;
}

module.exports = {
  todayISO,
  isIsoDate,
  formatHumanDate,
  formatDateTime,
  emptyToNull,
  filterWindow,
  parseEnglishDate,
  CA_FACILITIES,
  facilityInfo,
  resolveWorkSchedule,
  isWithinWorkHours,
  msUntilNextWorkOpen,
  workHoursLabel,
};
