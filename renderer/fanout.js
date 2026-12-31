'use strict';

// Cópia única da tela: no mesh, quem transmite codificava uma cópia por
// pessoa (5 assistindo = 5 codificadores de 1080p), e PC fraco ou mediano
// não dava conta (fps caindo pra 5–10 em quem assiste). Aqui codifica uma vez
// e manda os mesmos bytes pra todo mundo do grupo:
//
// - o codificador de verdade fica numa conexão local consigo mesmo (não sai
//   do PC); o receptor dela decodifica e é por ele que se pede quadro-chave;
// - a conexão de cada pessoa continua a mesma, mas o codificador dela só
//   comprime um quadro minúsculo (32x18), e o conteúdo é trocado pelos bytes
//   do codificador de verdade (fanout-worker.js).
//
// Quem assiste não precisa de versão nova: recebe vídeo normal. Só H.264 e
// AV1: no VP8/VP9 o cabeçalho de cada pacote vem do quadro minúsculo e quem
// recebe se perde. Medido (4 assistindo, 1080p30): app inteiro de 2,6 pra 1,1
// núcleo codificando pelo processador; 1,3 → 0,9 pela placa.
//
// Todo mundo do grupo recebe a mesma qualidade. Banda apertada de uma pessoa
// só: ela sai do grupo e volta à cópia própria (com o ajuste por cópia de
// sempre). Metade ou mais apertada junto (upload de quem transmite): o grupo
// desce um degrau. Grupo nasce com 2 pessoas; com 1 por 30 s, desfaz.

const FANOUT_CODECS = ['H264', 'AV1'];
const FANOUT_MIN_VIEWERS = 2;
const FANOUT_DISSOLVE_MS = 30_000;
const FANOUT_BLOCK_MS = 10 * 60_000;  // saiu por banda: cópia própria por 10 min
const FANOUT_PRIME_MS = 4000;         // espera o primeiro quadro-chave da conexão local
const FANOUT_GRACE_MS = 20_000;       // recém-entrado: não conta banda apertada
let fanoutTagSeq = 0;

function fanoutOn() {
  return loadPref('shareFanout') !== 'off' && typeof RTCRtpScriptTransform === 'function';
}

// Ordem de codec da transmissão. Sem H.264 na placa, o padrão é VP8 por
// software (o mais leve pra uma cópia por pessoa), mas VP8 não entra no grupo:
// com a cópia única ligada, H.264 por software codificado uma vez sai bem
// mais barato que VP8 uma vez por pessoa.
function fanoutCodecOrder(order) {
  if (!fanoutOn()) return order;
  const h = order.indexOf('H264');
  const v = order.indexOf('VP8');
  if (h < 0 || v < 0 || h < v) return order;
  const out = order.filter((c) => c !== 'H264');
  out.splice(out.indexOf('VP8'), 0, 'H264');
  return out;
}

function fanoutVideoSender(member) {
  return member.screenOut?.peerConnection?.getSenders().find((x) => x.track?.kind === 'video') ?? null;
}

// Codec combinado com quem assiste (a resposta dele decide).
function fanoutCodecOf(sender) {
  const c = sender?.getParameters().codecs?.[0];
  if (!c) return null;
  const name = c.mimeType.split('/')[1]?.toUpperCase();
  if (!FANOUT_CODECS.includes(name)) return null;
  const fmtp = c.sdpFmtpLine ?? '';
  let key = name;
  if (name === 'H264') {
    const pm = /packetization-mode=(\d)/.exec(fmtp)?.[1] ?? '0';
    const pl = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp)?.[1]?.toLowerCase() ?? '';
    key = `H264/${pm}/${pl}`;
  }
  return { name, mimeType: c.mimeType, fmtp, key };
}

// Tudo que mexe no grupo passa por aqui, um de cada vez.
function fanoutRun(screen, fn) {
  screen.fanoutChain = (screen.fanoutChain ?? Promise.resolve())
    .then(() => (state.screen === screen ? fn() : undefined))
    .catch((err) => {
      console.warn('fanout', err);
      logEvent('tela: cópia única erro', String(err?.message ?? err));
    });
  return screen.fanoutChain;
}

