const express = require('express'), http = require('http'), crypto = require('crypto');
const provider = require('./m10'), mail = require('./mail');
const Database = require('better-sqlite3'), bcrypt = require('bcryptjs'), { WebSocketServer } = require('ws');
const fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000, PROD = process.env.NODE_ENV === 'production';
// На Render постоянный диск обычно подключается к /var/data. Без него SQLite
// лежит в файловой системе деплоя, которая может очищаться при новом деплое.
const DATA_DIR = process.env.DATA_DIR || (process.env.RENDER ? '/var/data' : __dirname);
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'data.db');
fs.mkdirSync(path.dirname(path.resolve(DB_FILE)), { recursive: true });
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, pass TEXT, role TEXT DEFAULT 'user', coins INTEGER DEFAULT 50, banned INTEGER DEFAULT 0, city TEXT DEFAULT '', about TEXT DEFAULT '', created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid INTEGER);
CREATE TABLE IF NOT EXISTS gifts_log(id INTEGER PRIMARY KEY, from_id INTEGER, to_id INTEGER, gift TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, from_id INTEGER, target_id INTEGER, text TEXT, created INTEGER, done INTEGER DEFAULT 0);`);

db.exec(`
CREATE TABLE IF NOT EXISTS dms(id INTEGER PRIMARY KEY, from_id INTEGER, to_id INTEGER, text TEXT, created INTEGER, read INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS blocks(uid INTEGER, bid INTEGER, PRIMARY KEY(uid,bid));
CREATE TABLE IF NOT EXISTS modlog(id INTEGER PRIMARY KEY, actor_id INTEGER, action TEXT, target_id INTEGER, info TEXT, created INTEGER);`);
db.exec('CREATE TABLE IF NOT EXISTS email_verifs(hash TEXT PRIMARY KEY, uid INTEGER, expires INTEGER)');
db.exec('CREATE TABLE IF NOT EXISTS pw_resets(hash TEXT PRIMARY KEY, uid INTEGER, expires INTEGER, created INTEGER)');
db.exec('CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, uid INTEGER, coins INTEGER, azn REAL, status TEXT, created INTEGER)');
try { db.exec("ALTER TABLE payments ADD COLUMN auto INTEGER DEFAULT 0"); } catch (e) { /* колонка уже есть */ }
try { db.exec("ALTER TABLE payments ADD COLUMN ref TEXT DEFAULT ''"); } catch (e) { /* колонка уже есть */ }
try { db.exec("ALTER TABLE users ADD COLUMN verified INTEGER DEFAULT 1"); } catch (e) { /* колонка уже есть; у старых пользователей = 1 */ }
try { db.exec("ALTER TABLE users ADD COLUMN ban_reason TEXT DEFAULT ''"); } catch (e) { /* колонка уже есть */ }
// ник без учёта регистра: Анна = анна = АННА (в SQLite lower() не понимает кириллицу, поэтому ключ считаем сами)
const nk = s => String(s || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
try { db.exec("ALTER TABLE users ADD COLUMN nkey TEXT"); } catch (e) { /* колонка уже есть */ }
db.exec('CREATE INDEX IF NOT EXISTS users_nkey ON users(nkey)');
db.prepare('SELECT id,name FROM users WHERE nkey IS NULL').all().forEach(u => db.prepare('UPDATE users SET nkey=? WHERE id=?').run(nk(u.name), u.id));
try { db.exec("ALTER TABLE users ADD COLUMN birth TEXT DEFAULT ''"); } catch (e) { /* колонка уже есть */ }
try { db.exec("ALTER TABLE users ADD COLUMN nick_at INTEGER DEFAULT 0"); } catch (e) { /* колонка уже есть */ }
db.exec('CREATE TABLE IF NOT EXISTS avatars(uid INTEGER PRIMARY KEY, img BLOB)');
try { db.exec("ALTER TABLE users ADD COLUMN avatar_v INTEGER DEFAULT 0"); } catch (e) { /* колонка уже есть */ }
try { db.exec("ALTER TABLE users ADD COLUMN ban_until INTEGER DEFAULT 0"); } catch (e) { /* колонка уже есть */ }
try { db.exec("ALTER TABLE users ADD COLUMN gender TEXT DEFAULT ''"); } catch (e) { /* колонка уже есть; 'm' — мужской, 'f' — женский */ }
// ban_until = 0 — блокировка навсегда, иначе время окончания в мс
const expireBan = u => { if (u && u.banned && u.ban_until && u.ban_until <= Date.now()) { db.prepare("UPDATE users SET banned=0, ban_until=0, ban_reason='' WHERE id=?").run(u.id); u.banned = 0; } return u; };
setInterval(() => db.prepare("UPDATE users SET banned=0, ban_until=0, ban_reason='' WHERE banned=1 AND ban_until>0 AND ban_until<=?").run(Date.now()), 60000);
const left = ms => { const m = Math.ceil(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60); return d ? d + ' дн. ' + h + ' ч.' : h ? h + ' ч. ' + (m % 60) + ' мин.' : m + ' мин.'; };
const logAct = (actor, action, target, info = '') =>
  db.prepare('INSERT INTO modlog(actor_id,action,target_id,info,created) VALUES(?,?,?,?,?)').run(actor, action, target || null, String(info).slice(0, 300), Date.now());
db.exec(`CREATE TABLE IF NOT EXISTS gifts_catalog(id TEXT PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 1, image TEXT DEFAULT '', created INTEGER)`);
const defaultGifts = [
  ['rose','🌹 Роза',5],['heart','💖 Сердце',10],['champ','🥂 Шампанское',20],['ring','💍 Кольцо',50]
];
for (const [id,name,price] of defaultGifts) db.prepare('INSERT OR IGNORE INTO gifts_catalog(id,name,price,created) VALUES(?,?,?,?)').run(id,name,price,Date.now());
const getGifts = () => Object.fromEntries(db.prepare('SELECT id,name AS t,price AS c,image FROM gifts_catalog ORDER BY created,id').all().map(g => [g.id,g]));
// тексты вопросов и названия подарков хранятся на клиенте (русский, азербайджанский, английский); сервер знает только число вопросов
const QN = { soft: 6, flirt: 5, kiss: 4 };
const RANK = { user: 0, moderator: 1, admin: 2 };

// Администратор создаётся при каждом запуске: ник ADMIN_NAME (по умолчанию Admin), пароль ADMIN_PASSWORD (по умолчанию natsuboq1988).
// ВАЖНО: пароль по умолчанию лежит в открытом виде в этом файле. На настоящем сайте задайте свой через переменную ADMIN_PASSWORD.
const ADMIN_PASS = process.env.ADMIN_PASSWORD || 'natsuboq1988';
if (!process.env.ADMIN_PASSWORD && PROD) console.warn('ВНИМАНИЕ: используется пароль администратора по умолчанию. Задайте свой через ADMIN_PASSWORD.');
{
  const nm = (process.env.ADMIN_NAME || 'Admin').trim(), em = (process.env.ADMIN_EMAIL || '').toLowerCase().trim() || null, h = bcrypt.hashSync(ADMIN_PASS, 10);
  let row = db.prepare("SELECT id FROM users WHERE role='admin' AND (nkey=@k OR (@e IS NOT NULL AND email=@e))").get({ k: nk(nm), e: em });
  if (row) db.prepare("UPDATE users SET pass=?, verified=1, banned=0, ban_until=0 WHERE id=?").run(h, row.id);
  else {
    db.prepare("UPDATE users SET name=name||'_'||id, nkey=nkey||'_'||id WHERE nkey=?").run(nk(nm));   // если ник уже занял обычный игрок
    db.prepare("INSERT INTO users(email,name,nkey,pass,role,coins,created) VALUES(?,?,?,?,'admin',1000,?)").run(em, nm, nk(nm), h, Date.now());
  }
}
console.log('База данных: ' + path.resolve(DB_FILE));
console.log('Каталог постоянных данных: ' + path.resolve(path.dirname(DB_FILE)));
if (process.env.RENDER && !process.env.DB_FILE && !process.env.DATA_DIR) console.log('Проверьте, что Persistent Disk Render подключён к /var/data.');

// одна ошибка в запросе не должна останавливать весь сайт
process.on('unhandledRejection', e => console.error('Необработанная ошибка:', e));
const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);

const app = express();
app.set('trust proxy', 1);
const keepRaw = (req, res, buf) => { req.rawBody = buf; };   // исходное тело нужно для проверки подписи уведомлений об оплате
app.use('/api/avatar', express.json({ limit: '200kb' }));   // фото приходит уменьшенным (≈256×256), поэтому лимит выше общего
app.use(express.json({ limit: '5mb', verify: keepRaw }));
app.use(express.urlencoded({ extended: false, limit: '10kb', verify: keepRaw }));
app.use(express.static(__dirname + '/public'));

const cookie = (req, n) => { const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? m[1] : null; };
function getUser(req) {
  const t = cookie(req, 'sid'); if (!t) return null;
  const u = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=?').get(t);
  return u && !u.banned ? u : null;
}
const pub = u => ({ id: u.id, name: u.name, role: u.role, coins: u.coins, city: u.city, about: u.about, gender: u.gender || '', av: u.avatar_v || 0 });
const need = (min = 'user') => (req, res, next) => {
  const u = getUser(req);
  if (!u) return res.status(401).json({ error: 'Войдите в аккаунт' });
  if (RANK[u.role] < RANK[min]) return res.status(403).json({ error: 'Недостаточно прав' });
  req.u = u; next();
};
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const hits = new Map();
const limited = ip => { const n = Date.now(), a = (hits.get(ip) || []).filter(t => n - t < 600000); a.push(n); hits.set(ip, a); return a.length > 20; };
function startSession(req, res, uid) {
  const t = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?)').run(t, uid);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${PROD && req.secure ? '; Secure' : ''}`);
}

