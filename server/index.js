// HTTP static (client/, /data/roles.json) + WebSocket on /ws.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createRegistry } from './rooms.js';
import { FALLBACK_ROLES } from './fallback-roles.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLIENT = join(ROOT, 'client');
const ROLES_FILE = join(ROOT, 'data', 'roles.json');
const PORT = Number(process.env.PORT) || 8080;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

function loadRoles() {
  if (existsSync(ROLES_FILE)) {
    try {
      const roles = JSON.parse(readFileSync(ROLES_FILE, 'utf8'));
      if (Array.isArray(roles) && roles.length) return roles;
      console.warn('data/roles.json is empty; using built-in fallback roles');
    } catch (e) {
      console.warn(`data/roles.json unreadable (${e.message}); using built-in fallback roles`);
    }
  } else {
    console.warn('data/roles.json missing; using built-in fallback roles');
  }
  return FALLBACK_ROLES;
}

const roles = loadRoles();
const rolesJson = JSON.stringify(roles);
const registry = createRegistry({ roles });

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return notFound(res);
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(CLIENT, rel));
  if (!file.startsWith(CLIENT + sep)) return notFound(res);
  try {
    const st = await stat(file);
    if (!st.isFile()) return notFound(res);
    const body = await readFile(file);
    const isIcon = rel.startsWith('/icons/');
    res.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': isIcon ? 'public, max-age=86400' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    notFound(res);
  }
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

// Optional mount point, e.g. BASE_PATH=/guess-who serves the game at /guess-who/.
const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');
// Path inside the app, or null when the request is outside BASE_PATH.
function appPath(url) {
  const { pathname } = new URL(url, 'http://x');
  if (!BASE) return pathname;
  if (pathname.startsWith(BASE + '/')) return pathname.slice(BASE.length);
  return null;
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    return res.end();
  }
  if (BASE && new URL(req.url, 'http://x').pathname === BASE) {
    // relative asset URLs need the trailing slash
    res.writeHead(301, { location: BASE + '/' });
    return res.end();
  }
  const pathname = appPath(req.url);
  if (pathname === null) return notFound(res);
  if (pathname === '/data/roles.json') {
    res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-cache' });
    return res.end(req.method === 'HEAD' ? undefined : rolesJson);
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  serveStatic(req, res, pathname);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });

server.on('upgrade', (req, socket, head) => {
  if (appPath(req.url) !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  registry.connection(ws);
});

// drop dead connections so players show as disconnected
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref();

server.listen(PORT, () => console.log(`unmasked on http://localhost:${PORT}${BASE}/ (${roles.length} roles)`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    registry.close();
    for (const ws of wss.clients) ws.terminate();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
