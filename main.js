const { app, BrowserWindow, Menu, Tray, nativeImage, session, desktopCapturer, ipcMain, globalShortcut, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { autoUpdater } = require('electron-updater');

// Instalado, o .exe fica fora do asar (não dá pra executar de dentro dele).
const PROC_AUDIO = app.isPackaged
  ? path.join(process.resourcesPath, 'proc-audio.exe')
  : path.join(__dirname, 'native', 'bin', 'proc-audio.exe');
const PCM_FRAME_BYTES = 4; // 16-bit estéreo

// --profile=NOME usa uma pasta de dados separada; permite abrir várias instâncias pra testar.
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
if (profileArg) {
  const profile = profileArg.split('=')[1].replace(/[^\w-]/g, '');
  app.setPath('userData', path.join(app.getPath('userData'), `profile-${profile}`));
}

// Vídeo compatível: em algumas placas o vídeo em tela cheia trava no modo
// "overlay" do Windows (decodificador para por segundos). Desligar esse modo
// resolve, mas é chave do Chromium: só vale ao abrir o app. O renderer liga
// sozinho quando detecta o travamento; vale a partir da próxima abertura.
const VIDEO_COMPAT_FILE = path.join(app.getPath('userData'), 'video-compat');
const videoCompatActive = fs.existsSync(VIDEO_COMPAT_FILE);
// Nome com sublinhados = contorno de driver do Chromium (aparece em
// chrome://gpu como "Supports overlays: false"). A chave com hífens
// (disable-direct-composition-video-overlays) não faz mais nada no Electron 45.
if (videoCompatActive) app.commandLine.appendSwitch('disable_direct_composition_video_overlays');

// Decodificar pelo processador: segundo degrau, quando a tela cheia trava
// mesmo com o vídeo compatível (Boris, 0.10.12: decodificador D3D11 da placa
// parando 5–50 s ao entrar/ficar em tela cheia). Também só vale ao reabrir.
const VIDEO_SW_FILE = path.join(app.getPath('userData'), 'video-sw-decode');
const videoSwActive = fs.existsSync(VIDEO_SW_FILE);
if (videoSwActive) app.commandLine.appendSwitch('disable-accelerated-video-decode');

// Uma instância só: abrir o atalho com o app na bandeja traz a janela de
// volta. Perfis de teste (--profile) ficam livres pra abrir várias.
const gotLock = !!profileArg || app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => showWindow());

// Tela/janela escolhida no seletor do renderer; consumida pelo próximo getDisplayMedia.
let pendingSourceId = null;

// Barra de título própria: o Windows só desenha minimizar/maximizar/fechar
// (titleBarOverlay); a faixa em volta é HTML. A cor acompanha o tema da sala.
const TITLEBAR_HEIGHT = 34;
const TITLEBAR_SYMBOL = '#e8e6ee';

let mainWindow = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#07070f',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#07070f', symbolColor: TITLEBAR_SYMBOL, height: TITLEBAR_HEIGHT },
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      // Minimizado (ex.: transmitindo um jogo), os timers do ajuste de tela,
      // estatísticas e prêmios continuam no ritmo normal.
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow = win;

  // Janela nova (ex.: "assistir no YouTube" dentro do player) vai pro
  // navegador; a janela do app nunca sai da página dela.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    openExternal(url);
  });

  // Fechar esconde na bandeja (dá pra desligar nas configurações): quem está
  // numa sala continua conversando. Fechar de verdade é pelo menu da bandeja.
  win.on('close', (e) => {
    if (quitting || !closeToTray || !tray) return;
    e.preventDefault();
    win.hide();
    if (!trayHintShown) {
      trayHintShown = true;
      tray.displayBalloon({
        iconType: 'info',
        title: 'O Baderna continua aberto',
        content: trayState.inRoom
          ? 'Você continua na sala. Clique no ícone da bandeja pra voltar.'
          : 'Clique no ícone da bandeja pra voltar.',
      });
    }
  });
  win.on('closed', () => { mainWindow = null; });
  // Com backgroundThrottling desligado a página não sabe que sumiu: avisa,
  // pra pausar animações (bonecos balançando) e não gastar GPU no jogo.
  const visible = (v) => () => win.webContents.send('window:visible', v);
  for (const ev of ['minimize', 'hide']) win.on(ev, visible(false));
  for (const ev of ['restore', 'show']) win.on(ev, visible(true));
}