// ---- подтверждение почты ----
// Включено, когда настроена отправка почты (SMTP) и известен адрес сайта (PUBLIC_URL; не в production — берётся из запроса).
// Иначе новые пользователи считаются подтверждёнными (так сайт не «запирается» без почты). Старые пользователи — подтверждены.
const VERIFY_TTL = 86400000;
const verifyOn = () => mail.configured() && (!!PUBLIC_URL || !PROD);
const VMAILS = {
  ru: { s: 'Подтвердите почту — Целуй и знакомься', h: 'Здравствуйте!', b: 'Спасибо за регистрацию. Чтобы подтвердить почту и войти, перейдите по ссылке (действует 24 часа):', f: 'Если вы не регистрировались, просто проигнорируйте письмо.' },
  az: { s: 'E-poçtu təsdiqləyin — Öp və tanış ol', h: 'Salam!', b: 'Qeydiyyat üçün təşəkkürlər. E-poçtu təsdiqləmək və daxil olmaq üçün linkə keçin (24 saat qüvvədədir):', f: 'Siz qeydiyyatdan keçmədinizsə, məktubu nəzərə almayın.' },
  en: { s: 'Confirm your email — Kiss & Meet', h: 'Hello!', b: 'Thanks for signing up. To confirm your email and log in, open this link (valid for 24 hours):', f: 'If you did not sign up, just ignore this email.' }
};
async function sendVerify(req, u, lang) {
  const token = crypto.randomBytes(32).toString('hex'), n = Date.now();
  db.prepare('DELETE FROM email_verifs WHERE uid=? OR expires<?').run(u.id, n);
  db.prepare('INSERT INTO email_verifs(hash,uid,expires) VALUES(?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), u.id, n + VERIFY_TTL);
  const base = PUBLIC_URL || (req.protocol + '://' + req.get('host')), link = base + '/?verify=' + token, L = VMAILS[lang] || VMAILS.ru;
  try {
    await mail.send(u.email, L.s, L.h + '\n\n' + L.b + '\n' + link + '\n\n' + L.f,
      '<p>' + L.h + '</p><p>' + L.b + '</p><p><a href="' + link + '">' + link + '</a></p><p style="color:#777">' + L.f + '</p>');
  } catch (err) { console.error('Не удалось отправить письмо:', err.message); }
}

const RESERVED = new Set(['admin', 'админ', 'administrator', 'moderator', 'модератор', 'mod', 'support']);
app.post('/api/register', (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const { password, name, city = '', about = '', age18, gender } = req.body || {};
  const n = String(name || '').trim().replace(/\s+/g, ' '), key = nk(n), pw = String(password || '');
  if (pw.length < 8 || pw.length > 100 || n.length < 2 || n.length > 16 || /[\u0000-\u001f]/.test(n))
    return res.status(400).json({ error: 'Проверьте ник (2–16 символов) и пароль (от 8 символов)' });
  if (gender !== 'm' && gender !== 'f') return res.status(400).json({ error: 'Выберите пол' });
  if (age18 !== true) return res.status(400).json({ error: 'Сервис только для тех, кому есть 18 лет' });
  if (RESERVED.has(key) || db.prepare('SELECT 1 FROM users WHERE nkey=?').get(key)) return res.status(400).json({ error: 'Этот ник уже занят' });
  const r = db.prepare('INSERT INTO users(name,nkey,pass,city,about,gender,created) VALUES(?,?,?,?,?,?,?)')
    .run(n, key, bcrypt.hashSync(pw, 10), String(city).slice(0, 30), String(about).slice(0, 140), gender, Date.now());
  startSession(req, res, r.lastInsertRowid); res.json({ ok: true });
});
app.post('/api/verify', (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const h = crypto.createHash('sha256').update(String((req.body || {}).token || '')).digest('hex');
  const r = db.prepare('SELECT * FROM email_verifs WHERE hash=?').get(h);
  if (!r || r.expires < Date.now()) return res.status(400).json({ error: 'Ссылка недействительна или устарела. Запросите новую.' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(r.uid);
  if (!u) return res.status(400).json({ error: 'Ссылка недействительна или устарела. Запросите новую.' });
  db.prepare('UPDATE users SET verified=1 WHERE id=?').run(u.id);
  db.prepare('DELETE FROM email_verifs WHERE uid=?').run(u.id);
  expireBan(u);
  if (u.banned) return res.status(403).json({ error: 'Аккаунт заблокирован', ban: { until: u.ban_until, reason: u.ban_reason } });
  startSession(req, res, u.id); res.json({ ok: true });
});
const resendHits = new Map();
app.post('/api/resend-verify', async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const e = String((req.body || {}).email || '').toLowerCase().trim(), ok = { ok: true };
  if (!verifyOn() || !/^\S+@\S+\.\S+$/.test(e)) return res.json(ok);
  const u = db.prepare('SELECT id,email FROM users WHERE email=? AND verified=0').get(e);
  if (!u) return res.json(ok);
  const n = Date.now(), a = (resendHits.get(e) || []).filter(x => n - x < 3600000);
  if (a.length >= 3) return res.json(ok);
  a.push(n); resendHits.set(e, a);
  await sendVerify(req, u, (req.body || {}).lang);
  res.json(ok);
});
// неудачные попытки входа считаем отдельно: по IP (много людей могут сидеть за одним IP) и по нику
const fails = new Map(), failList = k => { const n = Date.now(), a = (fails.get(k) || []).filter(t => n - t < 600000); fails.set(k, a); return a; };
setInterval(() => fails.clear(), 3600000).unref();
app.post('/api/login', (req, res) => {
  const b = req.body || {}, login = String(b.login !== undefined ? b.login : b.email || '').trim(), key = nk(login), pw = String(b.password || '');
  if (failList('i' + req.ip).length >= 60 || failList('n' + key).length >= 10) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const rows = db.prepare('SELECT * FROM users WHERE nkey=?').all(key).concat(login.includes('@') ? db.prepare('SELECT * FROM users WHERE email=?').all(login.toLowerCase()) : []);
  const u = rows.find(x => x.pass && bcrypt.compareSync(pw, x.pass));
  if (!u) { failList('i' + req.ip).push(Date.now()); failList('n' + key).push(Date.now()); return res.status(400).json({ error: 'Неверный ник или пароль' }); }
  fails.delete('n' + key);
  expireBan(u);
  if (u.banned) return res.status(403).json({ error: 'Аккаунт заблокирован', ban: { until: u.ban_until, reason: u.ban_reason } });
  startSession(req, res, u.id); res.json({ ok: true });
});
// вход в админ-панель с главной страницы: пускает только администратора и модераторов
app.post('/api/admin-login', (req, res) => {
  const b = req.body || {}, login = String(b.login || '').trim(), key = nk(login), pw = String(b.password || '');
  if (failList('i' + req.ip).length >= 60 || failList('n' + key).length >= 10) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const u = db.prepare("SELECT * FROM users WHERE nkey=? AND role IN ('admin','moderator')").all(key).find(x => x.pass && bcrypt.compareSync(pw, x.pass));
  if (!u) { failList('i' + req.ip).push(Date.now()); failList('n' + key).push(Date.now()); return res.status(400).json({ error: 'Неверный ник или пароль' }); }
  fails.delete('n' + key);
  expireBan(u);
  if (u.banned) return res.status(403).json({ error: 'Аккаунт заблокирован', ban: { until: u.ban_until, reason: u.ban_reason } });
  startSession(req, res, u.id); res.json({ ok: true, role: u.role });
});
// ---- восстановление пароля ----
// Пользователь вводит почту -> на неё уходит одноразовая ссылка (действует 1 час) -> по ссылке задаёт новый пароль.
// В базе хранится только хэш токена, сама ссылка есть лишь в письме. Ответ всегда одинаковый (нельзя узнать, есть ли такая почта).
const RESET_TTL = 3600000;
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const MAILS = {
  ru: { s: 'Восстановление пароля — Целуй и знакомься', h: 'Здравствуйте!', b: 'Вы (или кто-то другой) запросили восстановление пароля. Чтобы задать новый пароль, перейдите по ссылке (действует 1 час):', f: 'Если это были не вы, просто проигнорируйте письмо — ваш пароль не изменится.' },
  az: { s: 'Şifrənin bərpası — Öp və tanış ol', h: 'Salam!', b: 'Siz (və ya başqası) şifrənin bərpasını tələb etdiniz. Yeni şifrə təyin etmək üçün linkə keçin (1 saat qüvvədədir):', f: 'Bu siz deyildinizsə, məktubu nəzərə almayın — şifrəniz dəyişməyəcək.' },
  en: { s: 'Password recovery — Kiss & Meet', h: 'Hello!', b: 'You (or someone else) requested a password reset. To set a new password, open this link (valid for 1 hour):', f: 'If this was not you, just ignore this email — your password will not change.' }
};
const forgotHits = new Map();
app.post('/api/forgot', async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const e = String((req.body || {}).email || '').toLowerCase().trim();
  if (!/^\S+@\S+\.\S+$/.test(e)) return res.status(400).json({ error: 'Введите почту' });
  if (!PUBLIC_URL && PROD) { console.error('Восстановление пароля: задайте PUBLIC_URL'); return res.status(503).json({ error: 'Восстановление пароля сейчас недоступно' }); }
  if (PROD && !mail.configured()) { console.error('Восстановление пароля: не настроен SMTP (SMTP_HOST, MAIL_FROM)'); return res.status(503).json({ error: 'Восстановление пароля сейчас недоступно' }); }
  const ok = { ok: true }, u = db.prepare('SELECT id,email FROM users WHERE email=?').get(e);
  if (!u) return res.json(ok);
  // не чаще 3 писем в час на одну почту
  const n = Date.now(), a = (forgotHits.get(e) || []).filter(x => n - x < 3600000);
  if (a.length >= 3) return res.json(ok);
  a.push(n); forgotHits.set(e, a);
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM pw_resets WHERE uid=? OR expires<?').run(u.id, n);
  db.prepare('INSERT INTO pw_resets(hash,uid,expires,created) VALUES(?,?,?,?)').run(sha(token), u.id, n + RESET_TTL, n);
  const base = PUBLIC_URL || (req.protocol + '://' + req.get('host')), link = base + '/?reset=' + token;
  const L = MAILS[(req.body || {}).lang] || MAILS.ru;
  try {
    if (mail.configured()) {
      await mail.send(u.email, L.s, L.h + '\n\n' + L.b + '\n' + link + '\n\n' + L.f,
        '<p>' + L.h + '</p><p>' + L.b + '</p><p><a href="' + link + '">' + link + '</a></p><p style="color:#777">' + L.f + '</p>');
    } else console.log('[DEV] ссылка для сброса пароля ' + u.email + ': ' + link);
  } catch (err) { console.error('Не удалось отправить письмо:', err.message); }
  res.json(ok);
});
app.post('/api/reset', (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Слишком много попыток, подождите' });
  const { token, password } = req.body || {};
  if (String(password || '').length < 8) return res.status(400).json({ error: 'Пароль должен быть не короче 8 символов' });
  const r = db.prepare('SELECT * FROM pw_resets WHERE hash=?').get(sha(String(token || '')));
  if (!r || r.expires < Date.now()) return res.status(400).json({ error: 'Ссылка недействительна или устарела. Запросите новую.' });
  db.transaction(() => {
    db.prepare('UPDATE users SET pass=?, verified=1 WHERE id=?').run(bcrypt.hashSync(String(password), 10), r.uid);
    db.prepare('DELETE FROM pw_resets WHERE uid=?').run(r.uid);
    db.prepare('DELETE FROM sessions WHERE uid=?').run(r.uid);   // старые входы закрываются
  })();
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  const t = cookie(req, 'sid'); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
  res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); res.json({ ok: true });
});
const NICK_COOLDOWN = 24 * 3600 * 1000;   // ник можно менять раз в сутки (время меняется здесь)
const nickWait = u => Math.max(0, (u.nick_at || 0) + NICK_COOLDOWN - Date.now());
app.get('/api/me', need(), (req, res) => res.json({ user: { ...pub(req.u), birth: req.u.birth || '', nick_wait: nickWait(req.u) }, gifts: getGifts() }));
// Управление каталогом подарков доступно только администратору.
app.get('/api/admin/gifts', need('admin'), (req, res) => res.json(Object.entries(getGifts()).map(([id,g]) => ({id,...g}))));
app.post('/api/admin/gifts', need('admin'), (req, res) => {
  const name=String(req.body.name||'').trim().slice(0,60), price=Number(req.body.price), image=String(req.body.image||'');
  if (!name) return res.status(400).json({error:'Укажите название подарка'});
  if (!Number.isSafeInteger(price)||price<1||price>1000000) return res.status(400).json({error:'Цена должна быть от 1 до 1000000 жетонов'});
  if (image && (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image)||image.length>3500000)) return res.status(400).json({error:'Файл должен быть изображением до 2,5 МБ'});
  const id='gift_'+crypto.randomBytes(8).toString('hex');
  db.prepare('INSERT INTO gifts_catalog(id,name,price,image,created) VALUES(?,?,?,?,?)').run(id,name,price,image,Date.now());
  logAct(req.u.id,'gift-add',null,name+' · '+price);
  res.json({ok:true,id});
});
app.post('/api/admin/gifts/update', need('admin'), (req, res) => {
  const id=String(req.body.id||''), price=Number(req.body.price);
  if (!Number.isSafeInteger(price)||price<1||price>1000000) return res.status(400).json({error:'Цена должна быть от 1 до 1000000 жетонов'});
  const r=db.prepare('UPDATE gifts_catalog SET price=? WHERE id=?').run(price,id);
  if (!r.changes) return res.status(404).json({error:'Подарок не найден'});
  logAct(req.u.id,'gift-price',null,id+' · '+price); res.json({ok:true});
});
app.delete('/api/admin/gifts/:id', need('admin'), (req, res) => {
  const id=String(req.params.id||'');
  const r=db.prepare('DELETE FROM gifts_catalog WHERE id=?').run(id);
  if (!r.changes) return res.status(404).json({error:'Подарок не найден'});
  logAct(req.u.id,'gift-delete',null,id); res.json({ok:true});
});
app.post('/api/report', need(), (req, res) => {
  const { target, text } = req.body || {};
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(target)) return res.status(400).json({ error: 'Игрок не найден' });
  let tx = String(text || '').slice(0, 300);
  if ((req.body || {}).withDm) {  // автор жалобы сам прикладывает последние сообщения переписки
    const ex = db.prepare('SELECT from_id,text FROM dms WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id DESC LIMIT 5')
      .all(req.u.id, target, target, req.u.id).reverse().map(m => (m.from_id === req.u.id ? 'автор: ' : 'нарушитель: ') + String(m.text).slice(0, 100)).join(' | ');
    tx += ' [Переписка: ' + ex + ']';
  }
  db.prepare('INSERT INTO reports(from_id,target_id,text,created) VALUES(?,?,?,?)').run(req.u.id, target, tx, Date.now());
  res.json({ ok: true });
});

