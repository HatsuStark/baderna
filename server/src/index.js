// Servidor da sala do Baderna: Cloudflare Worker + um Durable Object por sala.
//
// Fala o mesmo protocolo do servidor do PeerJS (OPEN, OFFER, ANSWER,
// CANDIDATE, EXPIRE, ID-TAKEN), então voz, dados e tela continuam P2P entre
// os apps: aqui só passa a combinação das conexões. Por cima, mensagens
// ROOM-* fazem o papel que era do "beacon" do host:
//
//   app → servidor
//     ROOM-HELLO   { name, key, costume, seq?, rejoin? }  entrar (ou voltar depois de cair)
//     ROOM-PROFILE { name, costume }                      mudou nome/fantasia
//     ROOM-STATE   { theme, roles }                       só o host: tema e cargos da sala
//     ROOM-KNOCK-ANSWER { id, allow }                     só o host: retirado pode voltar?
//     ROOM-BYE                                            saí pelo botão
//   servidor → app
//     ROOM-WELCOME { seq, hostId, fresh, theme, roles, members, costumes }
//     ROOM-HOST    { hostId }                             quem é o host agora
//     ROOM-LEFT    { id }                                 saiu de vez (não volta mais com esse ID)
//     ROOM-KNOCK-WAIT / ROOM-DENIED                       pra quem foi retirado
//     ROOM-KNOCK   { id, name, key } / ROOM-KNOCK-GONE { id }   pro host
//
// A sala vive só enquanto tem gente: esvaziou, tema e cargos somem (o
// primeiro a entrar de novo manda os da sala salva dele, como antes).

const ROOM_RE = /^[a-z0-9-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/; // mesma regra do PeerJS
const MAX_MSG = 64 * 1024;
const MAX_PEERS = 40;
const GRACE_MS = 30_000;      // caiu do servidor: espera voltar com o mesmo ID
const HOST_GRACE_MS = 10_000; // host caiu do servidor: depois disso passa adiante
const QUEUE_MS = 8_000;       // mensagem pra quem está voltando
const QUEUE_MAX = 200;
const STATE_WAIT_MS = 3_000;  // sala recém-aberta: espera o host mandar tema/cargos
const NAME_MAX = 24;
const MARKS_MAX = 50;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = /^\/r\/([^/]+)\/(.*)$/.exec(url.pathname);
    if (!m || !ROOM_RE.test(m[1])) return new Response('Baderna', { status: 404 });
    const [, room, rest] = m;
    // PeerJS pede um ID aqui quando não recebe um pronto.
    if (/^[\w-]+\/id$/.test(rest)) {
      return new Response(crypto.randomUUID(), { headers: { 'access-control-allow-origin': '*' } });
    }
    if (rest !== 'peerjs') return new Response('Baderna', { status: 404 });
    if (req.headers.get('upgrade') !== 'websocket') return new Response('Precisa de WebSocket', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
  },
};

const send = (ws, msg) => {
  try {
    ws?.send(JSON.stringify(msg));
  } catch {}
};

const cleanStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const cleanMarks = (list) => (Array.isArray(list)
  ? list.filter((x) => typeof x === 'string' && x.length <= 100).slice(0, MARKS_MAX) : []);

