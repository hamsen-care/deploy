// server.js
// 马鞍山麻将服务端：HTTP 静态资源 + WebSocket 实时对战 + 房间 + 排位匹配
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const { Store, rankOf } = require('./server/store');
const { Room } = require('./server/room');
const { AiLeague, AutoLeague } = require('./server/aiLeague');
const { createAdminRouter } = require('./server/admin');
const { Memory } = require('./game/memory');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);

const store = new Store();
const memory = new Memory();
// 全英雄 AI 联赛档案：启动时加载清单并补齐档案
const aiLeague = new AiLeague();
// 受控自动联赛：一次只跑一个无真人的四人 AI 房
const autoLeague = new AutoLeague({ aiLeague, store, memory });
const wss = new WebSocketServer({ server });

// 管理后台：/api/admin/* 接口 + /admin 页面
app.use('/api/admin', createAdminRouter({ store }));
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
// 公开的英雄 AI 档案（含段位），用于验证联赛数据
app.get('/api/ai-players', (req, res) => {
  res.json(aiLeague.publicState());
});
// 安徽玩法合集开放设置 schema
const ANHUI = require('./game/anhui');
const L = require('./game/localrules');
app.get('/api/anhui-modes', (req, res) => {
  const out = ANHUI.allModes().map(m => {
    const o = ANHUI.optionDefaults(m.key);
    return {
      key: m.key, name: m.name, short: m.short, group: m.group, hidden: !!m.hidden,
      desc: m.desc, tips: m.tips,
      wall: m.wall, dingque: !!m.dingque, needMissingSuit: !!m.needMissingSuit,
      scoreScale: Number(m.scoreScale) || 1,
      laiziMode: m.laiziMode || null,
      options: m.options || [],
      defaults: o,
    };
  });
  res.json({ modes: out });
});

const rooms = new Map();          // roomId -> Room
const clients = new Map();        // ws -> { key, name, roomId, seat }
let matchQueue = [];              // [{ ws, key, joinedAt }]
let roomSeq = 100000;

function genKey() {
  return (Date.now().toString(36) + Math.random().toString(36).slice(2, 7)).slice(-10);
}
function genRoomId() {
  let id;
  do { id = String(++roomSeq); } while (rooms.has(id));
  return id;
}
function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
  }
}
function sendProfile(ws, key) {
  send(ws, { type: 'profile', profile: store.publicProfile(key) });
}
// 未登录账号：拒绝建房 / 加入 / 匹配（网页端同时有登录门槛）
function requireAuth(ws, c) {
  if (c && c.authName) return true;
  send(ws, { type: 'authRequired', error: '请先登录账号' });
  return false;
}

// ---------------- 连接处理 ----------------
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    try { handle(ws, msg); } catch (e) { console.error('handle error', e); send(ws, { type: 'error', error: e.message }); }
  });

  ws.on('close', () => {
    const c = clients.get(ws);
    if (c) {
      if (c.roomId && rooms.has(c.roomId)) {
        const room = rooms.get(c.roomId);
        room.removeHuman(c.key);
        cleanupRoom(room);
      }
      matchQueue = matchQueue.filter(q => q.ws !== ws);
    }
    clients.delete(ws);
  });
});

// 心跳
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignore */ }
  }
}, 30000);

// ---------------- 消息路由 ----------------
function handle(ws, msg) {
  switch (msg.type) {
    case 'hello': return onHello(ws, msg);
    case 'register': return onAuth(ws, msg, true);
    case 'login': return onAuth(ws, msg, false);
    case 'rename': return onRename(ws, msg);
    case 'profile': {
      const c = clients.get(ws); if (c) sendProfile(ws, c.key); return;
    }
    case 'leaderboard': {
      return send(ws, {
        type: 'leaderboard',
        list: store.leaderboard(10),
        aiList: aiLeague.leaderboard(20),
        aiTotal: aiLeague.total,
        aiMatches: aiLeague.matches,
        aiVersion: aiLeague.version,
        memory: memory.stats(),
      });
    }
    case 'createRoom': return onCreateRoom(ws, msg);
    case 'joinRoom': return onJoinRoom(ws, msg);
    case 'leaveRoom': return onLeaveRoom(ws);
    case 'startGame': return onStartGame(ws);
    case 'readyNext': return onReadyNext(ws);
    case 'action': return onAction(ws, msg);
    case 'quickMatch': return onQuickMatch(ws);
    case 'cancelMatch': return onCancelMatch(ws);
    default: return;
  }
}

