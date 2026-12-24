// Relógio das animações decorativas.
//
// O fundo do tema (SMIL: pisca-pisca, fumaça, estrela cadente), a neve, a rádio
// e os bonecos animam sem parar. Deixado por conta do Chromium, basta UMA
// animação infinita pra janela inteira gerar quadro a cada vsync (165 Hz num
// monitor gamer) e repintar o SVG. Com o backgroundThrottling desligado isso não
// para quando o jogo cobre a janela: medido 127–156% de um núcleo (gpu-process +
// renderer) parado no lobby ou numa call só de voz.
//
// Aqui elas ficam pausadas e um timer avança o tempo delas a poucos quadros por
// segundo: o mesmo desenho, com uma fração dos quadros. Com outro app em foco
// (o jogo) o ritmo cai mais; minimizado ou na bandeja o timer nem roda.
// Animações curtas (pop, brilho de "ao vivo") seguem com o Chromium.
// Quem desenha por conta própria (boca e cabeça dos bonecos, em app.js) se
// pendura com onMotionFrame e sai no mesmo quadro: cada quadro extra repinta.

const MOTION_FPS = 20;      // janela em foco
const MOTION_FPS_BLUR = 10; // outro app em foco: a janela pode estar coberta pelo jogo
const MOTION_SMIL = 'animate, animateTransform, animateMotion, set';

const motion = { timer: 0, fps: 0, t0: performance.now(), hidden: false, hooks: [] };

function onMotionFrame(fn) {
  motion.hooks.push(fn);
}

function motionFrame() {
  const now = performance.now();
  for (const fn of motion.hooks) {
    try { fn(now); } catch (err) { console.error('motion', err); }
  }
  const t = now - motion.t0;
  // setCurrentTime vale pro <svg> de fora (é ele que tem o relógio do SMIL).
  const roots = new Set();
  for (const el of document.querySelectorAll(MOTION_SMIL)) {
    let svg = el.ownerSVGElement;
    while (svg?.ownerSVGElement) svg = svg.ownerSVGElement;
    if (svg) roots.add(svg);
  }
  for (const svg of roots) {
    if (!svg.animationsPaused()) svg.pauseAnimations();
    svg.setCurrentTime(t / 1000);
  }
  for (const anim of document.getAnimations()) {
    if (anim.effect?.getTiming().iterations !== Infinity) continue;
    if (anim.playState === 'running') anim.pause();
    anim.currentTime = t;
  }
}

function motionUpdate() {
  const fps = motion.hidden ? 0 : document.hasFocus() ? MOTION_FPS : MOTION_FPS_BLUR;
  if (fps === motion.fps) return;
  motion.fps = fps;
  clearInterval(motion.timer);
  motion.timer = fps ? setInterval(motionFrame, 1000 / fps) : 0;
  if (fps) motionFrame();
}

// Em foco a janela está à vista, mesmo que algum aviso de "restaurou" tenha se perdido.
window.addEventListener('focus', () => { motion.hidden = false; motionUpdate(); });
window.addEventListener('blur', motionUpdate);
window.baderna?.onWindowVisible((v) => { motion.hidden = !v; motionUpdate(); });
motionUpdate();
