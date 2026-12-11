// Escena de San Telmo: capas de luz + iluminacion con profundidad/normales, lluvia, niebla y camara.
// three.js r181, WebGPURenderer + TSL (cae a WebGL2 solo si no hay WebGPU).
import * as THREE from 'three/webgpu';
import {
  Fn, uniform, texture, uv, screenUV, vec2, vec3, vec4, float, Loop, If,
  mix, clamp, max, min, pow, exp, sqrt, abs, dot, normalize, length, smoothstep,
  fract, floor, sin, atan, hash, select, pass,
} from 'three/tsl';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';

export interface Emitter { layer: number; uv: [number, number]; pos: [number, number, number]; color: [number, number, number]; w?: number; }
export interface Meta {
  size: [number, number];
  K: number;
  layers: { key: string; scale: number }[];
  glowScale: number;
  depth: { a: number; b: number; horizon: number };
  camera: { focal_mm: number; sensor_mm: number; height: number; fovY_deg: number };
  emitters: Emitter[];
  spill: { size: [number, number]; scales: number[] };
}
export interface Textures {
  ambiente: THREE.Texture; luces: THREE.Texture[]; derrame: THREE.Texture;
  profundidad: THREE.Texture; normales: THREE.Texture; albedo: THREE.Texture; brillo: THREE.Texture;
}

export const MAX_ORBS = 3;
const RAIN_LAYERS = 8;