// Teto de bitrate do grupo no degrau atual.
function fanoutMaxBitrate(g) {
  const a = adaptOf(g.sender);
  return Math.max(MIN_SCREEN_BITRATE, Math.round(a.base * ladderStep(a.level).factor));
}

function fanoutMembers(g) {
  return [...state.members.values()].filter((m) => m.fanout === g && m.screenOut);
}

// ---------- Worker da transmissão ----------
// Um por transmissão, criado na primeira cópia. Toda cópia de tela já nasce
// com a transformação dele (o Chrome não liga transformação posta depois de
// negociar), repassando o próprio quadro até entrar no grupo. Cópia feita com
// a opção desligada nunca entra.

const fanoutTags = new WeakMap(); // RTCRtpSender -> tag no worker

function fanoutHub(screen) {
  if (screen.fanoutHub) return screen.fanoutHub;
  const worker = new Worker('fanout-worker.js');
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 18;
  const g2d = canvas.getContext('2d');
  const dummy = canvas.captureStream(0).getVideoTracks()[0];
  let n = 0;
  const hub = { worker, dummy, stats: null, onPrimed: null };
  worker.onmessage = (e) => {
    if (e.data === 1) {
      g2d.fillStyle = n++ % 2 ? '#000' : '#010101';
      g2d.fillRect(0, 0, 32, 18);
      dummy.requestFrame();
    } else if (e.data?.primed) hub.onPrimed?.();
    else if (e.data?.stats) hub.stats = e.data.stats;
  };
  worker.onerror = (e) => logEvent('tela: cópia única erro', 'worker', e.message ?? '');
  screen.fanoutHub = hub;
  return hub;
}

// Logo depois de criar a chamada da tela, antes da negociação começar.
function fanoutAttach(screen, call) {
  if (!fanoutOn()) return;
  const sender = call.peerConnection?.getSenders().find((x) => x.track?.kind === 'video');
  if (!sender) return;
  try {
    const tag = `t${++fanoutTagSeq}`;
    sender.transform = new RTCRtpScriptTransform(fanoutHub(screen).worker, { role: 'sec', tag });
    fanoutTags.set(sender, tag);
  } catch (err) {
    console.warn('fanoutAttach', err);
  }
}

// ---------- Montar e desfazer o grupo ----------

async function fanoutCreate(screen, codec) {
  const track = screen.stream.getVideoTracks()[0];
  const caps = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const same = caps.filter((c) => c.mimeType.toLowerCase() === codec.mimeType.toLowerCase());
  const exact = same.filter((c) => (c.sdpFmtpLine ?? '') === codec.fmtp);
  const prefs = exact.length ? exact : same.filter((c) => fanoutCodecOf({ getParameters: () => ({ codecs: [c] }) })?.key === codec.key);
  if (!prefs.length) throw new Error(`codec ${codec.key} indisponível`);

  const hub = fanoutHub(screen);
  const primedP = new Promise((r) => { hub.onPrimed = () => r(true); });
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  const g = { key: codec.key, codec: codec.name, a, b, sender: null, lowSince: 0, created: Date.now() };
  try {
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
    const tx = a.addTransceiver(track, { direction: 'sendonly' });
    tx.setCodecPreferences(prefs);
    tx.sender.transform = new RTCRtpScriptTransform(hub.worker, { role: 'primary' });
    g.sender = tx.sender;
    // A estimativa de banda começa baixa (300 kbps) e sobe devagar; aqui não
    // há rede no meio, então começa no teto da qualidade escolhida.
    const startKbps = Math.round(screen.preset.maxBitrate / 1000);
    const kick = (sdp) => sdp.replace(/(a=fmtp:\d+ [^\r\n]*)/g,
      `$1;x-google-start-bitrate=${startKbps};x-google-min-bitrate=${Math.round(MIN_SCREEN_BITRATE / 1000)}`);
    await a.setLocalDescription();
    await b.setRemoteDescription({ type: 'offer', sdp: kick(a.localDescription.sdp) });
    for (const r of b.getReceivers()) r.transform = new RTCRtpScriptTransform(hub.worker, { role: 'sink' });
    await b.setLocalDescription();
    await a.setRemoteDescription({ type: 'answer', sdp: kick(b.localDescription.sdp) });
    adaptOf(g.sender).level = 0;
    screen.fanout = g;
    await retuneScreen();
  } catch (err) {
    if (screen.fanout === g) screen.fanout = null;
    a.close();
    b.close();
    throw err;
  }
  const ok = await Promise.race([primedP, sleep(FANOUT_PRIME_MS).then(() => false)]);
  hub.onPrimed = null;
  if (!ok) {
    await fanoutDissolve(screen, 'sem quadro');
    throw new Error('conexão local não mandou quadro');
  }
  logEvent('tela: cópia única ligou', { codec: codec.key });
  return g;
}

