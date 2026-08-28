import { createRequire } from 'module';
import { Bot } from './us-visa-bot/src/lib/bot.js';

const require = createRequire(import.meta.url);
const store = require('./lib/store.js');
const {
  todayISO,
  emptyToNull,
  filterWindow,
  formatHumanDate,
  resolveWorkSchedule,
  isWithinWorkHours,
  msUntilNextWorkOpen,
  workHoursLabel,
  facilityInfo,
} = require('./lib/dates.js');
const { classifyError, isFatalError, softRetryMessage, attemptsLabel, errorStopMessage, rescheduleBlockedMessage } = require('./lib/messages.js');

const ONCE = process.argv.includes('--once');
const PERSON_ID = process.env.PERSON_ID || process.env.PROFILE_ID || '';
const CHECK_INTERVAL_SEC = Number(process.env.REFRESH_DELAY || 120);

store.seedConfigFromVisaEnv();

function requirePersonId() {
  if (!PERSON_ID) {
    throw new Error('Не выбран человек для проверки. Открой бота и выбери профиль.');
  }
  return PERSON_ID;
}

function loadVisaConfig() {
  const personId = requirePersonId();
  const saved = store.getConfig(personId) || {};
  const minDate = emptyToNull(process.env.MIN_DATE || saved.MIN_DATE) || todayISO();
  const maxDate = emptyToNull(
    process.env.MAX_DATE || saved.MAX_DATE || process.env.TARGET_DATE || saved.TARGET_DATE
  );

  const config = {
    personId,
    email: process.env.EMAIL || saved.EMAIL,
    password: process.env.PASSWORD || saved.PASSWORD,
    countryCode: (process.env.COUNTRY_CODE || saved.COUNTRY_CODE || '').toLowerCase(),
    scheduleId: process.env.SCHEDULE_ID || saved.SCHEDULE_ID,
    facilityId: String(process.env.FACILITY_ID || saved.FACILITY_ID || ''),
    refreshDelay: CHECK_INTERVAL_SEC,
    currentDate: emptyToNull(process.env.CURRENT_DATE || saved.CURRENT_DATE),
    remainingAttempts: saved.RESCHEDULE_REMAINING ?? null,
    maxAttempts: saved.RESCHEDULE_MAX ?? null,
    minDate,
    maxDate,
  };

  const missing = ['email', 'password', 'countryCode'].filter((key) => !config[key]);
  if (missing.length) {
    throw new Error('Нужны почта, пароль и код страны. Открой Настройку для этого человека.');
  }

  if (config.maxDate && config.minDate > config.maxDate) {
    throw new Error('Дата «с» позже даты «по». Проверь промежуток поиска.');
  }

  return config;
}

function personLabel() {
  const person = store.getPerson(PERSON_ID);
  return person?.name || 'человек';
}

function persistCurrentDate(config, currentDate) {
  if (!currentDate) return;
  config.currentDate = currentDate;
  const saved = store.getConfig(config.personId) || {};
  store.setConfig(config.personId, { ...saved, CURRENT_DATE: currentDate });
}

function persistAttempts(config, remaining, max) {
  if (remaining == null && max == null) return;
  if (remaining != null) config.remainingAttempts = remaining;
  if (max != null) config.maxAttempts = max;
  const saved = store.getConfig(config.personId) || {};
  store.setConfig(config.personId, {
    ...saved,
    ...(remaining != null ? { RESCHEDULE_REMAINING: remaining } : {}),
    ...(max != null ? { RESCHEDULE_MAX: max } : {}),
  });
}

function notifyChatIds() {
  const ids = new Set();
  const adminId = process.env.TELEGRAM_CHAT_ID || store.getAdminId();
  if (adminId) ids.add(String(adminId));

  const person = store.getPerson(PERSON_ID);
  if (person?.telegramId) ids.add(String(person.telegramId));

  return [...ids];
}

async function notify(text) {
  const token = process.env.BOT_TOKEN;
  if (!token || String(token).includes('ABC-DEF')) return;

  const labeled = `👤 ${personLabel()}\n${text}`;
  for (const chatId of notifyChatIds()) {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: labeled }),
    });
    if (!response.ok) {
      const body = await response.text();
      console.error('Telegram notify failed:', chatId, response.status, body);
    }
  }
}