function cleanRoomState(p) {
  const r = p?.roles ?? {};
  return {
    theme: cleanStr(p?.theme, 40),
    roles: { creator: cleanStr(r.creator, 100), muted: cleanMarks(r.muted), kicked: cleanMarks(r.kicked) },
  };
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // id → { id, token, ws, member: { name, key, costume, seq } | null, queue, goneTimer, knock }
    this.peers = new Map();
    this.nextSeq = 0;
    this.hostId = null;
    this.roomState = null; // { theme, roles } mandado pelo host
    this.waiting = new Set(); // ids esperando o primeiro ROOM-STATE pra receber o WELCOME
    // Acordou de uma hibernação: as conexões continuam, a memória não.
    for (const ws of ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a?.id || this.peers.has(a.id)) continue;
      this.peers.set(a.id, { id: a.id, token: a.token, ws, member: a.member ?? null, queue: [], goneTimer: 0, hostTimer: 0, knock: null });
      if (a.member) this.nextSeq = Math.max(this.nextSeq, a.member.seq + 1);
    }
    if (this.peers.size) this.electHost(true);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const id = url.searchParams.get('id') ?? '';
    const token = url.searchParams.get('token') ?? '';
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const refuse = (type, msg) => {
      send(server, { type, payload: { msg } });
      server.close(1008, type);
      return new Response(null, { status: 101, webSocket: client });
    };
    if (!ID_RE.test(id) || id.length > 64 || !token || token.length > 64) return refuse('ERROR', 'ID inválido');

    let p = this.peers.get(id);
    if (p && p.token !== token) return refuse('ID-TAKEN', 'ID em uso');
    if (!p && this.peers.size >= MAX_PEERS) return refuse('ERROR', 'Sala cheia');
    if (p) {
      // Voltou depois de cair do servidor (mesmo ID e token): segue de onde estava.
      clearTimeout(p.goneTimer);
      p.goneTimer = 0;
      clearTimeout(p.hostTimer);
      p.hostTimer = 0;
      const old = p.ws;
      p.ws = server;
      if (old) try { old.close(1000, 'trocou'); } catch {}
    } else {
      p = { id, token, ws: server, member: null, queue: [], goneTimer: 0, hostTimer: 0, knock: null };
      this.peers.set(id, p);
    }
    this.saveAttachment(p);
    send(server, { type: 'OPEN' });
    for (const q of p.queue) send(server, q.msg);
    p.queue = [];
    if (p.member) this.electHost();
    return new Response(null, { status: 101, webSocket: client });
  }

  saveAttachment(p) {
    try {
      p.ws?.serializeAttachment({ id: p.id, token: p.token, member: p.member });
    } catch {}
  }

  peerOf(ws) {
    const a = ws.deserializeAttachment();
    const p = a?.id && this.peers.get(a.id);
    return p && p.ws === ws ? p : null;
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > MAX_MSG) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const p = this.peerOf(ws);
    if (!p || typeof msg?.type !== 'string') return;
    switch (msg.type) {
      case 'HEARTBEAT':
        return;
      case 'OFFER':
      case 'ANSWER':
      case 'CANDIDATE':
      case 'LEAVE':
      case 'EXPIRE':
        return this.relay(p, msg);
      case 'ROOM-HELLO':
        return this.hello(p, msg.payload ?? {});
      case 'ROOM-PROFILE':
        if (p.member) {
          p.member.name = cleanStr(msg.payload?.name, NAME_MAX) || p.member.name;
          p.member.costume = cleanStr(msg.payload?.costume, 40);
          this.saveAttachment(p);
        }
        return;
      case 'ROOM-STATE':
        if (p.id !== this.hostId) return;
        this.roomState = cleanRoomState(msg.payload);
        for (const id of [...this.waiting]) this.welcome(this.peers.get(id));
        return;
      case 'ROOM-KNOCK-ANSWER':
        if (p.id === this.hostId) this.answerKnock(cleanStr(msg.payload?.id, 64), !!msg.payload?.allow);
        return;
      case 'ROOM-BYE':
        return this.drop(p.id, 'bye');
    }
  }

  async webSocketClose(ws) {
    this.lost(ws);
  }

  async webSocketError(ws) {
    this.lost(ws);
  }

  // ---------- Combinação das conexões (protocolo do PeerJS) ----------

  relay(p, msg) {
    const dst = typeof msg.dst === 'string' ? msg.dst : '';
    const out = { type: msg.type, src: p.id, dst, payload: msg.payload };
    const target = this.peers.get(dst);
    if (target?.ws) {
      send(target.ws, out);
      return;
    }
    if (target && target.queue.length < QUEUE_MAX) {
      // Caiu do servidor e deve voltar: guarda um pouco, como o servidor do PeerJS.
      const item = { msg: out };
      target.queue.push(item);
      setTimeout(() => {
        const i = target.queue.indexOf(item);
        if (i < 0) return;
        target.queue.splice(i, 1);
        if (msg.type === 'OFFER') this.expire(p.id, dst);
      }, QUEUE_MS);
      return;
    }
    if (msg.type === 'OFFER') this.expire(p.id, dst);
  }

  expire(srcId, dst) {
    send(this.peers.get(srcId)?.ws, { type: 'EXPIRE', src: dst, dst: srcId });
  }

  // ---------- Sala ----------

  members() {
    return [...this.peers.values()].filter((x) => x.member);
  }

  hello(p, info) {
    const name = cleanStr(info.name, NAME_MAX).trim() || '…';
    const key = cleanStr(info.key, 100);
    const costume = cleanStr(info.costume, 40);
    if (p.member) {
      Object.assign(p.member, { name, key, costume });
      this.saveAttachment(p);
      send(p.ws, { type: 'ROOM-HOST', payload: { hostId: this.hostId } });
      return;
    }
    // Já estava na sala e o servidor esqueceu (caiu de vez ou reiniciou):
    // volta com o mesmo lugar na fila.
    if (info.rejoin && Number.isInteger(info.seq) && info.seq >= 0 && info.seq < 1e6) {
      p.member = { name, key, costume, seq: info.seq };
      this.nextSeq = Math.max(this.nextSeq, info.seq + 1);
      this.saveAttachment(p);
      this.electHost();
      send(p.ws, { type: 'ROOM-HOST', payload: { hostId: this.hostId } });
      return;
    }
    if (p.knock || this.waiting.has(p.id)) return;
    if (!this.members().length) {
      // Sala vazia: quem chega abre, vira host e manda tema/cargos.
      this.roomState = null;
      p.member = { name, key, costume, seq: this.nextSeq++ };
      this.saveAttachment(p);
      this.hostId = p.id;
      send(p.ws, {
        type: 'ROOM-WELCOME',
        payload: { seq: p.member.seq, hostId: p.id, fresh: true, members: [], costumes: [] },
      });
      return;
    }
    p.pending = { name, key, costume };
    if (this.isBanned(p.id, key)) {
      this.startKnock(p);
      return;
    }
    if (!this.roomState) {
      this.waiting.add(p.id);
      setTimeout(() => this.welcome(this.peers.get(p.id)), STATE_WAIT_MS);
      return;
    }
    this.welcome(p);
  }

  welcome(p) {
    if (!p?.pending || p.member) return;
    this.waiting.delete(p.id);
    const others = this.members();
    p.member = { ...p.pending, seq: this.nextSeq++ };
    p.pending = null;
    this.saveAttachment(p);
    if (!this.hostId) this.electHost();
    send(p.ws, {
      type: 'ROOM-WELCOME',
      payload: {
        seq: p.member.seq,
        hostId: this.hostId,
        fresh: false,
        theme: this.roomState?.theme ?? '',
        roles: this.roomState?.roles ?? null,
        members: others.map((x) => ({ id: x.id, name: x.member.name, seq: x.member.seq })),
        costumes: [...others.map((x) => x.member.costume), p.member.costume].filter(Boolean),
      },
    });
  }

  isBanned(id, key) {
    const kicked = this.roomState?.roles?.kicked ?? [];
    return kicked.includes(id) || (!!key && kicked.includes(key));
  }

  // Retirado batendo na porta: o host decide (o tempo de espera conta lá).
  startKnock(p) {
    p.knock = { name: p.pending.name, key: p.pending.key };
    send(p.ws, { type: 'ROOM-KNOCK-WAIT' });
    this.tellHostKnock(p);
  }

  tellHostKnock(p) {
    const host = this.peers.get(this.hostId);
    send(host?.ws, { type: 'ROOM-KNOCK', payload: { id: p.id, ...p.knock } });
  }

  answerKnock(id, allow) {
    const p = this.peers.get(id);
    if (!p?.knock) return;
    p.knock = null;
    if (allow) {
      this.welcome(p);
      return;
    }
    send(p.ws, { type: 'ROOM-DENIED' });
    this.peers.delete(id);
    setTimeout(() => {
      try { p.ws?.close(1000, 'recusado'); } catch {}
    }, 1000);
  }

  lost(ws) {
    const p = this.peerOf(ws);
    if (!p) return;
    p.ws = null;
    if (!p.member) {
      // Nem chegou a entrar: some na hora.
      this.peers.delete(p.id);
      this.waiting.delete(p.id);
      if (p.knock) send(this.peers.get(this.hostId)?.ws, { type: 'ROOM-KNOCK-GONE', payload: { id: p.id } });
      return;
    }
    p.goneTimer = setTimeout(() => this.drop(p.id, 'lost'), GRACE_MS);
    if (p.id === this.hostId) {
      p.hostTimer = setTimeout(() => {
        p.hostTimer = 0;
        this.electHost();
      }, HOST_GRACE_MS);
    }
  }

  drop(id, why) {
    const p = this.peers.get(id);
    if (!p) return;
    clearTimeout(p.goneTimer);
    clearTimeout(p.hostTimer);
    this.peers.delete(id);
    this.waiting.delete(id);
    if (why === 'bye' && p.ws) try { p.ws.close(1000, 'bye'); } catch {}
    for (const q of p.queue) if (q.msg.type === 'OFFER') this.expire(q.msg.src, id);
    p.queue = [];
    if (!p.member) return;
    for (const x of this.members()) send(x.ws, { type: 'ROOM-LEFT', payload: { id } });
    if (!this.members().length) {
      this.hostId = null;
      this.roomState = null;
      return;
    }
    if (id === this.hostId) this.electHost();
  }

  // Host = quem entrou primeiro entre os que estão conectados agora. Não troca
  // enquanto o host atual estiver conectado ou tiver caído há pouco (quem
  // volta não toma o lugar de ninguém).
  electHost(force = false) {
    const current = this.peers.get(this.hostId);
    if (!force && current?.member && (current.ws || current.hostTimer)) return;
    const ms = this.members().sort((a, b) => a.member.seq - b.member.seq);
    const next = (ms.find((x) => x.ws) ?? ms[0])?.id ?? null;
    if (next === this.hostId && !force) return;
    this.hostId = next;
    for (const x of ms) send(x.ws, { type: 'ROOM-HOST', payload: { hostId: next } });
    // Pedidos de volta pendentes vão pro host novo.
    for (const x of this.peers.values()) if (x.knock) this.tellHostKnock(x);
  }
}