// ---------- Bandeja ----------

let tray = null;
let quitting = false;
let closeToTray = true;
let trayHintShown = false;
let trayState = { inRoom: false, muted: false, deaf: false, room: '', count: 0 };

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function trayAction(action) {
  mainWindow?.webContents.send('tray:action', action);
}

function trayImage() {
  const off = trayState.inRoom && (trayState.muted || trayState.deaf);
  return nativeImage.createFromPath(path.join(__dirname, 'build', off ? 'tray-muted.png' : 'tray.png'));
}

function updateTray() {
  if (!tray) return;
  const s = trayState;
  tray.setImage(trayImage());
  tray.setToolTip(s.inRoom
    ? `Baderna · ${s.room} · ${s.count} na sala${s.deaf ? ' · surdo' : s.muted ? ' · mutado' : ''}`
    : 'Baderna');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir Baderna', click: showWindow },
    { type: 'separator' },
    { label: s.muted ? 'Desmutar microfone' : 'Mutar microfone', enabled: s.inRoom, click: () => trayAction('mute') },
    { label: s.deaf ? 'Voltar a ouvir' : 'Silenciar tudo', enabled: s.inRoom, click: () => trayAction('deaf') },
    { label: 'Sair da sala', enabled: s.inRoom, click: () => trayAction('leave') },
    { type: 'separator' },
    ...(updateReady ? [{ label: `Atualizar pra ${updateReady} e reiniciar`, click: installUpdate }] : []),
    { label: 'Fechar o Baderna', click: () => { quitting = true; app.quit(); } },
  ]));
}

function createTray() {
  tray = new Tray(trayImage());
  tray.on('click', showWindow);
  updateTray();
}

ipcMain.on('tray:state', (_e, s) => {
  if (!s || typeof s !== 'object') return;
  trayState = {
    inRoom: !!s.inRoom,
    muted: !!s.muted,
    deaf: !!s.deaf,
    room: String(s.room ?? '').slice(0, 40),
    count: Number.isFinite(s.count) ? s.count : 0,
  };
  updateTray();
});

ipcMain.on('tray:settings', (_e, s) => {
  if (s && typeof s.closeToTray === 'boolean') closeToTray = s.closeToTray;
});

ipcMain.handle('titlebar:color', (event, color) => {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return;
  BrowserWindow.fromWebContents(event.sender)?.setTitleBarOverlay({ color, symbolColor: TITLEBAR_SYMBOL, height: TITLEBAR_HEIGHT });
});

ipcMain.handle('screen:list', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    thumbnail: s.thumbnail.toDataURL(),
    isScreen: s.id.startsWith('screen:'),
  }));
});

ipcMain.handle('screen:select', (_e, id) => {
  pendingSourceId = typeof id === 'string' ? id : null;
});

// ---------- Registro de conexão (baderna.log) ----------
// Só neste PC, na pasta de dados do app. Passou de 2 MB, vira baderna.old.log.

const LOG_MAX_BYTES = 2 * 1024 * 1024;

ipcMain.on('log', (_e, line) => {
  if (typeof line !== 'string') return;
  const file = path.join(app.getPath('userData'), 'baderna.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) {
      fs.renameSync(file, path.join(app.getPath('userData'), 'baderna.old.log'));
    }
    fs.appendFileSync(file, `${new Date().toISOString()} v${app.getVersion()} ${line.slice(0, 500).replace(/[\r\n]+/g, ' ')}\n`);
  } catch {}
});

// ---------- Atalhos globais (mutar / silenciar) ----------
// Valem com o app minimizado. A ação vai pro renderer igual ao menu da bandeja.