// ---- личные сообщения ----
const isBlocked = (a, b) => !!db.prepare('SELECT 1 FROM blocks WHERE (uid=? AND bid=?) OR (uid=? AND bid=?)').get(a, b, b, a);
const dmHits = new Map();
app.get('/api/dm', need(), (req, res) => res.json(db.prepare(
  `SELECT u.id, u.name,
     (SELECT text FROM dms d WHERE (d.from_id=u.id AND d.to_id=@me) OR (d.from_id=@me AND d.to_id=u.id) ORDER BY d.id DESC LIMIT 1) AS last,
     (SELECT MAX(d.id) FROM dms d WHERE (d.from_id=u.id AND d.to_id=@me) OR (d.from_id=@me AND d.to_id=u.id)) AS lid,
     (SELECT COUNT(*) FROM dms d WHERE d.from_id=u.id AND d.to_id=@me AND d.read=0) AS unread
   FROM users u WHERE u.id IN (SELECT to_id FROM dms WHERE from_id=@me UNION SELECT from_id FROM dms WHERE to_id=@me)
   ORDER BY lid DESC LIMIT 100`).all({ me: req.u.id })));
app.get('/api/dm/:id', need(), (req, res) => {
  const me = req.u.id, o = +req.params.id;
  const other = db.prepare('SELECT id,name FROM users WHERE id=?').get(o);
  if (!other) return res.status(404).json({ error: 'Пользователь не найден' });
  db.prepare('UPDATE dms SET read=1 WHERE from_id=? AND to_id=?').run(o, me);
  const msgs = db.prepare('SELECT from_id,text,created FROM dms WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id DESC LIMIT 100')
    .all(me, o, o, me).reverse().map(m => ({ mine: m.from_id === me, text: m.text, created: m.created }));
  res.json({ other, msgs, blocked: !!db.prepare('SELECT 1 FROM blocks WHERE uid=? AND bid=?').get(me, o) });
});
app.post('/api/dm', need(), (req, res) => {
  const { to, text } = req.body || {}, t = String(text || '').trim().slice(0, 500);
  if (!t) return res.status(400).json({ error: 'Пустое сообщение' });
  const o = db.prepare('SELECT * FROM users WHERE id=?').get(to);
  if (!o || o.banned || o.id === req.u.id) return res.status(400).json({ error: 'Нельзя написать этому пользователю' });
  if (isBlocked(req.u.id, o.id)) return res.status(403).json({ error: 'Сообщение не доставлено: один из вас заблокировал другого' });
  const n = Date.now(), a = (dmHits.get(req.u.id) || []).filter(x => n - x < 60000);
  if (a.length >= 30) return res.status(429).json({ error: 'Слишком часто, подождите минуту' });
  a.push(n); dmHits.set(req.u.id, a);
  db.prepare('INSERT INTO dms(from_id,to_id,text,created) VALUES(?,?,?,?)').run(req.u.id, o.id, t, n);
  wss.clients.forEach(w => w.u && w.u.id === o.id && send(w, { t: 'dm', from: req.u.id, name: req.u.name }));
  res.json({ ok: true });
});
app.post('/api/block', need(), (req, res) => {
  const { id, block } = req.body || {};
  if (block) db.prepare('INSERT OR IGNORE INTO blocks VALUES(?,?)').run(req.u.id, id);
  else db.prepare('DELETE FROM blocks WHERE uid=? AND bid=?').run(req.u.id, id);
  res.json({ ok: true });
});

