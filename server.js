'use strict';

/**
 * 校园聊 · 中转服务器
 * 零依赖，只用 Node 内置模块。
 * 功能：静态页面托管、房间加入、消息实时推送（SSE）、消息编辑/删除、头像与文件上传。
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD = Math.max(1, Number(process.env.MAX_UPLOAD_MB) || 60) * 1024 * 1024;
const MAX_JSON = 512 * 1024;
const MAX_TEXT = 2000;
const MAX_HISTORY = 2000;
const HISTORY_PAGE = 800;

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

// 云端部署时应用目录只读，数据目录自动回退到系统临时目录。
function chooseDataDir() {
  const local = path.join(ROOT, 'data');
  try {
    fs.mkdirSync(path.join(local, 'rooms'), { recursive: true });
    fs.mkdirSync(path.join(local, 'media'), { recursive: true });
    const probe = path.join(local, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return local;
  } catch (e) {
    const tmp = path.join(process.env.TMPDIR || os.tmpdir(), 'schoolchat-data');
    fs.mkdirSync(path.join(tmp, 'rooms'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'media'), { recursive: true });
    return tmp;
  }
}

const DATA_DIR = process.env.DATA_DIR || chooseDataDir();
const ROOM_DIR = path.join(DATA_DIR, 'rooms');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

for (const dir of [ROOM_DIR, MEDIA_DIR]) fs.mkdirSync(dir, { recursive: true });

// 允许前端部署在 GitHub Pages 等独立域名时直接调用本服务。
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-User-Id, X-Token, X-File-Name',
  'Access-Control-Max-Age': '86400'
};

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
};

const FILE_EXT_MIME = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg'
};

const UPLOAD_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/vnd.rar': '.rar',
  'application/x-rar-compressed': '.rar',
  'application/x-7z-compressed': '.7z',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg'
};

const MEDIA_MIME = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  ...FILE_EXT_MIME
};

const ALLOWED_FILE_EXT = new Set(Object.keys(FILE_EXT_MIME));

const rooms = new Map(); // code -> { settings, messages }
const streams = new Map(); // code -> Set<连接>
let users = loadUsers();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function httpError(status, message) {
  return new HttpError(status, message);
}

/* ------------------------------ 数据持久化 ------------------------------ */

function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function loadUsers() {
  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return parsed && typeof parsed.users === 'object' ? parsed.users : {};
  } catch {
    return {};
  }
}

function saveUsers() {
  atomicWrite(USERS_FILE, JSON.stringify({ users }, null, 2));
}

function roomFile(code) {
  return path.join(ROOM_DIR, `${code}.json`);
}

function defaultRoom() {
  return {
    settings: {
      ownerId: null,
      joinNotice: { enabled: false, text: '欢迎加入本群，请文明聊天。' }
    },
    messages: []
  };
}

function getRoom(code) {
  if (rooms.has(code)) return rooms.get(code);
  const data = defaultRoom();
  try {
    const parsed = JSON.parse(fs.readFileSync(roomFile(code), 'utf8'));
    if (Array.isArray(parsed.messages)) {
      data.messages = parsed.messages.filter((m) => m && typeof m.id === 'string');
    }
    if (parsed.settings && typeof parsed.settings === 'object') {
      if (typeof parsed.settings.ownerId === 'string') {
        data.settings.ownerId = parsed.settings.ownerId;
      }
      const notice = parsed.settings.joinNotice;
      if (notice && typeof notice === 'object') {
        data.settings.joinNotice = {
          enabled: Boolean(notice.enabled),
          text: String(notice.text || '').slice(0, 200)
        };
      }
    }
  } catch {
    // 房间首次创建，使用默认设置
  }
  rooms.set(code, data);
  return data;
}

function saveRoom(code) {
  const room = getRoom(code);
  atomicWrite(roomFile(code), JSON.stringify({ settings: room.settings, messages: room.messages }));
}

/* ------------------------------ 身份与校验 ------------------------------ */

function normalizeName(raw) {
  return String(raw || '')
    .replace(/[\s\u0000-\u001f]+/g, ' ')
    .trim()
    .slice(0, 12);
}

