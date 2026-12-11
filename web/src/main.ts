import * as THREE from 'three/webgpu';
import { buildScene, MAX_ORBS, type Meta, type Textures } from './scene';
import { startSimple } from './simple';
import { setupSonido } from './sonido';

const BASE = './escena/';
const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;

const LIGHTS = [
  { key: 'faroles', name: 'Faroles de la pared', hint: 'Los cuatro de la izquierda' },
  { key: 'colgante', name: 'Lámpara colgante', hint: 'La del cable, arriba' },
  { key: 'esquina', name: 'Farol de la esquina', hint: 'El de pie, a la derecha' },
  { key: 'libreria', name: 'Librería', hint: 'La vidriera de San Telmo' },
  { key: 'ventanas', name: 'Ventanas del edificio', hint: 'El edificio alto del fondo' },
  { key: 'farolito', name: 'Farolito del balcón', hint: 'Bajo el balcón, junto a la librería' },
  { key: 'fondo', name: 'Faroles del fondo', hint: 'Los chicos, al final de la calle' },
];
const ORB_COLORS: { name: string; rgb: [number, number, number] }[] = [
  { name: 'Cálida', rgb: [1.0, 0.62, 0.32] },
  { name: 'Fría', rgb: [0.55, 0.75, 1.0] },
  { name: 'Roja', rgb: [1.0, 0.18, 0.12] },
  { name: 'Verde', rgb: [0.3, 1.0, 0.45] },
];

const status = $('#estado');
const setStatus = (t: string) => { status.textContent = t; };

// ---------- estado de cada luz con encendido suave ----------
interface LightState { on: boolean; level: number; t0: number; from: number; val: number; }
const lights: LightState[] = LIGHTS.map(() => ({ on: true, level: 1, t0: -10, from: 1, val: 1 }));
const rnd = (x: number) => { const s = Math.sin(x * 12.9898) * 43758.5453; return s - Math.floor(s); };

function lightValue(s: LightState, i: number, now: number): [number, number, number] {
  const dt = now - s.t0;
  let v: number, warm = 1;
  if (s.on) {
    const ramp = Math.min(1, Math.max(0, dt / 1.1)); const sm = ramp * ramp * (3 - 2 * ramp);
    // parpadeo al prender: pulsos que se van calmando
    const fl = dt < 1.0 ? (rnd(Math.floor(dt * 22) + i * 7.3) > 0.45 - dt * 0.4 ? 1 : 0.25) : 1;
    const calm = Math.min(1, Math.max(0, (dt - 0.45) / 0.6));
    v = s.from + (1 - s.from) * sm * (fl + (1 - fl) * calm);
    warm = Math.min(1, Math.max(0, dt / 1.5));
  } else {
    v = s.from * Math.exp(-dt / 0.12);
  }
  s.val = v;
  const k = v * s.level;
  // al calentarse la luz arranca mas roja
  return [k, k * (0.55 + 0.45 * warm), k * (0.3 + 0.7 * warm)];
}

// ---------- orbes (luces virtuales) ----------
interface Orb { pos: THREE.Vector3; color: number; power: number; }
const orbs: Orb[] = [];
let placing = false;

