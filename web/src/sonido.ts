// Sonido generado en el navegador con Web Audio: lluvia, viento y una música ambiente suave.
// No usa archivos de audio. El navegador solo deja sonar después de que la persona toca algo,
// así que todo arranca cuando se prende el interruptor de sonido.

const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;

const VOL_DEFECTO = 0.15; // muy bajo
const FADE = 0.8;         // segundos para subir o bajar cada capa

interface Motor {
  ctx: AudioContext;
  master: GainNode;
  lluvia: GainNode;
  viento: GainNode;
  vientoPan: StereoPannerNode;
  musica: GainNode;
  timer: number;
}

let m: Motor | null = null;
let encendido = false;
let musicaOn = true;

function ruido(ctx: AudioContext, seg: number, tipo: 'blanco' | 'marron', gotas = 0): AudioBuffer {
  const n = Math.floor(ctx.sampleRate * seg);
  const buf = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let last = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.random() * 2 - 1;
      if (tipo === 'blanco') d[i] = w * 0.5;
      else { last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; }
    }
    // gotas: pequeños golpes que decaen rápido, repartidos al azar
    for (let g = 0; g < gotas; g++) {
      const at = Math.floor(Math.random() * (n - 2000));
      const amp = 0.15 + Math.random() * 0.5;
      const len = 200 + Math.floor(Math.random() * 900);
      for (let i = 0; i < len; i++) d[at + i] += (Math.random() * 2 - 1) * amp * Math.exp(-i / (len * 0.18));
    }
    // cruce suave en el loop
    const x = Math.floor(ctx.sampleRate * 0.05);
    for (let i = 0; i < x; i++) { const t = i / x; d[i] = d[i] * t + d[n - x + i] * (1 - t); }
  }
  return buf;
}

function eco(ctx: AudioContext, seg = 3.2): AudioBuffer {
  const n = Math.floor(ctx.sampleRate * seg);
  const buf = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2.6);
  }
  return buf;
}

function loop(ctx: AudioContext, buf: AudioBuffer, dest: AudioNode) {
  const s = ctx.createBufferSource();
  s.buffer = buf; s.loop = true; s.connect(dest); s.start();
  return s;
}

function crearMotor(): Motor {
  const ctx = new AudioContext();
  const master = ctx.createGain();
  master.gain.value = 0;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -18; comp.ratio.value = 3;
  master.connect(comp).connect(ctx.destination);

  // ---- lluvia: siseo ancho + gotas + un fondo grave ----
  const lluvia = ctx.createGain(); lluvia.gain.value = 0; lluvia.connect(master);
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 500;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 6500;
  hp.connect(lp).connect(lluvia);
  loop(ctx, ruido(ctx, 6, 'blanco', 900), hp);
  const grave = ctx.createBiquadFilter(); grave.type = 'lowpass'; grave.frequency.value = 260;
  const graveG = ctx.createGain(); graveG.gain.value = 0.9;
  grave.connect(graveG).connect(lluvia);
  loop(ctx, ruido(ctx, 5, 'marron'), grave);

  // ---- viento: ruido marrón por un filtro que se mueve despacio ----
  const viento = ctx.createGain(); viento.gain.value = 0;
  const vientoPan = ctx.createStereoPanner();
  viento.connect(vientoPan).connect(master);
  const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 420; bp.Q.value = 1.3;
  const rafaga = ctx.createGain(); rafaga.gain.value = 0.7;
  bp.connect(rafaga).connect(viento);
  loop(ctx, ruido(ctx, 7, 'marron'), bp);
  const lfo1 = ctx.createOscillator(); lfo1.frequency.value = 0.07;
  const lfo1g = ctx.createGain(); lfo1g.gain.value = 260;
  lfo1.connect(lfo1g).connect(bp.frequency); lfo1.start();
  const lfo2 = ctx.createOscillator(); lfo2.frequency.value = 0.13;
  const lfo2g = ctx.createGain(); lfo2g.gain.value = 0.35;
  lfo2.connect(lfo2g).connect(rafaga.gain); lfo2.start();

  // ---- música: acordes largos con eco y alguna nota suelta ----
  const musica = ctx.createGain(); musica.gain.value = 0;
  const rev = ctx.createConvolver(); rev.buffer = eco(ctx);
  const revG = ctx.createGain(); revG.gain.value = 0.55;
  const seco = ctx.createGain(); seco.gain.value = 0.5;
  const tono = ctx.createBiquadFilter(); tono.type = 'lowpass'; tono.frequency.value = 1400;
  tono.connect(seco).connect(musica);
  tono.connect(rev).connect(revG).connect(musica);
  musica.connect(master);

  // La menor, Fa, Do, Mi menor: algo tranquilo y un poco melancólico
  const ACORDES = [
    [45, 52, 57, 60, 64, 71], // Am9
    [41, 48, 53, 57, 60, 64], // Fmaj7
    [36, 43, 48, 52, 55, 62], // Cadd9
    [40, 47, 52, 55, 59, 62], // Em7
  ];
  const ESCALA = [69, 72, 74, 76, 79, 81, 84];
  const hz = (n: number) => 440 * Math.pow(2, (n - 69) / 12);
  const DUR = 9;
  let prox = ctx.currentTime + 0.3, idx = 0;

  const nota = (f: number, t: number, dur: number, amp: number, tipo: OscillatorType, det = 0) => {
    const o = ctx.createOscillator(); o.type = tipo; o.frequency.value = f; o.detune.value = det;
    const g = ctx.createGain(); g.gain.value = 0;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + dur * 0.35);
    g.gain.linearRampToValueAtTime(amp * 0.8, t + dur * 0.7);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(g).connect(tono); o.start(t); o.stop(t + dur + 0.1);
  };
  const campana = (f: number, t: number, amp: number) => {
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = f;
    const g = ctx.createGain(); g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 3.5);
    o.connect(g).connect(tono); o.start(t); o.stop(t + 3.6);
  };

  const programar = () => {
    if (!musicaOn || ctx.state !== 'running') { prox = Math.max(prox, ctx.currentTime + 0.3); return; }
    while (prox < ctx.currentTime + 2) {
      const ac = ACORDES[idx % ACORDES.length];
      ac.forEach((n, j) => {
        const amp = j === 0 ? 0.05 : 0.026;
        nota(hz(n), prox, DUR + 2.5, amp, j === 0 ? 'sine' : 'triangle', (j % 2 ? 6 : -6));
      });
      const cuantas = 1 + Math.floor(Math.random() * 3);
      for (let k = 0; k < cuantas; k++) {
        const n = ESCALA[Math.floor(Math.random() * ESCALA.length)];
        campana(hz(n), prox + 1.5 + Math.random() * (DUR - 3), 0.03 + Math.random() * 0.025);
      }
      prox += DUR; idx++;
    }
  };
  const timer = window.setInterval(programar, 500);
  programar();

  return { ctx, master, lluvia, viento, vientoPan, musica, timer };
}