const HOTKEY_RE = /^(?:(?:Ctrl|Alt|Shift)\+){0,3}(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4]))$/;

ipcMain.handle('hotkeys:set', (_e, keys) => {
  globalShortcut.unregisterAll();
  const result = {};
  for (const action of ['mute', 'deaf']) {
    const accel = typeof keys?.[action] === 'string' ? keys[action] : '';
    if (!accel) continue;
    try {
      result[action] = HOTKEY_RE.test(accel) && globalShortcut.register(accel, () => trayAction(action));
    } catch {
      result[action] = false;
    }
  }
  return result;
});
app.on('will-quit', () => globalShortcut.unregisterAll());

// ---------- Atualização automática ----------
// Instalado, procura versão nova nos Releases do GitHub (configurado em
// package.json > build.publish), baixa em segundo plano e instala ao fechar
// o app de verdade, ou na hora pelo aviso da barra de título / bandeja.

const UPDATE_CHECK_MS = 4 * 60 * 60 * 1000;
let updateReady = null; // versão baixada esperando instalar

function setupUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => {
    updateReady = String(info?.version ?? '');
    mainWindow?.webContents.send('update:ready', updateReady);
    updateTray();
  });
  autoUpdater.on('error', (err) => console.warn('update', err?.message ?? err));
  const check = () => autoUpdater.checkForUpdates().catch((err) => console.warn('update', err?.message ?? err));
  check();
  setInterval(check, UPDATE_CHECK_MS);
}

function installUpdate() {
  if (!updateReady) return;
  quitting = true;
  // isSilent: sem telas do instalador; isForceRunAfter: abre de novo depois.
  autoUpdater.quitAndInstall(true, true);
}

ipcMain.on('update:install', installUpdate);
ipcMain.handle('update:status', () => updateReady);
ipcMain.handle('app:version', () => app.getVersion());

// enabled: ligado pra próxima abertura · active: valendo nesta abertura.
ipcMain.handle('video-compat:get', () => ({ enabled: fs.existsSync(VIDEO_COMPAT_FILE), active: videoCompatActive }));
ipcMain.handle('video-compat:set', (_e, on) => {
  try {
    if (on) fs.writeFileSync(VIDEO_COMPAT_FILE, new Date().toISOString());
    else fs.rmSync(VIDEO_COMPAT_FILE, { force: true });
  } catch (err) {
    console.warn('video-compat', err);
  }
  return { enabled: fs.existsSync(VIDEO_COMPAT_FILE), active: videoCompatActive };
});
ipcMain.handle('video-sw:get', () => ({ enabled: fs.existsSync(VIDEO_SW_FILE), active: videoSwActive }));
ipcMain.handle('video-sw:set', (_e, on) => {
  try {
    if (on) fs.writeFileSync(VIDEO_SW_FILE, new Date().toISOString());
    else fs.rmSync(VIDEO_SW_FILE, { force: true });
  } catch (err) {
    console.warn('video-sw', err);
  }
  return { enabled: fs.existsSync(VIDEO_SW_FILE), active: videoSwActive };
});

// Uso total da CPU do PC (0–1) desde a última pergunta. Quem transmite usa
// pra baixar a captura quando o PC está pesado (jogo aberto, etc.).
let lastCpuTimes = null;
function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const c of require('os').cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}
ipcMain.handle('sys:cpu', () => {
  const now = cpuTotals();
  const prev = lastCpuTimes;
  lastCpuTimes = now;
  if (!prev || now.total <= prev.total) return null;
  return 1 - (now.idle - prev.idle) / (now.total - prev.total);
});

