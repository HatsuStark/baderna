'use strict';

// Cópia única da tela (fanout.js): roda as transformações de quadro
// codificado de quem transmite. Um worker por transmissão.
//
// primary: o codificador de verdade, numa conexão local consigo mesmo. Cada
//   quadro dele vai inteiro pra lá e uma cópia dos bytes pra fila de cada
//   pessoa do grupo.
// sink: o receptor dessa conexão local. Repassa pro decodificador (sem ele, o
//   receptor pede quadro-chave sem parar) e serve pra pedir quadro-chave
//   quando alguém entra ou perde pacote.
// sec: a cópia de cada pessoa. Toda cópia nasce com esta transformação (o
//   Chrome só liga transformação posta antes de negociar a conexão), em modo
//   'pass': repassa o próprio quadro. No grupo ('fan'), o codificador dela só
//   comprime um quadro minúsculo e o conteúdo é trocado pelos bytes do
//   codificador de verdade. Os metadados (SSRC etc.) ficam os da própria
//   conexão: o Chrome descarta quadro com metadados de outra. Saindo do grupo
//   ('leave'), descarta até o quadro-chave da tela de verdade.
//
// Página → worker: { join: tag }, { leave: tag }, { forget: tag }.
// Worker → página: 1 = "chegou quadro, faça um quadro minúsculo";
// { primed } = primeiro quadro-chave da conexão local; { stats }.

const QUEUE_MAX = 3;          // fila maior = a cópia atrasou: espera o próximo quadro-chave
const KEY_MIN_GAP_MS = 300;   // junta pedidos de quadro-chave
const STATS_MS = 10_000;
const DUMMY_MAX_W = 64;       // quadro mais largo que isso é a tela de verdade

let sink = null;
let primaryGen = 0;
const secs = new Map(); // tag -> { mode, q, waitKey, ownKeys }
const counts = { keyreqs: 0, resyncs: 0, frames: 0 };
let lastKeyAt = 0;
let keyTimer = null;

onrtctransform = (ev) => {
  const t = ev.transformer;
  const o = t.options ?? {};
  if (o.role === 'sink') runSink(t);
  else if (o.role === 'primary') runPrimary(t);
  else if (o.role === 'sec') runSec(t, o.tag);
};

onmessage = (e) => {
  const { join, leave, forget } = e.data ?? {};
  if (forget) {
    secs.delete(forget); // chamada fechou
    return;
  }
  const s = secs.get(join ?? leave);
  if (!s) return;
  s.q.length = 0;
  s.ownKeys = 0;
  if (join) {
    s.mode = 'fan';
    s.waitKey = true;
    askKey();
  } else {
    s.mode = 'leave';
  }
};

function askKey() {
  if (keyTimer) return;
  const wait = sink ? Math.max(0, lastKeyAt + KEY_MIN_GAP_MS - Date.now()) : 200;
  keyTimer = setTimeout(() => {
    keyTimer = null;
    if (!sink) {
      if ([...secs.values()].some((s) => s.mode === 'fan')) askKey(); // conexão local ainda subindo
      return;
    }
    lastKeyAt = Date.now();
    counts.keyreqs++;
    sink.sendKeyFrameRequest().catch(() => {});
  }, wait);
}

async function runSink(t) {
  sink = t;
  const r = t.readable.getReader();
  const w = t.writable.getWriter();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    w.write(value).catch(() => {});
  }
  if (sink === t) sink = null;
}

async function runPrimary(t) {
  const gen = ++primaryGen;
  let primed = false;
  const r = t.readable.getReader();
  const w = t.writable.getWriter();
  for (;;) {
    const { value: f, done } = await r.read();
    if (done || gen !== primaryGen) return;
    counts.frames++;
    const key = f.type === 'key';
    if (key && !primed) {
      primed = true;
      postMessage({ primed: true });
    }
    let any = false;
    for (const s of secs.values()) {
      if (s.mode !== 'fan' || (s.waitKey && !key)) continue;
      if (key) {
        s.waitKey = false;
        s.q.length = 0;
      }
      // Cópia que não anda (conexão parada): não acumula.
      if (s.q.length > QUEUE_MAX * 2) continue;
      s.q.push(f.data.slice(0));
      any = true;
    }
    if (any) postMessage(1);
    w.write(f).catch(() => {});
  }
}

async function runSec(t, tag) {
  const s = { mode: 'pass', q: [], waitKey: true, ownKeys: 0 };
  secs.set(tag, s);
  const r = t.readable.getReader();
  const w = t.writable.getWriter();
  for (;;) {
    const { value: f, done } = await r.read();
    if (done) break;
    if (s.mode === 'pass') {
      w.write(f).catch(() => {});
      continue;
    }
    if (s.mode === 'leave') {
      // Volta a mandar o próprio quadro a partir do quadro-chave da tela.
      if (f.type === 'key' && (f.getMetadata().width ?? 0) > DUMMY_MAX_W) {
        s.mode = 'pass';
        w.write(f).catch(() => {});
      }
      continue;
    }
    // Quadro-chave do minúsculo depois do primeiro = quem assiste pediu (perdeu
    // pacote): pede um do codificador de verdade.
    if (f.type === 'key' && ++s.ownKeys > 1 && !s.waitKey) {
      s.waitKey = true;
      s.q.length = 0;
      askKey();
    }
    if (s.q.length > QUEUE_MAX) {
      counts.resyncs++;
      s.waitKey = true;
      s.q.length = 0;
      askKey();
    }
    const data = s.q.shift();
    if (!data) continue;
    f.data = data;
    w.write(f).catch(() => {});
  }
  secs.delete(tag);
}

setInterval(() => {
  postMessage({ stats: { ...counts, copies: [...secs.values()].filter((s) => s.mode === 'fan').length } });
  counts.keyreqs = 0;
  counts.resyncs = 0;
  counts.frames = 0;
}, STATS_MS);
