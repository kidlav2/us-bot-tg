import { createRequire } from 'module';
import { Bot } from './us-visa-bot/src/lib/bot.js';

const require = createRequire(import.meta.url);
const store = require('./lib/store.js');
const {
  isIsoDate,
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

/**
 * Saved per-person settings win over process env. A stray MIN_DATE/MAX_DATE in the
 * shell must never silently widen somebody's search window.
 */
function pickSetting(saved, key, ...envKeys) {
  const fromSaved = emptyToNull(saved[key]);
  if (fromSaved != null) return fromSaved;
  for (const envKey of envKeys.length ? envKeys : [key]) {
    const fromEnv = emptyToNull(process.env[envKey]);
    if (fromEnv != null) return fromEnv;
  }
  return null;
}

function loadVisaConfig() {
  const personId = requirePersonId();
  const saved = store.getConfig(personId) || {};

  const config = {
    personId,
    email: pickSetting(saved, 'EMAIL'),
    password: pickSetting(saved, 'PASSWORD'),
    countryCode: (pickSetting(saved, 'COUNTRY_CODE') || '').toLowerCase(),
    scheduleId: pickSetting(saved, 'SCHEDULE_ID'),
    facilityId: String(pickSetting(saved, 'FACILITY_ID') || ''),
    refreshDelay: CHECK_INTERVAL_SEC,
    currentDate: pickSetting(saved, 'CURRENT_DATE'),
    remainingAttempts: saved.RESCHEDULE_REMAINING ?? null,
    maxAttempts: saved.RESCHEDULE_MAX ?? null,
    minDate: pickSetting(saved, 'MIN_DATE'),
    maxDate: pickSetting(saved, 'MAX_DATE') || pickSetting(saved, 'TARGET_DATE'),
  };

  const missing = ['email', 'password', 'countryCode'].filter((key) => !config[key]);
  if (missing.length) {
    throw new Error('Нужны почта, пароль и код страны. Открой Настройку для этого человека.');
  }

  // No silent defaults for the window: without both edges the bot would grab any
  // slot earlier than the current appointment, which is exactly what we must not do.
  if (!config.minDate || !config.maxDate) {
    throw new Error('Не задан промежуток поиска (с какой и по какую дату). Открой Настройку для этого человека — без промежутка я не ищу.');
  }

  for (const [key, label] of [['minDate', 'с'], ['maxDate', 'по'], ['currentDate', 'текущая запись']]) {
    if (config[key] && !isIsoDate(config[key])) {
      throw new Error(`Дата «${label}» записана как «${config[key]}» — нужен формат 2026-11-15. Поправь через Настройку.`);
    }
  }

  if (config.minDate > config.maxDate) {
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

// A slot that vanished may come back quickly; a booking AIS actually refused won't.
const COOLDOWN_MS = { no_time: 5 * 60 * 1000, rejected: 30 * 60 * 1000 };

/** A date that just failed is skipped for a while — no point re-posting it every cycle. */
function markBookFailure(failures, date, reason) {
  failures.set(date, { at: Date.now(), ms: COOLDOWN_MS[reason] ?? COOLDOWN_MS.rejected });
}

function isCoolingDown(failures, date) {
  const entry = failures.get(date);
  if (!entry) return false;
  if (Date.now() - entry.at > entry.ms) {
    failures.delete(date);
    return false;
  }
  return true;
}

function pickDate(dates, config, currentBookedDate) {
  const inWindow = filterWindow(dates, {
    minDate: config.minDate,
    maxDate: config.maxDate,
    currentDate: currentBookedDate,
  });
  return { inWindow, availableDate: inWindow[0] || null };
}

/**
 * The AIS response to a booking POST is not proof. The account page is: re-read it
 * and require it to show the date we asked for before we call anything "booked".
 */
async function confirmBooking(bot, config, headers, expectedDate, { attempts = 3 } = {}) {
  let seenDate = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const account = await bot.client.getAccountInfo(headers, config.scheduleId, { refresh: true });
      if (account.currentDate === expectedDate) {
        persistCurrentDate(config, expectedDate);
        return { confirmed: true };
      }
      if (account.currentDate) seenDate = account.currentDate;
    } catch (err) {
      console.error('Could not verify booking:', err.message);
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 4000 * attempt));
    }
  }

  if (seenDate) return { rejected: true, currentDate: seenDate };
  return { unknown: true };
}