export function buildScene(renderer: THREE.WebGPURenderer, tex: Textures, meta: Meta) {
  const K = meta.K;
  const tanX = meta.camera.sensor_mm / (2 * meta.camera.focal_mm);
  const tanY = tanX * meta.size[1] / meta.size[0];
  const aspect = meta.size[0] / meta.size[1];
  const dA = meta.depth.a, dB = meta.depth.b;
  const nL = meta.layers.length;

  // ---- uniformes que maneja la interfaz ----
  const U = {
    k: meta.layers.map(() => uniform(new THREE.Vector3(1, 1, 1))),
    orbPos: Array.from({ length: MAX_ORBS }, () => uniform(new THREE.Vector3(0, 0, -5))),
    orbCol: Array.from({ length: MAX_ORBS }, () => uniform(new THREE.Vector3(0, 0, 0))),
    time: uniform(0),
    rain: uniform(0.6),        // 0..1 cantidad de lluvia
    fog: uniform(0.25),        // 0..1 niebla
    exposure: uniform(1.0),
    mode: uniform(0),          // 0 foto, 1 camara de seguridad
    grain: uniform(0.5),       // ruido de sensor
    vignette: uniform(0.55),
    wind: uniform(0.12),
  };

  const invR = (y: any) => y.div(float(1).sub(y.mul(K)));          // Reinhard reversible, inversa
  const fwdR = (x: any) => x.div(float(1).add(x.mul(K)));          // Reinhard directa

  const tAmb = texture(tex.ambiente);
  const tL = tex.luces.map((t) => texture(t));
  const tS = texture(tex.derrame);
  const tDep = texture(tex.profundidad);
  const tNor = texture(tex.normales);
  const tAlb = texture(tex.albedo);
  const tGlow = texture(tex.brillo);

  const depthAt = (p: any) => float(1).div(tDep.sample(p).r.mul(dA).add(dB));
  const depthAtLod0 = (p: any) => float(1).div((tDep.sample(p) as any).level(0).r.mul(dA).add(dB));
  const viewPos = (p: any, z: any) => vec3(p.x.mul(2).sub(1).mul(tanX).mul(z), p.y.mul(2).sub(1).mul(tanY).mul(z), z.negate());
  const project = (P: any) => {
    const qz = P.z.negate().max(0.05);
    return vec2(P.x.div(qz.mul(tanX)).mul(0.5).add(0.5), P.y.div(qz.mul(tanY)).mul(0.5).add(0.5));
  };

  // brillo difuso de cada capa (baja resolucion, para lluvia y niebla)
  // 3 capas por fila (R, G, B); la fila 0 esta arriba de la imagen = v alto
  const glowRows = Math.ceil(nL / 3);
  const glowLayer = (p: any, i: number) => {
    const r = Math.floor(i / 3);
    const lo = (glowRows - 1 - r) / glowRows;
    const q = vec2(p.x, p.y.div(glowRows).add(lo).clamp(lo + 0.002, lo + 1 / glowRows - 0.002));
    const g = tGlow.sample(q);
    const ch = [g.r, g.g, g.b][i % 3];
    return ch.mul(ch).mul(meta.glowScale);
  };

  // luz puntual con difusa + GGX + sombras de contacto en pantalla (18 pasos)
  const pointLight = (P: any, N: any, V: any, alb: any, rough: any, Lp: any, Lc: any) => {
    const l = Lp.sub(P).toVar();
    const dist = length(l).max(0.001);
    const Ld = l.div(dist);
    const ndl = dot(N, Ld).max(0);
    const Hh = normalize(Ld.add(V));
    const ndh = dot(N, Hh).max(0);
    const ldh = dot(Ld, Hh).max(0.05);
    const al = rough.mul(rough).max(0.004);
    const a2 = al.mul(al);
    const den = ndh.mul(ndh).mul(a2.sub(1)).add(1);
    const Dg = a2.div(den.mul(den).mul(Math.PI));
    const F = float(0.04).add(float(0.96).mul(pow(float(1).sub(ldh), 5)));
    const spec = Dg.mul(F).div(ldh.mul(ldh).mul(4));
    const atten = float(1).div(dist.mul(dist).add(0.3));
    const vis = float(1).toVar();
    Loop(18, ({ i }: any) => {
      const t = float(i).add(1).div(19).mul(0.85);
      const Q = P.add(l.mul(t));
      const qz = Q.z.negate();
      const qp = project(Q);
      const inside = qp.x.greaterThan(0).and(qp.x.lessThan(1)).and(qp.y.greaterThan(0)).and(qp.y.lessThan(1));
      const sz = depthAtLod0(qp);
      const occ = inside.and(qz.greaterThan(sz.add(0.08))).and(qz.lessThan(sz.add(1.2)));
      vis.mulAssign(select(occ, float(0.3), float(1)));
    });
    return alb.div(Math.PI).add(spec).mul(ndl).mul(atten).mul(vis).mul(Lc);
  };

  // dispersion de una luz puntual en el aire a lo largo del rayo (integral analitica + Henyey-Greenstein)
  const scatter = (rd: any, T: any, Lp: any, g: number) => {
    const t0 = dot(Lp, rd);
    const h = length(Lp.sub(rd.mul(t0))).max(0.06);
    const integ = atan(T.sub(t0).div(h)).sub(atan(t0.negate().div(h))).div(h);
    const c = dot(rd, normalize(Lp));
    const g2 = g * g;
    const phase = float(1 - g2).div(pow(float(1 + g2).sub(c.mul(2 * g)), 1.5).mul(4 * Math.PI));
    return integ.mul(phase);
  };

  const sceneColor = Fn(() => {
    const p = uv();
    // composicion de capas en HDR: D + sum k L + sum (k-1) S
    const D = invR(tAmb.sample(p).rgb).toVar();
    const col = D.toVar();
    for (let i = 0; i < nL; i++) {
      const L = invR(tL[i].sample(p).rgb).mul(meta.layers[i].scale);
      col.addAssign(L.mul(U.k[i]));
      if (meta.spill.scales[i] > 0) {
        const sp = vec2(p.x, p.y.add(nL - 1 - i).div(nL).clamp((nL - 1 - i) / nL + 0.001, (nL - i) / nL - 0.001));
        const S = invR(tS.sample(sp).rgb).mul(meta.spill.scales[i]);
        col.addAssign(S.mul(U.k[i].sub(1)));
      }
    }
    col.assign(max(col, D.mul(0.08)));

    // geometria
    const z = depthAt(p).toVar();
    const P = viewPos(p, z).toVar();
    const N = normalize(tNor.sample(p).rgb.mul(2).sub(1)).toVar();
    const V = normalize(P.negate()).toVar();
    const alb = tAlb.sample(p).rgb.toVar();
    const rough = tDep.sample(p).g.toVar();

    // luces virtuales (orbes)
    for (let j = 0; j < MAX_ORBS; j++) {
      const Lc = U.orbCol[j];
      If(dot(Lc, vec3(1)).greaterThan(0.0001), () => {
        col.addAssign(pointLight(P, N, V, alb, rough, U.orbPos[j], Lc).mul(3.0));
        // el orbe visible
        const op = project(U.orbPos[j]);
        const oz = U.orbPos[j].z.negate();
        const d = length(p.sub(op).mul(vec2(aspect, 1)));
        const rad = float(0.05).div(oz.mul(tanY * 2));
        const front = select(z.greaterThan(oz.sub(0.05)), float(1), float(0));
        const core = exp(d.div(rad).pow(2).negate()).mul(6);
        const halo = exp(d.div(rad.mul(5)).negate()).mul(0.25);
        col.addAssign(Lc.mul(core.add(halo)).mul(front));
      });
    }

    // aire: niebla creciente con la distancia + dispersion alrededor de las luces
    const rd = normalize(P).toVar();
    const T = length(P).min(70).toVar();
    const dens = U.fog.mul(0.03).add(U.rain.mul(0.01)).toVar();
    const sc = vec3(0).toVar();
    for (const e of meta.emitters) {
      const Lp = vec3(e.pos[0], e.pos[1], e.pos[2]);
      const w = e.w ?? 2.2;
      sc.addAssign(scatter(rd, T, Lp, 0.6).mul(U.k[e.layer]).mul(vec3(e.color[0], e.color[1], e.color[2])).mul(w));
    }
    for (let j = 0; j < MAX_ORBS; j++) {
      sc.addAssign(scatter(rd, T, U.orbPos[j], 0.6).mul(U.orbCol[j]).mul(1.5));
    }
    const glow = vec3(0).toVar();
    for (let i = 0; i < nL; i++) {
      const lc = meta.emitters.find((e) => e.layer === i)?.color ?? [1, 0.7, 0.4];
      glow.addAssign(vec3(lc[0], lc[1], lc[2]).mul(glowLayer(p, i)).mul(U.k[i]));
    }
    const fogAmt = float(1).sub(exp(dens.mul(T).negate())).mul(0.7);
    const fogCol = vec3(0.022, 0.026, 0.034).add(glow.mul(0.06));
    col.assign(mix(col, fogCol, fogAmt));
    col.addAssign(sc.mul(dens).mul(2.5));

    // lluvia: 8 capas a distintas distancias, estelas de 1/50 s
    const rainCol = vec3(0).toVar();
    for (let l = 0; l < RAIN_LAYERS; l++) {
      const zl = 0.9 * Math.pow(1.45, l);                   // 0.9 m .. 12.5 m
      const s = 1 / (2 * tanY * zl);                        // uv por metro a esa distancia
      const cellW = 0.22 * s, cellH = 0.9 * s;              // separacion entre gotas
      const fall = 9.0 * s;                                 // 9 m/s en uv/s
      const len = 9.0 / 50 * s;                             // estela de 1/50 s
      const width = Math.max(0.0012 * s, 0.0009);           // ancho (minimo ~1 px)
      const alpha = 0.55 / (1 + l * 0.15) * (l === 0 ? 0.45 : 1); // la primera esta fuera de foco
      const py = p.y.add(U.time.mul(fall)).add(p.x.mul(0));
      const px = p.x.mul(aspect).add(py.mul(U.wind));
      const q = vec2(px.div(cellW), py.div(cellH));
      const cell = floor(q);
      const f = fract(q);
      const seed = cell.x.mul(127.1).add(cell.y.mul(311.7)).add(l * 74.7);
      const h1 = hash(seed), h2 = hash(seed.add(19.19)), h3 = hash(seed.add(47.3));
      const present = select(h3.lessThan(U.rain.mul(0.85)), float(1), float(0));
      const dx = abs(f.x.sub(h1.mul(0.8).add(0.1))).mul(cellW);
      const dy = f.y.sub(h2.mul(0.7)).mul(cellH);
      const streak = smoothstep(width, 0, dx)
        .mul(smoothstep(0, len * 0.25, dy)).mul(smoothstep(len, len * 0.55, dy));
      const visible = select(z.greaterThan(zl), float(1), float(0));
      rainCol.addAssign(vec3(streak.mul(present).mul(visible).mul(alpha)));
    }
    // las gotas se iluminan con el resplandor de las luces y brillan mas en contraluz
    const rainLight = vec3(0.06, 0.065, 0.075).add(glow.mul(0.5)).add(sc.mul(0.3));
    col.addAssign(rainCol.mul(rainLight));

    return vec4(col, 1);
  })();

  // ---- escena: un quad que cubre la camara ----
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const mat = new THREE.MeshBasicNodeMaterial();
  mat.colorNode = sceneColor;
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  scene.add(quad);

  // ---- post: bloom, ruido de sensor, vineta / camara de seguridad ----
  const post = new THREE.PostProcessing(renderer);
  const scenePass = pass(scene, camera);
  const sceneTex = scenePass.getTextureNode('output');
  const bloomPass = bloom(sceneTex, 0.35, 0.45, 1.0);
  const bloomTex = (bloomPass as any).getTextureNode();

  post.outputNode = Fn(() => {
    const p = screenUV;
    const sec = U.mode.greaterThan(0.5);
    // distorsion de barril y 640x360
    const c0 = p.sub(0.5);
    const r2 = dot(c0, c0);
    const dist = c0.mul(float(1).add(r2.mul(0.32)).add(r2.mul(r2).mul(0.25))).div(1.14).add(0.5);
    const res = vec2(640, 360);
    const pix = floor(dist.mul(res)).add(0.5).div(res);
    const ps = select(sec, pix, p);
    const inside = select(sec, select(ps.x.greaterThan(0).and(ps.x.lessThan(1)).and(ps.y.greaterThan(0)).and(ps.y.lessThan(1)), float(1), float(0)), float(1));

    const col = sceneTex.sample(ps).rgb.toVar();
    col.addAssign(bloomTex.sample(ps).rgb.mul(select(sec, float(0.5), float(1))));
    col.mulAssign(U.exposure.mul(select(sec, float(1.6), float(1))));

    // ruido: disparo (proporcional a la raiz de la senal) + lectura (constante)
    const seedBase = select(sec, floor(ps.mul(res)), floor(p.mul(vec2(1920, 1080))));
    const tq = floor(U.time.mul(30));
    const sd = seedBase.x.mul(12.9898).add(seedBase.y.mul(78.233)).add(tq.mul(37.719));
    const n1 = hash(sd).add(hash(sd.add(1.7))).add(hash(sd.add(3.1))).sub(1.5).mul(2);
    const n2 = hash(sd.add(5.3)).add(hash(sd.add(7.9))).add(hash(sd.add(9.4))).sub(1.5).mul(2);
    const shotK = U.grain.mul(select(sec, float(0.03), float(0.006)));
    const readK = U.grain.mul(select(sec, float(0.02), float(0.004)));
    const sigma = sqrt(col.max(0).mul(shotK)).add(readK);
    col.addAssign(sigma.mul(vec3(n1, n1.mul(0.85).add(n2.mul(0.15)), n1.mul(0.8).add(n2.mul(0.2)))));
    col.assign(col.max(0));

    // vineta (foto)
    const v = length(p.sub(0.5).mul(vec2(1.0, 0.75))).mul(1.6);
    col.mulAssign(float(1).sub(U.vignette.mul(pow(v, 2.4))).max(0));

    // tono
    const outc = fwdR(col).toVar();

    // camara de seguridad: casi monocromo, un poco verde, lineas de barrido
    const lumv = dot(outc, vec3(0.2126, 0.7152, 0.0722));
    const secCol = mix(vec3(lumv), outc, 0.2).mul(vec3(0.9, 1.05, 0.92));
    const scan = float(0.78).add(sin(ps.y.mul(360 * Math.PI)).abs().mul(0.22));
    const roll = smoothstep(0.0, 0.02, fract(p.y.sub(U.time.mul(0.07))).sub(0.5).abs()).mul(0.06).add(0.94);
    const secFinal = clamp(secCol.mul(scan).mul(roll), 0, 1).pow(vec3(0.9));
    outc.assign(select(sec, secFinal, outc));
    return vec4(outc.mul(inside), 1);
  })();

  return { U, post, bloomPass };
}
