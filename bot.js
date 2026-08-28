require('dotenv').config();

const { spawn } = require('child_process');
const path = require('path');
const { Telegraf, Scenes, session, Markup } = require('telegraf');
const store = require('./lib/store');
const { todayISO } = require('./lib/dates');
const {
  classifyError,
  personTitle,
  welcomeAdminMessage,
  welcomeMemberMessage,
  viewerInviteMessage,
  waitingAccessMessage,
  statusMessage,
  checkResultMessage,
  rescheduleBlockedMessage,
  attemptsLabel,
} = require('./lib/messages');

const BOT_TOKEN = process.env.BOT_TOKEN;
const WORKER_PATH = path.join(__dirname, 'worker.mjs');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SKIP_VALUES = new Set(['-', 'пропустить', 'skip']);

if (!BOT_TOKEN || BOT_TOKEN.includes('ABC-DEF')) {
  throw new Error('Укажите настоящий BOT_TOKEN в файле .env (токен от @BotFather)');
}

store.seedConfigFromVisaEnv();

const bot = new Telegraf(BOT_TOKEN);
const workers = new Map();
let shuttingDown = false;

const BTN = {
  people: '👥 Люди',
  addPerson: '➕ Добавить',
  back: '⬅️ Назад',
  backToPerson: '⬅️ К записи',
  setup: '⚙️ Данные записи',
  status: '📊 Статус',
  start: '▶️ Запустить',
  stop: '⏹ Остановить',
  check: '🔄 Проверить',
  manage: '🛠 Управление',
  rename: '✏️ Переименовать',
  setNick: '🔗 Привязать ник',
  removePerson: '🗑 Удалить',
  confirmRemove: '✅ Да, удалить',
  cancel: '❌ Отмена',
};

const adminHomeKeyboard = Markup.keyboard([[BTN.people]]).resize();

const memberKeyboard = Markup.keyboard([[BTN.status]]).resize();

function personKeyboard() {
  return Markup.keyboard([
    [BTN.back, BTN.status],
    [BTN.start, BTN.stop],
    [BTN.check, BTN.manage],
  ]).resize();
}

function manageKeyboard() {
  return Markup.keyboard([
    [BTN.setup],
    [BTN.rename, BTN.setNick],
    [BTN.removePerson],
    [BTN.backToPerson],
  ]).resize();
}

function peopleListKeyboard() {
  const people = store.listPeople().slice().sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const rows = people.map((person) => [Markup.button.text(`👤 ${personTitle(person)}`)]);
  rows.push([BTN.addPerson], [BTN.back]);
  return Markup.keyboard(rows).resize();
}

async function resolveViewerChatId(person) {
  if (person.telegramId) return Number(person.telegramId);

  const contact = store.findContactByUsername(person.username);
  if (contact?.id) return Number(contact.id);

  try {
    const chat = await bot.telegram.getChat(`@${person.username}`);
    if (chat?.id) return Number(chat.id);
  } catch {
    // Telegram часто не отдаёт private chat, пока человек сам не писал боту.
  }

  return null;
}

async function notifyViewerLinked(person) {
  if (!person?.username) {
    return { ok: false, reason: 'no_username' };
  }

  const chatId = await resolveViewerChatId(person);
  if (!chatId) {
    return { ok: false, reason: 'never_started' };
  }

  try {
    await bot.telegram.sendMessage(
      chatId,
      viewerInviteMessage(
        person,
        store.getConfig(person.id),
        store.getStatus(person.id),
        isWorkerAlive(person.id)
      ),
      memberKeyboard
    );
    if (!person.telegramId || Number(person.telegramId) !== chatId) {
      store.updatePerson(person.id, { telegramId: chatId });
    }
    return { ok: true };
  } catch (err) {
    const text = String(err?.response?.description || err.message || '');
    if (/can't initiate conversation|bot was blocked|Forbidden/i.test(text)) {
      return { ok: false, reason: 'blocked_or_never' };
    }
    return { ok: false, reason: text || 'send_failed' };
  }
}

function viewerNotifyAdminNote(username, result) {
  if (result.ok) return `Написал @${username} в личку.`;
  if (result.reason === 'never_started' || result.reason === 'blocked_or_never') {
    return [
      `Пока не смог написать @${username} сам — Telegram не даёт писать первым.`,
      'Пусть откроет этого бота и нажмёт Start — доступ появится сразу, и дальше я смогу писать сам.',
    ].join('\n');
  }
  return `Ник привязал, но сообщение @${username} не ушло: ${result.reason}`;
}