function normalizeText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n/g, '\n').trim().slice(0, MAX_TEXT);
}

function checkUser(userId, token) {
  if (!userId || !token) return null;
  const user = users[userId];
  if (!user || user.token !== token) return null;
  return { id: userId, name: user.name, avatar: user.avatar || '' };
}

function authFromHeaders(headers) {
  return checkUser(headers['x-user-id'], headers['x-token']);
}

function normalizeAvatar(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';
  if (!/^\/media\/[a-z0-9]+\.(?:jpg|jpeg|png|gif|webp|avif|bmp)$/i.test(url)) {
    throw httpError(400, '头像地址无效');
  }
  return url;
}

function normalizeMedia(type, media) {
  if (!media || typeof media !== 'object') throw httpError(400, '缺少媒体信息');
  const url = String(media.url || '').trim();
  const localMatch = /^\/media\/[a-z0-9]+(\.[a-z0-9]+)$/i.exec(url);
  const localMime = localMatch ? MEDIA_MIME[localMatch[1].toLowerCase()] : '';
  const local = Boolean(localMime);
  const remote = type === 'gif' && url.length <= 2000 && /^https?:\/\/[^\s]+$/i.test(url);
  if (!local && !remote) throw httpError(400, '媒体地址无效');

  if (local) {
    if ((type === 'image' || type === 'gif') && !localMime.startsWith('image/')) {
      throw httpError(400, '图片格式不正确');
    }
    if (type === 'video' && !localMime.startsWith('video/')) {
      throw httpError(400, '视频格式不正确');
    }
    if (type === 'file' && !ALLOWED_FILE_EXT.has(localMatch[1].toLowerCase())) {
      throw httpError(400, '文件格式不支持');
    }
  }

  return {
    url,
    mime: String(media.mime || '').slice(0, 60),
    name: String(media.name || '').slice(0, 80),
    size: Number(media.size) || 0
  };
}

function removeMedia(message) {
  if (!message.media || !message.media.url) return;
  if (!message.media.url.startsWith('/media/')) return;
  const filename = message.media.url.slice('/media/'.length);
  if (!/^[a-z0-9]+\.[a-z0-9]+$/i.test(filename)) return;
  fs.unlink(path.join(MEDIA_DIR, filename), () => {});
}

/* ------------------------------ 实时连接 ------------------------------ */

function presence(code) {
  const set = streams.get(code);
  const seen = new Map();
  if (set) {
    for (const conn of set) {
      if (!seen.has(conn.userId)) {
        seen.set(conn.userId, { name: conn.name, avatar: conn.avatar || '' });
      }
    }
  }
  const members = Array.from(seen, ([userId, info]) => ({
    userId,
    name: info.name,
    avatar: info.avatar
  }));
  return { online: members.length, members };
}

function broadcast(code, data) {
  const set = streams.get(code);
  if (!set || set.size === 0) return;
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const conn of set) {
    try {
      conn.res.write(payload);
    } catch {
      // 连接已断开，忽略
    }
  }
}

function broadcastPresence(code) {
  broadcast(code, { type: 'presence', ...presence(code) });
}