async function fanoutDissolve(screen, reason) {
  const g = screen.fanout;
  if (!g) return;
  for (const m of fanoutMembers(g)) await fanoutLeave(screen, m, null);
  screen.fanout = null;
  g.a.close();
  g.b.close();
  logEvent('tela: cópia única desligou', reason);
  if (state.screen === screen) retuneScreen();
}

// Fim da transmissão: sem trocar trilhas (as chamadas já fecham).
function fanoutStop(screen) {
  const g = screen?.fanout;
  if (g) {
    screen.fanout = null;
    g.a.close();
    g.b.close();
  }
  for (const m of state.members.values()) {
    m.fanout = null;
    m.fanoutSender = null;
  }
  const hub = screen?.fanoutHub;
  if (hub) {
    screen.fanoutHub = null;
    hub.dummy.stop();
    hub.worker.terminate();
  }
}

// ---------- Entrar e sair do grupo ----------

async function fanoutJoin(screen, g, member) {
  const sender = fanoutVideoSender(member);
  const tag = sender && fanoutTags.get(sender);
  if (!tag) return;
  member.fanout = g;
  member.fanoutSender = sender;
  member.fanoutSince = Date.now();
  // Primeiro a troca (descarta o que vier até o quadro-chave do grupo), depois
  // a trilha minúscula no lugar da tela.
  screen.fanoutHub.worker.postMessage({ join: tag });
  await sender.replaceTrack(screen.fanoutHub.dummy);
  await updateSender(sender, (params) => {
    const enc = params.encodings[0];
    enc.scaleResolutionDownBy = 1;
    delete enc.maxFramerate;
    enc.maxBitrate = fanoutMaxBitrate(g);
  });
  logEvent('tela: cópia única +', member.name ?? '?', shortId(member.id), { pessoas: fanoutMembers(g).length });
}

// available: banda que sobrou pra essa pessoa (pra escolher o degrau da cópia
// própria). blockMs: não volta pro grupo por um tempo.
async function fanoutLeave(screen, member, reason, { available = 0, blockMs = 0 } = {}) {
  const g = member.fanout;
  const sender = member.fanoutSender;
  member.fanout = null;
  member.fanoutSender = null;
  if (blockMs) member.fanoutBlockedUntil = Date.now() + blockMs;
  if (!sender || member.screenOut?.peerConnection?.connectionState === 'closed') return;
  const a = adaptOf(sender);
  a.level = g ? adaptOf(g.sender).level : 0;
  a.bad = 0;
  a.good = 0;
  if (available && a.base) {
    const top = adaptLadder().length - 1;
    while (a.level < top && a.base * ladderStep(a.level).factor > available * ADAPT_STARVED) a.level++;
    a.lastDown = Date.now();
  }
  // O worker descarta até o quadro-chave da tela de verdade, que sai logo
  // depois da troca de trilha (mudou o tamanho).
  screen.fanoutHub?.worker.postMessage({ leave: fanoutTags.get(sender) });
  await sender.replaceTrack(screen.stream.getVideoTracks()[0]);
  if (reason) logEvent('tela: cópia única −', member.name ?? '?', shortId(member.id), reason);
}