// ---- покупка монет ----
// Автоматический режим: платёж создаётся в M10 через адаптер m10.js, монеты зачисляются по проверенному уведомлению M10.
// Ручной режим (запасной): перевод на ваш номер M10 (M10_PHONE) с кодом заявки, платёж подтверждает администратор.
const M10_PHONE = process.env.M10_PHONE || '';
const PACKS = { p1: { coins: 100, azn: 2 }, p2: { coins: 300, azn: 5 }, p3: { coins: 700, azn: 10 } }; // поставьте свои цены (в манатах)

// Единственное место, где монеты зачисляются: срабатывает один раз на заказ (повторные уведомления игнорируются).
function settle(id, ok, expectAzn) {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(id);
  if (!p || (expectAzn !== undefined && Math.abs(p.azn - expectAzn) > 0.001)) return null;
  const done = db.transaction(() => {
    if (!db.prepare("UPDATE payments SET status=? WHERE id=? AND status='pending'").run(ok ? 'paid' : 'rejected', id).changes) return false;
    if (ok) db.prepare('UPDATE users SET coins=coins+? WHERE id=?').run(p.coins, p.uid);
    return true;
  })();
  if (!done) return null;
  if (ok) {
    const c = db.prepare('SELECT coins FROM users WHERE id=?').get(p.uid).coins;
    wss.clients.forEach(w => { if (w.u && w.u.id === p.uid) { send(w, { t: 'me', coins: c }); send(w, { t: 'paid', coins: p.coins }); } });
  }
  return p;
}
app.get('/api/pay/info', need(), (req, res) => res.json({ phone: M10_PHONE, auto: provider.configured(), packs: PACKS }));
app.get('/api/pay/mine', need(), (req, res) => res.json(db.prepare('SELECT id,coins,azn,status,created FROM payments WHERE uid=? ORDER BY id DESC LIMIT 20').all(req.u.id)));
app.post('/api/pay/request', need(), async (req, res) => {
  const auto = provider.configured();
  if (!auto && !M10_PHONE) return res.status(400).json({ error: 'Оплата не подключена' });
  const pk = (req.body || {}).pack, p = has(PACKS, pk) ? PACKS[pk] : null;
  if (!p) return res.status(400).json({ error: 'Неизвестный пакет' });
  if (db.prepare("SELECT COUNT(*) n FROM payments WHERE uid=? AND status='pending'").get(req.u.id).n >= 3) return res.status(429).json({ error: 'Слишком много неоплаченных заявок' });
  const id = db.prepare("INSERT INTO payments(uid,coins,azn,status,created,auto) VALUES(?,?,?,'pending',?,?)").run(req.u.id, p.coins, p.azn, Date.now(), auto ? 1 : 0).lastInsertRowid;
  if (!auto) return res.json({ id, azn: p.azn, coins: p.coins, phone: M10_PHONE });
  try {
    const r = await provider.createPayment({ id, azn: p.azn, coins: p.coins, description: p.coins + ' coins', callbackUrl: PUBLIC_URL + '/api/pay/callback', returnUrl: PUBLIC_URL + '/' });
    if (!r || !/^https:\/\//.test(String(r.payUrl))) throw new Error('адаптер не вернул https-ссылку payUrl');
    db.prepare('UPDATE payments SET ref=? WHERE id=?').run(String(r.ref || ''), id);
    res.json({ id, azn: p.azn, coins: p.coins, payUrl: r.payUrl });
  } catch (e) {
    console.error('M10: не удалось создать платёж #' + id + ':', e.message);
    db.prepare("UPDATE payments SET status='failed' WHERE id=?").run(id);
    res.status(502).json({ error: 'Не удалось создать платёж, попробуйте позже' });
  }
});
// Уведомление от M10 об оплате (публичный адрес, но зачисляет только после проверки подписи адаптером)
app.post('/api/pay/callback', (req, res) => {
  if (!provider.configured()) return res.status(404).end();
  let r;
  try { r = provider.verifyCallback(req); } catch (e) { console.error('M10: уведомление отклонено:', e.message); return res.status(400).json({ error: 'invalid' }); }
  const id = Number(r.orderId), row = db.prepare('SELECT auto FROM payments WHERE id=?').get(id);
  if (!row || !row.auto) return res.json({ ok: true });   // чужой или ручной заказ — игнорируем
  if (r.paid) { if (!settle(id, true, Number(r.amount))) console.warn('M10: платёж #' + id + ' не зачислен (уже обработан или не совпала сумма)'); }
  else settle(id, false);
  res.json({ ok: true });
});
app.get('/api/admin/payments', need('admin'), (req, res) => res.json(db.prepare(
  `SELECT p.id,p.coins,p.azn,p.status,p.created,p.auto,u.name AS user FROM payments p LEFT JOIN users u ON u.id=p.uid
   ORDER BY (p.status='pending') DESC, p.id DESC LIMIT 100`).all()));
app.post('/api/admin/payments/decide', need('admin'), (req, res) => {
  const { id, ok } = req.body || {};
  const p = db.prepare('SELECT auto FROM payments WHERE id=?').get(id);
  if (p && p.auto) return res.status(400).json({ error: 'Этот платёж зачисляется автоматически' });
  const row = settle(id, !!ok);
  if (!row) return res.status(400).json({ error: 'Заявка не найдена или уже обработана' });
  logAct(req.u.id, 'pay', row.uid, '#' + id + (ok ? ' +' + row.coins : ' ✕')); res.json({ ok: true });
});

// ---- модерация и администрирование ----
app.get('/api/mod/users', need('moderator'), (req, res) => {
  const q = String(req.query.q || '').trim(), adm = req.u.role === 'admin', like = '%' + q.replace(/[%_]/g, '') + '%';
  const rows = db.prepare(`SELECT id,email,name,role,coins,banned,ban_reason AS reason,ban_until AS until,city,gender,avatar_v AS av FROM users
    WHERE (@q='' OR name LIKE @like OR id=@id ${adm ? 'OR email LIKE @like' : ''}) ORDER BY id DESC LIMIT 100`).all({ q, like, id: parseInt(q) || -1 });
  res.json(rows.map(r => adm ? r : { ...r, email: undefined }));
});
app.get('/api/mod/reports', need('moderator'), (req, res) => res.json(db.prepare(
  `SELECT r.id,r.text,r.created,r.target_id,t.name AS target,f.name AS author FROM reports r
   LEFT JOIN users t ON t.id=r.target_id LEFT JOIN users f ON f.id=r.from_id WHERE r.done=0 ORDER BY r.id DESC LIMIT 100`).all()));
app.post('/api/mod/done', need('moderator'), (req, res) => { const id = (req.body || {}).id; db.prepare('UPDATE reports SET done=1 WHERE id=?').run(id); logAct(req.u.id, 'report-done', null, '#' + id); res.json({ ok: true }); });
app.post('/api/mod/ban', need('moderator'), (req, res) => {
  const { banned, reason } = req.body || {}, id = +(req.body || {}).id;
  // срок в минутах: 0 = навсегда (только администратор); минимум 5 минут; модератор — не больше 30 дней
  const mins = Math.min(Math.max(Math.trunc(+(req.body || {}).minutes) || 0, 0), 5256000), until = banned && mins ? Date.now() + mins * 60000 : 0;
  if (banned) {
    if (mins && mins < 5) return res.status(400).json({ error: 'Минимальный срок блокировки — 5 минут' });
    if (req.u.role !== 'admin' && (!mins || mins > 30 * 1440)) return res.status(403).json({ error: 'Модератор может блокировать на срок от 5 минут до 30 дней' });
  }
  const t = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!t) return res.status(400).json({ error: 'Не найден' });
  if (RANK[t.role] >= RANK[req.u.role]) return res.status(403).json({ error: 'Нельзя блокировать этого пользователя' });
  db.prepare('UPDATE users SET banned=?, ban_reason=?, ban_until=? WHERE id=?').run(banned ? 1 : 0, banned ? String(reason || '').slice(0, 200) : '', until, id);
  if (banned) { db.prepare('DELETE FROM sessions WHERE uid=?').run(id); wss.clients.forEach(w => w.u && w.u.id === id && w.close()); }
  logAct(req.u.id, banned ? 'ban' : 'unban', id, (banned ? (mins ? mins + ' мин. ' : 'навсегда ') : '') + (reason || '')); res.json({ ok: true });
});
app.get('/api/mod/stats', need('moderator'), (req, res) => {
  const c = (sql, ...a) => db.prepare(sql).get(...a).n, day = Date.now() - 864e5, online = new Set();
  wss.clients.forEach(w => w.u && online.add(w.u.id));
  const rs = [...rooms.values()];
  res.json({
    users: c('SELECT COUNT(*) n FROM users'), newDay: c('SELECT COUNT(*) n FROM users WHERE created>?', day), banned: c('SELECT COUNT(*) n FROM users WHERE banned=1'),
    online: online.size, rooms: rs.filter(r => r.c.size).length, inRooms: rs.reduce((a, r) => a + r.c.size, 0),
    dms: c('SELECT COUNT(*) n FROM dms WHERE created>?', day), gifts: c('SELECT COUNT(*) n FROM gifts_log WHERE created>?', day), reports: c('SELECT COUNT(*) n FROM reports WHERE done=0')
  });
});
app.get('/api/mod/rooms', need('moderator'), (req, res) => res.json([...rooms.values()].filter(r => r.c.size || !r.pub)
  .map(r => ({ code: r.code, pub: r.pub, players: [...r.c].map(w => ({ id: w.u.id, name: w.u.name, role: w.u.role })) }))));
