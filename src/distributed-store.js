import net from 'node:net';
import crypto from 'node:crypto';

/**
 * Zero-Dependency Distributed Store Adapter (Redis RESP2 client + Postgres readiness/schema)
 * When REDIS_URL is configured (e.g. redis://redis:6379), hot-path RPM rate limiting can use
 * Redis atomically across multiple gateway replicas, falling back safely if unavailable.
 */

export function parseRedisUrl(urlStr) {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    return {
      host: u.hostname || '127.0.0.1',
      port: Number(u.port || 6379),
      password: u.password || '',
      db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    };
  } catch {
    return null;
  }
}

export function encodeRespCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const s = String(arg);
    out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }
  return out;
}

export class MinimalRedisClient {
  constructor(redisUrl, timeoutMs = 800) {
    this.cfg = parseRedisUrl(redisUrl);
    this.timeoutMs = timeoutMs;
    this.enabled = Boolean(this.cfg);
  }

  send(args) {
    if (!this.enabled) return Promise.reject(new Error('REDIS_URL not configured'));
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.cfg.host, port: this.cfg.port });
      let data = '';
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(val);
      };

      socket.setTimeout(this.timeoutMs, () => done(new Error('Redis timeout')));
      socket.on('error', (err) => done(err));
      socket.on('connect', () => {
        if (this.cfg.password) {
          socket.write(encodeRespCommand(['AUTH', this.cfg.password]));
        }
        socket.write(encodeRespCommand(args));
      });
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        if (data.includes('\r\n')) {
          const line = data.split('\r\n')[0];
          if (line.startsWith('+')) return done(null, line.slice(1));
          if (line.startsWith(':')) return done(null, Number(line.slice(1)));
          if (line.startsWith('-')) return done(new Error(line.slice(1)));
          if (line.startsWith('$')) {
            const len = Number(line.slice(1));
            if (len === -1) return done(null, null);
            const idx = data.indexOf('\r\n');
            if (data.length >= idx + 2 + len) {
              return done(null, data.slice(idx + 2, idx + 2 + len));
            }
          }
        }
      });
    });
  }

  async ping() {
    if (!this.enabled) return false;
    try {
      const res = await this.send(['PING']);
      return res === 'PONG';
    } catch {
      return false;
    }
  }

  async incrWithWindow(key, windowSec = 60) {
    const count = await this.send(['INCR', key]);
    if (count === 1) {
      await this.send(['EXPIRE', key, String(windowSec)]);
    }
    return count;
  }

  async xadd(streamKey, fieldsObj, maxLen = 10000) {
    const args = ['XADD', streamKey, 'MAXLEN', '~', String(maxLen), '*'];
    for (const [k, v] of Object.entries(fieldsObj)) {
      args.push(String(k), typeof v === 'string' ? v : JSON.stringify(v));
    }
    return this.send(args);
  }
}

/**
 * Constant-time admin API key verification (prevents timing side-channel attacks).
 * FAILS CLOSED when ADMIN_API_KEY is missing or empty.
 */
export function verifyAdminAuth(req, expectedKey = process.env.ADMIN_API_KEY || '') {
  if (!expectedKey || typeof expectedKey !== 'string' || !expectedKey.trim()) {
    return false; // Fail closed!
  }

  // 1. Check X-Admin-Key header
  const headerKey = String(req.headers['x-admin-key'] || '');
  if (headerKey && safeEqual(headerKey, expectedKey)) return true;

  // 2. Check Authorization: Bearer <admin_key> (only if it matches admin key)
  const auth = String(req.headers['authorization'] || '');
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token && safeEqual(token, expectedKey)) return true;
  }

  // 3. Check Authorization: Basic base64(user:key)
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const pass = decoded.includes(':') ? decoded.split(':').slice(1).join(':') : decoded;
    if (safeEqual(pass, expectedKey)) return true;
  }
  return false;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