// A chamada fechou (pessoa saiu, parou de assistir, cópia refeita).
function fanoutForget(member, pc) {
  if (member.fanoutSender && pc?.getSenders().includes(member.fanoutSender)) {
    member.fanout = null;
    member.fanoutSender = null;
  }
  for (const sender of pc?.getSenders() ?? []) {
    const tag = fanoutTags.get(sender);
    if (tag) state.screen?.fanoutHub?.worker.postMessage({ forget: tag });
  }
}

// ---------- A cada 2 s ----------

// Quem pode entrar: conectado, assistindo, sem ajudante nem servidor, codec
// H.264/AV1, cópia nascida com a transformação, sem bloqueio.
function fanoutCandidates(screen) {
  const now = Date.now();
  const out = [];
  for (const m of state.members.values()) {
    if (m.fanout || !m.screenOut) continue;
    const pc = m.screenOut.peerConnection;
    if (pc?.connectionState !== 'connected') continue;
    if (!wantsMyScreen(m) || isRelayedViewer(m) || isSfuViewer(m)) continue;
    if ((m.fanoutBlockedUntil ?? 0) > now) continue;
    const sender = fanoutVideoSender(m);
    if (!sender || !fanoutTags.has(sender)) continue;
    const codec = fanoutCodecOf(sender);
    if (codec) out.push({ m, codec });
  }
  return out;
}

function fanoutSync() {
  const screen = state.screen;
  if (!screen) return Promise.resolve();
  return fanoutRun(screen, async () => {
    const off = !fanoutOn() || screen.sfu?.ready;
    if (off) {
      if (screen.fanout) await fanoutDissolve(screen, 'desligada');
      return;
    }
    const cands = fanoutCandidates(screen);
    let g = screen.fanout;
    if (!g) {
      const byKey = new Map();
      for (const c of cands) byKey.set(c.codec.key, [...(byKey.get(c.codec.key) ?? []), c]);
      const best = [...byKey.values()].sort((x, y) => y.length - x.length)[0];
      if (!best || best.length < FANOUT_MIN_VIEWERS) return;
      if (Date.now() < (screen.fanoutFailedUntil ?? 0)) return;
      try {
        g = await fanoutCreate(screen, best[0].codec);
      } catch (err) {
        // Não fica tentando a cada 2 s: cópias próprias por 5 min.
        screen.fanoutFailedUntil = Date.now() + 5 * 60_000;
        throw err;
      }
    }
    let joined = false;
    for (const c of cands) {
      if (c.codec.key !== g.key || state.screen !== screen) continue;
      await fanoutJoin(screen, g, c.m);
      joined = true;
    }
    if (joined) await retuneScreen();
    const count = fanoutMembers(g).length;
    if (!count) {
      await fanoutDissolve(screen, 'ninguém');
    } else if (count < FANOUT_MIN_VIEWERS) {
      g.lowSince ||= Date.now();
      if (Date.now() - g.lowSince > FANOUT_DISSOLVE_MS) await fanoutDissolve(screen, 'só 1 pessoa');
    } else {
      g.lowSince = 0;
    }
  });
}

// Banda de cada pessoa do grupo. O codificador minúsculo nunca diz
// 'bandwidth', então olha só a estimativa da conexão contra o teto do grupo.
async function fanoutLinkStats(sender, cap) {
  const report = await sender.getStats().catch(() => null);
  if (!report) return null;
  let available = 0;
  let out = null;
  report.forEach((r) => {
    if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
    if (r.type === 'candidate-pair' && r.nominated && r.availableOutgoingBitrate) available = r.availableOutgoingBitrate;
  });
  if (!out) return null;
  const prev = sentPrev.get(sender);
  const cur = { bytes: out.bytesSent ?? 0, t: out.timestamp ?? Date.now() };
  sentPrev.set(sender, cur);
  const sentBps = prev && cur.t > prev.t ? (8000 * (cur.bytes - prev.bytes)) / (cur.t - prev.t) : 0;
  return { limited: !!available && available < cap * ADAPT_STARVED, available, sentBps };
}