const kickFrom = w => { send(w, { t: 'kicked' }); leave(w); };
app.post('/api/mod/kick', need('moderator'), (req, res) => {
  const id = +(req.body || {}).id, t = db.prepare('SELECT role FROM users WHERE id=?').get(id);
  if (!t || RANK[t.role] >= RANK[req.u.role]) return res.status(403).json({ error: 'Нельзя выгнать этого пользователя' });
  wss.clients.forEach(w => w.u && w.u.id === id && w.room && kickFrom(w));
  logAct(req.u.id, 'kick', id); res.json({ ok: true });
});
app.post('/api/mod/close-room', need('moderator'), (req, res) => {
  const r = rooms.get(String((req.body || {}).code || '')); if (!r) return res.status(400).json({ error: 'Нет такой комнаты' });
  [...r.c].forEach(kickFrom); logAct(req.u.id, 'close-room', null, r.code); res.json({ ok: true });
});
app.post('/api/admin/role', need('admin'), (req, res) => {
  const { id, role } = req.body || {};
  const t = db.prepare('SELECT role FROM users WHERE id=?').get(id);
  if (!t || t.role === 'admin' || !['user', 'moderator'].includes(role)) return res.status(400).json({ error: 'Недопустимо' });
  db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id); logAct(req.u.id, 'role', id, role); res.json({ ok: true });
});
app.post('/api/admin/coins', need('admin'), (req, res) => {
  const { id, amount } = req.body || {}, n = Math.trunc(+amount) || 0;
  db.prepare('UPDATE users SET coins=MAX(0,coins+?) WHERE id=?').run(n, id); logAct(req.u.id, 'coins', id, n); res.json({ ok: true });
});
app.post('/api/admin/announce', need('admin'), (req, res) => {
  const t = String((req.body || {}).text || '').trim().slice(0, 200); if (!t) return res.status(400).json({ error: 'Пустой текст' });
  wss.clients.forEach(w => send(w, { t: 'announce', m: t })); logAct(req.u.id, 'announce', null, t); res.json({ ok: true });
});
app.get('/api/admin/log', need('admin'), (req, res) => res.json(db.prepare(
  `SELECT l.action,l.info,l.created,a.name AS actor,t.name AS target FROM modlog l
   LEFT JOIN users a ON a.id=l.actor_id LEFT JOIN users t ON t.id=l.target_id ORDER BY l.id DESC LIMIT 100`).all()));