const FIELDS = [
  { key: 'EMAIL', prompt: 'Почта, которой входишь на сайт записи:', required: true },
  { key: 'PASSWORD', prompt: 'Пароль от этой почты:', required: true },
  { key: 'COUNTRY_CODE', prompt: 'Код страны. Для Канады это ca:', required: true },
  { key: 'SCHEDULE_ID', prompt: 'Номер записи — цифры из ссылки на анкету:', required: true },
  { key: 'FACILITY_ID', prompt: 'Номер консульства (Vancouver = 95, Toronto = 94):', required: true },
  {
    key: 'CURRENT_DATE',
    prompt: 'Какая дата сейчас стоит? Можно пропустить (напиши «-») — сам посмотрю на сайте:',
    required: false,
    date: true,
  },
  {
    key: 'MIN_DATE',
    prompt: 'С какой даты искать? Можно написать «сегодня» или 2026-08-26:',
    required: true,
    date: true,
    today: true,
  },
  {
    key: 'MAX_DATE',
    prompt: 'До какой даты искать? Например 2026-11-15:',
    required: true,
    date: true,
  },
];

function isAdmin(ctx) {
  const adminId = store.getAdminId();
  return adminId && Number(ctx.from?.id) === Number(adminId);
}

function memberPerson(ctx) {
  return store.findPersonByUsername(ctx.from?.username);
}

function selectedPerson(ctx) {
  const id = ctx.session?.selectedPersonId;
  return id ? store.getPerson(id) : null;
}

function isWorkerAlive(personId) {
  const child = workers.get(personId);
  return Boolean(child && !child.killed && child.exitCode === null);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function killExternalPid(pid) {
  if (!isPidAlive(pid)) return false;
  try {
    process.kill(Number(pid), 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

function workerEnv(personId) {
  const config = store.getConfig(personId) || {};
  const adminId = store.getAdminId();
  const env = { ...process.env };

  for (const [key, value] of Object.entries(config)) {
    if (value == null) continue;
    env[key] = String(value);
  }

  env.PERSON_ID = personId;
  env.REFRESH_DELAY = String(process.env.REFRESH_DELAY || config.REFRESH_DELAY || 120);
  env.TELEGRAM_CHAT_ID = adminId ? String(adminId) : '';
  return env;
}

function runWorkerOnce(personId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_PATH, '--once'], {
      cwd: __dirname,
      env: workerEnv(personId),
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Проверка заняла слишком много времени'));
    }, 90_000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', () => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      if (!line) {
        return reject(new Error(stderr.trim() || 'Пустой ответ проверки'));
      }
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(stderr.trim() || stdout.trim() || 'Не удалось разобрать ответ проверки'));
      }
    });
  });
}

function startWorker(personId) {
  if (isWorkerAlive(personId)) return workers.get(personId);

  const child = spawn(process.execPath, [WORKER_PATH], {
    cwd: __dirname,
    env: workerEnv(personId),
  });

  child.stdout.on('data', (chunk) => process.stdout.write(`[worker:${personId}] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[worker:${personId}] ${chunk}`));

  child.on('exit', () => {
    workers.delete(personId);
    const status = store.getStatus(personId);
    // User (or us) already marked stopped — just clear pid.
    if (!status?.running || shuttingDown) {
      store.setStatus(personId, {
        pid: null,
        stoppedAt: status?.stoppedAt || new Date().toISOString(),
        lastResult: status?.lastResult || 'слежение остановлено',
      });
      return;
    }
    // Still desired running (crash or bot restart) — keep running=true and revive.
    store.setStatus(personId, {
      pid: null,
      lastResult: status.lastResult || 'процесс слежения остановился, перезапускаю',
    });
    setTimeout(() => {
      if (shuttingDown) return;
      const st = store.getStatus(personId);
      if (st?.running && store.getConfig(personId) && !isWorkerAlive(personId)) {
        console.log(`Auto-restarting worker for ${personId}`);
        startWorker(personId);
      }
    }, 2000);
  });

  workers.set(personId, child);
  store.setStatus(personId, {
    running: true,
    pid: child.pid,
    startedAt: new Date().toISOString(),
    stoppedAt: null,
    lastError: null,
  });

  return child;
}

