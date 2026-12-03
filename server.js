
// SolarTiers backend
// Requires Node.js 22.5+
// Run: node server.js

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(
  process.env.DB_PATH || path.join(__dirname, 'tiers.db')
);

db.exec(`
  PRAGMA foreign_keys=ON;

  CREATE TABLE IF NOT EXISTS admins(
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE,
    salt TEXT,
    hash TEXT
  );

  CREATE TABLE IF NOT EXISTS players(
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE COLLATE NOCASE,
    avatar TEXT DEFAULT '',
    status TEXT DEFAULT 'Active',
    created_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS categories(
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS rankings(
    player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
    category_id INTEGER REFERENCES categories(id),
    tier TEXT,
    updated_at INTEGER,
    PRIMARY KEY(player_id,category_id)
  );

  CREATE TABLE IF NOT EXISTS history(
    id INTEGER PRIMARY KEY,
    player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
    category TEXT,
    old_tier TEXT,
    new_tier TEXT,
    ts INTEGER
  );

  CREATE TABLE IF NOT EXISTS logs(
    id INTEGER PRIMARY KEY,
    admin TEXT,
    action TEXT,
    details TEXT,
    ts INTEGER
  );
`);

const TIERS = [
  'HT1', 'LT1',
  'HT2', 'LT2',
  'HT3', 'LT3',
  'HT4', 'LT4',
  'HT5', 'LT5',
  'Untested'
];

const CATEGORY_NAMES = [
  'Mace',
  'Pot',
  'Vanilla',
  'NethOP',
  'UHC',
  'Axe',
  'Sword',
  'SMP',
  'Overall'
];

// Create categories automatically
for (const category of CATEGORY_NAMES) {
  db.prepare(
    'INSERT OR IGNORE INTO categories(name) VALUES(?)'
  ).run(category);
}

// Demo players are created only when the database is empty
if (!db.prepare('SELECT 1 FROM players').get() && process.env.SEED !== '0') {
  const categories = db.prepare(
    'SELECT id,name FROM categories'
  ).all();

  const now = Date.now();

  [
    'SolarKnight',
    'NetherFox',
    'CrystalWolf',
    'AxeStorm',
    'BlazePvP'
  ].forEach((username, i) => {
    const playerId = Number(
      db.prepare(`
        INSERT INTO players(username,status,created_at,updated_at)
        VALUES(?,?,?,?)
      `).run(username, 'Active', now - i * 60000, now).lastInsertRowid
    );

    categories.forEach((category, k) => {
      if ((i + k) % 4 === 3) return;

      const tier = TIERS[(i * 2 + k * 3) % 10];

      db.prepare(`
        INSERT INTO rankings(player_id,category_id,tier,updated_at)
        VALUES(?,?,?,?)
      `).run(playerId, category.id, tier, now);

      db.prepare(`
        INSERT INTO history(player_id,category,old_tier,new_tier,ts)
        VALUES(?,?,?,?,?)
      `).run(playerId, category.name, null, tier, now - k * 1000);
    });
  });
}

const hash = (password, salt) =>
  crypto.scryptSync(password, salt, 64).toString('hex');

// Create first admin if none exists
if (!db.prepare('SELECT 1 FROM admins').get()) {
  const username = process.env.ADMIN_USER || 'admin';
  const password =
    process.env.ADMIN_PASS || crypto.randomBytes(6).toString('hex');

  const salt = crypto.randomBytes(16).toString('hex');

  db.prepare(`
    INSERT INTO admins(username,salt,hash)
    VALUES(?,?,?)
  `).run(username, salt, hash(password, salt));

  console.log(`
== First admin created ==
Username: ${username}
Password: ${password}
`);
}

const sessions = new Map();
const fails = new Map();

const log = (admin, action, details) =>
  db.prepare(`
    INSERT INTO logs(admin,action,details,ts)
    VALUES(?,?,?,?)
  `).run(admin, action, details, Date.now());