// ---- профиль ----
// дата рождения личная: другим игрокам показывается только возраст
const ageOf = b => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b || '')) return null;
  const [y, m, d] = b.split('-').map(Number), n = new Date();
  return n.getUTCFullYear() - y - ((n.getUTCMonth() + 1 < m || (n.getUTCMonth() + 1 === m && n.getUTCDate() < d)) ? 1 : 0);
};
app.post('/api/profile', need(), (req, res) => {
  const b = req.body || {}, birth = String(b.birth || '').trim();
  if (birth) {
    const a = ageOf(birth), d = new Date(birth + 'T00:00:00Z');
    if (a === null || isNaN(d) || d.toISOString().slice(0, 10) !== birth || a > 100) return res.status(400).json({ error: 'Проверьте дату рождения' });
    if (a < 18) return res.status(400).json({ error: 'Вам должно быть не меньше 18 лет' });
  }
  const gender = b.gender === 'm' || b.gender === 'f' ? b.gender : (req.u.gender || '');
  db.prepare('UPDATE users SET birth=?, city=?, about=?, gender=? WHERE id=?').run(birth, String(b.city || '').trim().slice(0, 30), String(b.about || '').trim().slice(0, 300), gender, req.u.id);
  refreshRooms(req.u.id); res.json({ ok: true });
});
app.post('/api/nick', need(), (req, res) => {
  const u = req.u, n = String((req.body || {}).name || '').trim().replace(/\s+/g, ' '), key = nk(n);
  if (n.length < 2 || n.length > 16 || /[\u0000-\u001f]/.test(n)) return res.status(400).json({ error: 'Ник должен быть от 2 до 16 символов' });
  if (n === u.name) return res.json({ name: n, wait: nickWait(u) });
  const wait = nickWait(u);
  if (wait > 0) return res.status(429).json({ error: 'Ник можно менять не чаще раза в сутки', wait });
  if ((u.role === 'user' && RESERVED.has(key)) || db.prepare('SELECT 1 FROM users WHERE nkey=? AND id<>?').get(key, u.id)) return res.status(400).json({ error: 'Этот ник уже занят' });
  db.prepare('UPDATE users SET name=?, nkey=?, nick_at=? WHERE id=?').run(n, key, Date.now(), u.id);
  logAct(u.id, 'nick', u.id, u.name + ' → ' + n);   // чтобы нельзя было скрыться от жалоб, сменив ник
  refreshRooms(u.id); res.json({ name: n, wait: NICK_COOLDOWN });
});