// Uso da placa de vídeo (0–100, motor 3D e o de codificar vídeo) pelo
// contador do Windows via WMI, que não muda de nome com o idioma. Só pra
// diagnóstico de quem transmite: roda um powershell por minuto no máximo.
// A primeira leitura demora (WMI acordando); ler de novo dá o valor atual.
let gpuQuery = null;
ipcMain.handle('sys:gpu', () => {
  if (process.platform !== 'win32') return null;
  gpuQuery ??= new Promise((resolve) => {
    const cmd = "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine "
      + "-Filter \"Name LIKE '%engtype_3D' OR Name LIKE '%engtype_VideoEncode'\" "
      + "| ForEach-Object { $_.Name + ' ' + $_.UtilizationPercentage }";
    let out = '';
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true });
    const timer = setTimeout(() => p.kill(), 20_000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      clearTimeout(timer);
      // Soma por placa (luid) e motor; vale a placa mais ocupada.
      const sums = {};
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/luid_(0x[0-9a-f]+_0x[0-9a-f]+).*engtype_(3D|VideoEncode)\s+(\d+)/i);
        if (!m) continue;
        const key = m[1] + ' ' + m[2];
        sums[key] = (sums[key] ?? 0) + Number(m[3]);
      }
      const keys = Object.keys(sums);
      if (!keys.length) return resolve(null);
      const top = (kind) => Math.min(100, Math.max(0, ...keys.filter((k) => k.endsWith(kind)).map((k) => sums[k])));
      resolve({ gpu: top(' 3D'), gpuEnc: top(' VideoEncode') });
    });
  }).finally(() => { gpuQuery = null; });
  return gpuQuery;
});

// Verificação pedida pelo botão das configurações. Achando versão nova, o
// download segue sozinho (autoDownload) e o aviso chega por 'update:ready'.
ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { status: 'dev' };
  if (updateReady) return { status: 'ready', version: updateReady };
  try {
    const result = await autoUpdater.checkForUpdates();
    const version = String(result?.updateInfo?.version ?? '');
    if (!result?.isUpdateAvailable || !version) return { status: 'latest' };
    return updateReady ? { status: 'ready', version: updateReady } : { status: 'downloading', version };
  } catch (err) {
    console.warn('update', err?.message ?? err);
    return { status: 'error' };
  }
});

// ---------- Servidores ICE (STUN/TURN) ----------
// STUN descobre o endereço público; TURN repassa o tráfego quando a conexão
// direta é bloqueada (CGNAT/NAT simétrico, comum entre operadoras). O TURN
// padrão do PeerJS saiu do ar, então o app usa o de turn.json (fora do git,
// vai junto no instalador), num destes formatos:
//   { "cloudflare": { "keyId": "...", "apiToken": "..." } }    credenciais de 24 h pela API da Cloudflare
//   { "metered": { "app": "nome-do-app", "apiKey": "..." } }  credenciais pela API da Metered
//   { "iceServers": [{ "urls": "turn:...", "username": "...", "credential": "..." }] }
// Sem turn.json, só STUN: funciona entre redes abertas.

const STUN_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
const ICE_CACHE_MS = 6 * 60 * 60 * 1000;
let iceCache = null; // { servers, until }

function readTurnConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'turn.json'), 'utf8'));
  } catch {
    return null;
  }
}

function validIceServers(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((s) => s && (typeof s.urls === 'string' || Array.isArray(s.urls)))
    .map((s) => ({ urls: s.urls, ...(s.username ? { username: String(s.username), credential: String(s.credential ?? '') } : {}) }));
}

async function turnServers() {
  const cfg = readTurnConfig();
  if (!cfg) return [];
  if (cfg.iceServers) return validIceServers(cfg.iceServers);
  if (cfg.cloudflare?.keyId && cfg.cloudflare?.apiToken) {
    // Credenciais temporárias (24 h) geradas pela API da Cloudflare a cada uso.
    const keyId = encodeURIComponent(String(cfg.cloudflare.keyId));
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.cloudflare.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Cloudflare respondeu ${res.status}`);
    const data = await res.json();
    // Só UDP 3478 e TLS 443 (passa até em rede que bloqueia UDP): cada
    // endereço a mais vira candidatos a mais trocados pelo servidor do PeerJS.
    const keep = (u) => /^turn:.*:3478\?transport=udp$/.test(u) || /^turns:.*:443\?transport=tcp$/.test(u);
    return validIceServers([].concat(data.iceServers ?? []))
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter(keep) }))
      .filter((s) => s.urls.length);
  }
  if (cfg.metered?.app && cfg.metered?.apiKey) {
    const appName = String(cfg.metered.app).replace(/[^\w-]/g, '');
    const url = `https://${appName}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(cfg.metered.apiKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Metered respondeu ${res.status}`);
    return validIceServers(await res.json()).filter((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));
  }
  return [];
}

