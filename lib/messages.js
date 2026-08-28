const { formatHumanDate, formatDateTime, facilityInfo, resolveWorkSchedule, workHoursLabel } = require('./dates');

function classifyError(err) {
  const raw = err && err.message ? err.message : String(err || '');
  const text = raw.toLowerCase();

  if (
    text.includes('maximum allowable') ||
    text.includes('maximum number of') && text.includes('reschedule') ||
    text.includes('operation prohibited')
  ) {
    return {
      code: 'no_attempts',
      fatal: true,
      text: 'Лимит переносов исчерпан — больше нельзя менять дату. Нужно идти на текущую запись.',
    };
  }

  if (text.includes('login_invalid') || text.includes('invalid email or password')) {
    return {
      code: 'login_invalid',
      fatal: false,
      text: 'Сайт не принял вход. Иногда так бывает при перегрузке — если повторится много раз, проверь почту и пароль.',
    };
  }

  if (
    text.includes('login_required') ||
    text.includes('sign in') ||
    text.includes('sign up')
  ) {
    return {
      code: 'login_required',
      fatal: false,
      text: 'Сессия на сайте слетела — войду заново и продолжу.',
    };
  }

  if (text.includes('country_invalid')) {
    return {
      code: 'country',
      fatal: true,
      text: 'Не открылся сайт записи. Проверь код страны — для Канады это ca.',
    };
  }

  if (text.includes('schedule_invalid')) {
    return {
      code: 'schedule',
      fatal: true,
      text: 'Вошёл, но не нашёл эту запись. Проверь номер записи.',
    };
  }

  if (text.includes('facility_invalid') || text.includes('bad_request') || text.includes('bad request')) {
    return {
      code: 'facility',
      fatal: true,
      text: 'Запись нашлась, но консульство не то. Проверь номер консульства.',
    };
  }

  if (
    text.includes('calendar_busy') ||
    text.includes('calendar_not_found') ||
    text.includes('не отдал календарь') ||
    text.includes('календарь не открылся') ||
    text.includes('unexpected token') ||
    text.includes('not json') ||
    text.includes('404')
  ) {
    return {
      code: 'calendar',
      fatal: false,
      text: 'Сайт не отдал календарь — так бывает после частых запросов или временного сбоя.',
    };
  }

  if (
    text.includes('econnreset') ||
    text.includes('etimedout') ||
    text.includes('econnrefused') ||
    text.includes('fetch failed') ||
    text.includes('network') ||
    text.includes('socket')
  ) {
    return {
      code: 'network',
      fatal: false,
      text: 'Сеть или сайт временно недоступны.',
    };
  }

  return {
    code: 'unknown',
    fatal: false,
    text: /[А-Яа-яЁё]/.test(raw) ? raw : `Что-то пошло не так: ${raw}`,
  };
}

function isFatalError(err, softFailCount = 0) {
  const classified = classifyError(err);
  if (classified.fatal) return true;
  // Wrong password / blocked login: stop after several soft tries.
  if (classified.code === 'login_invalid' && softFailCount >= 6) return true;
  return false;
}

function softRetryMessage(classified, waitSec) {
  const minutes = Math.max(1, Math.round(waitSec / 60));
  return [
    'Сайт сейчас капризничает — слежение не останавливаю.',
    '',
    `Что случилось: ${classified.text}`,
    `Подожду ~${minutes} мин и попробую снова.`,
  ].join('\n');
}

function rescheduleBlockedMessage(remaining, max) {
  return [
    'Слежение остановил — переносы больше недоступны.',
    '',
    remaining != null && max != null
      ? `Попыток переноса: ${remaining} из ${max}.`
      : 'AIS больше не даёт менять дату.',
    '',
    'Иди на текущую запись в консульство. Иначе можно потерять оплату MRV.',
    'Больше не буду трогать эту анкету, пока сам не запустишь снова (но сайт всё равно не даст).',
  ].join('\n');
}

function errorStopMessage(classified) {
  return [
    'Слежение остановил из‑за ошибки.',
    '',
    `Что случилось: ${classified.text}`,
    classified.code ? `Код: ${classified.code}` : null,
    '',
    'Проверь данные этого человека или сайт записи, потом запусти снова.',
  ].filter(Boolean).join('\n');
}

function attemptsLabel(remaining, max) {
  if (remaining == null) return null;
  if (max != null) return `Попыток переноса осталось: ${remaining} из ${max}`;
  return `Попыток переноса осталось: ${remaining}`;
}

function windowLabel(config) {
  return `${formatHumanDate(config.MIN_DATE)} — ${formatHumanDate(config.MAX_DATE || config.TARGET_DATE)}`;
}

function personTitle(person) {
  if (!person) return 'Человек';
  return person.username ? `${person.name} (@${person.username})` : person.name;
}

