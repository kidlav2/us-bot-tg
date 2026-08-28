const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const PEOPLE_FILE = path.join(DATA_DIR, 'people.json');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const PEOPLE_DIR = path.join(DATA_DIR, 'people');
const LEGACY_CONFIG = path.join(DATA_DIR, 'config.json');
const LEGACY_STATUS = path.join(DATA_DIR, 'status.json');

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PEOPLE_DIR, { recursive: true });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function isPlaceholderId(value) {
  const id = String(value || '').trim();
  return !id || id === '123456789' || id === '0';
}

function normalizeUsername(value) {
  return String(value || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

function getAdmin() {
  return readJson(ADMIN_FILE, null);
}

function setAdmin(admin) {
  writeJson(ADMIN_FILE, {
    id: Number(admin.id),
    username: admin.username ? normalizeUsername(admin.username) : null,
    claimedAt: admin.claimedAt || new Date().toISOString(),
  });
}

function getAdminId() {
  const fromEnv = process.env.ADMIN_ID;
  if (!isPlaceholderId(fromEnv)) return Number(fromEnv);
  const saved = getAdmin();
  return saved?.id ? Number(saved.id) : null;
}

function personDir(personId) {
  return path.join(PEOPLE_DIR, personId);
}

function personConfigPath(personId) {
  return path.join(personDir(personId), 'config.json');
}

function personStatusPath(personId) {
  return path.join(personDir(personId), 'status.json');
}

function defaultStatus() {
  return {
    running: false,
    pid: null,
    startedAt: null,
    stoppedAt: null,
    lastCheckAt: null,
    lastResult: null,
    lastDates: [],
    currentBookedDate: null,
    checksCount: 0,
    lastError: null,
    lastBooked: null,
    remainingAttempts: null,
    maxAttempts: null,
  };
}

/**
 * Only maps the legacy TARGET_DATE alias. Never invents a MIN_DATE/MAX_DATE:
 * a missing window edge must surface as an error, not as a wider search.
 */
function normalizeConfig(config) {
  if (!config) return null;
  const next = { ...config };
  if (!next.MAX_DATE && next.TARGET_DATE) next.MAX_DATE = next.TARGET_DATE;
  return next;
}

function listPeople() {
  migrateLegacyIfNeeded();
  const people = readJson(PEOPLE_FILE, []);
  return Array.isArray(people) ? people : [];
}

function savePeople(people) {
  writeJson(PEOPLE_FILE, people);
  return people;
}

function getPerson(personId) {
  return listPeople().find((person) => person.id === personId) || null;
}

function findPersonByUsername(username) {
  const clean = normalizeUsername(username);
  if (!clean) return null;
  return listPeople().find((person) => normalizeUsername(person.username) === clean) || null;
}

function listContacts() {
  return readJson(CONTACTS_FILE, {}) || {};
}

function rememberContact({ id, username }) {
  if (!id) return null;
  const contacts = listContacts();
  const entry = {
    id: Number(id),
    username: username ? normalizeUsername(username) : null,
    seenAt: new Date().toISOString(),
  };
  contacts[`id:${entry.id}`] = entry;
  if (entry.username) contacts[`user:${entry.username}`] = entry;
  writeJson(CONTACTS_FILE, contacts);
  return entry;
}

function findContactByUsername(username) {
  const clean = normalizeUsername(username);
  if (!clean) return null;
  const contacts = listContacts();
  return contacts[`user:${clean}`] || null;
}

function createPerson({ name, username = null, telegramId = null }) {
  const cleanUsername = username ? normalizeUsername(username) : null;
  if (cleanUsername && findPersonByUsername(cleanUsername)) {
    throw new Error(`Человек с ником @${cleanUsername} уже есть`);
  }

  const contact = cleanUsername ? findContactByUsername(cleanUsername) : null;
  const person = {
    id: crypto.randomBytes(4).toString('hex'),
    name: String(name || '').trim() || 'Без имени',
    username: cleanUsername,
    telegramId: telegramId ? Number(telegramId) : contact?.id ? Number(contact.id) : null,
    createdAt: new Date().toISOString(),
  };

  const people = listPeople();
  people.push(person);
  savePeople(people);
  fs.mkdirSync(personDir(person.id), { recursive: true });
  writeJson(personStatusPath(person.id), defaultStatus());
  return person;
}

function updatePerson(personId, patch) {
  const people = listPeople();
  const idx = people.findIndex((person) => person.id === personId);
  if (idx === -1) return null;

  const next = { ...people[idx], ...patch };
  if (Object.prototype.hasOwnProperty.call(patch, 'username')) {
    next.username = patch.username ? normalizeUsername(patch.username) : null;
    if (next.username) {
      const clash = people.find(
        (person) => person.id !== personId && normalizeUsername(person.username) === next.username
      );
      if (clash) throw new Error(`Ник @${next.username} уже занят профилем «${clash.name}»`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'telegramId')) {
    next.telegramId = patch.telegramId == null ? null : Number(patch.telegramId);
  }
  if (next.username && next.telegramId == null) {
    const contact = findContactByUsername(next.username);
    if (contact?.id) next.telegramId = Number(contact.id);
  }

  people[idx] = next;
  savePeople(people);
  return next;
}

function deletePerson(personId) {
  const people = listPeople().filter((person) => person.id !== personId);
  savePeople(people);
  const dir = personDir(personId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return people;
}

function getConfig(personId) {
  if (!personId) return null;
  return normalizeConfig(readJson(personConfigPath(personId), null));
}

function setConfig(personId, config) {
  if (!personId) throw new Error('personId is required');
  writeJson(personConfigPath(personId), config);
  return config;
}

function getStatus(personId) {
  if (!personId) return defaultStatus();
  return { ...defaultStatus(), ...readJson(personStatusPath(personId), {}) };
}

function setStatus(personId, partial) {
  if (!personId) throw new Error('personId is required');
  const next = { ...getStatus(personId), ...partial, updatedAt: new Date().toISOString() };
  writeJson(personStatusPath(personId), next);
  return next;
}

function migrateLegacyIfNeeded() {
  ensureDataDir();
  const existing = readJson(PEOPLE_FILE, null);
  if (Array.isArray(existing)) return;

  const legacyConfig = normalizeConfig(readJson(LEGACY_CONFIG, null));
  const legacyStatus = readJson(LEGACY_STATUS, null);
  const admin = getAdmin();

  if (!legacyConfig) {
    savePeople([]);
    return;
  }

  const person = {
    id: 'self',
    name: 'Я',
    username: admin?.username ? normalizeUsername(admin.username) : null,
    telegramId: admin?.id ? Number(admin.id) : getAdminId(),
    createdAt: new Date().toISOString(),
  };

  savePeople([person]);
  fs.mkdirSync(personDir(person.id), { recursive: true });
  writeJson(personConfigPath(person.id), legacyConfig);
  writeJson(personStatusPath(person.id), { ...defaultStatus(), ...(legacyStatus || {}) });
}

function seedConfigFromVisaEnv() {
  migrateLegacyIfNeeded();
  const people = listPeople();
  if (people.length > 0) return getConfig(people[0].id);

  const visaEnv = parseEnvFile(path.join(ROOT, 'us-visa-bot', 'src', '.env'));
  if (!visaEnv.EMAIL || !visaEnv.PASSWORD) return null;

  const admin = getAdmin();
  const person = createPerson({
    name: 'Я',
    username: admin?.username || null,
    telegramId: admin?.id || getAdminId(),
  });

  // Credentials only. The search window is never guessed here — the person must
  // set it in the wizard, otherwise the worker refuses to run.
  const config = {
    EMAIL: visaEnv.EMAIL,
    PASSWORD: visaEnv.PASSWORD,
    COUNTRY_CODE: (visaEnv.COUNTRY_CODE || 'ca').toLowerCase(),
    SCHEDULE_ID: visaEnv.SCHEDULE_ID,
    FACILITY_ID: visaEnv.FACILITY_ID,
    CURRENT_DATE: visaEnv.CURRENT_DATE || '',
    MIN_DATE: visaEnv.MIN_DATE || '',
    MAX_DATE: visaEnv.MAX_DATE || visaEnv.TARGET_DATE || '',
    REFRESH_DELAY: String(process.env.REFRESH_DELAY || 120),
  };

  setConfig(person.id, config);
  return config;
}

module.exports = {
  ROOT,
  DATA_DIR,
  parseEnvFile,
  isPlaceholderId,
  normalizeUsername,
  getAdmin,
  setAdmin,
  getAdminId,
  listPeople,
  getPerson,
  findPersonByUsername,
  rememberContact,
  findContactByUsername,
  createPerson,
  updatePerson,
  deletePerson,
  getConfig,
  setConfig,
  getStatus,
  setStatus,
  seedConfigFromVisaEnv,
  migrateLegacyIfNeeded,
};