function savePlayer(id, body, admin) {
  const username = String(body.username || '').trim();

  if (!/^\w{3,16}$/.test(username)) {
    throw new Error(
      'Username must be 3-16 characters (letters, numbers, _)'
    );
  }

  const avatar = String(body.avatar || '').trim().slice(0, 300);

  if (avatar && !/^https?:\/\//.test(avatar)) {
    throw new Error('Avatar must be an http(s) URL');
  }

  const status = ['Active', 'Inactive', 'Banned'].includes(body.status)
    ? body.status
    : 'Active';

  const now = Date.now();

  try {
    if (!id) {
      id = Number(
        db.prepare(`
          INSERT INTO players(username,avatar,status,created_at,updated_at)
          VALUES(?,?,?,?,?)
        `).run(username, avatar, status, now, now).lastInsertRowid
      );

      log(admin, 'ADD_PLAYER', username);
    } else {
      const result = db.prepare(`
        UPDATE players
        SET username=?,avatar=?,status=?,updated_at=?
        WHERE id=?
      `).run(username, avatar, status, now, id);

      if (!result.changes) {
        throw new Error('Player not found');
      }

      log(admin, 'EDIT_PLAYER', username);
    }
  } catch (error) {
    if (/UNIQUE/.test(error.message)) {
      throw new Error('Username already exists');
    }
    throw error;
  }

  const categories = db.prepare(
    'SELECT id,name FROM categories'
  ).all();

  for (const category of categories) {
    const tier = (body.rankings || {})[category.name];

    const oldTier = db.prepare(`
      SELECT tier FROM rankings
      WHERE player_id=? AND category_id=?
    `).get(id, category.id)?.tier || null;

    if (tier === undefined || tier === oldTier) continue;

    if (tier === '' || tier === null) {
      db.prepare(`
        DELETE FROM rankings
        WHERE player_id=? AND category_id=?
      `).run(id, category.id);

      db.prepare(`
        INSERT INTO history(player_id,category,old_tier,new_tier,ts)
        VALUES(?,?,?,?,?)
      `).run(id, category.name, oldTier, null, now);

      log(admin, 'REMOVE_TIER', `${username} ${category.name} ${oldTier}`);
    } else if (TIERS.includes(tier)) {
      db.prepare(`
        INSERT INTO rankings(player_id,category_id,tier,updated_at)
        VALUES(?,?,?,?)
        ON CONFLICT(player_id,category_id)
        DO UPDATE SET tier=excluded.tier,updated_at=excluded.updated_at
      `).run(id, category.id, tier, now);

      db.prepare(`
        INSERT INTO history(player_id,category,old_tier,new_tier,ts)
        VALUES(?,?,?,?,?)
      `).run(id, category.name, oldTier, tier, now);

      log(
        admin,
        'SET_TIER',
        `${username} ${category.name}: ${oldTier || '-'} -> ${tier}`
      );
    }
  }

  return id;
}

const send = (response, status, data) => {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8'
  });
  response.end(JSON.stringify(data));
};

const readBody = request => new Promise(resolve => {
  let data = '';

  request.on('data', chunk => {
    data += chunk;
    if (data.length > 100000) request.destroy();
  });

  request.on('end', () => {
    try {
      resolve(JSON.parse(data || '{}'));
    } catch {
      resolve({});
    }
  });
});

const page = fs.readFileSync(
  path.join(__dirname, 'index.html')
);

