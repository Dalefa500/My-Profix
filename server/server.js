// Сервер приложения «Финансы дизайн-студии».
// Без внешних зависимостей: только Node.js. Хранит общие данные компании
// и отдаёт веб-приложение обоим учредителям.

import http from 'node:http';
import path from 'node:path';
import { promises as fs, createReadStream } from 'node:fs';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

import { applyOps, validateOps, normalizeData, emptyData, SCHEMA_VERSION } from '../finance/js/ops.js';
import {
  ensureDir, readJSON, writeJSON, appendLine, withLock, withAuthLock, DATA_DIR,
} from './storage.js';
import {
  createChallenge, verifyRegistration, verifyAssertion, b64url,
} from './webauthn.js';
import {
  authenticate, authenticateByCode, createSession, destroySession, userForToken,
  publicUser, loadUsers, createUser, changePassword, setName, beginLogin, canEdit,
} from './auth.js';
import { fetchUsdRate } from './nbt.js';
import { buildReport } from './reports.js';
import { config, publicConfig, brandFile } from './config.js';

// Вход можно отключить: тогда приложение открывается сразу, без логина
// и пароля. Включается обратно снятием этой настройки — данные и учётные
// записи при этом сохраняются.
const AUTH_DISABLED = process.env.AUTH_DISABLED === '1';
const OPEN_USER = { id: 'usr_open', login: 'open', name: 'Студия', role: 'admin' };

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const STATE_FILE = 'state.json';
const PASSKEY_FILE = 'passkeys.json';
const COOKIE = config.cookie;
const APP_DIR = path.join(ROOT, 'finance');
const MAX_BODY = 4 * 1024 * 1024;
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
const PHOTO_MAX_BYTES = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
};

// ------------------------------------------------------------ данные компании

let cache = null; // { rev, state }

async function loadState() {
  if (cache) return cache;
  const stored = await readJSON(STATE_FILE, null);
  if (!stored || typeof stored.rev !== 'number') {
    const state = emptyData();
    // Новая копия сразу подписана названием своей компании.
    state.settings.companyName = config.companyName;
    cache = { rev: 0, state };
    return cache;
  }

  // Переход на доллар пересчитывает все суммы. Перед этим один раз
  // откладываем копию исходных данных — на случай, если понадобится вернуться.
  const version = Number(stored.state?.settings?.schemaVersion) || 1;
  const needsMigration = version < SCHEMA_VERSION;
  if (needsMigration) {
    const backup = `state-before-v${SCHEMA_VERSION}.json`;
    if (!(await readJSON(backup, null))) {
      await writeJSON(backup, stored);
      console.log(`Копия данных до перехода на доллар: ${path.join(DATA_DIR, backup)}`);
    }
  }

  cache = { rev: stored.rev, state: normalizeData(stored.state) };

  if (needsMigration) {
    const next = { rev: cache.rev + 1, state: cache.state, updatedAt: new Date().toISOString() };
    await saveState(next);
    console.log('Суммы пересчитаны в доллары по курсу '
      + `${next.state.settings.usdRate} TJS за $1.`);
  }
  return cache;
}

// Память обновляем только после того, как запись на диск удалась:
// иначе при сбое записи сервер отдавал бы данные, которых нет на диске.
async function saveState(next) {
  await writeJSON(STATE_FILE, next);
  cache = next;
}

// Ранние записи подписаны безличным «Учредитель»: их вносили, пока вход
// в приложение ещё не был настроен. Один раз подставляем настоящее имя.
async function fixLegacyOwner() {
  const current = await loadState();
  if (current.state.settings.legacyOwnerFixed) return;

  const users = await loadUsers();
  const admin = users.find((item) => item.role === 'admin');
  const name = admin?.name;
  if (!name) return;

  await withLock(async () => {
    const state = normalizeData((await loadState()).state);
    let changed = 0;
    for (const collection of ['incomes', 'expenses', 'projects']) {
      for (const record of state[collection] || []) {
        for (const field of ['createdBy', 'owner']) {
          if (record[field] === 'Учредитель') {
            record[field] = name;
            changed += 1;
          }
        }
      }
    }
    state.settings = { ...state.settings, legacyOwnerFixed: true };
    const rev = (await loadState()).rev + 1;
    await saveState({ rev, state, updatedAt: new Date().toISOString() });
    if (changed) console.log(`Подпись «Учредитель» заменена на «${name}» в ${changed} записях.`);
  });
}

// Коллегаов студии заводим из учётных записей: обычно это те же два
// человека, что входят в приложение. Один раз, дальше список правится вручную.
async function ensureFounders() {
  const current = await loadState();
  if (current.state.founders?.length || current.state.settings.foundersSeeded) return;

  const users = await loadUsers();
  if (!users.length) return;

  await withLock(async () => {
    const state = normalizeData((await loadState()).state);
    if (!state.founders.length) {
      state.founders = users.map((user, index) => ({
        id: `fnd_seed${index + 1}`,
        name: user.name || user.login,
        role: user.role === 'admin' ? 'Полный доступ' : 'Только просмотр',
        note: '',
      }));
    }
    state.settings = { ...state.settings, foundersSeeded: true };
    const rev = (await loadState()).rev + 1;
    await saveState({ rev, state, updatedAt: new Date().toISOString() });
    console.log(`Коллеги студии заведены: ${state.founders.map((item) => item.name).join(', ')}.`);
  });
}