function stopWorker(personId) {
  const managed = workers.get(personId);
  const previousPid = managed?.pid || store.getStatus(personId)?.pid;
  let stopped = false;

  // Mark desired-off first so exit handler does not treat this as a crash.
  store.setStatus(personId, { running: false, pid: null, stoppedAt: new Date().toISOString() });

  if (managed && !managed.killed && managed.exitCode === null) {
    managed.kill('SIGTERM');
    stopped = true;
  }
  if (killExternalPid(previousPid)) stopped = true;

  workers.delete(personId);
  return stopped;
}

function stopAllWorkers() {
  shuttingDown = true;
  // Bot is shutting down / restarting — keep running=true so resume restores monitoring.
  for (const person of store.listPeople()) {
    const status = store.getStatus(person.id);
    const managed = workers.get(person.id);

    if (managed && !managed.killed && managed.exitCode === null) {
      managed.kill('SIGTERM');
    } else if (status?.pid) {
      killExternalPid(status.pid);
    }

    workers.delete(person.id);
    if (status?.pid) {
      store.setStatus(person.id, { pid: null });
    }
  }

  for (const personId of [...workers.keys()]) {
    const managed = workers.get(personId);
    if (managed) managed.kill('SIGTERM');
    workers.delete(personId);
  }
}

function resumeWorkersAfterRestart() {
  const toResume = [];

  for (const person of store.listPeople()) {
    const status = store.getStatus(person.id);
    if (!status) continue;

    if (status.pid) killExternalPid(status.pid);

    if (status.running) {
      toResume.push(person.id);
      store.setStatus(person.id, { pid: null });
    }
  }

  for (const personId of toResume) {
    if (!store.getConfig(personId)) continue;
    startWorker(personId);
  }

  if (toResume.length) {
    console.log(`Resumed monitoring for: ${toResume.join(', ')}`);
  }
}

/** Keep desired workers alive (survives overnight crashes / missed resumes). */
function ensureDesiredWorkers() {
  if (shuttingDown) return;
  for (const person of store.listPeople()) {
    const status = store.getStatus(person.id);
    if (!status?.running) continue;
    if (!store.getConfig(person.id)) continue;
    if (isWorkerAlive(person.id)) continue;
    if (status.pid && isPidAlive(status.pid)) continue;
    console.log(`Watchdog: starting missing worker for ${person.id}`);
    startWorker(person.id);
  }
}

function requireAdmin(handler) {
  return async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('Это может делать только владелец бота.', memberKeyboard);
      return;
    }
    return handler(ctx);
  };
}

async function openPerson(ctx, person) {
  ctx.session.selectedPersonId = person.id;
  const config = store.getConfig(person.id);
  const status = store.getStatus(person.id);
  await ctx.reply(
    [
      `Запись: ${personTitle(person)}`,
      '',
      statusMessage(person, config, status, isWorkerAlive(person.id)),
      '',
      'Главное: статус, запуск и проверка.',
      'Всё остальное — в «Управление».',
    ].join('\n'),
    personKeyboard()
  );
}

async function finishSetupWizard(ctx) {
  const state = ctx.wizard?.state || ctx.scene.state || {};
  const personId = state.personId || selectedPerson(ctx)?.id;
  const person = store.getPerson(personId);
  if (!person) {
    await ctx.reply('Человек не найден. Вернись в список людей.', adminHomeKeyboard);
    return ctx.scene.leave();
  }

  const data = {
    ...(state.data || {}),
    REFRESH_DELAY: String(process.env.REFRESH_DELAY || 120),
  };
  if (data.COUNTRY_CODE) data.COUNTRY_CODE = data.COUNTRY_CODE.toLowerCase();
  data.TARGET_DATE = data.MAX_DATE;

  store.setConfig(personId, data);
  await ctx.reply(`Проверяю запись для ${personTitle(person)}…`);

  try {
    const result = await runWorkerOnce(personId);
    if (!result.ok) {
      await ctx.reply(
        `${result.error}\n\nИсправь данные через «Настройка».`,
        personKeyboard()
      );
      return ctx.scene.leave();
    }
    await ctx.reply(checkResultMessage(person, result, data), personKeyboard());
  } catch (err) {
    await ctx.reply(
      `${classifyError(err).text}\n\nИсправь данные через «Настройка».`,
      personKeyboard()
    );
  }

  return ctx.scene.leave();
}