// Roda dentro do adaptScreen. Devolve as linhas do resumo do log.
async function fanoutAdapt(screen, now) {
  const g = screen.fanout;
  if (!g) return [];
  const a = adaptOf(g.sender);
  if (!a.base) return [];
  const cap = fanoutMaxBitrate(g);
  const rows = [];
  let limited = 0;
  let minAvail = Infinity;
  const members = fanoutMembers(g);
  const starving = [];
  for (const m of members) {
    const st = await fanoutLinkStats(m.fanoutSender, cap);
    if (state.screen !== screen || m.fanout !== g) return rows;
    if (!st) continue;
    rows.push(`${m.name ?? '?'} ${mbps(st.sentBps)}/${mbps(st.available)}`);
    // Conexão recém-entrada: a estimativa de banda ainda está subindo.
    if (now - (m.fanoutSince ?? 0) < FANOUT_GRACE_MS) {
      m.fanoutBad = 0;
      continue;
    }
    if (st.available) minAvail = Math.min(minAvail, st.available);
    if (st.limited) {
      limited++;
      m.fanoutBad = (m.fanoutBad ?? 0) + 1;
      if (m.fanoutBad >= ADAPT_DOWN_AFTER) starving.push({ m, available: st.available });
    } else {
      m.fanoutBad = 0;
    }
  }
  const groupLimited = limited >= 2 && limited * 2 >= members.length;
  if (!groupLimited && starving.length) {
    // Só uma ou outra pessoa apertada: cópia própria pra ela.
    await fanoutRun(screen, async () => {
      for (const { m, available } of starving) {
        if (m.fanout !== g) continue;
        m.fanoutBad = 0;
        await fanoutLeave(screen, m, `banda ${mbps(available)} Mbps`, { available, blockMs: FANOUT_BLOCK_MS });
      }
      await retuneScreen();
    });
    return rows;
  }
  const top = adaptLadder().length - 1;
  const before = a.level;
  const stats = { limited: groupLimited, available: Number.isFinite(minAvail) ? minAvail : 0 };
  if (adaptStep(a, stats, top, now, (level) => ladderStep(level).factor)) {
    for (const m of members) m.fanoutBad = 0;
    logEvent('tela: cópia única degrau', { de: before, para: a.level, qualidade: ladderStep(a.level).label, bandaMbps: +(stats.available / 1e6).toFixed(1) });
    await retuneScreen();
  }
  return rows;
}

// Reaplica bitrate/degrau: conexão local e teto de cada cópia do grupo.
// Chamado pelo retuneScreen.
function fanoutRetune(screen, viewers, budget) {
  const g = screen.fanout;
  if (!g) return [];
  const a = adaptOf(g.sender);
  const { perViewer } = screenBitrate({ preset: screen.preset, codec: g.codec, viewers, withAudio: !!screen.audio, budget });
  a.base = perViewer;
  // Ainda sem ninguém (montando): ligada, pra sair o primeiro quadro-chave.
  const ms = fanoutMembers(g);
  const anyOn = !ms.length || ms.some((m) => wantsMyScreen(m));
  return [updateSender(g.sender, (params) => {
    params.encodings[0].active = anyOn;
    applyAdaptLevel(params, a);
    params.degradationPreference = screen.mode === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
  })];
}

$('share-fanout').checked = loadPref('shareFanout') !== 'off';
$('share-fanout').addEventListener('change', () => {
  savePref('shareFanout', $('share-fanout').checked ? 'on' : 'off');
  fanoutSync();
});
