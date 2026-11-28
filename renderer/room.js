'use strict';

// Sala no servidor (server/, Cloudflare Worker + Durable Object). Com o
// endereço configurado (state.signal, vem do main), o PeerJS combina as
// conexões por lá em vez do servidor grátis dele, e a sala deixa de depender
// do "beacon" do host: o servidor sabe quem está conectado, dá a ordem de
// entrada (seq), escolhe o host (quem entrou primeiro entre os conectados) e
// manda a lista pra quem chega. Voz, dados e tela continuam P2P.
//
// O host ainda decide o que é da sala: manda tema e cargos pro servidor
// (ROOM-STATE, usado no WELCOME de quem chega) e responde os pedidos de volta
// de quem foi retirado. Protocolo completo no topo de server/src/index.js.

const ROOM_SYNC_MS = 2000;

const roomServer = {
  pending: null,   // entrando: { resolve, reject, timer }
  syncTimer: 0,
  lastProfile: '',
  lastState: '',
  knockConns: new Map(), // host: id → conexão de mentira passada pro knock() de roles.js
};

function signalOptions() {
  const s = state.signal;
  return { host: s.host, port: s.port, secure: s.secure, path: `/r/${state.room}/`, key: 'baderna' };
}

function roomSend(type, payload) {
  state.mainPeer?.socket?.send(payload === undefined ? { type } : { type, payload });
}

function helloPayload(rejoin) {
  return {
    name: state.name, key: myKey(), costume: state.avatar?.costume ?? '',
    ...(rejoin ? { rejoin: true, seq: state.seq } : {}),
  };
}

// Chamado depois de abrir o peer: espera o WELCOME (ou o pedido de volta).
function joinViaServer() {
  return new Promise((resolve, reject) => {
    const giveUp = (ms) => setTimeout(() => {
      roomServer.pending = null;
      reject(new Error('A sala não respondeu. Tente de novo.'));
    }, ms);
    roomServer.pending = { resolve, reject, timer: giveUp(WELCOME_TIMEOUT_MS), giveUp };
    roomSend('ROOM-HELLO', helloPayload(false));
  });
}

function handleRoomServerMessage(msg) {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith('ROOM-')) return;
  const p = msg.payload ?? {};
  const pending = roomServer.pending;
  switch (msg.type) {
    case 'ROOM-WELCOME':
      if (!pending) return;
      clearTimeout(pending.timer);
      roomServer.pending = null;
      applyServerWelcome(p);
      pending.resolve();
      break;
    case 'ROOM-KNOCK-WAIT':
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.timer = pending.giveUp(KNOCK_TIMEOUT_MS + WELCOME_TIMEOUT_MS);
      setLobbyStatus('Você foi retirado dessa sala. Pedindo pra voltar… espera o host ou o criador aprovar.');
      break;
    case 'ROOM-DENIED':
      if (!pending) return;
      clearTimeout(pending.timer);
      roomServer.pending = null;
      pending.reject(new Error('Não deixaram você voltar pra essa sala.'));
      break;
    case 'ROOM-HOST':
      if (p.hostId === null || typeof p.hostId === 'string') setHostFromServer(p.hostId);
      break;
    case 'ROOM-LEFT': {
      // Saiu de vez do servidor. Se o P2P comigo ainda está de pé, a pessoa
      // está aqui (só o servidor perdeu ela); senão, era fantasma.
      const m = typeof p.id === 'string' && state.members.get(p.id);
      if (m && !m.conn?.open) removeMember(m.id, 'gone');
      break;
    }
    case 'ROOM-KNOCK':
      if (state.hostId === state.myId && typeof p.id === 'string') knockFromServer(p);
      break;
    case 'ROOM-KNOCK-GONE': {
      const conn = roomServer.knockConns.get(p.id);
      roomServer.knockConns.delete(p.id);
      conn?.fireClose();
      break;
    }
  }
}