// ------------------------------------------- курс Национального банка

// Последняя попытка обращения к НБТ — чтобы не дёргать сайт на каждый заход.
let rateCheck = { at: 0, error: '' };
const RATE_MIN_INTERVAL = 30 * 60 * 1000;

async function refreshUsdRate({ force = false } = {}) {
  const current = await loadState();
  const settings = current.state.settings || {};
  const today = new Date().toISOString().slice(0, 10);

  if (!force) {
    if (settings.usdRateSource === 'nbt' && settings.usdRateDate === today) {
      return { ok: true, rate: { value: settings.usdRate, date: settings.usdRateDate }, cached: true };
    }
    if (Date.now() - rateCheck.at < RATE_MIN_INTERVAL) {
      return { ok: false, error: rateCheck.error || 'Курс недавно уже проверяли' };
    }
  }

  rateCheck = { at: Date.now(), error: '' };
  const result = await fetchUsdRate();
  if (!result.ok) {
    rateCheck.error = result.error;
    if (result.details) console.log(`Курс НБТ: ${result.details}`);
    return result;
  }

  const rate = result.rate;
  // Резкий скачок курса — повод присмотреться: так выглядит и настоящее
  // изменение, и ошибка разбора чужой страницы. Курс применяем, но
  // отмечаем это в журнале, чтобы причина была видна.
  const previous = Number(settings.usdRate) || 0;
  if (previous > 0) {
    const jump = Math.abs(rate.value - previous) / previous;
    if (jump > 0.15) {
      console.log(`Курс НБТ заметно изменился: было ${previous}, стало ${rate.value} TJS за $1.`);
    }
  }
  const same = settings.usdRate === rate.value && settings.usdRateDate === (rate.date || today);
  if (!same) {
    await withLock(async () => {
      const state = normalizeData((await loadState()).state);
      state.settings = {
        ...state.settings,
        usdRate: rate.value,
        usdRateDate: rate.date || today,
        usdRateSource: 'nbt',
        usdRateCheckedAt: new Date().toISOString(),
      };
      const rev = (await loadState()).rev + 1;
      await saveState({ rev, state, updatedAt: new Date().toISOString() });
    });
  }
  return { ok: true, rate };
}

// --------------------------------------------------------- вход по Face ID

// Одноразовые запросы живут пять минут — этого хватает, чтобы поднести лицо.
const challenges = new Map();

const MAX_CHALLENGES = 500;
const MAX_CHALLENGES_PER_IP = 10;
let challengeSweepAt = 0;

function rememberChallenge(challenge, payload = {}) {
  const now = Date.now();
  // Просроченные убираем не чаще раза в секунду, а общее число держим
  // ограниченным: запрос без входа не должен раздувать память сервера.
  if (now - challengeSweepAt > 1000) {
    challengeSweepAt = now;
    for (const [key, item] of challenges) {
      if (item.expiresAt < now) challenges.delete(key);
    }
  }
  // С одного адреса — не больше MAX_PER_IP ожидающих запросов: поток
  // запросов с одного адреса вытесняет только свои же, а не чужие входы.
  if (payload.ip) {
    const own = [...challenges].filter(([, item]) => item.ip === payload.ip);
    while (own.length >= MAX_CHALLENGES_PER_IP) challenges.delete(own.shift()[0]);
  }
  while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);
  challenges.set(challenge, { ...payload, expiresAt: now + 5 * 60 * 1000 });
}

function takeChallenge(challenge) {
  const item = challenges.get(challenge);
  challenges.delete(challenge);
  if (!item || item.expiresAt < Date.now()) return null;
  return item;
}

// Адрес, для которого создаются ключи. Ключ, созданный на одном домене,
// на другом не работает — это и защищает от поддельных страниц.
function rpFromRequest(req) {
  const host = String(req.headers.host || 'localhost');
  const hostname = host.split(':')[0];
  const secure = isSecure(req) || hostname === 'localhost' || hostname === '127.0.0.1';
  return {
    id: hostname,
    host,
    // Без шифрования Face ID допускаем только при проверке на своём компьютере.
    origins: hostname === 'localhost' || hostname === '127.0.0.1'
      ? [`https://${host}`, `https://${hostname}`, `http://${host}`]
      : [`https://${host}`, `https://${hostname}`],
    secure,
  };
}

async function loadPasskeys() {
  return (await readJSON(PASSKEY_FILE, [])) || [];
}

async function savePasskeys(list) {
  await writeJSON(PASSKEY_FILE, list);
}

// ------------------------------------------------------------------ утилиты