http.createServer(async (request, response) => {
  try {
    const origin = request.headers.origin;

    if (origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      response.setHeader(
        'Access-Control-Allow-Methods',
        'GET,POST,PUT,DELETE'
      );
      response.setHeader('Vary', 'Origin');
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      return response.end();
    }

    const url = new URL(request.url, 'http://localhost');
    const pathname = url.pathname;

    // Serve PNG game mode icons from /images/
    if (pathname.startsWith('/images/')) {
      let filename;

      try {
        filename = decodeURIComponent(
          pathname.slice('/images/'.length)
        );
      } catch {
        response.writeHead(400);
        return response.end('Invalid image path');
      }

      if (!/^[a-z0-9._-]+\.png$/i.test(filename) || filename.includes('..')) {
        response.writeHead(400);
        return response.end('Invalid image name');
      }

      return fs.readFile(
        path.join(__dirname, 'images', filename),
        (error, data) => {
          if (error) {
            response.writeHead(404, {
              'Content-Type': 'text/plain; charset=utf-8'
            });
            return response.end('Image not found: ' + filename);
          }

          response.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-cache'
          });

          response.end(data);
        }
      );
    }

    // Serve website
    if (!pathname.startsWith('/api/')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8'
      });
      return response.end(page);
    }

    const sessionId =
      (request.headers.cookie || '').match(/sid=(\w+)/)?.[1];

    const session = sessions.get(sessionId);
    const admin =
      session && session.exp > Date.now() ? session.u : null;

    // Public website data
    if (pathname === '/api/data') {
      const players = db.prepare(
        'SELECT * FROM players'
      ).all().map(player => ({ ...player, rk: {} }));

      const byId = new Map(players.map(player => [player.id, player]));

      const rankings = db.prepare(`
        SELECT r.player_id AS playerId,
               c.name AS category,
               r.tier AS tier
        FROM rankings r
        JOIN categories c ON c.id=r.category_id
      `).all();

      for (const ranking of rankings) {
        const player = byId.get(ranking.playerId);
        if (player) player.rk[ranking.category] = ranking.tier;
      }

      return send(response, 200, {
        tiers: TIERS,
        admin,
        players,
        categories: db.prepare(
          'SELECT name FROM categories ORDER BY id'
        ).all().map(category => category.name),
        updates: db.prepare(`
          SELECT h.*,p.username
          FROM history h
          JOIN players p ON p.id=h.player_id
          ORDER BY h.ts DESC
          LIMIT 12
        `).all()
      });
    }

    // Player history
    let match;

    if ((match = pathname.match(/^\/api\/player\/(\d+)$/))) {
      return send(response, 200, {
        history: db.prepare(`
          SELECT category,old_tier,new_tier,ts
          FROM history
          WHERE player_id=?
          ORDER BY ts DESC
        `).all(Number(match[1]))
      });
    }

    // Admin login
    if (pathname === '/api/login' && request.method === 'POST') {
      const ip = request.socket.remoteAddress;
      const failed = fails.get(ip) || { n: 0, t: Date.now() };

      if (Date.now() - failed.t > 300000) {
        failed.n = 0;
        failed.t = Date.now();
      }

      if (failed.n >= 5) {
        return send(response, 429, {
          error: 'Too many attempts. Try again in 5 minutes.'
        });
      }

      const body = await readBody(request);

      const account = db.prepare(
        'SELECT * FROM admins WHERE username=?'
      ).get(String(body.username || ''));

      const valid = account &&
        crypto.timingSafeEqual(
          Buffer.from(hash(String(body.password || ''), account.salt)),
          Buffer.from(account.hash)
        );

      if (!valid) {
        failed.n++;
        fails.set(ip, failed);

        return send(response, 401, {
          error: 'Wrong username or password'
        });
      }

      const token = crypto.randomBytes(24).toString('hex');

      sessions.set(token, {
        u: account.username,
        exp: Date.now() + 86400000
      });

      log(account.username, 'LOGIN', ip);

      response.setHeader(
        'Set-Cookie',
        `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`
      );

      return send(response, 200, { ok: 1 });
    }

    // Logout
    if (pathname === '/api/logout') {
      sessions.delete(sessionId);
      response.setHeader(
        'Set-Cookie',
        'sid=; Max-Age=0; Path=/'
      );

      return send(response, 200, { ok: 1 });
    }

    if (!pathname.startsWith('/api/admin/')) {
      return send(response, 404, { error: 'Not found' });
    }

    if (!admin) {
      return send(response, 401, {
        error: 'Admin login required'
      });
    }

    // Admin logs
    if (pathname === '/api/admin/logs') {
      return send(response, 200, {
        logs: db.prepare(`
          SELECT * FROM logs
          ORDER BY id DESC
          LIMIT 100
        `).all()
      });
    }

    if (request.headers['content-type'] !== 'application/json') {
      return send(response, 400, { error: 'Bad request' });
    }

    // Add player
    if (
      pathname === '/api/admin/player' &&
      request.method === 'POST'
    ) {
      return send(response, 200, {
        id: savePlayer(null, await readBody(request), admin)
      });
    }

    // Edit or delete player
    if ((match = pathname.match(/^\/api\/admin\/player\/(\d+)$/))) {
      const id = Number(match[1]);

      if (request.method === 'PUT') {
        return send(response, 200, {
          id: savePlayer(id, await readBody(request), admin)
        });
      }

      if (request.method === 'DELETE') {
        const player = db.prepare(
          'SELECT username FROM players WHERE id=?'
        ).get(id);

        if (!player) {
          return send(response, 404, {
            error: 'Player not found'
          });
        }

        db.prepare(
          'DELETE FROM players WHERE id=?'
        ).run(id);

        log(admin, 'DELETE_PLAYER', player.username);

        return send(response, 200, { ok: 1 });
      }
    }

    return send(response, 404, { error: 'Not found' });

  } catch (error) {
    return send(response, 400, {
      error: error.message
    });
  }

}).listen(process.env.PORT || 3000, () => {
  console.log(
    'SolarTiers: http://localhost:' + (process.env.PORT || 3000)
  );
});