function setupState(ctx) {
  ctx.scene.state = ctx.scene.state || {};
  ctx.scene.state.data = ctx.scene.state.data || {};
  if (!ctx.scene.state.personId) {
    const selected = selectedPerson(ctx);
    if (selected) ctx.scene.state.personId = selected.id;
  }
  return ctx.scene.state;
}

async function readSetupField(ctx, field, idx) {
  const state = setupState(ctx);
  const text = ctx.message?.text?.trim();

  if (text === BTN.cancel || text === '/cancel') {
    await ctx.scene.leave();
    const person = store.getPerson(state.personId);
    await ctx.reply('Ок, настройку отменил.', person ? personKeyboard() : adminHomeKeyboard);
    return;
  }

  if (!text) {
    await ctx.reply('Напиши текстом, пожалуйста.');
    return;
  }

  const skipped = SKIP_VALUES.has(text.toLowerCase());
  if (field.required && skipped) {
    await ctx.reply('Это поле нужно заполнить.');
    return;
  }

  let value = text;
  if (field.today && text.toLowerCase() === 'сегодня') {
    value = todayISO();
  }

  if (!skipped && field.date && !DATE_RE.test(value)) {
    await ctx.reply('Дата нужна в формате 2026-11-15, либо напиши «сегодня».');
    return;
  }

  state.data[field.key] = skipped ? '' : value;

  const next = FIELDS[idx + 1];
  if (next) {
    await ctx.reply(next.prompt);
    return ctx.wizard.next();
  }

  return finishSetupWizard(ctx);
}

const setupWizard = new Scenes.WizardScene(
  'setup-wizard',
  async (ctx) => {
    const person = selectedPerson(ctx);
    if (!person) {
      await ctx.reply('Сначала выбери человека.', adminHomeKeyboard);
      return ctx.scene.leave();
    }

    ctx.scene.state = {
      personId: person.id,
      data: {},
    };

    await ctx.reply(
      `Настройка записи для ${personTitle(person)}.\n\n${FIELDS[0].prompt}`,
      Markup.keyboard([[BTN.cancel]]).resize()
    );
    return ctx.wizard.next();
  },
  ...FIELDS.map((field, idx) => async (ctx) => readSetupField(ctx, field, idx))
);
const addPersonWizard = new Scenes.WizardScene(
  'add-person-wizard',
  async (ctx) => {
    ctx.wizard.state.data = {};
    await ctx.reply(
      'Как назвать человека? Например: Я, Мама, Папа, Илья.',
      Markup.keyboard([[BTN.cancel]]).resize()
    );
    return ctx.wizard.next();
  },
  async (ctx) => {
    const text = ctx.message?.text?.trim();
    if (text === BTN.cancel || text === '/cancel') {
      await ctx.scene.leave();
      await ctx.reply('Ок, отменил.', adminHomeKeyboard);
      return;
    }
    if (!text) {
      await ctx.reply('Нужно имя.');
      return;
    }
    ctx.wizard.state.data.name = text;
    await ctx.reply(
      [
        'Telegram-ник этого человека.',
        'Можно со знаком @ — например @mom_nick.',
        'Если доступа в бот ему не нужно, напиши «-».',
      ].join('\n')
    );
    return ctx.wizard.next();
  },
  async (ctx) => {
    const text = ctx.message?.text?.trim();
    if (text === BTN.cancel || text === '/cancel') {
      await ctx.scene.leave();
      await ctx.reply('Ок, отменил.', adminHomeKeyboard);
      return;
    }

    const skipped = !text || SKIP_VALUES.has(text.toLowerCase());
    const username = skipped ? null : store.normalizeUsername(text);

    try {
      const person = store.createPerson({
        name: ctx.wizard.state.data.name,
        username,
      });
      await ctx.scene.leave();
      const lines = [`Добавил: ${personTitle(person)}`];
      if (username) {
        const notify = await notifyViewerLinked(person);
        lines.push('', viewerNotifyAdminNote(username, notify));
      } else {
        lines.push('Без ника: управлять записью будешь только ты.');
      }
      lines.push('', 'Сейчас заполни данные записи для этого человека.');
      await ctx.reply(lines.join('\n'));
      return openPerson(ctx, person);
    } catch (err) {
      await ctx.reply(`${err.message}\nПопробуй другой ник или имя.`, Markup.keyboard([[BTN.cancel]]).resize());
    }
  }
);