function send(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function isSecure(req) {
  if (process.env.FORCE_SECURE_COOKIE === '1') return true;
  return (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(req, token, maxAge) {
  const parts = [
    `${COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isSecure(req)) parts.push('Secure');
  return parts.join('; ');
}

// Адрес посетителя. Приложение стоит за nginx, и настоящий адрес
// nginx кладёт в X-Real-IP. Заголовку X-Forwarded-For верить нельзя:
// его левую часть присылает сам посетитель и может подставить что угодно.
// X-Real-IP учитываем, только если запрос пришёл от nginx с этого же сервера.
function clientIp(req) {
  const socket = req.socket.remoteAddress || 'unknown';
  const local = socket === '127.0.0.1' || socket === '::1' || socket === '::ffff:127.0.0.1';
  const real = String(req.headers['x-real-ip'] || '').trim();
  return local && real ? real : socket;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Некорректный JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Метка «свой телефон»: после успешного входа браузер получает долгую куку,
// подписанную секретом сервера. Она ничего не открывает сама по себе —
// только освобождает от общего предела неудачных входов.
const DEVICE_COOKIE = `${COOKIE}_dev`;
let deviceSecret = null;

async function getDeviceSecret() {
  if (deviceSecret) return deviceSecret;
  const stored = await readJSON('device-secret.json', null);
  if (stored?.secret) {
    deviceSecret = stored.secret;
  } else {
    deviceSecret = randomBytes(32).toString('hex');
    await writeJSON('device-secret.json', { secret: deviceSecret });
  }
  return deviceSecret;
}

// Подпись привязана к текущему коду пользователя (его хэшу): сменили код
// или удалили пользователя — старые метки перестают действовать.
async function deviceSignature(user) {
  return createHmac('sha256', await getDeviceSecret())
    .update(`${user.id}.${user.hash || ''}`)
    .digest();
}

async function deviceCookie(req, user) {
  const sign = (await deviceSignature(user)).toString('hex');
  const parts = [`${DEVICE_COOKIE}=${user.id}.${sign}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${400 * 24 * 3600}`];
  if (isSecure(req)) parts.push('Secure');
  return parts.join('; ');
}

async function isTrustedDevice(req) {
  const value = readCookie(req, DEVICE_COOKIE) || '';
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return false;
  const user = (await loadUsers()).find((item) => item.id === value.slice(0, dot));
  if (!user) return false;
  const expected = await deviceSignature(user);
  const given = Buffer.from(value.slice(dot + 1), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function currentUser(req) {
  return userForToken(readCookie(req, COOKIE));
}

// --------------------------------------------------------------------- API

// Запрос, меняющий данные, должен прийти со страницы самого приложения:
// формы с чужих сайтов (в том числе с соседнего поддомена) отсекаем.
function crossSiteProblem(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return 'Нужен запрос в формате JSON';
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return 'Запрос с другого сайта отклонён';
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      if (new URL(origin).host !== req.headers.host) return 'Запрос с другого сайта отклонён';
    } catch {
      return 'Запрос с другого сайта отклонён';
    }
  }
  return null;
}

async function handleApi(req, res, url) {
  const route = url.pathname.replace(/^\/api/, '') || '/';
  const crossSite = crossSiteProblem(req);
  if (crossSite) return send(res, 403, { error: crossSite });

  // Название, цвет и надписи компании нужны ещё до входа — экрану входа.
  if (route === '/config' && req.method === 'GET') {
    return send(res, 200, publicConfig());
  }

  if (AUTH_DISABLED && (route === '/login' || route === '/logout') && req.method === 'POST') {
    return send(res, 200, { user: OPEN_USER, authDisabled: true });
  }

  if (route === '/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const attempt = beginLogin(ip, { trusted: await isTrustedDevice(req) });
    if (attempt === 'blocked') {
      return send(res, 429, { error: 'Слишком много попыток. Попробуйте через 15 минут.' });
    }
    if (attempt === 'busy') {
      return send(res, 429, { error: 'Подождите секунду и повторите' });
    }
    let body;
    let user = null;
    try {
      body = await readBody(req);
      // Вход по коду (одно поле) или по логину с паролем — оба варианта работают.
      user = body.code
        ? await authenticateByCode(body.code)
        : await authenticate(body.login, body.password);
    } finally {
      if (user) attempt.succeed();
      else attempt.fail();
    }
    if (!user) {
      return send(res, 401, { error: body.code ? 'Неверный код' : 'Неверный логин или пароль' });
    }
    const { token, maxAge } = await createSession(user.id);
    return send(res, 200, { user: publicUser(user) }, {
      'Set-Cookie': [sessionCookie(req, token, maxAge), await deviceCookie(req, user)],
    });
  }

  // Запрос на вход по Face ID — доступен без входа в приложение.
  if (route === '/passkey/login/options' && req.method === 'POST') {
    const rp = rpFromRequest(req);
    const passkeys = await loadPasskeys();
    const challenge = createChallenge();
    rememberChallenge(challenge, { kind: 'login', ip: clientIp(req) });
    return send(res, 200, {
      challenge,
      rpId: rp.id,
      available: passkeys.length > 0,
      allowCredentials: passkeys.map((item) => ({ id: item.id, type: 'public-key' })),
    });
  }

  if (route === '/passkey/login/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const rp = rpFromRequest(req);
    const passkeys = await loadPasskeys();
    const credential = passkeys.find((item) => item.id === body.id);
    if (!credential) return send(res, 401, { error: 'Этот телефон не привязан' });

    const clientData = JSON.parse(b64url.decode(body.response.clientDataJSON).toString('utf8'));
    if (!takeChallenge(clientData.challenge)) {
      return send(res, 401, { error: 'Запрос устарел, попробуйте ещё раз' });
    }
    try {
      const result = verifyAssertion({
        response: body.response,
        challenge: clientData.challenge,
        origins: rp.origins,
        rpId: rp.id,
        credential,
      });
      await withAuthLock(async () => {
        const fresh = await loadPasskeys();
        const stored = fresh.find((item) => item.id === credential.id);
        if (!stored) return;
        stored.signCount = result.signCount;
        stored.usedAt = new Date().toISOString();
        await savePasskeys(fresh);
      });
    } catch (error) {
      return send(res, 401, { error: error.message });
    }

    const users = await loadUsers();
    const owner = users.find((item) => item.id === credential.userId);
    if (!owner) return send(res, 401, { error: 'Учётная запись не найдена' });
    const { token, maxAge } = await createSession(owner.id);
    return send(res, 200, { user: publicUser(owner) }, {
      'Set-Cookie': [sessionCookie(req, token, maxAge), await deviceCookie(req, owner)],
    });
  }

  if (route === '/logout' && req.method === 'POST') {
    await destroySession(readCookie(req, COOKIE));
    return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; Max-Age=0` });
  }

  const user = AUTH_DISABLED ? OPEN_USER : await currentUser(req);
  if (!user) return send(res, 401, { error: 'Требуется вход' });

  if (route === '/session' && req.method === 'GET') {
    return send(res, 200, { user: publicUser(user), authDisabled: AUTH_DISABLED });
  }

  if (route === '/state' && req.method === 'GET') {
    const current = await loadState();
    return send(res, 200, current);
  }

  // Курс НБТ сохраняется в общих настройках студии, поэтому обновлять его
  // может только тот, кому разрешено менять данные.
  if (route === '/rate' && req.method === 'POST') {
    if (!canEdit(user)) {
      return send(res, 403, { ok: false, error: 'У вас доступ только для просмотра' });
    }
    const result = await refreshUsdRate({ force: true });
    const current = await loadState();
    return send(res, result.ok ? 200 : 502, {
      ok: result.ok,
      error: result.error || '',
      details: result.details || '',
      settings: current.state.settings,
      rev: current.rev,
    });
  }

  // Отчёт в PDF. Отдаётся готовым файлом, чтобы его можно было сразу
  // переслать клиенту или сотруднику прямо с телефона.
  if (route === '/report' && req.method === 'GET') {
    const params = url.searchParams;
    // Даты — только в виде ГГГГ-ММ-ДД: «abc» вместо даты — ошибка, а не
    // отчёт «за 1 января 1970».
    const isDate = (value) => {
      if (!value) return true;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const [y, m, d] = value.split('-').map(Number);
      const date = new Date(Date.UTC(y, m - 1, d));
      return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
    };
    const from = params.get('from') || '';
    const to = params.get('to') || '';
    if (!isDate(from) || !isDate(to) || (from && to && from > to)) {
      return send(res, 400, { error: 'Неверный период отчёта' });
    }
    const current = await loadState();
    let report = null;
    try {
      report = buildReport(current.state, {
        type: params.get('type') || '',
        id: params.get('id') || '',
        from: params.get('from') || '',
        to: params.get('to') || '',
      });
    } catch (error) {
      console.error('Отчёт не собрался:', error);
      return send(res, 500, { error: 'Не удалось собрать отчёт' });
    }
    if (!report) return send(res, 404, { error: 'Отчёт не найден' });

    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': report.buffer.length,
      // inline — чтобы на телефоне открылся просмотрщик с кнопкой «Поделиться».
      'Content-Disposition': `inline; filename="report.pdf"; filename*=UTF-8''${encodeFileName(report.name)}`,
      'Cache-Control': 'no-store',
    });
    return res.end(report.buffer);
  }

  // Фотографии клиентов, сотрудников и коллег. Хранятся отдельными файлами
  // в папке данных (их забирает и ежедневная копия), а в самих данных у
  // записи остаётся только имя файла — так синхронизация не тяжелеет.
  if (route === '/photos' && req.method === 'POST') {
    if (!canEdit(user)) {
      return send(res, 403, { error: 'У вас доступ только для просмотра' });
    }
    const body = await readBody(req);
    const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
    const bytes = match ? Buffer.from(match[1], 'base64') : null;
    if (!bytes || bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      return send(res, 400, { error: 'Нужна фотография в формате JPEG' });
    }
    if (bytes.length > PHOTO_MAX_BYTES) {
      return send(res, 413, { error: 'Фотография слишком большая' });
    }
    const id = randomBytes(12).toString('hex');
    await fs.mkdir(PHOTO_DIR, { recursive: true });
    await fs.writeFile(path.join(PHOTO_DIR, `${id}.jpg`), bytes, { mode: 0o640 });
    return send(res, 200, { id });
  }

  const photo = /^\/photos\/([a-f0-9]{24})$/.exec(route);
  if (photo && req.method === 'GET') {
    let bytes;
    try {
      bytes = await fs.readFile(path.join(PHOTO_DIR, `${photo[1]}.jpg`));
    } catch {
      return send(res, 404, { error: 'Фото не найдено' });
    }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': bytes.length,
      // Имя файла новое при каждой замене фото, поэтому его можно
      // хранить в телефоне сколько угодно — но только у вошедшего.
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    return res.end(bytes);
  }

  if (route === '/ops' && req.method === 'POST') {
    // Пользователь с доступом только на просмотр не может менять данные.
    // Проверка именно здесь, на сервере: интерфейс можно обойти, сервер — нет.
    if (!canEdit(user)) {
      return send(res, 403, { error: 'У вас доступ только для просмотра' });
    }
    const body = await readBody(req);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    if (!ops.length) {
      const current = await loadState();
      return send(res, 200, current);
    }
    try {
      const result = await withLock(async () => {
        const current = await loadState();
        // Операции адресуются по id записей, поэтому применяются к текущим
        // данным независимо от того, какую версию видел клиент.
        // Операции применяются к копии: если хоть одна в пакете отклонена,
        // не должно остаться ни следа от остальных — ни в памяти, ни на диске.
        if (ops.some((item) => item?.type === 'replace')) {
          throw Object.assign(new Error('Замена всех данных разом через приложение запрещена'), { rejected: true });
        }
        let state;
        try {
          validateOps(ops);
          // Данные уже приведены к нужному виду при загрузке — здесь их
          // не пересобираем (и не запускаем перевод старой схемы).
          state = applyOps(structuredClone(current.state), ops);
        } catch (error) {
          error.rejected = true;
          throw error;
        }
        const next = { rev: current.rev + 1, state, updatedAt: new Date().toISOString() };
        await saveState(next);
        // Журнал — вспомогательный: его сбой не отменяет уже сохранённое.
        await appendLine('log.jsonl', {
          at: next.updatedAt, rev: next.rev, user: user.login, ops,
        }).catch((error) => console.error('Журнал изменений не записан:', error.message));
        return next;
      });
      return send(res, 200, result);
    } catch (error) {
      // 422 — только когда сами операции неверны: такие клиент выбрасывает.
      // Сбой записи (диск заполнен, нет прав) — 503: клиент повторит позже
      // и ничего из очереди не потеряет.
      if (error.rejected) return send(res, 422, { error: error.message || 'Операция отклонена' });
      console.error('Не удалось сохранить данные:', error);
      return send(res, 503, { error: 'Сервер временно не может сохранить данные — повторим автоматически' });
    }
  }

  // Привязка Face ID — только для того, кто уже вошёл по коду.
  if (route === '/passkey/register/options' && req.method === 'POST') {
    const rp = rpFromRequest(req);
    if (!rp.secure) {
      return send(res, 400, { error: 'Face ID работает только по защищённому адресу (https)' });
    }
    const passkeys = await loadPasskeys();
    const challenge = createChallenge();
    rememberChallenge(challenge, { kind: 'register', userId: user.id, ip: clientIp(req) });
    return send(res, 200, {
      challenge,
      rp: { id: rp.id, name: config.companyName },
      user: {
        id: b64url.encode(Buffer.from(user.id)),
        name: user.login,
        displayName: user.name,
      },
      excludeCredentials: passkeys
        .filter((item) => item.userId === user.id)
        .map((item) => ({ id: item.id, type: 'public-key' })),
    });
  }

  if (route === '/passkey/register/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const rp = rpFromRequest(req);
    const clientData = JSON.parse(b64url.decode(body.response.clientDataJSON).toString('utf8'));
    const pending = takeChallenge(clientData.challenge);
    if (!pending || pending.userId !== user.id) {
      return send(res, 400, { error: 'Запрос устарел, попробуйте ещё раз' });
    }
    try {
      const credential = verifyRegistration({
        response: body.response,
        challenge: clientData.challenge,
        origins: rp.origins,
        rpId: rp.id,
      });
      const already = await withAuthLock(async () => {
        const passkeys = await loadPasskeys();
        if (passkeys.some((item) => item.id === credential.credentialId)) return true;
        passkeys.push({
          id: credential.credentialId,
          userId: user.id,
          publicKey: credential.publicKey,
          alg: credential.alg,
          signCount: credential.signCount,
          label: String(body.label || 'Телефон').slice(0, 40),
          createdAt: new Date().toISOString(),
        });
        await savePasskeys(passkeys);
        return false;
      });
      return send(res, 200, already ? { ok: true, already: true } : { ok: true });
    } catch (error) {
      return send(res, 400, { error: error.message });
    }
  }

  if (route === '/passkey' && req.method === 'GET') {
    const rp = rpFromRequest(req);
    const passkeys = await loadPasskeys();
    return send(res, 200, {
      secure: rp.secure,
      passkeys: passkeys
        .filter((item) => item.userId === user.id)
        .map((item) => ({ id: item.id, label: item.label, createdAt: item.createdAt, usedAt: item.usedAt })),
    });
  }

  if (route === '/passkey/delete' && req.method === 'POST') {
    const body = await readBody(req);
    await withAuthLock(async () => {
      const passkeys = await loadPasskeys();
      const next = passkeys.filter((item) => !(item.id === body.id && item.userId === user.id));
      await savePasskeys(next);
    });
    return send(res, 200, { ok: true });
  }

  if (route === '/users' && req.method === 'GET') {
    const users = await loadUsers();
    return send(res, 200, { users: users.map(publicUser) });
  }

  if (route === '/users' && req.method === 'POST') {
    if (AUTH_DISABLED) {
      return send(res, 400, { error: 'Вход в приложение сейчас отключён' });
    }
    const body = await readBody(req);
    if (body.id !== user.id) {
      return send(res, 403, { error: 'Можно менять только своё имя' });
    }
    const updated = await setName(body.id, body.name);
    return send(res, 200, { user: updated });
  }

  if (route === '/password' && req.method === 'POST') {
    if (AUTH_DISABLED) {
      return send(res, 400, { error: 'Вход в приложение сейчас отключён — пароль не используется' });
    }
    const body = await readBody(req);
    try {
      const result = await changePassword(user, body.currentPassword, body.newPassword, readCookie(req, COOKIE));
      // Метка «свой телефон» подписана старым кодом — выдаём новую.
      const fresh = (await loadUsers()).find((item) => item.id === user.id);
      return send(res, 200, { ok: true, removedPasskeys: result?.removedPasskeys || 0 }, fresh
        ? { 'Set-Cookie': await deviceCookie(req, fresh) } : {});
    } catch (error) {
      return send(res, 400, { error: error.message });
    }
  }

  return send(res, 404, { error: 'Не найдено' });
}