async function finishBooked(config, bookedDate, { inWindow, remainingAttempts, maxAttempts, checksCount }) {
  persistCurrentDate(config, bookedDate);
  persistAttempts(config, remainingAttempts, maxAttempts);
  store.setStatus(config.personId, {
    running: false,
    pid: null,
    lastCheckAt: new Date().toISOString(),
    lastResult: `перенёс на ${bookedDate} и остановился`,
    lastDates: inWindow,
    currentBookedDate: bookedDate,
    remainingAttempts,
    maxAttempts,
    checksCount,
    lastBooked: bookedDate,
    lastError: null,
    stoppedAt: new Date().toISOString(),
  });
  await notify(
    [
      `Нашёл дату в нужном промежутке и перенёс запись на ${formatHumanDate(bookedDate)}.`,
      'Сайт подтвердил — эта дата теперь стоит в анкете.',
      attemptsLabel(remainingAttempts, maxAttempts),
      'Больше не слежу. Если нужно искать ещё раньше — запусти снова.',
    ].filter(Boolean).join('\n')
  );
  process.exit(0);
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
  let pendingBooking = null;
  const bookFailures = new Map();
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

      if (pendingBooking) {
        if (account.currentDate === pendingBooking) {
          // Our own unconfirmed booking went through after all.
          if (remainingAttempts != null) remainingAttempts = Math.max(0, remainingAttempts - 1);
          await finishBooked(config, pendingBooking, {
            inWindow: [],
            remainingAttempts,
            maxAttempts,
            checksCount,
          });
        } else if (account.currentDate && account.currentDate !== pendingBooking) {
          await notify(
            `Перенос на ${formatHumanDate(pendingBooking)} не прошёл — на сайте по-прежнему ${formatHumanDate(account.currentDate)}. Продолжаю искать.`
          );
          pendingBooking = null;
        }
      } else if (account.dateChanged) {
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
      const { inWindow } = pickDate(dates, config, currentBookedDate);
      const availableDate = inWindow.find((date) => !isCoolingDown(bookFailures, date)) || null;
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
          const result = await bot.bookAppointment(sessionHeaders, availableDate);

          if (result.blocked) {
            remainingAttempts = 0;
            persistAttempts(config, 0, maxAttempts);
            await stopIfNoAttempts(config, 0, maxAttempts, checksCount);
          } else if (result.booked) {
            const check = await confirmBooking(bot, config, sessionHeaders, availableDate);

            if (check.confirmed) {
              if (remainingAttempts != null) remainingAttempts = Math.max(0, remainingAttempts - 1);
              await finishBooked(config, availableDate, {
                inWindow,
                remainingAttempts,
                maxAttempts,
                checksCount,
              });
            } else if (check.rejected) {
              markBookFailure(bookFailures, availableDate, 'rejected');
              currentBookedDate = check.currentDate;
              lastResult = `сайт не принял перенос на ${availableDate}, запись осталась ${check.currentDate}`;
              await notify(
                [
                  `Пробовал перенести на ${formatHumanDate(availableDate)}, но сайт не принял — запись осталась ${formatHumanDate(check.currentDate)}.`,
                  'Скорее всего слот забрали за секунду до меня. Продолжаю следить.',
                ].join('\n')
              );
            } else {
              // Verification itself failed — do not claim success, do not burn the
              // attempt counter. Next cycle re-reads the site and settles it.
              pendingBooking = availableDate;
              lastResult = `отправил перенос на ${availableDate}, жду подтверждения сайта`;
              await notify(
                [
                  `Отправил перенос на ${formatHumanDate(availableDate)}, но сайт пока не подтвердил.`,
                  'Не считаю это успехом — проверю ещё раз на следующем круге.',
                ].join('\n')
              );
            }
          } else if (result.reason === 'no_time') {
            markBookFailure(bookFailures, availableDate, 'no_time');
            lastResult = `на ${availableDate} не осталось свободного времени — слежу дальше`;
          } else {
            markBookFailure(bookFailures, availableDate, 'rejected');
            lastResult = `сайт отклонил перенос на ${availableDate} — слежу дальше`;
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