const setNickWizard = new Scenes.WizardScene(
  'set-nick-wizard',
  async (ctx) => {
    const person = selectedPerson(ctx);
    if (!person) {
      await ctx.reply('Сначала выбери человека.', adminHomeKeyboard);
      return ctx.scene.leave();
    }

    ctx.scene.state = { personId: person.id };
    await ctx.reply(
      [
        `Привязка ника для ${personTitle(person)}.`,
        person.username ? `Сейчас: @${person.username}` : 'Сейчас ник не привязан.',
        '',
        'Пришли Telegram-ник, можно с @ — например @mom_nick.',
        'Чтобы убрать доступ, напиши «-».',
      ].join('\n'),
      Markup.keyboard([[BTN.cancel]]).resize()
    );
    return ctx.wizard.next();
  },
  async (ctx) => {
    const text = ctx.message?.text?.trim();
    const personId = ctx.scene.state?.personId || selectedPerson(ctx)?.id;
    const person = store.getPerson(personId);

    if (text === BTN.cancel || text === '/cancel') {
      await ctx.scene.leave();
      await ctx.reply('Ок, отменил.', person ? manageKeyboard() : adminHomeKeyboard);
      return;
    }

    if (!person) {
      await ctx.scene.leave();
      await ctx.reply('Человек не найден.', adminHomeKeyboard);
      return;
    }

    const clear = !text || SKIP_VALUES.has(text.toLowerCase());
    const username = clear ? null : store.normalizeUsername(text);

    try {
      const updated = store.updatePerson(person.id, {
        username,
        telegramId: clear ? null : person.telegramId,
      });
      await ctx.scene.leave();
      if (!username) {
        await ctx.reply(
          `Готово. Ник у «${updated.name}» убран — в бот по нику он больше не зайдёт.`,
          manageKeyboard()
        );
        return;
      }
      const notify = await notifyViewerLinked(updated);
      await ctx.reply(
        [`Готово. К «${updated.name}» привязан @${username}.`, '', viewerNotifyAdminNote(username, notify)].join('\n'),
        manageKeyboard()
      );
    } catch (err) {
      await ctx.reply(`${err.message}\nПопробуй другой ник.`, Markup.keyboard([[BTN.cancel]]).resize());
    }
  }
);

const renameWizard = new Scenes.WizardScene(
  'rename-wizard',
  async (ctx) => {
    const person = selectedPerson(ctx);
    if (!person) {
      await ctx.reply('Сначала выбери человека.', adminHomeKeyboard);
      return ctx.scene.leave();
    }

    ctx.scene.state = { personId: person.id };
    await ctx.reply(
      `Сейчас запись называется «${person.name}».\nПришли новое название:`,
      Markup.keyboard([[BTN.cancel]]).resize()
    );
    return ctx.wizard.next();
  },
  async (ctx) => {
    const text = ctx.message?.text?.trim();
    const personId = ctx.scene.state?.personId || selectedPerson(ctx)?.id;
    const person = store.getPerson(personId);

    if (text === BTN.cancel || text === '/cancel') {
      await ctx.scene.leave();
      await ctx.reply('Ок, отменил.', person ? manageKeyboard() : adminHomeKeyboard);
      return;
    }

    if (!person) {
      await ctx.scene.leave();
      await ctx.reply('Человек не найден.', adminHomeKeyboard);
      return;
    }

    if (!text) {
      await ctx.reply('Нужно название.');
      return;
    }

    const updated = store.updatePerson(person.id, { name: text });
    await ctx.scene.leave();
    await ctx.reply(`Переименовал в «${updated.name}».`, manageKeyboard());
  }
);

const stage = new Scenes.Stage([setupWizard, addPersonWizard, setNickWizard, renameWizard]);

bot.use(async (ctx, next) => {
  const from = ctx.from;
  if (!from) return;

  if (from.username || from.id) {
    store.rememberContact({ id: from.id, username: from.username || null });
  }

  let adminId = store.getAdminId();
  if (!adminId) {
    store.setAdmin({ id: from.id, username: from.username || null });
    adminId = from.id;
  }

  if (Number(from.id) === Number(adminId)) {
    ctx.state = ctx.state || {};
    ctx.state.role = 'admin';
    return next();
  }

  const person = memberPerson(ctx);
  if (!person) {
    const text = ctx.message?.text || '';
    if (text.startsWith('/start')) return next();
    return;
  }

  if (!person.telegramId || Number(person.telegramId) !== Number(from.id)) {
    store.updatePerson(person.id, { telegramId: from.id });
  }

  ctx.state = ctx.state || {};
  ctx.state.role = 'member';
  ctx.state.personId = person.id;
  return next();
});

