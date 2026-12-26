'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const MAX_PLAYERS = 12;
const rooms = new Map();
const clients = new Map();

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function safeName(value) {
  return String(value || 'RIDER').replace(/[<>"'&]/g, '').trim().slice(0, 18) || 'RIDER';
}
function roomPlayers(room) {
  return [...room.players.values()].map(p => ({
    playerId: p.playerId,
    nickname: p.nickname,
    ready: p.ready,
    host: p.playerId === room.hostId,
    ...(p.state || {})
  }));
}
function broadcast(room, data, except = null) {
  for (const p of room.players.values()) if (p.ws !== except) send(p.ws, data);
}
function updateRoom(room) {
  broadcast(room, { type: 'room_update', room: room.code, hostId: room.hostId, players: roomPlayers(room) });
}
function leave(ws, disconnect = false) {
  const client = clients.get(ws);
  if (!client || !client.room) return;
  const room = rooms.get(client.room);
  if (disconnect) clients.delete(ws);
  client.room = null;
  if (!room) return;
  room.players.delete(client.playerId);
  broadcast(room, { type: 'player_left', playerId: client.playerId });
  if (room.players.size === 0) rooms.delete(room.code);
  else {
    if (room.hostId === client.playerId) room.hostId = room.players.keys().next().value;
    updateRoom(room);
  }
}
function join(ws, code, profile, create) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
  if (!code) return send(ws, { type: 'room_error', message: 'Укажи код комнаты.' });
  let room = rooms.get(code);
  if (create) {
    if (room) return send(ws, { type: 'room_error', message: 'Такая комната уже существует. Создай новую.' });
    room = { code, hostId: null, players: new Map(), started: false, settings: {} };
    rooms.set(code, room);
  } else if (!room) {
    return send(ws, { type: 'room_error', message: 'Комната не найдена. Проверь код или попроси друга создать комнату.' });
  }
  if (room.players.size >= MAX_PLAYERS) return send(ws, { type: 'room_error', message: 'Комната заполнена (максимум 12 игроков).' });
  const client = clients.get(ws);
  if (!client) return;
  if (client.room) leave(ws);
  const player = { ws, playerId: client.playerId, nickname: safeName(profile && profile.nickname), ready: false, state: null };
  if (!room.hostId) room.hostId = player.playerId;
  room.players.set(player.playerId, player);
  client.room = code;
  send(ws, { type: 'room_joined', room: code, host: room.hostId === player.playerId, ready: false, players: roomPlayers(room) });
  broadcast(room, { type: 'player_joined', player: { playerId: player.playerId, nickname: player.nickname, ready: false, host: room.hostId === player.playerId } }, ws);
  updateRoom(room);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, game: 'SNOW RIDERS', rooms: rooms.size, players: clients.size }));
  }
  let file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const full = path.resolve(ROOT, file);
  if (!full.startsWith(ROOT + path.sep) && full !== path.join(ROOT, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(full);
    const types = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.png':'image/png', '.svg':'image/svg+xml' };
    res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', ws => {
  const client = { playerId: null, room: null, nickname: 'RIDER' };
  clients.set(ws, client);
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return send(ws, { type: 'error', message: 'Некорректный формат сообщения.' }); }
    if (!msg || msg.protocol !== 'snow-riders') return;
    if (msg.type === 'hello') {
      const id = String(msg.playerId || '').slice(0, 80);
      client.playerId = id || `guest_${Math.random().toString(36).slice(2, 12)}`;
      client.nickname = safeName(msg.profile && msg.profile.nickname);
      return send(ws, { type: 'welcome', playerId: client.playerId });
    }
    if (!client.playerId) client.playerId = String(msg.playerId || `guest_${Math.random().toString(36).slice(2, 12)}`).slice(0, 80);
    if (msg.type === 'create_room' || msg.type === 'join_room') return join(ws, msg.room, msg.profile, msg.type === 'create_room');
    const room = rooms.get(client.room);
    if (!room) return;
    const player = room.players.get(client.playerId);
    if (!player) return;
    if (msg.type === 'leave_room') return leave(ws);
    if (msg.type === 'set_ready') {
      player.ready = !!msg.ready;
      updateRoom(room);
    } else if (msg.type === 'start_race') {
      if (room.hostId !== client.playerId) return send(ws, { type: 'room_error', message: 'Только ведущий может начать гонку.' });
      if (![...room.players.values()].every(p => p.ready)) return send(ws, { type: 'room_error', message: 'Сначала все игроки должны нажать «Я готов».' });
      room.started = true;
      room.settings = msg.settings || {};
      broadcast(room, { type: 'race_start', settings: room.settings });
    } else if (msg.type === 'player_state') {
      const s = msg.player || {};
      player.state = {
        x: Number.isFinite(+s.x) ? Math.max(-4, Math.min(4, +s.x)) : 0,
        z: Number.isFinite(+s.z) ? Math.max(0, Math.min(100000, +s.z)) : 0,
        speed: Number.isFinite(+s.speed) ? Math.max(0, Math.min(100, +s.speed)) : 0,
        score: Number.isFinite(+s.score) ? Math.max(0, Math.min(10000000, +s.score)) : 0,
        gear: s.gear === 'board' ? 'board' : 'ski',
        finished: !!s.finished
      };
      broadcast(room, { type: 'player_state', player: { playerId: client.playerId, nickname: player.nickname, ...player.state } }, ws);
    } else if (msg.type === 'social_message' || msg.type === 'social_emote') {
      const message = String(msg.message || msg.emote || '').slice(0, 90);
      if (message) broadcast(room, { type: msg.type, playerId: client.playerId, nickname: player.nickname, message }, ws);
    }
  });
  ws.on('close', () => leave(ws, true));
  ws.on('error', () => leave(ws, true));
});
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('connection', ws => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });
server.on('close', () => clearInterval(heartbeat));
server.listen(PORT, '0.0.0.0', () => console.log(`SNOW RIDERS server listening on ${PORT}`));