function applyServerWelcome(p) {
  state.seq = Number.isInteger(p.seq) ? p.seq : 0;
  if (p.fresh) {
    // Sala vazia: abri agora, como quem pegava o beacon.
    openRoomAsCreator();
    state.hostId = state.myId;
  } else {
    state.hostId = typeof p.hostId === 'string' ? p.hostId : null;
    applyWelcomeRoles(p.roles);
    if (THEMES[p.theme]) state.theme = p.theme;
    assignCostume(Array.isArray(p.costumes) ? p.costumes.filter((c) => typeof c === 'string') : []);
    for (const m of Array.isArray(p.members) ? p.members.slice(0, 40) : []) {
      if (typeof m?.id === 'string') connectTo(m.id, m.name, m.seq);
    }
  }
  logEvent('sala: entrei pelo servidor', { seq: state.seq, host: p.fresh ? 'eu' : shortId(state.hostId ?? '?') });
  clearInterval(roomServer.syncTimer);
  roomServer.syncTimer = setInterval(() => roomSync(false), ROOM_SYNC_MS);
  roomSync(true);
}

function setHostFromServer(id) {
  if (id !== state.hostId) logEvent('sala: host agora é', id === state.myId ? 'eu' : state.members.get(id)?.name ?? shortId(id ?? '?'));
  state.hostId = id;
  renderAll();
  if (id === state.myId) roomSync(true);
}

// Manda pro servidor o que mudou: meu nome/fantasia (vai na lista de quem
// chega) e, se sou o host, tema e cargos.
function roomSync(force) {
  if (!state.signal || !state.mainPeer || roomServer.pending) return;
  const profile = JSON.stringify({ name: state.name, costume: state.avatar?.costume ?? '' });
  if (force || profile !== roomServer.lastProfile) {
    roomServer.lastProfile = profile;
    roomSend('ROOM-PROFILE', JSON.parse(profile));
  }
  if (state.hostId !== state.myId) return;
  const room = JSON.stringify({ theme: state.theme, roles: rolesForWelcome() });
  if (force || room !== roomServer.lastState) {
    roomServer.lastState = room;
    roomSend('ROOM-STATE', JSON.parse(room));
  }
}

// O servidor voltou depois de cair: ele pode ter me esquecido, então eu me
// apresento de novo com o mesmo lugar na fila.
function roomReconnected() {
  if (!state.signal || roomServer.pending || !state.myId) return;
  roomSend('ROOM-HELLO', helloPayload(true));
  roomSync(true);
}

// Host: retirado batendo na porta. roles.js cuida do aviso e do tempo; aqui
// é só a "conexão" dele, que na verdade passa pelo servidor.
function knockFromServer(p) {
  if (roomServer.knockConns.has(p.id)) return;
  const closers = [];
  const conn = {
    peer: p.id,
    metadata: { name: p.name, key: p.key },
    viaServer: true,
    open: true,
    send() {},
    close() {},
    on(ev, fn) {
      if (ev === 'close') closers.push(fn);
    },
    fireClose() {
      conn.open = false;
      closers.forEach((fn) => fn());
    },
  };
  roomServer.knockConns.set(p.id, conn);
  knock(conn);
}

function answerKnockViaServer(id, allow) {
  roomServer.knockConns.delete(id);
  // Cargos atualizados primeiro: o WELCOME dele já sai sem ele na lista de retirados.
  if (allow) roomSync(true);
  roomSend('ROOM-KNOCK-ANSWER', { id, allow });
}

function roomLeaving() {
  if (state.signal && state.mainPeer) roomSend('ROOM-BYE');
}

function resetRoomServer() {
  clearInterval(roomServer.syncTimer);
  if (roomServer.pending) clearTimeout(roomServer.pending.timer);
  Object.assign(roomServer, { pending: null, syncTimer: 0, lastProfile: '', lastState: '' });
  roomServer.knockConns.clear();
}