// ---------- Servidor da sala (server/, Cloudflare Worker) ----------
// Com endereço, a combinação das conexões e a lista da sala passam por lá
// (renderer/room.js); sem, o app usa o servidor grátis do PeerJS e o host
// segura a sala, como antes. Ordem: --signal=URL (teste), "signal" no
// turn.json, DEFAULT_SIGNAL. ws:// só pra localhost (wrangler dev).
const DEFAULT_SIGNAL = '';

function signalServer() {
  const raw = process.argv.find((a) => a.startsWith('--signal='))?.slice(9) || readTurnConfig()?.signal || DEFAULT_SIGNAL;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost';
    if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && local)) return null;
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'wss:' ? 443 : 80), secure: u.protocol === 'wss:' };
  } catch {
    return null;
  }
}

ipcMain.handle('signal:server', () => signalServer());

// ---------- SFU da Cloudflare (tela pra 3+ pessoas, renderer/sfu.js) ----------
// O segredo do app de SFU fica aqui (turn.json → cloudflare.sfuAppId /
// sfuAppSecret); o renderer só pede as operações, e só nestes caminhos.
function sfuConfig() {
  const c = readTurnConfig()?.cloudflare;
  return c?.sfuAppId && c?.sfuAppSecret ? c : null;
}
const SFU_PATHS = [/^sessions\/new$/, /^sessions\/[\w-]{8,64}(\/tracks\/(new|close|update)|\/renegotiate)?$/];

ipcMain.handle('sfu:available', () => !!sfuConfig());
ipcMain.handle('sfu:api', async (_e, method, apiPath, body) => {
  const cfg = sfuConfig();
  if (!cfg) return { ok: false, status: 0, data: { errorCode: 'no_sfu' } };
  if (!['GET', 'POST', 'PUT'].includes(method) || typeof apiPath !== 'string' || !SFU_PATHS.some((r) => r.test(apiPath))) {
    return { ok: false, status: 0, data: { errorCode: 'bad_path' } };
  }
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(cfg.sfuAppId)}/${apiPath}`, {
      method,
      headers: { authorization: `Bearer ${cfg.sfuAppSecret}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { errorDescription: text.slice(0, 200) }; }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { errorCode: 'network', errorDescription: err.message } };
  }
});

ipcMain.handle('ice:servers', async () => {
  if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
  let turn = [];
  try {
    turn = await turnServers();
  } catch (err) {
    console.warn('turn', err.message);
  }
  const servers = [...STUN_SERVERS, ...turn];
  // Sem TURN (falhou ou não configurado), tenta de novo na próxima entrada.
  iceCache = turn.length ? { servers, until: Date.now() + ICE_CACHE_MS } : null;
  return servers;
});

// ---------- Capas de filme (TMDB) ----------
// Chave pela variável TMDB_KEY ou no arquivo tmdb-key.txt (fora do git, vai
// junto no instalador). Aceita a chave da API (v3) ou o token de leitura (v4,
// começa com "eyJ"). Sem chave, a lista de filmes desenha capas próprias.