function onHello(ws, msg) {
  const key = (msg.key && String(msg.key).slice(0, 24)) || genKey();
  const prof = store.get(key);
  if (msg.name) store.rename(key, msg.name);
  // 已登录账号的 key 在刷新/重连后仍返回 authName，恢复登录态
  const authName = store.authNameOf(key);
  clients.set(ws, { key, name: store.get(key).name, roomId: null, seat: -1, authName: authName || null });
  send(ws, { type: 'welcome', key, profile: store.publicProfile(key), authName: authName || undefined });
}

function onAuth(ws, msg, isRegister) {
  let c = clients.get(ws);
  if (!c) { c = { key: null, name: '', roomId: null, seat: -1, authName: null }; clients.set(ws, c); }
  const r = isRegister
    ? store.register(msg.username, msg.password)
    : store.login(msg.username, msg.password);
  if (!r.ok) return send(ws, { type: 'authFail', error: r.error });
  c.key = r.key;
  c.name = r.name;
  c.authName = r.name;
  send(ws, { type: 'welcome', key: r.key, profile: store.publicProfile(r.key), authName: r.name });
  // 房间里同步昵称
  if (c.roomId && rooms.has(c.roomId)) rooms.get(c.roomId).broadcast();
}

function onRename(ws, msg) {
  const c = clients.get(ws); if (!c) return;
  const p = store.rename(c.key, msg.name || '');
  c.name = p.name;
  sendProfile(ws, c.key);
  // 房间内同步名牌
  if (c.roomId && rooms.has(c.roomId)) rooms.get(c.roomId).broadcast();
}

function onCreateRoom(ws, msg) {
  const c = clients.get(ws); if (!c) return;
  if (!requireAuth(ws, c)) return;
  if (c.roomId && rooms.has(c.roomId)) onLeaveRoom(ws);
  const id = genRoomId();
  const MODES = require('./game/game').MODES;
  const gameMode = MODES.includes(msg.mode) ? msg.mode : 'mashan';
  // 安徽玩法开放设置：按 schema 校验补默认值
  const anhuiOptions = ANHUI.normalizeOptions(gameMode, msg.anhuiOptions);
  const cfg = ANHUI.getMode(gameMode);
  const aiChampions = Array.isArray(msg.aiChampions)
    ? msg.aiChampions.filter(x => typeof x === 'string' && /^[A-Za-z0-9_]+$/.test(x)).slice(0, 3)
    : [];
  // 从 anhuiOptions 推导局数与底分
  let totalRounds = Number(anhuiOptions.rounds) || 0;
  const _rawStake = Number(msg.stake);
  const _stakeFallback = [50, 100, 150].includes(_rawStake) ? _rawStake : 50;
  let stake = L.stakeFor(gameMode, anhuiOptions, _stakeFallback);
  const huanSanZhang = !!msg.huanSanZhang;
  const chaJiao = !!msg.chaJiao;
  const laizi = cfg.laiziMode === 'fixed' || cfg.laiziMode === 'flip' || !!msg.laizi;
  const room = new Room({
    id, mode: 'room', gameMode, anhuiOptions,
    huanSanZhang, laizi, chaJiao,
    store, memory, aiLeague, aiChampions,
    hostKey: c.key,
    aiSkill: ['random', 'beginner', 'normal', 'expert'].includes(msg.aiSkill) ? msg.aiSkill : 'random',
    totalRounds, stake,
  });
  room.addHuman(0, { key: c.key, name: store.get(c.key).name, conn: connOf(ws) });
  rooms.set(id, room);
  c.roomId = id; c.seat = 0;
  send(ws, { type: 'joined', roomId: id, seat: 0, anhuiOptions });
  room.broadcast();
}

function onJoinRoom(ws, msg) {
  const c = clients.get(ws); if (!c) return;
  if (!requireAuth(ws, c)) return;
  const id = String(msg.roomId || '').trim();
  const room = rooms.get(id);
  if (!room) return send(ws, { type: 'error', error: '房间不存在' });
  if (room.started && !room.finished) return send(ws, { type: 'error', error: '房间已开局' });
  const seat = room.emptySeats()[0];
  if (seat === undefined) return send(ws, { type: 'error', error: '房间已满' });
  if (c.roomId && rooms.has(c.roomId)) onLeaveRoom(ws);
  room.addHuman(seat, { key: c.key, name: store.get(c.key).name, conn: connOf(ws) });
  c.roomId = id; c.seat = seat;
  send(ws, { type: 'joined', roomId: id, seat });
  room.broadcast();
}

