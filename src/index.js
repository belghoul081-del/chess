const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const store = require('./store');

const TOOLS = ['swap', 'guardPawn', 'doubleStep', 'undo'];
const TOOLS_PER_PLAYER = 3;
const SELECT_MS = 45000; // مهلة اختيار الأدوات (يعرضها العميل)
const SELECT_GRACE_MS = 2500; // سماح للشبكة قبل الاختيار العشوائي
const INVITE_MS = 30000;

const server = http.createServer((_, res) => res.end('chess server ok'));
const io = new Server(server, { cors: { origin: '*' } });

const online = new Map(); // playerId -> socket
const invites = new Map(); // "from>to" -> timeout
const matches = new Map(); // matchId -> match
const inMatch = new Map(); // playerId -> matchId

const emitTo = (id, ev, payload) => online.get(id)?.emit(ev, payload);
const opponentOf = (m, id) => (m.white === id ? m.black : m.white);
const sideOf = (m, id) => (m.white === id ? 'white' : m.black === id ? 'black' : null);

function friendsFor(me) {
  return store
    .allPlayers()
    .filter((p) => p.id !== me)
    .map((p) => ({
      id: p.id,
      name: p.name,
      online: online.has(p.id),
      inMatch: inMatch.has(p.id),
      ...store.record(me, p.id),
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

function broadcastFriends() {
  for (const [id, s] of online) s.emit('friends:update', friendsFor(id));
}

// ───────────── المباريات ─────────────

function startMatch(a, b) {
  const id = crypto.randomUUID();
  const aWhite = Math.random() < 0.5;
  const m = {
    id,
    white: aWhite ? a : b,
    black: aWhite ? b : a,
    tools: {},
    turn: 'white',
    state: 'selecting',
    timer: null,
  };
  matches.set(id, m);
  inMatch.set(a, id);
  inMatch.set(b, id);
  for (const p of [a, b]) {
    const opp = opponentOf(m, p);
    emitTo(p, 'match:start', {
      matchId: id,
      side: sideOf(m, p),
      opponent: { id: opp, name: store.getPlayer(opp).name },
      selectMs: SELECT_MS,
      toolsCount: TOOLS_PER_PLAYER,
      availableTools: TOOLS,
    });
  }
  m.timer = setTimeout(() => beginGame(m), SELECT_MS + SELECT_GRACE_MS);
  broadcastFriends();
}

function randomTools() {
  return [...TOOLS].sort(() => Math.random() - 0.5).slice(0, TOOLS_PER_PLAYER);
}

function beginGame(m) {
  if (m.state !== 'selecting') return;
  clearTimeout(m.timer);
  for (const p of [m.white, m.black]) m.tools[p] ??= randomTools(); // من لم يختر: عشوائي
  m.state = 'playing';
  const payload = { matchId: m.id, white: m.tools[m.white], black: m.tools[m.black] };
  emitTo(m.white, 'game:start', payload);
  emitTo(m.black, 'game:start', payload);
}

function finish(m, winnerId, reason) {
  if (!matches.has(m.id)) return;
  clearTimeout(m.timer);
  matches.delete(m.id);
  inMatch.delete(m.white);
  inMatch.delete(m.black);
  if (m.state === 'playing' && winnerId) {
    store.addWin(winnerId, opponentOf(m, winnerId));
  }
  for (const p of [m.white, m.black]) {
    emitTo(p, 'game:finished', { matchId: m.id, winnerId: winnerId || null, reason });
  }
  broadcastFriends();
}

function cancelSelecting(m, leaverId) {
  clearTimeout(m.timer);
  matches.delete(m.id);
  inMatch.delete(m.white);
  inMatch.delete(m.black);
  emitTo(opponentOf(m, leaverId), 'match:cancelled', { matchId: m.id });
  broadcastFriends();
}

const validTools = (t) =>
  Array.isArray(t) &&
  t.length === TOOLS_PER_PLAYER &&
  new Set(t).size === TOOLS_PER_PLAYER &&
  t.every((x) => TOOLS.includes(x));

const validSquare = (n) => Number.isInteger(n) && n >= 0 && n < 64;
function validAction(a) {
  if (!a || typeof a !== 'object') return false;
  if (a.type === 'move') return typeof a.uci === 'string' && a.uci.length >= 4 && a.uci.length <= 5;
  if (a.type === 'tool') return TOOLS.includes(a.tool) && validSquare(a.a) && validSquare(a.b);
  return false;
}

// ───────────── Sockets ─────────────

io.on('connection', (socket) => {
  let pid = null;

  socket.on('register', ({ playerId, name } = {}) => {
    if (typeof playerId !== 'string' || typeof name !== 'string') return;
    const clean = name.trim().slice(0, 20);
    if (!playerId || !clean) return;
    pid = playerId;
    const old = online.get(pid);
    online.set(pid, socket);
    if (old && old !== socket) old.disconnect(true);
    store.upsertPlayer(pid, clean);
    broadcastFriends();
  });

  socket.on('invite:send', ({ toId } = {}) => {
    if (!pid) return;
    if (!online.has(toId) || toId === pid || inMatch.has(pid) || inMatch.has(toId)) {
      return socket.emit('invite:failed', { userId: toId });
    }
    const k = `${pid}>${toId}`;
    if (invites.has(k)) return;
    invites.set(
      k,
      setTimeout(() => {
        invites.delete(k);
        emitTo(pid, 'invite:expired', { userId: toId });
        emitTo(toId, 'invite:cancelled', { fromId: pid });
      }, INVITE_MS),
    );
    emitTo(toId, 'invite:received', { fromId: pid, fromName: store.getPlayer(pid).name });
  });

  socket.on('invite:respond', ({ fromId, accept } = {}) => {
    if (!pid) return;
    const k = `${fromId}>${pid}`;
    if (!invites.has(k)) return;
    clearTimeout(invites.get(k));
    invites.delete(k);
    if (!accept) return emitTo(fromId, 'invite:declined', { byId: pid });
    if (!online.has(fromId) || inMatch.has(fromId) || inMatch.has(pid)) {
      return emitTo(pid, 'invite:failed', { userId: fromId });
    }
    startMatch(fromId, pid);
  });

  socket.on('tools:submit', ({ matchId, tools } = {}) => {
    const m = matches.get(matchId);
    if (!m || m.state !== 'selecting' || !sideOf(m, pid) || m.tools[pid]) return;
    if (!validTools(tools)) return;
    m.tools[pid] = tools;
    if (m.tools[m.white] && m.tools[m.black]) beginGame(m);
  });

  socket.on('game:action', ({ matchId, action } = {}) => {
    const m = matches.get(matchId);
    if (!m || m.state !== 'playing') return;
    const side = sideOf(m, pid);
    if (!side || side !== m.turn || !validAction(action)) return;
    m.turn = side === 'white' ? 'black' : 'white'; // الأداة تحتسب نقلة كاملة
    emitTo(opponentOf(m, pid), 'game:action', { matchId, action });
  });

  // اللاعب الذي أنهت نقلته المباراة (مات/تعادل) يبلّغ بالنتيجة
  socket.on('game:over', ({ matchId, winner } = {}) => {
    const m = matches.get(matchId);
    if (!m || m.state !== 'playing' || !sideOf(m, pid)) return;
    if (!['white', 'black', 'draw'].includes(winner)) return;
    finish(m, winner === 'draw' ? null : m[winner], 'normal');
  });

  socket.on('game:resign', ({ matchId } = {}) => {
    const m = matches.get(matchId);
    if (!m || !sideOf(m, pid)) return;
    if (m.state === 'selecting') return cancelSelecting(m, pid);
    finish(m, opponentOf(m, pid), 'resign');
  });

  socket.on('disconnect', () => {
    if (!pid || online.get(pid) !== socket) return;
    online.delete(pid);
    for (const [k, t] of invites) {
      if (k.startsWith(`${pid}>`) || k.endsWith(`>${pid}`)) {
        clearTimeout(t);
        invites.delete(k);
        const [from, to] = k.split('>');
        emitTo(from === pid ? to : from, from === pid ? 'invite:cancelled' : 'invite:declined', {
          fromId: pid,
          byId: pid,
        });
      }
    }
    const m = matches.get(inMatch.get(pid));
    if (m) {
      if (m.state === 'selecting') cancelSelecting(m, pid);
      else finish(m, opponentOf(m, pid), 'left');
    }
    broadcastFriends();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`chess server on :${PORT}`));