// Имя файла для заголовка Content-Disposition (RFC 5987): кириллица
// кодируется, апострофы и скобки тоже — иначе браузер отбросит имя.
// Длину ограничиваем, а «битые» символы заменяем.
function encodeFileName(name) {
  const safe = String(name || 'report.pdf').toWellFormed?.() ?? String(name || 'report.pdf');
  const trimmed = [...safe].slice(0, 120).join('');
  const withExt = trimmed.toLowerCase().endsWith('.pdf') ? trimmed : `${trimmed}.pdf`;
  return encodeURIComponent(withExt).replace(/['()*!]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

// ------------------------------------------------------------ статические файлы

// Оформление компании, которое собирается на лету: заголовок страницы,
// манифест для установки на телефон, фирменный цвет и значок.
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function faviconSvg() {
  const letters = escapeHtml(config.initials);
  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>`
    + `<rect width='32' height='32' rx='8' fill='#393f4b'/>`
    + `<text x='16' y='20' font-family='-apple-system,Inter,sans-serif' font-size='${letters.length > 2 ? 9 : 11}' `
    + `font-weight='500' fill='#ecf4f7' text-anchor='middle'>${letters}</text>`
    + `<rect x='9' y='24' width='14' height='2' rx='1' fill='${config.color}'/></svg>`;
}

async function sendIndex(res) {
  let page = await fs.readFile(path.join(APP_DIR, 'index.html'), 'utf8');
  const name = escapeHtml(config.companyName);
  const brand = JSON.stringify(publicConfig()).replace(/</g, '\\u003c');
  // Замены — функциями: в строке-замене символы «$&», «$1» в названии
  // компании были бы поняты как служебные и испортили бы страницу.
  page = page
    .replace(/<title>[^<]*<\/title>/, () => `<title>${name} — финансы</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, (_, start) => `${start}${name} — учёт финансов студии: проекты, клиенты, сотрудники, приходы, расходы и отчёты.`)
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*/, (_, start) => `${start}${name}`)
    .replace(/<link rel="icon"[^>]*>/, () => (brandFile('icon.svg')
      ? '<link rel="icon" href="brand/icon.svg" type="image/svg+xml">'
      : `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(faviconSvg())}">`))
    .replace('<link rel="stylesheet" href="css/app.css">', () => '<link rel="stylesheet" href="css/app.css">\n<link rel="stylesheet" href="brand.css">\n'
      + `<script>window.__BRAND__ = ${brand};</script>`);
  res.writeHead(200, {
    'Content-Type': MIME['.html'],
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(page);
}

// Смешать два цвета #rrggbb (доля первого — share), как color-mix в CSS.
function mixHex(a, b, share) {
  const parse = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [x, y] = [parse(a), parse(b)];
  return `#${x.map((value, i) => Math.round(value * share + y[i] * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

async function sendManifest(res) {
  const manifest = JSON.parse(await fs.readFile(path.join(APP_DIR, 'manifest.webmanifest'), 'utf8'));
  // У Line Design идентификатор не меняем — установленные значки на телефонах
  // остаются теми же. У остальных копий — свой, чтобы не путались.
  if (config.slug !== 'line-design') manifest.id = `./?app=${config.slug}`;
  manifest.name = `${config.companyName} — финансы студии`;
  manifest.short_name = config.companyName.length <= 12 ? config.companyName : 'Финансы';
  manifest.description = `Учёт финансов ${config.companyName}: проекты, клиенты, сотрудники, приходы, расходы и отчёты.`;
  // Цвета заставки и полосы статуса — в тонах компании (у Line Design свои).
  if (!(config.slug === 'line-design' && config.color === '#910029')) {
    manifest.background_color = mixHex(config.color, '#f6f3ef', 0.07);
    manifest.theme_color = mixHex(config.color, '#14110f', 0.09);
  }
  res.writeHead(200, { 'Content-Type': MIME['.webmanifest'], 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(manifest, null, 2));
}

// Фирменный цвет компании поверх общего оформления. Оттенки выводятся
// из одного цвета, чтобы при установке хватало одной настройки.
function sendBrandCss(res) {
  const c = config.color;
  // У Line Design оттенки подобраны вручную в app.css — их не трогаем.
  if (config.slug === 'line-design' && c === '#910029') {
    res.writeHead(200, { 'Content-Type': MIME['.css'], 'Cache-Control': 'no-cache' });
    res.end('/* Line Design: фирменные цвета заданы в app.css */\n');
    return;
  }
  const darkVars = `  --bg: color-mix(in srgb, ${c} 9%, #14110f);
  --surface: color-mix(in srgb, ${c} 11%, #1d1916);
  --surface-2: color-mix(in srgb, ${c} 13%, #25201c);
  --line: color-mix(in srgb, ${c} 16%, #302a25);
  /* Кнопки — фирменным цветом (белый текст читается), а цветной текст на
     тёмном фоне — светлее (--accent-text), иначе он тонет. */
  --accent: ${c};
  --accent-text: color-mix(in srgb, ${c} 62%, #fff);
  --accent-soft: color-mix(in srgb, ${c} 28%, #1b1712);
  --muted: color-mix(in srgb, ${c} 12%, #a0978e);
  --brand-signature: color-mix(in srgb, ${c} 85%, #fff);
  --signature-hi: color-mix(in srgb, ${c} 65%, #fff);
  --signature-lo: color-mix(in srgb, ${c} 50%, #000);`;
  const css = `/* Фирменный цвет компании — собирается сервером. */
:root {
  --brand-burgundy: ${c};
  --brand-signature: ${c};
  --signature-hi: color-mix(in srgb, ${c} 70%, #ffd98a);
  --signature-lo: color-mix(in srgb, ${c} 50%, #000);
  --signature-on-dark: color-mix(in srgb, ${c} 85%, #fff);
  --signature-on-dark-hi: color-mix(in srgb, ${c} 65%, #fff);
  --signature-on-dark-lo: color-mix(in srgb, ${c} 55%, #000);
  --accent: ${c};
  --accent-soft: color-mix(in srgb, ${c} 12%, #fff);
  --hero-from: ${c};
  --hero-to: color-mix(in srgb, ${c} 45%, #000);
  /* Светлая тема — тёплая нейтральная с оттенком фирменного цвета. */
  --bg: color-mix(in srgb, ${c} 7%, #f6f3ef);
  --surface-2: color-mix(in srgb, ${c} 5%, #faf8f5);
  --line: color-mix(in srgb, ${c} 14%, #e6e0d9);
  /* Приглушённый текст — тёплый и достаточно тёмный для чтения. */
  --muted: color-mix(in srgb, ${c} 15%, #5f5750);
}
/* Тёмная тема — нейтральная с оттенком фирменного цвета. */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
${darkVars}
  }
}
:root[data-theme="dark"] {
${darkVars}
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .tabbar__item.is-active { color: var(--accent-text); }
}
:root[data-theme="dark"] .tabbar__item.is-active { color: var(--accent-text); }
/* Экран входа — в тонах компании, а не в серо-синих тонах Line Design. */
.auth {
  background: linear-gradient(165deg, color-mix(in srgb, ${c} 32%, #1c1612) 0%,
    color-mix(in srgb, ${c} 14%, #15110d) 45%, #0e0b08 100%);
}
`;
  res.writeHead(200, { 'Content-Type': MIME['.css'], 'Cache-Control': 'no-cache' });
  res.end(css);
}

async function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end('Неверный адрес');
    return;
  }
  // Наружу отдаётся только само приложение — папка finance/.
  // Код сервера, данные, .git и прочие файлы репозитория недоступны.
  if (!pathname.startsWith('/finance/') && pathname !== '/finance') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Страница не найдена');
    return;
  }
  if (pathname === '/finance') {
    // Без косой черты относительные адреса стилей и скриптов «уезжают» в корень.
    res.writeHead(302, { Location: `/finance/${url.search}` }).end();
    return;
  }
  let relative = pathname.slice('/finance'.length) || '/';
  if (relative.endsWith('/')) relative += 'index.html';
  // Служебные файлы (описания, инструкции по установке) наружу не отдаём.
  if (relative.includes('\0') || relative.split('/').some((part) => part.startsWith('.'))
    || /\.(md|txt|sh|log)$/i.test(relative)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Страница не найдена');
    return;
  }

  if (relative === '/index.html') return sendIndex(res);
  if (relative === '/manifest.webmanifest') return sendManifest(res);
  if (relative === '/brand.css') return sendBrandCss(res);

  // Свои иконки и логотип компании: из папки компании на сервере или из
  // оформления в программе (brands/<slug>). Иначе — стандартные иконки.
  let target = path.join(APP_DIR, relative);
  let branded = false;
  const brandMatch = relative.match(/^\/(?:brand\/)?((?:icon-\d+\.png)|(?:logo|icon)\.svg)$/);
  if (brandMatch) {
    const own = brandFile(brandMatch[1]);
    if (own) {
      target = own;
      branded = true;
    }
  }
  if (!branded && !target.startsWith(APP_DIR + path.sep)) {
    res.writeHead(403).end('Доступ запрещён');
    return;
  }
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      res.writeHead(302, { Location: `${pathname}/` }).end();
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // Приложение обновляется часто — браузер каждый раз сверяется с сервером.
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css'
        ? 'no-cache'
        : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Страница не найдена');
  }
}

// ------------------------------------------------------------------- запуск

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // Общие заголовки безопасности: приложение нельзя встроить в чужую
  // страницу, браузер не угадывает типы файлов, адрес не утекает наружу.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
  if (isSecure(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  try {
    if (url.pathname === '/') {
      res.writeHead(302, { Location: '/finance/' }).end();
      return;
    }
    if (url.pathname.startsWith('/api')) {
      await handleApi(req, res, url);
      return;
    }
    await serveStatic(req, res, url);
  } catch (error) {
    const status = error.status || 500;
    if (!res.headersSent) send(res, status, { error: error.message || 'Ошибка сервера' });
    else res.end();
  }
});

// При первом запуске создаются две учётные записи, пароли показываются один раз.
async function bootstrapUsers() {
  const users = await loadUsers();
  if (users.length) return;
  const created = [];
  // Кто заводится при первом запуске — задаётся при установке
  // (BOOTSTRAP_USERS). У Line Design — Шохин и Ризвон.
  const accounts = config.bootstrapUsers;
  const codes = new Set();
  for (const account of accounts) {
    let password;
    do {
      password = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
    } while (codes.has(password));
    codes.add(password);
    await createUser({ ...account, password });
    created.push({ ...account, password });
  }
  const lines = created.map((item) => `${item.name}: код ${item.password}`
    + (item.role === 'viewer' ? ' (только просмотр)' : ' (полный доступ: внесение, правки, удаление)'));
  await fs.writeFile(
    path.join(DATA_DIR, 'КОДЫ-ДЛЯ-ВХОДА.txt'),
    `${lines.join('\n')}\n\nСменить код можно в приложении: Ещё → Настройки.\n`,
    // Читать может только сама программа (и администратор сервера).
    { encoding: 'utf8', mode: 0o600 },
  );
  console.log('\nКоды для входа в приложение:');
  for (const line of lines) console.log(`  ${line}`);
  console.log(`  (коды также сохранены в ${path.join(DATA_DIR, 'КОДЫ-ДЛЯ-ВХОДА.txt')})\n`);
}

await ensureDir();
await bootstrapUsers();
await loadState();

await fixLegacyOwner().catch((error) => console.log('Подписи не поправились:', error.message));
await ensureFounders().catch((error) => console.log('Коллеги не завелись:', error.message));

// Курс подтягиваем при запуске и затем несколько раз в сутки: НБТ публикует
// его раз в день, но сервер может оказаться выключенным в момент публикации.
refreshUsdRate().then((result) => {
  if (result.ok && !result.cached) {
    console.log(`Курс НБТ: 1 $ = ${result.rate.value} TJS (${result.rate.date || 'без даты'})`);
  } else if (!result.ok) {
    console.log(`Курс НБТ не получен: ${result.error}. Работаем с последним сохранённым.`);
  }
});
setInterval(() => { refreshUsdRate().catch(() => {}); }, 6 * 60 * 60 * 1000).unref();
server.listen(PORT, HOST, () => {
  console.log(`${config.companyName} — финансы студии: http://localhost:${PORT}/finance/`);
  if (AUTH_DISABLED) {
    console.log('ВНИМАНИЕ: вход отключён — приложение открыто всем, кто знает адрес.');
  }
  console.log(`Данные хранятся в ${DATA_DIR}`);
});