// ---- анкеты других игроков ----
// видно только общую информацию: ник, пол, возраст (не дату рождения), город, «о себе», фото. Почта и дата рождения не отдаются.
const onlineIds = () => { const s = new Set(); wss.clients.forEach(w => w.u && s.add(w.u.id)); return s; };
app.get('/api/user/:id', need(), (req, res) => {
  const u = db.prepare('SELECT id,name,gender,birth,city,about,avatar_v,created FROM users WHERE id=? AND banned=0').get(+req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  res.json({ id: u.id, name: u.name, gender: u.gender || '', age: ageOf(u.birth), city: u.city, about: u.about, av: u.avatar_v || 0, since: u.created, online: onlineIds().has(u.id) });
});
app.get('/api/users', need(), (req, res) => {
  const q = nk(req.query.q).replace(/[%_]/g, ''), g = req.query.g === 'm' || req.query.g === 'f' ? req.query.g : '', per = 20;
  const where = 'banned=0 AND id<>@me AND (@q=\'\' OR nkey LIKE @like) AND (@g=\'\' OR gender=@g)', par = { me: req.u.id, q, like: '%' + q + '%', g };
  const total = db.prepare('SELECT COUNT(*) n FROM users WHERE ' + where).get(par).n, pages = Math.max(1, Math.ceil(total / per)), page = Math.min(Math.max(parseInt(req.query.page) || 1, 1), pages), on = onlineIds();
  const rows = db.prepare('SELECT id,name,gender,birth,city,avatar_v FROM users WHERE ' + where + ' ORDER BY id DESC LIMIT ' + per + ' OFFSET ' + (page - 1) * per).all(par);
  res.json({ page, pages, total, users: rows.map(u => ({ id: u.id, name: u.name, gender: u.gender || '', age: ageOf(u.birth), city: u.city, av: u.avatar_v || 0, online: on.has(u.id) })) });
});

// ---- аватарки ----
const lastUp = new Map();
const refreshRooms = uid => wss.clients.forEach(w => {
  if (w.u && w.u.id === uid) { w.u = db.prepare('SELECT * FROM users WHERE id=?').get(uid) || w.u; if (w.room) state(w.room); }
});
app.get('/api/avatar/:id', need(), (req, res) => {
  const row = db.prepare('SELECT img FROM avatars WHERE uid=?').get(+req.params.id);
  if (!row) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' }).send(row.img);
});
app.post('/api/avatar', need(), (req, res) => {
  const d = String((req.body || {}).data || ''), m = d.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: 'Нужна фотография JPG' });
  const img = Buffer.from(m[1], 'base64');
  if (img.length < 200 || img.length > 150000 || img[0] !== 0xFF || img[1] !== 0xD8 || img[2] !== 0xFF) return res.status(400).json({ error: 'Нужна фотография JPG' });
  if (Date.now() - (lastUp.get(req.u.id) || 0) < 5000) return res.status(429).json({ error: 'Слишком часто, подождите немного' });
  lastUp.set(req.u.id, Date.now());
  const v = Date.now();
  db.prepare('INSERT INTO avatars(uid,img) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET img=excluded.img').run(req.u.id, img);
  db.prepare('UPDATE users SET avatar_v=? WHERE id=?').run(v, req.u.id);
  refreshRooms(req.u.id); res.json({ av: v });
});
app.post('/api/avatar/remove', need(), (req, res) => {
  db.prepare('DELETE FROM avatars WHERE uid=?').run(req.u.id); db.prepare('UPDATE users SET avatar_v=0 WHERE id=?').run(req.u.id);
  refreshRooms(req.u.id); res.json({ av: 0 });
});
app.post('/api/admin/setpass', need('admin'), (req, res) => {
  const id = +(req.body || {}).id, pw = String((req.body || {}).password || '');
  if (!id || pw.length < 8 || pw.length > 100) return res.status(400).json({ error: 'Проверьте ник (2–16 символов) и пароль (от 8 символов)' });
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(pw, 10), id);
  db.prepare('DELETE FROM sessions WHERE uid=?').run(id); logAct(req.u.id, 'pass', id, ''); res.json({ ok: true });
});
app.post('/api/mod/avatar-remove', need('moderator'), (req, res) => {
  const id = +(req.body || {}).id; if (!id) return res.status(400).json({ error: 'Ошибка' });
  db.prepare('DELETE FROM avatars WHERE uid=?').run(id); db.prepare('UPDATE users SET avatar_v=0 WHERE id=?').run(id);
  logAct(req.u.id, 'avatar', id, ''); refreshRooms(id); res.json({ ok: true });
});