function handleStream(req, res, url) {
  const code = url.searchParams.get('room') || '';
  if (!/^\d{4}$/.test(code)) throw httpError(400, '房间码无效');
  const auth = checkUser(url.searchParams.get('userId'), url.searchParams.get('token'));
  if (!auth) throw httpError(401, '身份已失效，请重新进入房间');
  const room = getRoom(code);

  res.writeHead(200, {
    ...CORS_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
  if (typeof res.setTimeout === 'function') res.setTimeout(0);

  let set = streams.get(code);
  if (!set) {
    set = new Set();
    streams.set(code, set);
  }
  const alreadyOnline = Array.from(set).some((c) => c.userId === auth.id);
  const conn = { res, userId: auth.id, name: auth.name, avatar: auth.avatar || '' };
  set.add(conn);

  try {
    res.write(
      `data: ${JSON.stringify({
        type: 'init',
        ...presence(code),
        ownerId: room.settings.ownerId
      })}\n\n`
    );
    const notice = room.settings.joinNotice;
    if (notice.enabled && notice.text && room.settings.ownerId && room.settings.ownerId !== auth.id) {
      res.write(
        `data: ${JSON.stringify({ type: 'welcome', text: notice.text, room: code, ts: Date.now() })}\n\n`
      );
    }
  } catch {}

  if (!alreadyOnline) {
    broadcast(code, { type: 'system', text: `${auth.name} 加入了聊天室`, ts: Date.now() });
  }
  broadcastPresence(code);

  req.on('close', () => {
    set.delete(conn);
    if (set.size === 0) streams.delete(code);
    const stillOnline = Array.from(streams.get(code) || []).some((c) => c.userId === auth.id);
    if (!stillOnline) {
      broadcast(code, { type: 'system', text: `${auth.name} 离开了聊天室`, ts: Date.now() });
    }
    broadcastPresence(code);
  });
}

// 心跳，防止代理断开空闲连接
setInterval(() => {
  for (const set of streams.values()) {
    for (const conn of set) {
      try {
        conn.res.write(': ping\n\n');
      } catch {}
    }
  }
}, 25000);

/* ------------------------------ 业务处理 ------------------------------ */

function joinRoom(body) {
  const code = String(body.code || '').trim();
  if (!/^\d{4}$/.test(code)) throw httpError(400, '房间码必须是 4 位数字');

  const name = normalizeName(body.name);
  if (!name) throw httpError(400, '请输入昵称');

  let userId;
  let user;
  if (
    body.userId &&
    body.token &&
    users[body.userId] &&
    users[body.userId].token === body.token
  ) {
    userId = body.userId;
    user = users[userId];
    if (typeof user.avatar !== 'string') user.avatar = '';
    if (user.name !== name) {
      user.name = name;
      saveUsers();
    }
  } else {
    userId = `u${crypto.randomBytes(8).toString('hex')}`;
    user = { name, avatar: '', token: crypto.randomBytes(24).toString('hex'), createdAt: Date.now() };
    users[userId] = user;
    saveUsers();
  }

  const room = getRoom(code);
  let settingsChanged = false;
  if (!room.settings.ownerId) {
    room.settings.ownerId = userId;
    settingsChanged = true;
  }
  if (settingsChanged) saveRoom(code);

  return {
    code,
    userId,
    token: user.token,
    name: user.name,
    avatar: user.avatar || '',
    isOwner: room.settings.ownerId === userId,
    ownerId: room.settings.ownerId,
    joinNotice: room.settings.joinNotice,
    maxUploadMB: Math.floor(MAX_UPLOAD / 1024 / 1024),
    messages: room.messages.slice(-HISTORY_PAGE)
  };
}

function createMessage(code, auth, body) {
  const type = body.type;
  if (!['text', 'image', 'video', 'gif', 'file'].includes(type)) {
    throw httpError(400, '不支持的消息类型');
  }
  const message = {
    id: `m${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`,
    room: code,
    userId: auth.id,
    name: auth.name,
    avatar: auth.avatar || '',
    type,
    text: '',
    media: null,
    ts: Date.now(),
    editedAt: null
  };
  if (type === 'text') {
    const text = normalizeText(body.text);
    if (!text) throw httpError(400, '消息内容不能为空');
    message.text = text;
  } else {
    message.media = normalizeMedia(type, body.media);
  }
  return message;
}

function handleUpload(req, res) {
  const auth = authFromHeaders(req.headers);
  if (!auth) {
    req.resume();
    return json(res, 401, { error: '身份已失效，请重新进入房间' });
  }

  let name = '';
  try {
    name = decodeURIComponent(String(req.headers['x-file-name'] || ''));
  } catch {
    name = '';
  }
  name = name.replace(/[\u0000-\u001f]/g, '').slice(0, 80);

  let mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  let ext = UPLOAD_EXT[mime];
  if (!ext && (!mime || mime === 'application/octet-stream')) {
    const nameExt = path.extname(name).toLowerCase();
    if (ALLOWED_FILE_EXT.has(nameExt)) {
      ext = nameExt;
      mime = FILE_EXT_MIME[nameExt];
    }
  }
  if (!ext) {
    req.resume();
    return json(res, 415, { error: '不支持的文件类型' });
  }

  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > MAX_UPLOAD) {
    req.resume();
    return json(res, 413, { error: `文件不能超过 ${Math.floor(MAX_UPLOAD / 1024 / 1024)}MB` });
  }

  const filename = `${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}${ext}`;
  const filePath = path.join(MEDIA_DIR, filename);
  const out = fs.createWriteStream(filePath);
  let size = 0;
  let aborted = false;

  const fail = (status, msg) => {
    if (aborted) return;
    aborted = true;
    req.unpipe(out);
    out.destroy();
    req.resume();
    fs.unlink(filePath, () => {});
    json(res, status, { error: msg });
  };

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_UPLOAD) fail(413, `文件不能超过 ${Math.floor(MAX_UPLOAD / 1024 / 1024)}MB`);
  });
  req.on('error', () => fail(400, '上传中断'));
  req.on('aborted', () => fail(400, '上传中断'));
  out.on('error', () => fail(500, '文件写入失败'));
  out.on('finish', () => {
    if (aborted) return;
    if (!size) {
      fs.unlink(filePath, () => {});
      return json(res, 400, { error: '文件内容为空' });
    }
    json(res, 200, {
      url: `/media/${filename}`,
      mime,
      size,
      name: name || filename
    });
  });

  req.pipe(out);
}