bot.use(session());
bot.use(stage.middleware());

bot.start(async (ctx) => {
  if (isAdmin(ctx)) {
    await ctx.reply(welcomeAdminMessage(store.listPeople()), adminHomeKeyboard);
    return;
  }

  const person = memberPerson(ctx);
  if (!person) {
    store.rememberContact({ id: ctx.from.id, username: ctx.from.username || null });
    await ctx.reply(waitingAccessMessage());
    return;
  }

  await ctx.reply(
    welcomeMemberMessage(
      person,
      store.getConfig(person.id),
      store.getStatus(person.id),
      isWorkerAlive(person.id)
    ),
    memberKeyboard
  );
});

bot.command('cancel', async (ctx) => {
  if (ctx.scene?.current) await ctx.scene.leave();
  if (isAdmin(ctx)) {
    await ctx.reply('Ок, отменил.', adminHomeKeyboard);
  }
});

bot.hears(BTN.people, requireAdmin(async (ctx) => {
  const people = store.listPeople();
  if (!people.length) {
    await ctx.reply('Пока никого нет. Добавь первого человека.', adminHomeKeyboard);
    return;
  }
  await ctx.reply('Выбери человека — у каждого своя запись и свой перенос.', peopleListKeyboard());
}));

bot.hears(BTN.addPerson, requireAdmin(async (ctx) => {
  return ctx.scene.enter('add-person-wizard');
}));

bot.hears(BTN.back, requireAdmin(async (ctx) => {
  ctx.session.selectedPersonId = null;
  await ctx.reply(welcomeAdminMessage(store.listPeople()), adminHomeKeyboard);
}));

bot.hears(/^👤 /, requireAdmin(async (ctx) => {
  const matched = store.listPeople().find((item) => `👤 ${personTitle(item)}` === ctx.message.text);
  if (!matched) {
    await ctx.reply('Не нашёл этого человека.', peopleListKeyboard());
    return;
  }
  return openPerson(ctx, matched);
}));

async function showStatusAdmin(ctx) {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  await ctx.reply(
    statusMessage(person, store.getConfig(person.id), store.getStatus(person.id), isWorkerAlive(person.id)),
    personKeyboard()
  );
}

async function showStatusMember(ctx) {
  const person = memberPerson(ctx);
  if (!person) return;
  await ctx.reply(
    statusMessage(person, store.getConfig(person.id), store.getStatus(person.id), isWorkerAlive(person.id)),
    memberKeyboard
  );
}

async function startMonitoring(ctx) {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  if (!store.getConfig(person.id)) {
    await ctx.reply('Сначала заполни «Настройка» для этого человека.', personKeyboard());
    return;
  }
  if (isWorkerAlive(person.id)) {
    await ctx.reply('Для этого человека слежение уже запущено.', personKeyboard());
    return;
  }

  const config = store.getConfig(person.id);
  const status = store.getStatus(person.id);
  const remaining = status.remainingAttempts ?? config.RESCHEDULE_REMAINING;
  const max = status.maxAttempts ?? config.RESCHEDULE_MAX;
  if (remaining != null && Number(remaining) <= 0) {
    await ctx.reply(rescheduleBlockedMessage(0, max), personKeyboard());
    return;
  }

  startWorker(person.id);
  await ctx.reply(
    `Ок, слежу за записью: ${personTitle(person)}.\nКаждые 2 минуты. Если перенесу или поймаю ошибку — остановлюсь и напишу.`,
    personKeyboard()
  );
}

async function stopMonitoring(ctx) {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  const stopped = stopWorker(person.id);
  await ctx.reply(
    stopped ? `Остановил слежение для ${personTitle(person)}.` : 'Для этого человека слежение и так выключено.',
    personKeyboard()
  );
}