function tmdbKey() {
  if (process.env.TMDB_KEY) return process.env.TMDB_KEY.trim();
  try {
    return fs.readFileSync(path.join(__dirname, 'tmdb-key.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

ipcMain.handle('movies:search', async (_e, query) => {
  const q = String(query ?? '').trim().slice(0, 100);
  const key = tmdbKey();
  if (!key) return { ok: false, reason: 'no-key' };
  if (!q) return { ok: true, results: [] };
  const url = new URL('https://api.themoviedb.org/3/search/movie');
  url.search = new URLSearchParams({ query: q, language: 'pt-BR', include_adult: 'false' }).toString();
  const headers = { accept: 'application/json' };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, reason: res.status === 401 ? 'bad-key' : 'error' };
    const data = await res.json();
    return {
      ok: true,
      results: (Array.isArray(data.results) ? data.results : []).slice(0, 8).map((r) => ({
        title: String(r.title ?? ''),
        year: Number(String(r.release_date ?? '').slice(0, 4)) || null,
        poster: typeof r.poster_path === 'string' ? r.poster_path : '',
      })),
    };
  } catch {
    return { ok: false, reason: 'error' };
  }
});

// ---------- Links do chat ----------
// Prévia de YouTube (oEmbed oficial) e de post do X (api.fxtwitter.com, que
// devolve texto e fotos; sem ela, o oEmbed oficial, só texto). Devolve só
// texto e foto de domínio liberado no CSP do renderer.

const PREVIEW_CACHE_MAX = 200;
const previewCache = new Map(); // url → Promise<info | null>

function openExternal(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href);
  } catch {}
}

ipcMain.on('link:open', (_e, url) => openExternal(url));

const clip = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

async function youtubePreview(id) {
  const watch = `https://www.youtube.com/watch?v=${id}`;
  const data = await getJson(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`);
  return { title: clip(data.title, 200), author: clip(data.author_name, 80) };
}

function htmlToText(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&mdash;/g, '—');
}

async function tweetPreview(id) {
  try {
    const { tweet } = await getJson(`https://api.fxtwitter.com/status/${id}`);
    const photo = tweet?.media?.photos?.[0]?.url ?? tweet?.media?.videos?.[0]?.thumbnail_url ?? '';
    return {
      title: clip(tweet?.author?.name, 80) + (tweet?.author?.screen_name ? ` (@${clip(tweet.author.screen_name, 20)})` : ''),
      text: clip(tweet?.text, 600),
      image: /^https:\/\/pbs\.twimg\.com\//.test(photo) ? photo : '',
    };
  } catch {
    const data = await getJson(`https://publish.twitter.com/oembed?omit_script=1&url=${encodeURIComponent(`https://twitter.com/i/status/${id}`)}`);
    const p = /<p[^>]*>([\s\S]*?)<\/p>/.exec(String(data.html ?? ''));
    return { title: clip(data.author_name, 80), text: clip(p ? htmlToText(p[1]) : '', 600), image: '' };
  }
}

function previewFor(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|music)\./, '');
  if (host === 'youtu.be' || host === 'youtube.com') {
    const id = host === 'youtu.be' ? u.pathname.slice(1)
      : /^\/(?:shorts|live|embed)\/([\w-]{11})/.exec(u.pathname)?.[1] ?? u.searchParams.get('v');
    return /^[\w-]{11}$/.test(id ?? '') ? { key: `yt:${id}`, load: () => youtubePreview(id) } : null;
  }
  if (['twitter.com', 'x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'].includes(host)) {
    const id = /^\/(?:\w{1,15}|i)\/status(?:es)?\/(\d{1,25})/.exec(u.pathname)?.[1];
    return id ? { key: `tw:${id}`, load: () => tweetPreview(id) } : null;
  }
  return null;
}

ipcMain.handle('link:preview', (_e, url) => {
  const p = previewFor(url);
  if (!p) return null;
  if (!previewCache.has(p.key)) {
    if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value);
    previewCache.set(p.key, p.load().catch(() => null));
  }
  return previewCache.get(p.key);
});

// ---------- Áudio da tela / rádio via proc-audio.exe ----------
// Janela: captura só o processo dono (e filhos). Tela inteira: tudo menos a
// Baderna, pra não mandar de volta a voz dos amigos. Um processo por canal
// ('screen' = áudio da transmissão, 'music' = rádio da sala): dá pra
// transmitir a tela e ser DJ ao mesmo tempo.

const audioProcs = new Map(); // canal -> processo

function stopCapture(kind) {
  const proc = audioProcs.get(kind);
  audioProcs.delete(kind);
  if (!proc) return;
  proc.stdin.end();
  proc.kill();
}