function onLeaveRoom(ws) {
  const c = clients.get(ws); if (!c) return;
  if (c.roomId && rooms.has(c.roomId)) {
    const room = rooms.get(c.roomId);
    room.removeHuman(c.key);
    cleanupRoom(room);
  }
  c.roomId = null; c.seat = -1;
  send(ws, { type: 'left' });
}

function onStartGame(ws) {
  const c = clients.get(ws); if (!c) return;
  const room = c.roomId && rooms.get(c.roomId);
  if (!room) return send(ws, { type: 'error', error: '不在房间' });
  if (room.hostKey !== c.key) return send(ws, { type: 'error', error: '只有房主可以开始' });
  if (room.started) return;
  room.start();
}

// 结算页“继续”：四家都确认后由房间开下一局
function onReadyNext(ws) {
  const c = clients.get(ws); if (!c) return;
  const room = c.roomId && rooms.get(c.roomId);
  if (!room) return;
  const seat = room.seatOfKey(c.key);
  if (seat < 0) return;
  room.markReady(seat);
}

function onAction(ws, msg) {
  const c = clients.get(ws); if (!c) return;
  const room = c.roomId && rooms.get(c.roomId);
  if (!room) return send(ws, { type: 'error', error: '不在房间' });
  const r = room.handleHumanAction(c.key, msg.action || {});
  if (!r.ok) send(ws, { type: 'error', error: r.error });
}

// ---------------- 排位匹配 ----------------
function onQuickMatch(ws) {
  const c = clients.get(ws); if (!c) return;
  if (!requireAuth(ws, c)) return;
  if (c.roomId) return send(ws, { type: 'error', error: '请先离开当前房间' });
  if (matchQueue.some(q => q.ws === ws)) return;
  matchQueue.push({ ws, key: c.key, joinedAt: Date.now() });
  send(ws, { type: 'matching', queued: matchQueue.length });
  tryStartMatch();
}
function onCancelMatch(ws) {
  matchQueue = matchQueue.filter(q => q.ws !== ws);
  send(ws, { type: 'matchCanceled' });
}

function tryStartMatch() {
  // 队列中仍在线的玩家
  matchQueue = matchQueue.filter(q => q.ws.readyState === 1);
  const now = Date.now();
  const oldest = matchQueue[0];
  const shouldStart =
    matchQueue.length >= 4 ||
    (matchQueue.length >= 2 && now - oldest.joinedAt > 4000) ||
    (matchQueue.length >= 1 && now - oldest.joinedAt > 9000);
  if (!shouldStart) return;

  const players = matchQueue.slice(0, 4);
  matchQueue = matchQueue.slice(4);

  const id = genRoomId();
  const room = new Room({
    id, mode: 'ranked', store, memory, aiLeague,
    hostKey: players[0].key, aiSkill: 'expert',
    totalRounds: 0, // 不限局数，50倒任一玩家打完才结束（马鞍山麻将排位制）
    stake: 50,
  });
  players.forEach((p, i) => {
    const cl = clients.get(p.ws);
    if (!cl) return;
    room.addHuman(i, { key: p.key, name: store.get(p.key).name, conn: { send: (s) => send(p.ws, JSON.parse(s)) } });
    cl.roomId = id; cl.seat = i;
    send(p.ws, { type: 'matched', roomId: id, seat: i });
  });
  rooms.set(id, room);
  room.start();
}
setInterval(tryStartMatch, 1500);

// ws -> 传给 Room 的 conn（Room 内部用 JSON 字符串发送）
function connOf(ws) {
  return { send: (str) => send(ws, JSON.parse(str)) };
}

function cleanupRoom(room) {
  if (room.isEmpty()) {
    room.clearTimers();
    rooms.delete(room.id);
  }
}

// 定期清理已结束的孤儿房间
setInterval(() => {
  for (const [id, room] of rooms) {
    if (room.isEmpty()) { room.clearTimers(); rooms.delete(id); }
  }
}, 60000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('马鞍山麻将服务器已启动');
  console.log('  本机访问:   http://localhost:' + PORT);
  console.log('  管理后台:   http://localhost:' + PORT + '/admin');
  const os = require('os');
  const ifs = os.networkInterfaces();
  for (const name in ifs) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) {
        console.log('  局域网访问: http://' + a.address + ':' + PORT + '  (手机/苹果设备连同一 WiFi 打开)');
      }
    }
  }
  // 服务起来后稍等再开自动联赛，不阻塞启动与现有房间
  autoLeague.start(3000);
});
