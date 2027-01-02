// Diagnóstico da transmissão. Quem transmite mede, a cada minuto, o que
// segura os quadros: a captura (qps que a tela entrega de fato), o PC (CPU,
// placa de vídeo) e o compressor (qual é, ms por quadro, motivo do WebRTC).
// Vai pro próprio baderna.log a cada 5 min e pra quem assiste a cada minuto,
// que grava no log dele: assim dá pra ver por que a tela de alguém trava sem
// pedir o log de quem transmite. Versão antiga ignora a mensagem.

const DIAG_EVERY_MS = 60_000;
const DIAG_FIRST_MS = 15_000; // primeiro logo no começo da transmissão
const DIAG_LOG_EVERY_MS = 5 * 60_000;
const DIAG_GPU_EVERY_MS = 50_000;
const DIAG_REASONS = ['cpu', 'bandwidth', 'other', 'none'];

const diagTrackPrev = new WeakMap(); // track -> { total, delivered, discarded, t }
const diagEncPrev = new WeakMap(); // sender -> { frames, time, t }

// Chamado no giro do adaptScreen (2 s): guarda a CPU e puxa a leitura da
// placa em segundo plano; a cada minuto monta, manda e (às vezes) grava.
async function shareDiagTick(screen, cpu) {
  const now = Date.now();
  let d = screen.diag;
  if (!d) {
    d = screen.diag = { cpuSum: 0, cpuN: 0, cpuMax: 0, at: now - DIAG_EVERY_MS + DIAG_FIRST_MS, logAt: 0, gpuAt: 0 };
    await shareDiag(screen); // só marca o ponto de partida das contas de qps e ms
    if (state.screen !== screen) return;
  }
  if (cpu != null) {
    d.cpuSum += cpu;
    d.cpuN++;
    d.cpuMax = Math.max(d.cpuMax, cpu);
  }
  if (!d.gpuBusy && now - d.gpuAt > DIAG_GPU_EVERY_MS) {
    d.gpuBusy = true;
    d.gpuAt = now;
    window.baderna?.gpuLoad?.()
      .then((g) => { if (g) d.gpu = g; })
      .catch(() => {})
      .finally(() => { d.gpuBusy = false; });
  }
  if (now - d.at < DIAG_EVERY_MS) return;
  d.at = now;
  const info = await shareDiag(screen);
  if (state.screen !== screen || !info) return;
  const viewers = [...state.members.values()].filter((m) => m.conn?.open && m.screenOut?.peerConnection?.connectionState === 'connected');
  for (const m of viewers) {
    try { m.conn.send({ type: 'screen-diag', d: info }); } catch {}
  }
  if (now - d.logAt > DIAG_LOG_EVERY_MS) {
    d.logAt = now;
    logEvent('tela: diagnóstico', info);
  }
}

async function shareDiag(screen) {
  const d = screen.diag;
  const track = screen.stream?.getVideoTracks()[0];
  const cap = captureOf(screen);
  const info = { captura: `${cap.height}p${cap.frameRate}` };

  // Quadros que a captura entregou (e os que o próprio Chromium descartou).
  const st = track?.stats;
  if (st) {
    const cur = { total: st.totalFrames, delivered: st.deliveredFrames, discarded: st.discardedFrames, t: performance.now() };
    const prev = diagTrackPrev.get(track);
    diagTrackPrev.set(track, cur);
    if (prev && cur.t > prev.t) {
      const s = (cur.t - prev.t) / 1000;
      info.capturaQps = Math.round((cur.total - prev.total) / s);
      const lost = (cur.discarded - prev.discarded) / s;
      if (lost >= 0.5) info.descartadosQps = Math.round(lost);
    }
  }
  const real = track?.getSettings?.() ?? {};
  if (real.height) info.capturaReal = `${real.width}x${real.height}`;

  if (d.cpuN) {
    info.cpu = Math.round((100 * d.cpuSum) / d.cpuN);
    info.cpuMax = Math.round(100 * d.cpuMax);
  }
  d.cpuSum = 0;
  d.cpuN = 0;
  d.cpuMax = 0;
  if (d.gpu) {
    info.placa = d.gpu.gpu;
    if (d.gpu.gpuEnc) info.placaCodifica = d.gpu.gpuEnc;
  }

  // Compressores de verdade: cópias próprias e o da cópia única.
  const senders = [];
  for (const m of state.members.values()) {
    const pc = m.screenOut?.peerConnection;
    if (pc?.connectionState !== 'connected' || m.fanout) continue;
    const s = pc.getSenders().find((x) => x.track?.kind === 'video');
    if (s && s.getParameters().encodings?.[0]?.active !== false) senders.push(s);
  }
  if (screen.fanout?.sender) senders.push(screen.fanout.sender);
  const impls = new Set();
  const reasons = new Set();
  let ms = 0;
  let outMin = Infinity;
  let outMax = 0;
  for (const sender of senders) {
    const report = await sender.getStats().catch(() => null);
    if (state.screen !== screen) return null;
    let out = null;
    report?.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video') out = r; });
    if (!out) continue;
    if (out.encoderImplementation) impls.add(`${out.encoderImplementation}${out.powerEfficientEncoder ? ' (placa)' : out.powerEfficientEncoder === false ? ' (processador)' : ''}`);
    if (out.qualityLimitationReason) reasons.add(out.qualityLimitationReason);
    const cur = { frames: out.framesEncoded ?? 0, time: out.totalEncodeTime ?? 0, t: out.timestamp ?? Date.now() };
    const prev = diagEncPrev.get(sender);
    diagEncPrev.set(sender, cur);
    if (prev && cur.frames > prev.frames) {
      ms = Math.max(ms, (1000 * (cur.time - prev.time)) / (cur.frames - prev.frames));
      const qps = ((cur.frames - prev.frames) * 1000) / (cur.t - prev.t);
      outMin = Math.min(outMin, qps);
      outMax = Math.max(outMax, qps);
    }
  }
  info.copias = senders.length;
  if (screen.fanout) info.copiaUnica = fanoutMembers(screen.fanout).length;
  if (impls.size) info.compressor = [...impls].join(', ');
  if (ms) info.codificaMs = +ms.toFixed(1);
  if (outMax) info.saiQps = outMin === outMax ? Math.round(outMax) : `${Math.round(outMin)}-${Math.round(outMax)}`;
  if (reasons.size) info.motivo = DIAG_REASONS.filter((r) => reasons.has(r)).join(',') || [...reasons].join(',');
  info.modo = screen.mode;
  return info;
}

// Quem assiste: grava o que veio de quem transmite, só campos conhecidos.
const DIAG_FIELDS = ['captura', 'capturaQps', 'descartadosQps', 'capturaReal', 'cpu', 'cpuMax', 'placa', 'placaCodifica',
  'copias', 'copiaUnica', 'compressor', 'codificaMs', 'saiQps', 'motivo', 'modo'];

function handleScreenDiag(member, msg) {
  const src = msg?.d;
  if (!src || typeof src !== 'object') return;
  const now = Date.now();
  // Um por minuto por pessoa no máximo, mesmo que alguém mande mais.
  if (now - (member.diagAt ?? 0) < DIAG_EVERY_MS / 2) return;
  member.diagAt = now;
  const d = {};
  for (const k of DIAG_FIELDS) {
    const v = src[k];
    if (typeof v === 'number' && Number.isFinite(v)) d[k] = Math.round(v * 10) / 10;
    else if (typeof v === 'string') d[k] = v.slice(0, 80);
  }
  member.screenDiag = d;
  logEvent('tela de quem transmite', member.name ?? '?', shortId(member.id), d);
}