function startCapture(kind, event, sourceId) {
  stopCapture(kind);
  if (process.platform !== 'win32') return { ok: false, error: 'Captura de áudio só funciona no Windows por enquanto.' };
  if (!fs.existsSync(PROC_AUDIO)) return { ok: false, error: 'proc-audio.exe não encontrado (rode npm run build:native).' };

  const win = /^window:(\d+):/.exec(String(sourceId));
  // Rádio só pega janela: a tela inteira levaria som do sistema todo.
  if (kind === 'music' && !win) return { ok: false, error: 'Escolha a janela do app de música.' };
  const args = win ? ['window', win[1]] : ['exclude', String(process.pid)];
  const proc = spawn(PROC_AUDIO, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  audioProcs.set(kind, proc);

  const wc = event.sender;
  const channel = kind === 'music' ? 'music-audio' : 'screen-audio';
  let pending = Buffer.alloc(0);
  proc.stdout.on('data', (chunk) => {
    // Pipe entrega pedaços de qualquer tamanho; só repassa frames inteiros.
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    const usable = data.length - (data.length % PCM_FRAME_BYTES);
    pending = data.subarray(usable);
    if (usable && !wc.isDestroyed()) wc.send(`${channel}:data`, data.subarray(0, usable));
  });

  // stderr linha a linha: "title:..." é o título da janela (rádio); o resto
  // é diagnóstico, e a última linha vira a mensagem de erro se o processo cair.
  let partial = '';
  let lastLine = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    const lines = (partial + d).split('\n');
    partial = lines.pop().slice(-4096);
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (line.startsWith('title:')) {
        if (kind === 'music' && !wc.isDestroyed()) wc.send('music-audio:title', line.slice(6, 6 + 300));
      } else if (line.trim()) lastLine = line.slice(0, 300);
    }
  });
  const report = (msg) => {
    if (!wc.isDestroyed()) wc.send(`${channel}:error`, msg);
  };
  proc.on('error', (err) => report(err.message));
  proc.on('exit', (code) => {
    if (audioProcs.get(kind) === proc) audioProcs.delete(kind);
    if (code) report((partial.trim() || lastLine).trim() || `código ${code}`);
  });
  return { ok: true };
}

ipcMain.handle('screen-audio:start', (event, sourceId) => startCapture('screen', event, sourceId));
ipcMain.handle('screen-audio:stop', () => stopCapture('screen'));
ipcMain.handle('music-audio:start', (event, sourceId) => startCapture('music', event, sourceId));
ipcMain.handle('music-audio:stop', () => stopCapture('music'));

app.on('before-quit', () => {
  quitting = true;
  for (const kind of [...audioProcs.keys()]) stopCapture(kind);
});

app.whenReady().then(() => {
  if (!gotLock) return;
  // Libera só mic/câmera, saída de som, captura de tela (a fonte é decidida
  // no setDisplayMediaRequestHandler abaixo), tela cheia de elemento e
  // escrita na área de transferência (copiar o código da sala); nega o resto.
  const allowed = new Set(['media', 'speaker-selection', 'display-capture', 'fullscreen', 'clipboard-sanitized-write']);
  // Players do chat (YouTube/X, em iframe) só ganham tela cheia.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const fromApp = String(details?.requestingUrl ?? '').startsWith('file:');
    callback(allowed.has(permission) && (fromApp || permission === 'fullscreen'));
  });

  // O player do YouTube embutido recusa página sem Referer (erro 153), e
  // página file:// não manda nenhum. Vai o do próprio player.
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://www.youtube-nocookie.com/*'] },
    (details, callback) => {
      if (!details.requestHeaders.Referer) details.requestHeaders.Referer = 'https://www.youtube-nocookie.com/';
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    const id = pendingSourceId;
    pendingSourceId = null;
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => s.id === id);
    // Sem fonte escolhida pelo nosso seletor, nega.
    callback(source ? { video: source } : null);
  });

  createWindow();
  createTray();
  setupUpdates();
});

app.on('window-all-closed', () => app.quit());