async function checkNow(ctx) {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  if (!store.getConfig(person.id)) {
    await ctx.reply('Сначала заполни «Настройка» для этого человека.', personKeyboard());
    return;
  }
  if (isWorkerAlive(person.id)) {
    await ctx.reply(
      `Уже слежу за ${personTitle(person)}, отдельно сейчас не лезу.\n\n${statusMessage(person, store.getConfig(person.id), store.getStatus(person.id), true)}`,
      personKeyboard()
    );
    return;
  }

  await ctx.reply(`Секунду, проверяю запись ${personTitle(person)}…`);
  try {
    const result = await runWorkerOnce(person.id);
    if (!result.ok) {
      await ctx.reply(result.error, personKeyboard());
      return;
    }
    await ctx.reply(checkResultMessage(person, result, store.getConfig(person.id)), personKeyboard());
  } catch (err) {
    await ctx.reply(classifyError(err).text, personKeyboard());
  }
}

bot.hears(BTN.status, async (ctx) => {
  if (isAdmin(ctx)) return showStatusAdmin(ctx);
  return showStatusMember(ctx);
});

bot.hears(BTN.setup, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  if (isWorkerAlive(person.id)) {
    await ctx.reply('Сначала останови слежение для этого человека.', manageKeyboard());
    return;
  }
  return ctx.scene.enter('setup-wizard');
}));

bot.hears(BTN.manage, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  await ctx.reply(
    [
      `Управление: ${personTitle(person)}`,
      '',
      '• Данные записи — почта, пароль, даты',
      '• Переименовать — название в списке',
      '• Привязать ник — кто может смотреть статус',
      '• Удалить — убрать человека полностью',
    ].join('\n'),
    manageKeyboard()
  );
}));

bot.hears(BTN.backToPerson, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  return openPerson(ctx, person);
}));

bot.hears(BTN.rename, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  return ctx.scene.enter('rename-wizard');
}));

bot.hears(BTN.start, requireAdmin(startMonitoring));
bot.hears(BTN.stop, requireAdmin(stopMonitoring));
bot.hears(BTN.check, requireAdmin(checkNow));

bot.hears(BTN.setNick, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  return ctx.scene.enter('set-nick-wizard');
}));

bot.hears(BTN.removePerson, requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  if (isWorkerAlive(person.id)) {
    await ctx.reply('Сначала останови слежение, потом удаляй.', manageKeyboard());
    return;
  }
  ctx.session.pendingDeleteId = person.id;
  await ctx.reply(
    `Удалить «${personTitle(person)}» вместе с его настройками записи?\nЭто нельзя отменить.`,
    Markup.keyboard([[BTN.confirmRemove], [BTN.cancel]]).resize()
  );
}));

bot.hears(BTN.confirmRemove, requireAdmin(async (ctx) => {
  const personId = ctx.session.pendingDeleteId;
  const person = personId ? store.getPerson(personId) : null;
  if (!person) {
    ctx.session.pendingDeleteId = null;
    await ctx.reply('Нечего удалять.', adminHomeKeyboard);
    return;
  }
  if (isWorkerAlive(person.id)) {
    stopWorker(person.id);
  }
  store.deletePerson(person.id);
  ctx.session.pendingDeleteId = null;
  ctx.session.selectedPersonId = null;
  await ctx.reply(`Удалил «${personTitle(person)}».`, adminHomeKeyboard);
}));

bot.hears(BTN.cancel, requireAdmin(async (ctx) => {
  if (ctx.session?.pendingDeleteId) {
    const person = store.getPerson(ctx.session.pendingDeleteId);
    ctx.session.pendingDeleteId = null;
    if (person) {
      await ctx.reply('Ок, не удаляю.', manageKeyboard());
      return;
    }
  }
  if (ctx.scene?.current) {
    await ctx.scene.leave();
  }
  await ctx.reply('Ок, отменил.', adminHomeKeyboard);
}));

bot.command('people', requireAdmin(async (ctx) => {
  await ctx.reply('Выбери человека — у каждого своя запись и свой перенос.', peopleListKeyboard());
}));
bot.command('status', async (ctx) => {
  if (isAdmin(ctx)) return showStatusAdmin(ctx);
  return showStatusMember(ctx);
});
bot.command('setup', requireAdmin(async (ctx) => ctx.scene.enter('setup-wizard')));
bot.command('run', requireAdmin(startMonitoring));
bot.command('stop', requireAdmin(stopMonitoring));
bot.command('check', requireAdmin(checkNow));