async function syncAccount(bot, config, headers, { refresh = false } = {}) {
  const account = await bot.client.getAccountInfo(headers, config.scheduleId, { refresh });

  if (account.scheduleId && !config.scheduleId) {
    config.scheduleId = account.scheduleId;
    const saved = store.getConfig(config.personId) || {};
    store.setConfig(config.personId, { ...saved, SCHEDULE_ID: account.scheduleId });
  }

  const previousDate = config.currentDate;

  if (account.currentDate) {
    persistCurrentDate(config, account.currentDate);
  }

  persistAttempts(config, account.remainingAttempts, account.maxAttempts);

  if (!config.scheduleId) {
    throw new Error('SCHEDULE_INVALID');
  }
  if (!config.facilityId) {
    throw new Error('FACILITY_INVALID');
  }

  return {
    ...account,
    previousDate,
    dateChanged: Boolean(account.currentDate && previousDate && account.currentDate !== previousDate),
  };
}

async function collectDates(bot, config, headers) {
  const dates = await bot.client.checkAvailableDate(
    headers,
    config.scheduleId,
    config.facilityId
  );
  return Array.isArray(dates) ? dates : [];
}

async function collectDatesWithRetry(bot, config, headers) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await collectDates(bot, config, headers);
    } catch (err) {
      lastErr = err;
      const code = err && err.message;
      if (code !== 'CALENDAR_BUSY' && code !== 'CALENDAR_NOT_FOUND' && code !== 'LOGIN_REQUIRED') {
        throw err;
      }
      if (attempt === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
    }
  }
  throw lastErr;
}

async function initializeWithRetry(bot, { attempts = 4 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await bot.initialize();
    } catch (err) {
      lastErr = err;
      const code = String(err?.message || '');
      if (code !== 'LOGIN_INVALID' && code !== 'LOGIN_REQUIRED') throw err;
      if (attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, 4000 * attempt));
    }
  }
  throw lastErr;
}

async function refreshAttempts(bot, config, headers) {
  try {
    const limit = await bot.client.getRescheduleLimit(headers, config.scheduleId);
    persistAttempts(config, limit.remaining, limit.max);
    return limit;
  } catch (err) {
    const classified = classifyError(err);
    if (classified.code === 'no_attempts') {
      return { remaining: 0, max: config.maxAttempts ?? 3 };
    }
    console.error('Could not refresh reschedule attempts:', err.message);
    return {
      remaining: config.remainingAttempts ?? null,
      max: config.maxAttempts ?? null,
    };
  }
}

function pickDate(dates, config, currentBookedDate) {
  const inWindow = filterWindow(dates, {
    minDate: config.minDate,
    maxDate: config.maxDate,
    currentDate: currentBookedDate,
  });
  return { inWindow, availableDate: inWindow[0] || null };
}

async function stopIfNoAttempts(config, remainingAttempts, maxAttempts, checksCount) {
  if (remainingAttempts == null) return false;
  if (Number(remainingAttempts) > 0) return false;

  store.setStatus(config.personId, {
    running: false,
    pid: null,
    lastCheckAt: new Date().toISOString(),
    lastResult: 'остановился — попыток переноса не осталось',
    remainingAttempts: 0,
    maxAttempts,
    checksCount,
    lastError: null,
    stoppedAt: new Date().toISOString(),
  });
  await notify(rescheduleBlockedMessage(0, maxAttempts));
  process.exit(0);
  return true;
}