function rampa(p: AudioParam, v: number, ctx: AudioContext) {
  const t = ctx.currentTime;
  p.cancelScheduledValues(t);
  p.setValueAtTime(p.value, t);
  p.linearRampToValueAtTime(v, t + FADE);
}

function actualizar() {
  if (!m) return;
  const lluvia = +$<HTMLInputElement>('#lluvia').value;
  const viento = +$<HTMLInputElement>('#viento').value;
  const vol = +$<HTMLInputElement>('#volumen').value;
  rampa(m.master.gain, encendido ? vol * vol * 2.5 : 0, m.ctx);
  rampa(m.lluvia.gain, lluvia > 0.01 ? 0.25 + lluvia * 0.9 : 0, m.ctx);
  const va = Math.abs(viento);
  rampa(m.viento.gain, va > 0.01 ? 0.3 + va * 1.1 : 0, m.ctx);
  rampa(m.vientoPan.pan, Math.max(-0.6, Math.min(0.6, viento * 0.6)), m.ctx);
  rampa(m.musica.gain, musicaOn ? 1 : 0, m.ctx);
}

export function setupSonido() {
  const sw = $<HTMLInputElement>('#sonido');
  const vol = $<HTMLInputElement>('#volumen');
  const mus = $<HTMLInputElement>('#musica');
  const out = vol.parentElement?.querySelector('output');
  const nota = $('#sonido-nota');
  vol.value = String(VOL_DEFECTO);
  const pintar = () => { if (out) out.textContent = `${Math.round(+vol.value * 100)}%`; };
  pintar();

  sw.addEventListener('change', async () => {
    encendido = sw.checked;
    if (encendido) {
      try {
        if (!m) m = crearMotor();
        if (m.ctx.state !== 'running') await m.ctx.resume();
        nota.textContent = '';
      } catch {
        nota.textContent = 'Este navegador no deja reproducir sonido.';
        sw.checked = false; encendido = false;
        return;
      }
    }
    actualizar();
    if (m && !encendido) window.setTimeout(() => { if (!encendido && m) m.ctx.suspend(); }, FADE * 1000 + 100);
  });
  vol.addEventListener('input', () => { pintar(); actualizar(); });
  mus.addEventListener('change', () => { musicaOn = mus.checked; actualizar(); });
  ['#lluvia', '#viento'].forEach((id) => $(id).addEventListener('input', actualizar));
  document.addEventListener('visibilitychange', () => {
    if (!m || !encendido) return;
    if (document.hidden) m.ctx.suspend(); else m.ctx.resume();
  });
}
