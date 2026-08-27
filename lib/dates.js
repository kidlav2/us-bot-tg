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

module.exports = {
  todayISO,
  formatHumanDate,
  emptyToNull,
  filterWindow,
  parseEnglishDate,
};