// ---- комнаты в реальном времени ----
const server = http.createServer(app), wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
const rooms = new Map();
const mkRoom = (id, pub) => { const r = { code: id, pub, c: new Set(), turn: null, lock: 0, log: [], seq: 0, gifts: {}, last: null }; rooms.set(id, r); return r; };
const PUBLIC_ROOMS = 1000;
for (let i = 1; i <= PUBLIC_ROOMS; i++) mkRoom('P' + i, true);   // открытые комнаты 1…1000
// список открытых комнат: сначала те, где уже есть игроки; поиск по началу номера; по 20 на страницу
app.get('/api/rooms', need(), (req, res) => {
  const q = String(req.query.q || '').replace(/\D/g, ''), only = req.query.active === '1', per = 20;
  const all = [...rooms.values()].filter(r => r.pub).map(r => ({ id: r.code, num: +r.code.slice(1), n: r.c.size, max: 8 }));
  const players = all.reduce((a, r) => a + r.n, 0), active = all.filter(r => r.n).length;
  const list = all.filter(r => (!q || String(r.num).startsWith(q)) && (!only || r.n)).sort((a, b) => b.n - a.n || a.num - b.num);
  const pages = Math.max(1, Math.ceil(list.length / per)), page = Math.min(Math.max(parseInt(req.query.page) || 1, 1), pages);
  res.json({ players, active, page, pages, rooms: list.slice((page - 1) * per, page * per).map(r => ({ id: r.id, n: r.n, max: r.max })) });
});
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const ppl = r => [...r.c].map(w => w.u).sort((a, b) => a.id - b.id);
function state(r) {
  const p = ppl(r);
  if (!p.find(x => x.id === r.turn)) r.turn = p[0] ? p[0].id : null;
  const m = { t: 'state', turn: r.turn, players: p.map(x => ({ id: x.id, name: x.name, gender: x.gender || '', city: x.city, about: x.about, av: x.avatar_v || 0, age: ageOf(x.birth), g: r.gifts[x.id] || [] })) };
  r.c.forEach(w => send(w, m));
}
// лента комнаты: кто зашёл/вышел, подарки и чат; последние 40 записей видит и тот, кто зашёл позже
const blockedBy = db.prepare('SELECT 1 FROM blocks WHERE uid=? AND bid=?');
function addEv(r, ev) {
  ev.id = ++r.seq; ev.ts = Date.now(); r.log.push(ev); if (r.log.length > 40) r.log.shift();
  r.c.forEach(w => { if (ev.k !== 'chat' || !blockedBy.get(w.u.id, ev.uid)) send(w, { t: 'ev', ev }); });
}
function kickDup(w) { send(w, { t: 'moved' }); w.room.c.delete(w); w.room = null; }
function leave(ws) {
  const r = ws.room; if (!r) return; r.c.delete(ws); ws.room = null; delete r.gifts[ws.u.id];
  if (r.c.size) { addEv(r, { k: 'leave', a: ws.u.name }); state(r); }
  else { r.log = []; r.gifts = {}; r.last = null; if (!r.pub) rooms.delete(r.code); }
}
wss.on('connection', (ws, req) => {
  const u = getUser(req); if (!u) return ws.close(); ws.u = u;
  ws.on('error', e => console.error('WebSocket:', e.message));
  const handle = d => {
    let m; try { m = JSON.parse(d); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const cur = db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
    if (!cur || cur.banned) return ws.close();
    ws.u = cur;
    if (m.t === 'join' || m.t === 'create') {
      leave(ws);
      let r;
      if (m.t === 'create') r = mkRoom(crypto.randomBytes(3).toString('hex').slice(0, 5).toUpperCase(), false); // приватная
      else if (String(m.room || '').toUpperCase() === 'AUTO') {   // быстрая игра: самая заполненная открытая комната с местом, иначе любая пустая
        const free = [...rooms.values()].filter(x => x.pub && x.c.size < 8), busy = free.filter(x => x.c.size).sort((a, b) => b.c.size - a.c.size)[0];
        r = busy || free[Math.floor(Math.random() * free.length)];
        if (!r) return send(ws, { t: 'err', m: 'Комната не найдена' });
      }
      else { r = rooms.get(String(m.room || '').toUpperCase()); if (!r) return send(ws, { t: 'err', m: 'Комната не найдена' }); }
      if (r.c.size >= 8) return send(ws, { t: 'err', m: 'Комната заполнена' });
      let dup = false;   // тот же игрок из другой вкладки
      [...r.c].forEach(w => { if (w.u.id === cur.id) { kickDup(w); dup = true; } });
      r.c.add(ws); ws.room = r;
      send(ws, { t: 'joined', code: r.code, pub: r.pub, name: 'Комната ' + r.code.slice(1) });
      send(ws, { t: 'log', items: r.log.filter(e => e.k !== 'chat' || !blockedBy.get(cur.id, e.uid)) });
      if (!dup) addEv(r, { k: 'join', a: cur.name });
      send(ws, { t: 'me', coins: cur.coins }); return state(r);
    }
    if (m.t === 'leave') return leave(ws);
    const r = ws.room; if (!r) return;
    if (m.t === 'spin') {
      if (r.turn !== cur.id || Date.now() < r.lock) return;
      const others = ppl(r).filter(x => x.id !== cur.id); if (others.length < 1) return;   // играть можно вдвоём
      const hit = others[Math.floor(Math.random() * others.length)], mode = has(QN, m.mode) ? m.mode : 'soft';
      r.lock = Date.now() + 3500; r.last = { turn: cur.id, hit: hit.id, mode, done: false };
      const qi = Math.floor(Math.random() * QN[mode]);
      r.c.forEach(w => send(w, { t: 'spin', turn: cur.id, hit: hit.id, mode, qi }));
    } else if (m.t === 'next') {
      if (r.turn !== cur.id || Date.now() < r.lock) return;
      const p = ppl(r), i = p.findIndex(x => x.id === cur.id); r.turn = p[(i + 1) % p.length].id; r.last = null; state(r);
    } else if (m.t === 'gift') {
      const g = db.prepare('SELECT id,name AS t,price AS c FROM gifts_catalog WHERE id=?').get(String(m.gift||'')), to = ppl(r).find(x => x.id === m.to);
      if (!g || !to || to.id === cur.id) return;
      const ok = db.prepare('UPDATE users SET coins=coins-? WHERE id=? AND coins>=?').run(g.c, cur.id, g.c).changes;
      if (!ok) return send(ws, { t: 'err', m: 'Не хватает монет' });
      db.prepare('INSERT INTO gifts_log(from_id,to_id,gift,created) VALUES(?,?,?,?)').run(cur.id, to.id, m.gift, Date.now());
      send(ws, { t: 'me', coins: db.prepare('SELECT coins FROM users WHERE id=?').get(cur.id).coins });
      r.gifts[to.id] = (r.gifts[to.id] || []).concat(m.gift).slice(-3);   // подарки видны возле аватарки
      state(r); addEv(r, { k: 'gift', a: cur.name, b: to.name, bid: to.id, gift: m.gift });
    } else if (m.t === 'answer') {   // игрок, на которого указала бутылочка, сам решает: поцелуй или отказ
      const L = r.last, from = L && ppl(r).find(x => x.id === L.turn);
      if (!L || L.done || L.mode !== 'kiss' || L.hit !== cur.id || !from || Date.now() < r.lock) return;
      L.done = true;
      addEv(r, { k: m.yes ? 'kiss' : 'nokiss', a: from.name, aid: from.id, b: cur.name, bid: cur.id });
    } else if (m.t === 'chat') {
      const text = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text || Date.now() - (ws.lastChat || 0) < 700) return;
      ws.lastChat = Date.now();
      addEv(r, { k: 'chat', uid: cur.id, a: cur.name, av: cur.avatar_v || 0, text });
    }
  };
  ws.on('message', d => { try { handle(d); } catch (e) { console.error('Ошибка в сообщении:', e.message); } });
  ws.on('close', () => leave(ws));
});
server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