async function verifyOnce() {
  const originalLog = console.log;
  console.log = (...args) => console.error(...args);

  try {
    const config = loadVisaConfig();
    const bot = new Bot(config, { dryRun: true });
    const headers = await initializeWithRetry(bot);
    const account = await syncAccount(bot, config, headers);
    const dates = await collectDatesWithRetry(bot, config, headers);
    const attempts = await refreshAttempts(bot, config, headers);
    const { inWindow } = pickDate(dates, config, config.currentDate);

    const result = {
      ok: true,
      personId: config.personId,
      dates,
      inWindow,
      currentDate: config.currentDate,
      previousDate: account.dateChanged ? account.previousDate : null,
      dateFromSite: Boolean(account.currentDate),
      minDate: config.minDate,
      maxDate: config.maxDate,
      countryCode: config.countryCode,
      remainingAttempts: attempts.remaining,
      maxAttempts: attempts.max,
    };

    store.setStatus(config.personId, {
      lastCheckAt: new Date().toISOString(),
      lastResult: inWindow.length
        ? `в нужном промежутке: ${inWindow.slice(0, 5).join(', ')}`
        : 'в нужном промежутке дат нет',
      lastDates: inWindow,
      currentBookedDate: config.currentDate,
      remainingAttempts: attempts.remaining,
      maxAttempts: attempts.max,
      lastError: null,
    });

    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (err) {
    const classified = classifyError(err);
    const result = {
      ok: false,
      error: classified.text,
      code: classified.code,
      personId: PERSON_ID || null,
    };
    if (PERSON_ID) {
      store.setStatus(PERSON_ID, {
        lastCheckAt: new Date().toISOString(),
        lastResult: 'не получилось проверить',
        lastError: classified.text,
      });
    }
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = 1;
  } finally {
    console.log = originalLog;
  }
}

async function runLoop() {
  const config = loadVisaConfig();
  const bot = new Bot(config, { dryRun: false });
  let currentBookedDate = config.currentDate;
  let remainingAttempts = config.remainingAttempts ?? null;
  let maxAttempts = config.maxAttempts ?? null;
  let sessionHeaders = null;
  let checksCount = store.getStatus(config.personId).checksCount || 0;
  let firstCheck = true;
  let sleepingNotified = false;
  let softFailCount = 0;
  let softNotified = false;
  const windowText = `${formatHumanDate(config.minDate)} — ${formatHumanDate(config.maxDate)}`;
  const workSchedule = resolveWorkSchedule({
    ...config,
    FACILITY_ID: config.facilityId,
  });
  const facility = facilityInfo(config.facilityId);
  const placeText = facility ? facility.name : `facility ${config.facilityId}`;

  store.setStatus(config.personId, {
    running: true,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    stoppedAt: null,
    currentBookedDate,
    remainingAttempts,
    maxAttempts,
    lastError: null,
  });

  await notify(
    [
      `Начал следить за датами (${placeText}).`,
      `Ищу слоты с ${windowText}.`,
      `Окно проверок: ${workHoursLabel(workSchedule)}.`,
      'В это время проверяю каждые 2 минуты; ночью и в выходные сплю.',
      attemptsLabel(remainingAttempts, maxAttempts),
    ].filter(Boolean).join('\n')
  );

  while (true) {
    try {
      if (!isWithinWorkHours(workSchedule)) {
        const waitMs = Math.min(msUntilNextWorkOpen(workSchedule), 30 * 60 * 1000);
        const wakeAt = new Date(Date.now() + waitMs);
        store.setStatus(config.personId, {
          running: true,
          pid: process.pid,
          lastResult: `вне часов работы консульства — сплю до ~${wakeAt.toLocaleString('ru-RU', { timeZone: workSchedule.timeZone })} (${workSchedule.timeZone})`,
          lastCheckAt: new Date().toISOString(),
        });
        if (!sleepingNotified) {
          await notify(
            [
              `Сейчас вне рабочего окна (${workHoursLabel(workSchedule)}).`,
              'Ночью/в выходные не дергаю сайт — продолжу сам, когда окно откроется.',
            ].join('\n')
          );
          sleepingNotified = true;
        }
        // Drop session so morning login is fresh.
        sessionHeaders = null;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      sleepingNotified = false;

      if (!sessionHeaders) {
        sessionHeaders = await initializeWithRetry(bot);
      }

      const account = await syncAccount(bot, config, sessionHeaders, { refresh: true });
      if (account.currentDate) currentBookedDate = account.currentDate;
      if (account.dateChanged) {
        await notify(
          [
            `На сайте запись уже ${formatHumanDate(account.currentDate)}, а у меня было ${formatHumanDate(account.previousDate)}.`,
            'Похоже, перенос сделали снаружи (расширение в браузере или вручную) — я не трогал эту дату.',
            'Дальше смотрю актуальную дату с сайта.',
          ].join('\n')
        );
      }
      if (!currentBookedDate) {
        throw new Error('На сайте не нашёл текущую дату записи. Открой Настройку для этого человека.');
      }

      const dates = await collectDatesWithRetry(bot, config, sessionHeaders);
      const attempts = await refreshAttempts(bot, config, sessionHeaders);
      if (attempts.remaining != null) remainingAttempts = attempts.remaining;
      if (attempts.max != null) maxAttempts = attempts.max;
      await stopIfNoAttempts(config, remainingAttempts, maxAttempts, checksCount);
      checksCount += 1;

      if (softFailCount > 0 && softNotified) {
        await notify('Сайт снова отвечает — продолжаю слежение.');
      }
      softFailCount = 0;
      softNotified = false;
      const { inWindow, availableDate } = pickDate(dates, config, currentBookedDate);
      let lastResult = inWindow.length
        ? `в нужном промежутке: ${inWindow.slice(0, 5).join(', ')}`
        : 'в нужном промежутке дат нет';

      if (availableDate) {
        if (remainingAttempts === 0) {
          lastResult = `нашёл ${availableDate}, но попыток переноса не осталось`;
          if (firstCheck) {
            await notify(
              `Нашёл дату ${formatHumanDate(availableDate)}, но попыток переноса не осталось — запись не трогаю.`
            );
          }
        } else {
          const booked = await bot.bookAppointment(sessionHeaders, availableDate);
          if (booked) {
            if (remainingAttempts != null) remainingAttempts = Math.max(0, remainingAttempts - 1);
            persistCurrentDate(config, availableDate);
            persistAttempts(config, remainingAttempts, maxAttempts);
            store.setStatus(config.personId, {
              running: false,
              pid: null,
              lastCheckAt: new Date().toISOString(),
              lastResult: `перенёс на ${availableDate} и остановился`,
              lastDates: inWindow,
              currentBookedDate: availableDate,
              remainingAttempts,
              maxAttempts,
              checksCount,
              lastBooked: availableDate,
              lastError: null,
              stoppedAt: new Date().toISOString(),
            });
            await notify(
              [
                `Нашёл дату в нужном промежутке и перенёс запись на ${formatHumanDate(availableDate)}.`,
                attemptsLabel(remainingAttempts, maxAttempts),
                'Больше не слежу. Если нужно искать ещё раньше — запусти снова.',
              ].filter(Boolean).join('\n')
            );
            process.exit(0);
          }
        }
      } else if (firstCheck) {
        const extra = dates.length
          ? ' Более поздние слоты на сайте есть, но они вне выбранных дат — их не беру.'
          : '';
        await notify(
          [
            `Первая проверка прошла. В промежутке ${windowText} свободных дат пока нет.${extra}`,
            attemptsLabel(remainingAttempts, maxAttempts),
          ].filter(Boolean).join('\n')
        );
      }

      store.setStatus(config.personId, {
        running: true,
        pid: process.pid,
        lastCheckAt: new Date().toISOString(),
        lastResult,
        lastDates: inWindow,
        currentBookedDate,
        remainingAttempts,
        maxAttempts,
        checksCount,
        lastError: null,
      });

      firstCheck = false;
    } catch (err) {
      const classified = classifyError(err);
      softFailCount += 1;

      if (isFatalError(err, softFailCount)) {
        store.setStatus(config.personId, {
          running: false,
          pid: null,
          lastCheckAt: new Date().toISOString(),
          lastResult: 'остановился из‑за ошибки',
          lastError: classified.text,
          remainingAttempts,
          maxAttempts,
          checksCount,
          stoppedAt: new Date().toISOString(),
        });
        await notify(errorStopMessage(classified));
        process.exit(1);
      }

      // Transient AIS/login/network issues — back off and keep going.
      sessionHeaders = null;
      const waitSec = Math.min(15 * 60, 60 * 2 ** Math.min(softFailCount - 1, 3)); // 1m, 2m, 4m, 8m, 15m
      store.setStatus(config.personId, {
        running: true,
        pid: process.pid,
        lastCheckAt: new Date().toISOString(),
        lastResult: `сайт глючит — жду ${Math.round(waitSec / 60)} мин и пробую снова`,
        lastError: classified.text,
        remainingAttempts,
        maxAttempts,
        checksCount,
      });

      if (!softNotified) {
        await notify(softRetryMessage(classified, waitSec));
        softNotified = true;
      }

      console.error(`[worker soft-retry ${softFailCount}]`, classified.code, classified.text);
      await new Promise((resolve) => setTimeout(resolve, waitSec * 1000));
      continue;
    }

    await new Promise((resolve) => setTimeout(resolve, CHECK_INTERVAL_SEC * 1000));
  }
}

process.on('SIGTERM', () => {
  // Do not clear running=true — parent bot may be restarting and will resume.
  if (PERSON_ID) {
    store.setStatus(PERSON_ID, { pid: null });
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  if (PERSON_ID) {
    store.setStatus(PERSON_ID, { pid: null });
  }
  process.exit(0);
});

if (ONCE) {
  await verifyOnce();
} else {
  await runLoop();
}
