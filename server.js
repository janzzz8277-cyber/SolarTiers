// SolarTiers backend. Requires Node.js 22.5+ (built-in node:sqlite). No npm install needed.
// Run: node server.js   (Node 22.5-22.12: node --experimental-sqlite server.js)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(__dirname, 'tiers.db'));
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS admins(id INTEGER PRIMARY KEY,username TEXT UNIQUE,salt TEXT,hash TEXT);
CREATE TABLE IF NOT EXISTS players(id INTEGER PRIMARY KEY,username TEXT UNIQUE COLLATE NOCASE,avatar TEXT DEFAULT '',status TEXT DEFAULT 'Active',created_at INTEGER,updated_at INTEGER);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY,name TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS rankings(player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,category_id INTEGER REFERENCES categories(id),tier TEXT,updated_at INTEGER,PRIMARY KEY(player_id,category_id));
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY,player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,category TEXT,old_tier TEXT,new_tier TEXT,ts INTEGER);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,admin TEXT,action TEXT,details TEXT,ts INTEGER);`);
const TIERS = ['HT1','LT1','HT2','LT2','HT3','LT3','HT4','LT4','HT5','LT5','Untested'];
for (const c of ['Sword','Axe','Crystal','Netherite Pot','Diamond Pot','UHC','SMP','Mace'])
  db.prepare('INSERT OR IGNORE INTO categories(name) VALUES(?)').run(c);

if (!db.prepare('SELECT 1 FROM players').get() && process.env.SEED !== '0') { // demo players (delete in Admin, or run with SEED=0)
  const cats = db.prepare('SELECT id,name FROM categories').all(), now = Date.now();
  ['SolarKnight', 'NetherFox', 'CrystalWolf', 'AxeStorm', 'BlazePvP'].forEach((n, i) => {
    const id = Number(db.prepare('INSERT INTO players(username,status,created_at,updated_at) VALUES(?,?,?,?)').run(n, 'Active', now - i * 6e4, now).lastInsertRowid);
    cats.forEach((c, k) => { if ((i + k) % 4 === 3) return; const t = TIERS[(i * 2 + k * 3) % 10];
      db.prepare('INSERT INTO rankings(player_id,category_id,tier,updated_at) VALUES(?,?,?,?)').run(id, c.id, t, now);
      db.prepare('INSERT INTO history(player_id,category,old_tier,new_tier,ts) VALUES(?,?,?,?,?)').run(id, c.name, null, t, now - k * 1e3); });
  });
}
const hash = (p, s) => crypto.scryptSync(p, s, 64).toString('hex');
if (!db.prepare('SELECT 1 FROM admins').get()) {
  const u = process.env.ADMIN_USER || 'admin', p = process.env.ADMIN_PASS || crypto.randomBytes(6).toString('hex');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO admins(username,salt,hash) VALUES(?,?,?)').run(u, salt, hash(p, salt));
  console.log(`\n== First admin created ==\n   user: ${u}\n   pass: ${p}\n`);
}
const sessions = new Map(), fails = new Map();
const log = (a, act, d) => db.prepare('INSERT INTO logs(admin,action,details,ts) VALUES(?,?,?,?)').run(a, act, d, Date.now());

function savePlayer(id, b, adm) {
  const u = String(b.username || '').trim();
  if (!/^\w{3,16}$/.test(u)) throw new Error('Username: 3-16 characters (letters, digits, _)');
  const av = String(b.avatar || '').trim().slice(0, 300);
  if (av && !/^https?:\/\//.test(av)) throw new Error('Avatar must be an http(s) URL');
  const st = ['Active', 'Inactive', 'Banned'].includes(b.status) ? b.status : 'Active', now = Date.now();
  try {
    if (!id) {
      id = Number(db.prepare('INSERT INTO players(username,avatar,status,created_at,updated_at) VALUES(?,?,?,?,?)').run(u, av, st, now, now).lastInsertRowid);
      log(adm, 'ADD_PLAYER', u);
    } else {
      const r = db.prepare('UPDATE players SET username=?,avatar=?,status=?,updated_at=? WHERE id=?').run(u, av, st, now, id);
      if (!r.changes) throw new Error('Player not found');
      log(adm, 'EDIT_PLAYER', u);
    }
  } catch (e) { throw new Error(/UNIQUE/.test(e.message) ? 'Username already exists' : e.message); }
  for (const c of db.prepare('SELECT id,name FROM categories').all()) {
    const t = (b.rankings || {})[c.name];
    const old = db.prepare('SELECT tier FROM rankings WHERE player_id=? AND category_id=?').get(id, c.id)?.tier || null;
    if (t === undefined || t === old) continue;
    if (t === '' || t === null) {
      db.prepare('DELETE FROM rankings WHERE player_id=? AND category_id=?').run(id, c.id);
      db.prepare('INSERT INTO history(player_id,category,old_tier,new_tier,ts) VALUES(?,?,?,?,?)').run(id, c.name, old, null, now);
      log(adm, 'REMOVE_TIER', `${u} ${c.name} ${old}`);
    } else if (TIERS.includes(t)) {
      db.prepare('INSERT INTO rankings(player_id,category_id,tier,updated_at) VALUES(?,?,?,?) ON CONFLICT(player_id,category_id) DO UPDATE SET tier=excluded.tier,updated_at=excluded.updated_at').run(id, c.id, t, now);
      db.prepare('INSERT INTO history(player_id,category,old_tier,new_tier,ts) VALUES(?,?,?,?,?)').run(id, c.name, old, t, now);
      log(adm, 'SET_TIER', `${u} ${c.name}: ${old || '-'} -> ${t}`);
    }
  }
  return id;
}

const send = (r, c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
const readBody = q => new Promise(res => { let d = ''; q.on('data', c => { d += c; if (d.length > 1e5) q.destroy(); }); q.on('end', () => { try { res(JSON.parse(d || '{}')); } catch { res({}); } }); });
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

http.createServer(async (q, r) => {
  try {
    const o = q.headers.origin; // local dev: allow VS Code Live Server (any localhost port) to call this API
    if (o && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o)) {
      r.setHeader('Access-Control-Allow-Origin', o); r.setHeader('Access-Control-Allow-Credentials', 'true');
      r.setHeader('Access-Control-Allow-Headers', 'Content-Type'); r.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE'); r.setHeader('Vary', 'Origin');
    }
    if (q.method === 'OPTIONS') { r.writeHead(204); return r.end(); }
    const url = new URL(q.url, 'http://x'), p = url.pathname;
    if (!p.startsWith('/api/')) { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return r.end(page); }
    const sid = (q.headers.cookie || '').match(/sid=(\w+)/)?.[1], s = sessions.get(sid);
    const admin = s && s.exp > Date.now() ? s.u : null;
    if (p === '/api/data') {
      const players = db.prepare('SELECT * FROM players').all().map(x => ({ ...x, rk: {} })), by = new Map(players.map(x => [x.id, x]));
      for (const x of db.prepare('SELECT r.player_id p,c.name c,r.tier t FROM rankings r JOIN categories c ON c.id=r.category_id').all()) by.get(x.p)?.rk && (by.get(x.p).rk[x.c] = x.t);
      return send(r, 200, {
        tiers: TIERS, admin, players,
        categories: db.prepare('SELECT name FROM categories ORDER BY id').all().map(x => x.name),
        updates: db.prepare('SELECT h.*,p.username FROM history h JOIN players p ON p.id=h.player_id ORDER BY h.ts DESC LIMIT 12').all(),
      });
    }
    let m;
    if ((m = p.match(/^\/api\/player\/(\d+)$/)))
      return send(r, 200, { history: db.prepare('SELECT category,old_tier,new_tier,ts FROM history WHERE player_id=? ORDER BY ts DESC').all(Number(m[1])) });
    if (p === '/api/login' && q.method === 'POST') {
      const ip = q.socket.remoteAddress, f = fails.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - f.t > 3e5) { f.n = 0; f.t = Date.now(); }
      if (f.n >= 5) return send(r, 429, { error: 'Too many attempts. Try again in 5 minutes.' });
      const b = await readBody(q), a = db.prepare('SELECT * FROM admins WHERE username=?').get(String(b.username || ''));
      const ok = a && crypto.timingSafeEqual(Buffer.from(hash(String(b.password || ''), a.salt)), Buffer.from(a.hash));
      if (!ok) { f.n++; fails.set(ip, f); return send(r, 401, { error: 'Wrong username or password' }); }
      const t = crypto.randomBytes(24).toString('hex'); sessions.set(t, { u: a.username, exp: Date.now() + 864e5 });
      log(a.username, 'LOGIN', ip);
      r.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
      return send(r, 200, { ok: 1 });
    }
    if (p === '/api/logout') { sessions.delete(sid); r.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/'); return send(r, 200, { ok: 1 }); }
    // ---- everything below requires an admin session (checked on the server) ----
    if (!p.startsWith('/api/admin/')) return send(r, 404, { error: 'Not found' });
    if (!admin) return send(r, 401, { error: 'Admin login required' });
    if (p === '/api/admin/logs') return send(r, 200, { logs: db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 100').all() });
    if (q.headers['content-type'] !== 'application/json') return send(r, 400, { error: 'Bad request' });
    if (p === '/api/admin/player' && q.method === 'POST') return send(r, 200, { id: savePlayer(null, await readBody(q), admin) });
    if ((m = p.match(/^\/api\/admin\/player\/(\d+)$/))) {
      const id = Number(m[1]);
      if (q.method === 'PUT') return send(r, 200, { id: savePlayer(id, await readBody(q), admin) });
      if (q.method === 'DELETE') {
        const x = db.prepare('SELECT username FROM players WHERE id=?').get(id);
        if (!x) return send(r, 404, { error: 'Player not found' });
        db.prepare('DELETE FROM players WHERE id=?').run(id); log(admin, 'DELETE_PLAYER', x.username);
        return send(r, 200, { ok: 1 });
      }
    }
    send(r, 404, { error: 'Not found' });
  } catch (e) { send(r, 400, { error: e.message }); }
}).listen(process.env.PORT || 3000, () => console.log('SolarTiers: http://localhost:' + (process.env.PORT || 3000)));
