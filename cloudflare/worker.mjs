const MAX_PLAYERS = 12;
const cleanName = value => String(value || "RIDER").replace(/[<>"'&]/g, "").trim().slice(0, 18) || "RIDER";
const json = value => JSON.stringify(value);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, game: "SNOW RIDERS", platform: "Cloudflare Workers + Durable Objects" });
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }
      const id = env.ROOM_HUB.idFromName("global-room-hub");
      return env.ROOM_HUB.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ playerId: null, room: null, nickname: "RIDER", ready: false, state: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  sockets(room) {
    return this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.room === room);
  }

  send(ws, data) {
    try { ws.send(json(data)); } catch {}
  }

  broadcast(room, data, except = null) {
    for (const ws of this.sockets(room)) if (ws !== except) this.send(ws, data);
  }

  playerData(ws, hostId) {
    const p = ws.deserializeAttachment() || {};
    return { playerId: p.playerId, nickname: p.nickname, ready: !!p.ready, host: p.playerId === hostId, ...(p.state || {}) };
  }

  async updateRoom(room) {
    const hostId = await this.ctx.storage.get("host:" + room);
    const sockets = this.sockets(room);
    this.broadcast(room, { type: "room_update", room, hostId, players: sockets.map(ws => this.playerData(ws, hostId)) });
  }

  async remove(ws) {
    const p = ws.deserializeAttachment();
    if (!p?.room) return;
    const room = p.room;
    ws.serializeAttachment({ ...p, room: null, ready: false, state: null });
    const sockets = this.sockets(room);
    this.broadcast(room, { type: "player_left", playerId: p.playerId });
    if (!sockets.length) {
      await this.ctx.storage.delete("host:" + room);
      await this.ctx.storage.delete("started:" + room);
      return;
    }
    let hostId = await this.ctx.storage.get("host:" + room);
    if (hostId === p.playerId) {
      hostId = sockets[0].deserializeAttachment()?.playerId;
      await this.ctx.storage.put("host:" + room, hostId);
    }
    await this.updateRoom(room);
  }

  async join(ws, msg, create) {
    const p = ws.deserializeAttachment() || {};
    const room = String(msg.room || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 16);
    if (!room) return this.send(ws, { type: "room_error", message: "Укажи код комнаты." });
    let hostId = await this.ctx.storage.get("host:" + room);
    let members = this.sockets(room);
    if (create) {
      if (members.length) return this.send(ws, { type: "room_error", message: "Такая комната уже существует. Создай новую." });
      hostId = null;
      await this.ctx.storage.delete("started:" + room);
    } else if (!hostId || !members.length) {
      await this.ctx.storage.delete("host:" + room);
      return this.send(ws, { type: "room_error", message: "Комната не найдена. Проверь код." });
    }
    if (members.length >= MAX_PLAYERS) return this.send(ws, { type: "room_error", message: "Комната заполнена (максимум 12 игроков)." });
    if (!p.playerId) p.playerId = "guest_" + crypto.randomUUID().slice(0, 12);
    if (p.room) await this.remove(ws);
    p.room = room;
    p.nickname = cleanName(msg.profile?.nickname || p.nickname);
    p.ready = false;
    p.state = null;
    ws.serializeAttachment(p);
    if (!hostId) {
      hostId = p.playerId;
      await this.ctx.storage.put("host:" + room, hostId);
    }
    members = this.sockets(room);
    this.send(ws, { type: "room_joined", room, host: hostId === p.playerId, ready: false, players: members.map(s => this.playerData(s, hostId)) });
    this.broadcast(room, { type: "player_joined", player: this.playerData(ws, hostId) }, ws);
    await this.updateRoom(room);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 16384) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return this.send(ws, { type: "error", message: "Некорректный формат сообщения." }); }
    if (!msg || msg.protocol !== "snow-riders") return;
    let p = ws.deserializeAttachment() || {};
    if (msg.type === "hello") {
      p.playerId = String(msg.playerId || ("guest_" + crypto.randomUUID().slice(0, 12))).slice(0, 80);
      p.nickname = cleanName(msg.profile?.nickname);
      ws.serializeAttachment(p);
      return this.send(ws, { type: "welcome", playerId: p.playerId });
    }
    if (!p.playerId) {
      p.playerId = String(msg.playerId || ("guest_" + crypto.randomUUID().slice(0, 12))).slice(0, 80);
      ws.serializeAttachment(p);
    }
    if (msg.type === "create_room" || msg.type === "join_room") return this.join(ws, msg, msg.type === "create_room");
    if (msg.type === "leave_room") return this.remove(ws);
    if (!p.room) return;
    const room = p.room;
    if (msg.type === "set_ready") {
      p.ready = !!msg.ready;
      ws.serializeAttachment(p);
      return this.updateRoom(room);
    }
    if (msg.type === "start_race") {
      const hostId = await this.ctx.storage.get("host:" + room);
      if (hostId !== p.playerId) return this.send(ws, { type: "room_error", message: "Только ведущий может начать гонку." });
      const members = this.sockets(room);
      if (!members.length || !members.every(s => s.deserializeAttachment()?.ready)) {
        return this.send(ws, { type: "room_error", message: "Сначала все игроки должны нажать «Я готов»." });
      }
      await this.ctx.storage.put("started:" + room, true);
      return this.broadcast(room, { type: "race_start", settings: msg.settings || {} });
    }
    if (msg.type === "player_state") {
      const s = msg.player || {};
      p.state = {
        x: Number.isFinite(+s.x) ? Math.max(-4, Math.min(4, +s.x)) : 0,
        z: Number.isFinite(+s.z) ? Math.max(0, Math.min(100000, +s.z)) : 0,
        speed: Number.isFinite(+s.speed) ? Math.max(0, Math.min(100, +s.speed)) : 0,
        score: Number.isFinite(+s.score) ? Math.max(0, Math.min(10000000, +s.score)) : 0,
        gear: s.gear === "board" ? "board" : "ski",
        finished: !!s.finished
      };
      ws.serializeAttachment(p);
      return this.broadcast(room, { type: "player_state", player: { playerId: p.playerId, nickname: p.nickname, ...p.state } }, ws);
    }
    if (msg.type === "social_message" || msg.type === "social_emote") {
      const messageText = String(msg.message || msg.emote || "").slice(0, 90);
      if (messageText) return this.broadcast(room, { type: msg.type, playerId: p.playerId, nickname: p.nickname, message: messageText }, ws);
    }
  }

  async webSocketClose(ws) { await this.remove(ws); }
  async webSocketError(ws) { await this.remove(ws); }
}