function welcomeAdminMessage(people) {
  const lines = [
    'Привет. Здесь записи на визу для тебя и семьи.',
    'У каждого человека своя запись и свой перенос.',
    '',
    'Открой «Люди» → выбери запись.',
    'Там статус, запуск и «Управление» для настроек.',
  ];

  if (!people.length) {
    lines.push('', 'Пока записей нет — зайди в «Люди» и нажми «Добавить».');
  } else {
    lines.push('', `Записей: ${people.length}`);
  }

  return lines.join('\n');
}

function welcomeMemberMessage(person, config, status, running) {
  return [
    `Привет, ${person.name}.`,
    'Тебя добавили к записи на визу. Тебе доступен только статус — настройки меняет владелец бота.',
    '',
    statusMessage(person, config, status, running),
  ].join('\n');
}

function viewerInviteMessage(person, config, status, running) {
  return [
    `Привет! Тебя добавили к записи «${person.name}».`,
    'Теперь здесь можно смотреть статус. Настройки меняет только владелец бота.',
    '',
    statusMessage(person, config, status, running),
  ].join('\n');
}

function waitingAccessMessage() {
  return [
    'Привет. Пока доступа нет.',
    'Когда тебя добавят по нику — я напишу сюда сам.',
  ].join('\n');
}

function statusMessage(person, config, status, running) {
  const title = personTitle(person);

  if (!config) {
    return `${title}\nДанных записи ещё нет. Владелец должен заполнить настройку.`;
  }

  const facility = facilityInfo(config.FACILITY_ID);
  const work = resolveWorkSchedule(config);
  const lastCheck = formatDateTime(status.lastCheckAt, work.timeZone);
  const desired = Boolean(status.running);
  const alive = Boolean(running);

  const lines = [
    title,
    desired && alive
      ? 'Сейчас слежу за датами.'
      : desired && !alive
        ? 'Слежение включено, процесс сейчас поднимаю / перезапускаю.'
        : 'Сейчас не слежу.',
    facility ? `Консульство: ${facility.name}` : null,
    `Ищу слоты: ${windowLabel(config)}`,
    `Текущая запись: ${formatHumanDate(status.currentBookedDate || config.CURRENT_DATE)}`,
    attemptsLabel(status.remainingAttempts ?? config.RESCHEDULE_REMAINING, status.maxAttempts ?? config.RESCHEDULE_MAX),
    `Окно проверок: ${workHoursLabel(work)}.`,
    'В окне — каждые 2 минуты; ночью и в выходные сплю, утром продолжаю сам.',
    '',
    `Последний раз смотрел: ${lastCheck}`,
    `Что увидел: ${status.lastResult || 'пока ничего'}`,
  ];

  if (status.lastBooked) {
    lines.push(`Последний перенос: ${formatHumanDate(status.lastBooked)}`);
  }

  if (status.lastError) {
    lines.push(`Проблема: ${classifyError({ message: status.lastError }).text}`);
  }

  return lines.filter((line) => line != null).join('\n');
}

function checkResultMessage(person, result, config) {
  const windowDates = result.inWindow || [];
  const allDates = result.dates || [];
  const from = formatHumanDate(result.minDate || config.MIN_DATE);
  const to = formatHumanDate(result.maxDate || config.MAX_DATE || config.TARGET_DATE);
  const current = formatHumanDate(result.currentDate || config.CURRENT_DATE);

  const header = [
    personTitle(person),
    result.previousDate
      ? `Вход прошёл. На сайте запись стоит на ${current} — обновил у себя (раньше было ${formatHumanDate(result.previousDate)}).`
      : result.dateFromSite
        ? `Вход прошёл. На сайте сейчас запись на ${current}.`
        : 'Вход прошёл, календарь открылся.',
    attemptsLabel(result.remainingAttempts, result.maxAttempts),
  ].filter(Boolean).join('\n');

  if (windowDates.length) {
    return [
      header,
      '',
      `В нужном промежутке (${from} — ${to}) есть даты:`,
      windowDates.slice(0, 10).map((date) => `• ${formatHumanDate(date)}`).join('\n'),
      '',
      'Если включишь слежение, перенесу запись и на этом остановлюсь.',
    ].join('\n');
  }

  const extra = allDates.length
    ? `\nНа сайте есть более поздние даты, но они уже после ${to} — их я не беру.`
    : '';

  return [
    header,
    '',
    `В нужном промежутке (${from} — ${to}) свободных дат пока нет.${extra}`,
    '',
    'Можно запустить слежение — буду проверять каждые 2 минуты.',
  ].join('\n');
}

module.exports = {
  classifyError,
  isFatalError,
  softRetryMessage,
  windowLabel,
  attemptsLabel,
  personTitle,
  welcomeAdminMessage,
  welcomeMemberMessage,
  viewerInviteMessage,
  waitingAccessMessage,
  statusMessage,
  checkResultMessage,
  errorStopMessage,
  rescheduleBlockedMessage,
};