async function loadTex(loader: THREE.TextureLoader, name: string, srgb: boolean, mips = true) {
  const t = await loader.loadAsync(BASE + name);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.generateMipmaps = mips;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

async function loadDepthCPU(): Promise<{ w: number; h: number; d: Uint8ClampedArray }> {
  const img = new Image(); img.src = BASE + 'profundidad.png'; await img.decode();
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
  return { w: img.width, h: img.height, d: g.getImageData(0, 0, img.width, img.height).data };
}

async function main() {
  const meta: Meta = await (await fetch(BASE + 'escena.json')).json();
  const canvas = $<HTMLCanvasElement>('#lienzo');
  const wrap = $('#cuadro');

  wirePanel();

  let renderer: THREE.WebGPURenderer;
  try {
    renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: false });
    await renderer.init();
  } catch (e) {
    console.error(e);
    return goSimple('Tu navegador no pudo iniciar WebGPU ni WebGL 2.');
  }
  const isGPU = !!(renderer.backend as any).isWebGPUBackend;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  $('#motor').textContent = isGPU ? 'WebGPU' : 'WebGL 2 (este navegador no tiene WebGPU)';

  setStatus('Cargando imágenes…');
  const loader = new THREE.TextureLoader();
  let tex: Textures;
  try {
    const [ambiente, derrame, profundidad, normales, albedo, brillo, ...luces] = await Promise.all([
      loadTex(loader, 'ambiente.webp', true), loadTex(loader, 'derrame.webp', true, false),
      loadTex(loader, 'profundidad.png', false, false), loadTex(loader, 'normales.webp', false),
      loadTex(loader, 'albedo.webp', true), loadTex(loader, 'brillo.png', false, false),
      ...meta.layers.map((l) => loadTex(loader, `luz_${l.key}.webp`, true)),
    ]);
    tex = { ambiente, derrame, profundidad, normales, albedo, brillo, luces };
  } catch (e) {
    console.error(e);
    return goSimple('No se pudieron cargar las capas.');
  }
  const depthCPU = await loadDepthCPU();

  let built: ReturnType<typeof buildScene>;
  try { built = buildScene(renderer, tex, meta); } catch (e) {
    console.error(e); return goSimple('El sombreador no compiló en este navegador.');
  }
  const { U, post, bloomPass } = built;

  // ---------- tamaño ----------
  let forced: [number, number] | null = null;
  const resize = () => {
    if (forced) { renderer.setPixelRatio(1); renderer.setSize(forced[0], forced[1], false); return; }
    const r = wrap.getBoundingClientRect();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isGPU ? 1.5 : 1.25));
    renderer.setSize(Math.max(2, Math.round(r.width)), Math.max(2, Math.round(r.height)), false);
  };
  new ResizeObserver(resize).observe(wrap);
  resize();

  // ---------- geometria en CPU para ubicar orbes ----------
  const tanX = meta.camera.sensor_mm / (2 * meta.camera.focal_mm);
  const tanY = tanX * meta.size[1] / meta.size[0];
  const unproject = (u: number, v: number) => { // u,v con v hacia arriba
    const x = Math.min(depthCPU.w - 1, Math.max(0, Math.floor(u * depthCPU.w)));
    const y = Math.min(depthCPU.h - 1, Math.max(0, Math.floor((1 - v) * depthCPU.h)));
    const d = depthCPU.d[(y * depthCPU.w + x) * 4] / 255;
    const z = 1 / (meta.depth.a * d + meta.depth.b);
    const P = new THREE.Vector3((u * 2 - 1) * tanX * z, (v * 2 - 1) * tanY * z, -z);
    const back = Math.min(0.45, z * 0.15);
    return P.sub(P.clone().normalize().multiplyScalar(back));
  };
  const projectUV = (P: THREE.Vector3) => {
    const qz = Math.max(0.05, -P.z);
    return [P.x / (qz * tanX) * 0.5 + 0.5, P.y / (qz * tanY) * 0.5 + 0.5];
  };
  const evUV = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return [(ev.clientX - r.left) / r.width, 1 - (ev.clientY - r.top) / r.height, r.width, r.height];
  };
  let drag = -1;
  canvas.addEventListener('pointerdown', (ev) => {
    const [u, v, w, h] = evUV(ev);
    if (placing) {
      if (orbs.length < MAX_ORBS) orbs.push({ pos: unproject(u, v), color: orbs.length % ORB_COLORS.length, power: 1 });
      placing = false; renderOrbs(); return;
    }
    let best = -1, bd = 34;
    orbs.forEach((o, i) => {
      const [ou, ov] = projectUV(o.pos);
      const d = Math.hypot((ou - u) * w, (ov - v) * h);
      if (d < bd) { bd = d; best = i; }
    });
    if (best >= 0) { drag = best; canvas.setPointerCapture(ev.pointerId); ev.preventDefault(); }
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (drag < 0) return;
    const [u, v] = evUV(ev);
    orbs[drag].pos.copy(unproject(Math.min(0.999, Math.max(0.001, u)), Math.min(0.999, Math.max(0.001, v))));
  });
  const endDrag = () => { drag = -1; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // ---------- controles -> uniformes ----------
  const bindRange = (id: string, f: (v: number) => void) => {
    const el = $<HTMLInputElement>(id);
    const out = el.parentElement?.querySelector('output');
    const upd = () => { const v = +el.value; f(v); if (out) out.textContent = `${Math.round(v * 100)}%`; };
    el.addEventListener('input', upd); upd();
  };
  bindRange('#lluvia', (v) => { U.rain.value = v; });
  bindRange('#niebla', (v) => { U.fog.value = v; });
  bindRange('#viento', (v) => { U.wind.value = v * 0.35; });
  bindRange('#exposicion', (v) => { U.exposure.value = v; });
  bindRange('#bloom', (v) => { (bloomPass as any).strength.value = v * 0.7; });
  bindRange('#grano', (v) => { U.grain.value = v; });
  bindRange('#vineta', (v) => { U.vignette.value = v; });
  document.querySelectorAll<HTMLButtonElement>('[data-modo]').forEach((b) => b.addEventListener('click', () => {
    const m = +b.dataset.modo!;
    U.mode.value = m;
    document.querySelectorAll('[data-modo]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    wrap.classList.toggle('seguridad', m === 1);
  }));

  // ---------- video ----------
  setupVideo(canvas, (sz) => { forced = sz; resize(); });

  // ---------- bucle ----------
  const t0 = performance.now();
  let fixedTime: number | null = null;
  (window as any).__setTime = (t: number | null) => { fixedTime = t; };
  const clock = $('#reloj');
  let failed = false;
  setStatus('');
  const frame = async () => {
    const now = fixedTime ?? (performance.now() - t0) / 1000;
    U.time.value = now;
    lights.forEach((s, i) => { const k = lightValue(s, i, now); U.k[i].value.set(k[0], k[1], k[2]); });
    for (let j = 0; j < MAX_ORBS; j++) {
      const o = orbs[j];
      if (o) {
        const c = ORB_COLORS[o.color].rgb;
        U.orbPos[j].value.copy(o.pos);
        U.orbCol[j].value.set(c[0] * o.power, c[1] * o.power, c[2] * o.power);
      } else U.orbCol[j].value.set(0, 0, 0);
    }
    if (U.mode.value === 1) {
      const d = new Date();
      clock.textContent = d.toLocaleString('es-AR', { hour12: false });
    }
    if (stopped) return;
    try { post.render(); } catch (e) {
      if (!failed) { failed = true; console.error(e); goSimple('Hubo un error al dibujar la escena.'); }
      return;
    }
    requestAnimationFrame(frame);
  };
  (window as any).__now = () => (performance.now() - t0) / 1000;
  requestAnimationFrame(frame);

  // ---------- panel: luces ----------
  function wirePanel() {
    const list = $('#luces');
    list.querySelectorAll<HTMLElement>('.luz').forEach((row) => {
      const i = +row.dataset.i!;
      const cb = row.querySelector<HTMLInputElement>('input[type=checkbox]')!;
      const rg = row.querySelector<HTMLInputElement>('input[type=range]')!;
      cb.addEventListener('change', () => toggle(i, cb.checked));
      rg.addEventListener('input', () => { lights[i].level = +rg.value; });
    });
    $('#todas-off').addEventListener('click', () => setAll(false));
    $('#todas-on').addEventListener('click', () => setAll(true, true));
    $('#sumar').addEventListener('click', () => {
      if (orbs.length >= MAX_ORBS) return;
      placing = !placing; renderOrbs();
    });
  }
  function nowT() { return fixedTime ?? (performance.now() - t0) / 1000; }
  function toggle(i: number, on: boolean, delay = 0) {
    const s = lights[i];
    if (s.on === on) return;
    s.on = on; s.from = s.val; s.t0 = nowT() + delay;
    const cb = document.querySelector<HTMLInputElement>(`.luz[data-i="${i}"] input[type=checkbox]`);
    if (cb) cb.checked = on;
  }
  function setAll(on: boolean, stagger = false) {
    lights.forEach((_, i) => toggle(i, on, stagger ? i * 0.35 : 0));
  }
  function renderOrbs() {
    const box = $('#orbes');
    const btn = $<HTMLButtonElement>('#sumar');
    btn.textContent = placing ? 'Tocá la imagen para ubicarla' : 'Sumar una luz';
    btn.setAttribute('aria-pressed', String(placing));
    btn.disabled = orbs.length >= MAX_ORBS;
    wrap.classList.toggle('apuntando', placing);
    if (!orbs.length) { box.innerHTML = `<p class="vacio">Sumá hasta ${MAX_ORBS} luces y arrastralas por la calle. Iluminan paredes y el piso mojado, con sombras.</p>`; return; }
    box.innerHTML = orbs.map((o, i) => `
      <div class="orbe" data-i="${i}">
        <div class="colores" role="group" aria-label="Color de la luz ${i + 1}">
          ${ORB_COLORS.map((c, ci) => `<button class="color" data-c="${ci}" aria-pressed="${ci === o.color}" title="${c.name}"
            style="--c: rgb(${c.rgb.map((x) => Math.round(Math.pow(x, 1 / 2.2) * 255)).join(',')})"><span class="vh">${c.name}</span></button>`).join('')}
        </div>
        <input type="range" min="0.1" max="3" step="0.01" value="${o.power}" aria-label="Intensidad de la luz ${i + 1}">
        <button class="quitar" aria-label="Quitar la luz ${i + 1}">Quitar</button>
      </div>`).join('');
    box.querySelectorAll<HTMLElement>('.orbe').forEach((row) => {
      const i = +row.dataset.i!;
      row.querySelectorAll<HTMLButtonElement>('.color').forEach((b) => b.addEventListener('click', () => { orbs[i].color = +b.dataset.c!; renderOrbs(); }));
      row.querySelector<HTMLInputElement>('input')!.addEventListener('input', (e) => { orbs[i].power = +(e.target as HTMLInputElement).value; });
      row.querySelector<HTMLButtonElement>('.quitar')!.addEventListener('click', () => { orbs.splice(i, 1); renderOrbs(); });
    });
  }
  renderOrbs();
}

// ---------- grabar video (MediaRecorder sobre el lienzo a 1080p) ----------
function setupVideo(canvas: HTMLCanvasElement, force: (s: [number, number] | null) => void) {
  const btn = $<HTMLButtonElement>('#grabar');
  const note = $('#grabar-nota');
  const anyCanvas = canvas as any;
  if (!anyCanvas.captureStream || typeof MediaRecorder === 'undefined') { btn.closest('section')?.setAttribute('hidden', ''); return; }
  const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t));
  if (!mime) { btn.closest('section')?.setAttribute('hidden', ''); return; }
  const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  let downloads: any = null;
  const claude = (window as any).claude;
  if (claude?.use) claude.use('downloads').then((d: any) => { downloads = d; }).catch(() => {});
  let last: Blob | null = null;
  const saveBtn = $<HTMLButtonElement>('#guardar');
  btn.addEventListener('click', () => {
    btn.disabled = true; saveBtn.hidden = true;
    force([1920, 1080]);
    const stream = anyCanvas.captureStream(30);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12_000_000 });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    let left = 8;
    note.textContent = `Grabando… ${left} s`;
    const iv = setInterval(() => { left--; note.textContent = `Grabando… ${left} s`; }, 1000);
    rec.onstop = () => {
      clearInterval(iv); force(null); btn.disabled = false;
      last = new Blob(chunks, { type: mime });
      const mb = (last.size / 1e6).toFixed(1);
      if (downloads || !claude) { saveBtn.hidden = false; note.textContent = `Listo: ${mb} MB en ${ext.toUpperCase()}, 1920×1080 a 30 cuadros.`; }
      else { note.textContent = `Grabé ${mb} MB, pero esta vista no deja guardar archivos. Abrí la página en claude.ai para descargarlo.`; }
    };
    rec.start(500);
    setTimeout(() => rec.stop(), 8000);
  });
  saveBtn.addEventListener('click', async () => {
    if (!last) return;
    if (!downloads) {
      // Fuera de claude.ai (por ejemplo GitHub Pages): descarga común del navegador.
      const url = URL.createObjectURL(last);
      const a = document.createElement('a');
      a.href = url; a.download = `san-telmo-luces.${ext}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      note.textContent = 'Descargado.';
      return;
    }
    try { await downloads.save({ filename: `san-telmo-luces.${ext}`, data: last }); note.textContent = 'Guardado.'; }
    catch (e: any) { note.textContent = e?.code === 'declined' ? 'No se guardó.' : 'No se pudo guardar desde esta vista.'; }
  });
}

let stopped = false;
function renderRows() {
  $('#luces').innerHTML = LIGHTS.map((l, i) => `
      <div class="luz" data-i="${i}">
        <label class="sw"><input type="checkbox" checked aria-label="${l.name}"><span></span></label>
        <div class="luz-txt"><b>${l.name}</b><small>${l.hint}</small></div>
        <input type="range" min="0" max="2" step="0.01" value="1" aria-label="Intensidad de ${l.name}">
      </div>`).join('');
}
renderRows();
setupSonido();

function goSimple(why: string) {
  if (stopped) return;
  stopped = true;
  setStatus(`${why} Te muestro la versión simple: las luces se prenden y apagan, sin lluvia ni efectos.`);
  document.body.classList.add('simple');
  $('#motor').textContent = 'Modo simple (canvas 2D)';
  startSimple($<HTMLCanvasElement>('#lienzo'), BASE, LIGHTS.map((l) => l.key));
}

$('#forzar-simple').addEventListener('click', () => goSimple('Elegiste la versión simple.'));
main().catch((e) => { console.error(e); goSimple('Algo falló al iniciar.'); });