bot.command('addperson', requireAdmin(async (ctx) => {
  // Quick add: /addperson Имя @nick
  const parts = ctx.message.text.trim().split(/\s+/).slice(1);
  if (parts.length < 1) {
    return ctx.scene.enter('add-person-wizard');
  }

  const maybeNick = parts[parts.length - 1];
  const hasNick = maybeNick.startsWith('@') || (parts.length >= 2 && !SKIP_VALUES.has(maybeNick.toLowerCase()));
  let name;
  let username = null;

  if (hasNick && parts.length >= 2) {
    username = store.normalizeUsername(maybeNick);
    name = parts.slice(0, -1).join(' ');
  } else if (SKIP_VALUES.has(maybeNick.toLowerCase())) {
    name = parts.slice(0, -1).join(' ') || 'Без имени';
  } else {
    name = parts.join(' ');
  }

  try {
    const person = store.createPerson({ name, username });
    const lines = [`Добавил: ${personTitle(person)}`];
    if (username) {
      const notify = await notifyViewerLinked(person);
      lines.push('', viewerNotifyAdminNote(username, notify));
    }
    await ctx.reply(lines.join('\n'));
    return openPerson(ctx, person);
  } catch (err) {
    await ctx.reply(err.message, adminHomeKeyboard);
  }
}));

bot.command('setnick', requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }

  const raw = ctx.message.text.trim().split(/\s+/)[1];
  if (!raw) {
    return ctx.scene.enter('set-nick-wizard');
  }

  const clear = SKIP_VALUES.has(raw.toLowerCase());
  const username = clear ? null : store.normalizeUsername(raw);
  try {
    const updated = store.updatePerson(person.id, {
      username,
      telegramId: clear ? null : person.telegramId,
    });
    if (!username) {
      await ctx.reply(`Ник у «${updated.name}» убран.`, manageKeyboard());
      return;
    }
    const notify = await notifyViewerLinked(updated);
    await ctx.reply(
      [`К «${updated.name}» привязан @${username}.`, '', viewerNotifyAdminNote(username, notify)].join('\n'),
      manageKeyboard()
    );
  } catch (err) {
    await ctx.reply(err.message, manageKeyboard());
  }
}));

bot.command('rename', requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }

  const name = ctx.message.text.trim().split(/\s+/).slice(1).join(' ').trim();
  if (!name) {
    return ctx.scene.enter('rename-wizard');
  }

  const updated = store.updatePerson(person.id, { name });
  await ctx.reply(`Переименовал в «${updated.name}».`, manageKeyboard());
}));

bot.command('remove', requireAdmin(async (ctx) => {
  const person = selectedPerson(ctx);
  if (!person) {
    await ctx.reply('Сначала выбери человека в «Люди».', adminHomeKeyboard);
    return;
  }
  if (isWorkerAlive(person.id)) {
    await ctx.reply('Сначала останови слежение, потом удаляй.', manageKeyboard());
    return;
  }
  ctx.session.pendingDeleteId = person.id;
  await ctx.reply(
    `Удалить «${personTitle(person)}» вместе с его настройками записи?\nЭто нельзя отменить.`,
    Markup.keyboard([[BTN.confirmRemove], [BTN.cancel]]).resize()
  );
}));

bot.catch((err, ctx) => {
  console.error(`Ошибка для ${ctx.updateType}:`, err);
});

async function main() {
  await bot.telegram.setMyCommands([
    { command: 'start', description: 'Открыть бота' },
    { command: 'people', description: 'Список людей' },
    { command: 'addperson', description: 'Добавить человека' },
    { command: 'rename', description: 'Переименовать запись' },
    { command: 'setnick', description: 'Привязать ник к человеку' },
    { command: 'remove', description: 'Удалить выбранного человека' },
    { command: 'status', description: 'Статус выбранного человека' },
    { command: 'setup', description: 'Настроить запись' },
    { command: 'check', description: 'Проверить сейчас' },
    { command: 'run', description: 'Запустить слежение' },
    { command: 'stop', description: 'Остановить слежение' },
  ]);

  resumeWorkersAfterRestart();
  setInterval(() => {
    try {
      ensureDesiredWorkers();
    } catch (err) {
      console.error('Watchdog error:', err);
    }
  }, 60_000).unref?.();

  await bot.launch({ dropPendingUpdates: true });
  console.log('Telegram bot is running');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

process.once('SIGINT', () => {
  stopAllWorkers();
  bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
  stopAllWorkers();
  bot.stop('SIGTERM');
});