/* ------------------------------ HTTP 层 ------------------------------ */

function json(res, status, data) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {}
    return;
  }
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function notFound(res) {
  const body = '404 Not Found';
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_JSON) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, '请求内容过大'));
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(httpError(400, '请求格式有误'));
      }
    });
    req.on('error', () => reject(httpError(400, '请求读取失败')));
  });
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (pathname === '/api/health') {
    return json(res, 200, { ok: true, time: Date.now() });
  }

  if (pathname === '/api/join' && req.method === 'POST') {
    const body = await readJson(req);
    return json(res, 200, joinRoom(body));
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    return handleUpload(req, res);
  }

  if (pathname === '/api/stream' && req.method === 'GET') {
    return handleStream(req, res, url);
  }

  if (pathname === '/api/profile' && req.method === 'POST') {
    const body = await readJson(req);
    const auth = checkUser(body.userId, body.token);
    if (!auth) throw httpError(401, '身份已失效，请重新进入房间');
    const avatar = normalizeAvatar(body.avatar);
    users[auth.id].avatar = avatar;
    saveUsers();
    for (const [code, set] of streams) {
      let changed = false;
      for (const conn of set) {
        if (conn.userId === auth.id && conn.avatar !== avatar) {
          conn.avatar = avatar;
          changed = true;
        }
      }
      if (changed) broadcastPresence(code);
    }
    return json(res, 200, { avatar });
  }

  const settingsMatch = /^\/api\/rooms\/(\d{4})\/settings$/.exec(pathname);
  if (settingsMatch && (req.method === 'PUT' || req.method === 'PATCH')) {
    const code = settingsMatch[1];
    const body = await readJson(req);
    const auth = checkUser(body.userId, body.token);
    if (!auth) throw httpError(401, '身份已失效，请重新进入房间');
    const room = getRoom(code);
    if (room.settings.ownerId !== auth.id) {
      throw httpError(403, '只有房主可以修改进群通知');
    }
    const joinNotice = body.joinNotice && typeof body.joinNotice === 'object' ? body.joinNotice : {};
    const enabled = Boolean(joinNotice.enabled);
    const text = typeof joinNotice.text === 'string' ? joinNotice.text.trim().slice(0, 200) : '';
    if (enabled && !text) throw httpError(400, '通知内容不能为空');
    room.settings.joinNotice = { enabled, text };
    saveRoom(code);
    broadcast(code, {
      type: 'room-settings',
      joinNotice: room.settings.joinNotice,
      ownerId: room.settings.ownerId
    });
    return json(res, 200, { joinNotice: room.settings.joinNotice });
  }

  const match = /^\/api\/rooms\/(\d{4})\/messages(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(pathname);
  if (match) {
    const code = match[1];
    const id = match[2];
    const room = getRoom(code);

    if (req.method === 'GET' && !id) {
      if (!authFromHeaders(req.headers)) throw httpError(401, '身份已失效，请重新进入房间');
      return json(res, 200, { messages: room.messages.slice(-HISTORY_PAGE) });
    }

    if (req.method === 'POST' && !id) {
      const body = await readJson(req);
      const auth = checkUser(body.userId, body.token);
      if (!auth) throw httpError(401, '身份已失效，请重新进入房间');
      const message = createMessage(code, auth, body);
      room.messages.push(message);
      if (room.messages.length > MAX_HISTORY) {
        room.messages.splice(0, room.messages.length - MAX_HISTORY);
      }
      saveRoom(code);
      broadcast(code, { type: 'message', message });
      return json(res, 200, { message });
    }

    if ((req.method === 'PATCH' || req.method === 'DELETE') && id) {
      const body = await readJson(req);
      const auth = checkUser(body.userId, body.token);
      if (!auth) throw httpError(401, '身份已失效，请重新进入房间');

      const index = room.messages.findIndex((m) => m.id === id);
      if (index === -1) throw httpError(404, '消息不存在或已被删除');
      const message = room.messages[index];
      if (message.userId !== auth.id) throw httpError(403, '只能操作自己发送的消息');

      if (req.method === 'PATCH') {
        if (message.type !== 'text') throw httpError(400, '只有文字消息可以编辑');
        const text = normalizeText(body.text);
        if (!text) throw httpError(400, '消息内容不能为空');
        message.text = text;
        message.editedAt = Date.now();
        saveRoom(code);
        broadcast(code, { type: 'message-updated', message });
        return json(res, 200, { message });
      }

      room.messages.splice(index, 1);
      saveRoom(code);
      removeMedia(message);
      broadcast(code, { type: 'message-deleted', id });
      return json(res, 200, { ok: true });
    }
  }

  throw httpError(404, '接口不存在');
}

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return notFound(res);
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) return notFound(res);

  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return notFound(res);

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return notFound(res);
    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

function serveMedia(req, res, pathname) {
  const filename = pathname.slice('/media/'.length);
  if (!/^[A-Za-z0-9._-]+$/.test(filename) || filename.includes('..')) return notFound(res);
  const mime = MEDIA_MIME[path.extname(filename).toLowerCase()];
  if (!mime) return notFound(res);

  const filePath = path.join(MEDIA_DIR, filename);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return notFound(res);
  }
  if (!stat.isFile()) return notFound(res);

  const total = stat.size;
  const inline = mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/');
  const headers = {
    ...CORS_HEADERS,
    'Content-Type': mime,
    'Content-Disposition': inline ? 'inline' : `attachment; filename="${filename}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable'
  };

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start;
      let end;
      if (m[1] === '' && m[2] !== '') {
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = m[1] === '' ? 0 : Number(m[1]);
        end = m[2] === '' ? total - 1 : Number(m[2]);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
  }

  res.writeHead(200, { ...headers, 'Content-Length': total });
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function handleRequest(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }
  const { pathname } = url;
  if (pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (pathname.startsWith('/media/')) return serveMedia(req, res, pathname);
  return serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return notFound(res);
  }
  handleRequest(req, res, url).catch((err) => {
    const isHttp = err instanceof HttpError;
    if (!isHttp) console.error('[chat] 请求处理失败:', err);
    if (res.headersSent) {
      try {
        res.end();
      } catch {}
      return;
    }
    json(res, isHttp ? err.status : 500, {
      error: isHttp ? err.message : '服务器出错了，请稍后再试'
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`校园聊已启动：http://localhost:${PORT}`);
  console.log(`数据目录：${DATA_DIR}`);
  console.log(`公共房间码：1111    上传上限：${Math.floor(MAX_UPLOAD / 1024 / 1024)}MB`);
});
