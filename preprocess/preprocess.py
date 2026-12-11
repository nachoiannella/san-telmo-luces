"""Preprocesa las imagenes de Gemini en capas de luz para la escena de San Telmo.

Pasos (tecnica del tweet de KanaWorks_AI):
  1. sRGB -> lineal, y luego a "HDR" con Reinhard reversible (K=0.97).
  2. Alinea cada imagen "apagada" con la base (phase_cross_correlation, upsample 50).
  3. Corrige el oscurecimiento global de cada edicion (mediana de base/off en zonas que no cambian).
  4. Capa L_k = max(base - off_k, 0); limpia motas con componentes conexas de poca energia.
  5. Placa ambiente D = max(P - sum L_i, 0).
  6. Calibra profundidad metrica (lente 35 mm, camara a 0.86 m) con los pixeles de la calzada.
  7. Normales a convencion estandar, albedo aproximado, rugosidad, emisores de luz.

Uso: python3 -I preprocess.py <carpeta_imagenes> <carpeta_salida>
"""
import json
import os
import sys

import cv2
import numpy as np
from skimage.registration import phase_cross_correlation

K = 0.97
OUT_W, OUT_H = 1920, 1080          # resolucion de las capas para la web
LOW_W, LOW_H = 320, 180            # resolucion de mapas de brillo difuso
FOCAL_MM, SENSOR_MM = 35.0, 36.0   # 35 mm sobre full frame
CAM_H = 0.86

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
dbg = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_debug")
os.makedirs(dbg, exist_ok=True)

LAYERS = [
    ("faroles", "01_off_faroles_pared_izquierda.jpeg"),
    ("colgante", "02_off_lampara_colgante.jpeg"),
    ("esquina", "03_off_farol_esquina.jpeg"),
    ("libreria", "04_off_libreria.jpeg"),
    ("ventanas", "05_off_ventanas_edificio.jpeg"),
    ("farolito", "08_off_farolito_balcon.jpeg"),
    ("fondo", "09_off_faroles_fondo.jpeg"),
]
# 10_off_farolito_arcos apaga el mismo farolito que 08 (solo cambia un poco el reflejo), asi que no suma capa.
NOSPILL = {"ventanas"}  # luces lejanas en altura: no derraman sobre la calle


def load(name):
    im = cv2.imread(os.path.join(src, name), cv2.IMREAD_COLOR)[:, :, ::-1]
    return im.astype(np.float32) / 255.0


def srgb_to_lin(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


def inv_reinhard(y):  # lineal [0,1] -> HDR
    y = np.clip(y, 0, 1)
    return y / (1.0 - K * y)


def reinhard(x):  # HDR -> lineal [0,1]
    return x / (1.0 + K * x)


def lum(x):
    return x[..., 0] * 0.2126 + x[..., 1] * 0.7152 + x[..., 2] * 0.0722


def save_srgb8(path, lin, quality=88):
    s = (lin_to_srgb(lin) * 255 + 0.5).astype(np.uint8)[:, :, ::-1]
    if path.endswith(".webp"):
        cv2.imwrite(path, s, [cv2.IMWRITE_WEBP_QUALITY, quality])
    elif path.endswith(".png"):
        cv2.imwrite(path, s)
    else:
        cv2.imwrite(path, s, [cv2.IMWRITE_JPEG_QUALITY, quality])


base_s = load("00_base.jpeg")
H, W = base_s.shape[:2]
base_lin = srgb_to_lin(base_s)
base_hdr = inv_reinhard(base_lin)
base_gray = lum(base_lin)

diffs = {}
fracs = {}
meta_layers = []
for key, fname in LAYERS:
    off_s = load(fname)
    off_lin = srgb_to_lin(off_s)
    # 2. alineacion subpixel sobre la luminancia (en raiz, para pesar menos las luces)
    shift, err, _ = phase_cross_correlation(np.sqrt(base_gray), np.sqrt(lum(off_lin)),
                                            upsample_factor=50, normalization=None)
    M = np.float32([[1, 0, shift[1]], [0, 1, shift[0]]])
    off_lin = cv2.warpAffine(off_lin, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    # 3. ganancia global: mediana de base/off donde no deberia cambiar
    d0 = np.abs(lum(base_lin) - lum(off_lin))
    valid = (off_lin.min(-1) > 0.003) & (base_lin.min(-1) > 0.003) & (lum(base_lin) < 0.85)
    thr = np.percentile(d0[valid], 70)
    stable = valid & (d0 <= thr)
    gain = np.ones(3, np.float32)
    for c in range(3):
        gain[c] = np.median(base_lin[..., c][stable] / off_lin[..., c][stable])
    gain = np.clip(gain, 0.85, 1.25)
    off_lin = np.clip(off_lin * gain, 0, 1)
    diffs[key] = np.maximum(base_hdr - inv_reinhard(off_lin), 0)
    # fraccion de luz que se pierde a escala ancha (resplandor en paredes y piso), con textura de la base
    bb = cv2.GaussianBlur(base_hdr, (0, 0), 14)
    bo = cv2.GaussianBlur(inv_reinhard(off_lin), (0, 0), 14)
    fracs[key] = np.clip(1 - bo / (bb + 1e-3), 0, 0.92)
    meta_layers.append({"key": key, "shift": [float(shift[0]), float(shift[1])], "gain": gain.tolist()})
    print(f"{key}: shift={np.round(shift, 3)} gain={gain.round(4)}")

# 4. Cada edicion de Gemini tambien re-dibuja un poco las otras luces (cambios de tono).
#    Un apagado real aparece en una sola imagen; la contaminacion aparece en varias a la vez.
#    Peso de exclusividad: caida propia frente a la mayor caida de las otras imagenes.
keys = [k for k, _ in LAYERS]
drops = {k: cv2.GaussianBlur(lum(diffs[k]), (0, 0), 2.5) for k in keys}
layers = {}
for key in keys:
    other = np.max(np.stack([drops[j] for j in keys if j != key]), 0)
    ratio = drops[key] / (drops[key] + other + 1e-4)
    w = np.clip((ratio - 0.55) / 0.25, 0, 1)
    w = w * w * (3 - 2 * w)
    L = diffs[key] * w[..., None]
    L[lum(L) < 0.003] = 0
    e = lum(L)
    mask = (e > 0.01).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    energy = np.bincount(lab.ravel(), weights=e.ravel(), minlength=n)
    total = energy[1:].sum() + 1e-9
    keep = np.zeros(n, bool)
    keep[1:] = (energy[1:] / total > 0.002) & (stats[1:, cv2.CC_STAT_AREA] > 80)
    km = keep[lab].astype(np.float32)
    km = cv2.dilate(km, np.ones((15, 15), np.uint8))
    km = cv2.GaussianBlur(km, (0, 0), 6)
    # resplandor ancho alrededor de los nucleos que quedaron
    fl = lum(fracs[key])
    fo = np.max(np.stack([lum(fracs[j]) for j in keys if j != key]), 0)
    wb = np.clip((fl / (fl + fo + 1e-3) - 0.6) / 0.25, 0, 1)
    core = keep[lab].astype(np.uint8)
    R = int(0.12 * W)
    dist = cv2.distanceTransform(1 - core, cv2.DIST_L2, 5)
    region = np.clip(1 - dist / R, 0, 1) ** 1.5
    broad = base_hdr * fracs[key] * (wb * region)[..., None]
    broad = np.minimum(broad, diffs[key] * 1.5 + 0.002)
    L = L * km[..., None] + broad * (1 - km)[..., None]
    layers[key] = L
    print(f"  {key}: componentes {keep.sum()}/{n-1}, energia {lum(L).sum():.0f}")

# 5. Lo que ninguna capa se llevo (restos de vidrio y reflejos donde las ediciones se pisan):
#    con todo apagado tiene que quedar el minimo de todas las imagenes apagadas. Reparto ese
#    resto entre las capas segun cuanto cae cada imagen en ese pixel.
dmax = np.max(np.stack([diffs[k] for k in keys]), 0)
resto = np.maximum(dmax - sum(layers.values()), 0)
rl = lum(resto)
rm = (rl > 0.01).astype(np.uint8)
rm = cv2.morphologyEx(rm, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
n, lab, stats, _ = cv2.connectedComponentsWithStats(rm, 8)
okc = np.zeros(n, bool)
okc[1:] = stats[1:, cv2.CC_STAT_AREA] > 40
rm = cv2.GaussianBlur(cv2.dilate(okc[lab].astype(np.float32), np.ones((7, 7), np.uint8)), (0, 0), 2)
resto = resto * np.clip(rm, 0, 1)[..., None]
pw = np.stack([drops[k] ** 4 for k in keys], 0) + 1e-12
pw /= pw.sum(0, keepdims=True)
for i, k in enumerate(keys):
    layers[k] = layers[k] + resto * pw[i][..., None]
print("resto repartido (energia):", float(lum(resto).sum()))

for _k in layers:
    _bad = ~np.isfinite(layers[_k])
    if _bad.any():
        print(f"  {_k}: {int(_bad.sum())} valores no finitos, los pongo en 0")
        layers[_k][_bad] = 0
Lsum = sum(layers.values())
D = np.maximum(base_hdr - Lsum, 0)
recon = reinhard(D + Lsum)
print("error de reconstruccion (lineal) medio:", float(np.abs(recon - base_lin).mean()))


def rs(img, w=OUT_W, h=OUT_H):
    return cv2.resize(img, (w, h), interpolation=cv2.INTER_AREA)


# Guardado. La placa D y las capas van en Reinhard (acotado) + curva sRGB en 8 bits.
save_srgb8(os.path.join(dst, "ambiente.webp"), reinhard(rs(D)), 90)
scales = {}
for key, L in layers.items():
    Lr = np.maximum(rs(L), 0)
    # factor para usar bien los 8 bits de cada capa
    nzv = Lr[lum(Lr) > 0.002]
    s = float(max(np.percentile(nzv, 98), 0.05)) if nzv.size else 1.0
    enc = reinhard(Lr / s)
    scales[key] = s
    save_srgb8(os.path.join(dst, f"luz_{key}.webp"), enc, 92)
    save_srgb8(os.path.join(dbg, f"luz_{key}.jpg"), np.clip((Lr / s) ** 0.5, 0, 1), 85)
save_srgb8(os.path.join(dbg, "ambiente_x4.jpg"), np.clip(reinhard(rs(D)) * 4, 0, 1), 85)

# Brillo difuso de cada capa (para iluminar la lluvia y la niebla): 3 capas por fila RGB, filas apiladas.
glow = []
for key, L in layers.items():
    g = cv2.resize(lum(L), (LOW_W * 2, LOW_H * 2), interpolation=cv2.INTER_AREA)
    g = cv2.GaussianBlur(g, (0, 0), 7)
    g = cv2.resize(g, (LOW_W, LOW_H), interpolation=cv2.INTER_AREA)
    glow.append(g)
glow = np.stack(glow, -1)
gscale = float(np.percentile(glow, 99.9))
glow = np.clip(glow / gscale, 0, 1) ** 0.5
nrows = (len(LAYERS) + 2) // 3
pack = np.zeros((LOW_H * nrows, LOW_W, 3), np.float32)
for i in range(len(LAYERS)):
    pack[(i // 3) * LOW_H:(i // 3 + 1) * LOW_H, :, i % 3] = glow[..., i]
cv2.imwrite(os.path.join(dst, "brillo.png"), (pack[:, :, ::-1] * 255 + 0.5).astype(np.uint8))

# ---- Profundidad metrica ----
dep = cv2.imread(os.path.join(src, "07_depth_map.jpeg"), cv2.IMREAD_GRAYSCALE).astype(np.float32) / 255
dep = cv2.medianBlur((dep * 255).astype(np.uint8), 5).astype(np.float32) / 255
f_px = FOCAL_MM / SENSOR_MM * W
# normales: R invertido en el mapa (R alto = mira a la izquierda). Paso a x der, y arriba, z hacia camara.
nm = load("06_normal_map.jpeg")
nx = 1 - 2 * nm[..., 0]
ny = 2 * nm[..., 1] - 1
nz = 2 * nm[..., 2] - 1
nl = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6
nx, ny, nz = nx / nl, ny / nl, nz / nl

# horizonte: fila donde convergen las lineas de la calle. Estimo con la calzada: normales hacia arriba.
rows = np.arange(H)[:, None].repeat(W, 1)
cols = np.arange(W)[None, :].repeat(H, 0)
ground = (ny > 0.45) & (cols > 0.39 * W) & (cols < 0.93 * W)  # calzada central
gr = rows[ground]
# Busco v0 (fila del horizonte) y a,b tales que 1/z = a*d + b, con z = h*f/(v - v0) en el piso.
best = None
for v0 in np.linspace(H * 0.58, H * 0.63, 26):
    sel = ground & (rows > v0 + 40)
    if sel.sum() < 5000:
        continue
    vv = rows[sel].astype(np.float64)
    zz = CAM_H * f_px / (vv - v0)
    disp = 1 / zz
    dd = dep[sel].astype(np.float64)
    A = np.stack([dd, np.ones_like(dd)], 1)
    coef, res, *_ = np.linalg.lstsq(A, disp, rcond=None)
    r = np.mean((A @ coef - disp) ** 2) / np.var(disp)
    if best is None or r < best[0]:
        best = (r, v0, coef)
r, v0, (a, b) = best
print(f"horizonte fila={v0:.1f} ({v0/H:.3f}), 1/z = {a:.4f}*d + {b:.4f}, residuo rel={r:.4f}")
# z para d=1 (lo mas cercano) y d=0 (cielo)
z_near = 1 / (a + b)
z_far = 1 / max(b, 1e-3) if b > 0 else 300.0
print(f"z(d=1)={z_near:.2f} m, z(d=0)={z_far:.1f} m")

nenc = np.stack([nx, ny, nz], -1) * 0.5 + 0.5
cv2.imwrite(os.path.join(dst, "normales.webp"), (rs(nenc, 1280, 720)[:, :, ::-1] * 255 + 0.5).astype(np.uint8),
            [cv2.IMWRITE_WEBP_QUALITY, 92])

# rugosidad: calzada y veredas mojadas (normales hacia arriba, debajo del horizonte) = 0.09
upness = np.clip((ny - 0.35) / 0.4, 0, 1) * (rows > v0 - 5)
rough = 0.6 - (0.6 - 0.09) * upness
rough = cv2.GaussianBlur(rough.astype(np.float32), (0, 0), 3)

# albedo aproximado (normalizo la iluminacion tipo retinex) en RGB, rugosidad en alfa
Y = lum(base_lin)
illum = cv2.GaussianBlur(Y, (0, 0), 25) + 0.01
alb = base_lin / illum[..., None] * 0.18
alb = np.clip(alb, 0, 1)
alb = 0.75 * alb + 0.25 * lum(alb)[..., None]
alb = np.clip(alb * 0.9 + 0.04, 0, 0.9)
save_srgb8(os.path.join(dst, "albedo.webp"), rs(alb, 1280, 720), 88)
# profundidad (R) y rugosidad (G) en un PNG sin alfa
dr = np.dstack([rs(dep, 960, 540), rs(rough.astype(np.float32), 960, 540), np.zeros((540, 960), np.float32)])
cv2.imwrite(os.path.join(dst, "profundidad.png"), (dr[:, :, ::-1] * 255 + 0.5).astype(np.uint8))


# ---- Emisores (marcados a mano sobre la base) y derrame de luz sintetico ----
# Las ediciones de Gemini apagan el vidrio de cada farol pero casi no oscurecen paredes ni piso.
# Para que apagar una luz se note, calculo con profundidad + normales cuanto ilumina cada farol
# (difusa + GGX, sombras de contacto en pantalla) y lo resto o sumo segun la intensidad.
EMIT = [  # capa, (u, v) del centro, color lineal, desplazamiento hacia la calle en metros, peso de dispersion
    (0, (0.1518, 0.2933), (1.0, 0.60, 0.28), 0.25, 2.2),
    (0, (0.2294, 0.4058), (1.0, 0.60, 0.28), 0.25, 2.2),
    (0, (0.2710, 0.4693), (1.0, 0.60, 0.28), 0.25, 2.2),
    (1, (0.5765, 0.2001), (1.0, 0.78, 0.50), 0.0, 2.2),
    (2, (0.8859, 0.4120), (1.0, 0.62, 0.30), 0.0, 2.2),
    (3, (0.9818, 0.5866), (1.0, 0.68, 0.38), 0.6, 2.2),
    (3, (0.9786, 0.6591), (1.0, 0.68, 0.38), 0.6, 2.2),
    (4, (0.5365, 0.0393), (1.0, 0.75, 0.45), 0.0, 0.6),
    (4, (0.5862, 0.0242), (1.0, 0.75, 0.45), 0.0, 0.6),
    (4, (0.5470, 0.3278), (1.0, 0.75, 0.45), 0.0, 0.6),
    (5, (0.7015, 0.4998), (1.0, 0.66, 0.34), 0.2, 1.8),
    (6, (0.3672, 0.5668), (1.0, 0.70, 0.40), 0.0, 1.2),
    (6, (0.5203, 0.5768), (1.0, 0.70, 0.40), 0.0, 1.2),
    (6, (0.4519, 0.5699), (1.0, 0.70, 0.40), 0.0, 0.8),
    (6, (0.4371, 0.5673), (1.0, 0.70, 0.40), 0.0, 0.8),
]
SW, SH = 960, 540
f_s = f_px * SW / W
dep_s = cv2.resize(dep, (SW, SH), interpolation=cv2.INTER_AREA)
z_s = 1 / (a * dep_s + b)
uu, vv = np.meshgrid(np.arange(SW) + 0.5, np.arange(SH) + 0.5)
P = np.stack([(uu - SW / 2) / f_s * z_s, -(vv - SH / 2) / f_s * z_s, -z_s], -1).astype(np.float32)
Ns = np.stack([cv2.resize(c, (SW, SH), interpolation=cv2.INTER_AREA) for c in (nx, ny, nz)], -1)
Ns /= np.linalg.norm(Ns, axis=-1, keepdims=True) + 1e-6
alb_s = cv2.resize(alb, (SW, SH), interpolation=cv2.INTER_AREA)
rough_s = cv2.resize(rough, (SW, SH), interpolation=cv2.INTER_AREA)
D_s = cv2.resize(D, (SW, SH), interpolation=cv2.INTER_AREA)
V = -P / (np.linalg.norm(P, axis=-1, keepdims=True) + 1e-6)


def dot(x, y):
    return np.sum(x * y, -1)


def shade(Lpos, steps=18):
    l = Lpos[None, None, :] - P
    dist = np.linalg.norm(l, axis=-1) + 1e-6
    Ld = l / dist[..., None]
    ndl = np.clip(dot(Ns, Ld), 0, 1)
    Hh = Ld + V
    Hh /= np.linalg.norm(Hh, axis=-1, keepdims=True) + 1e-6
    ndh = np.clip(dot(Ns, Hh), 0, 1)
    ldh = np.clip(dot(Ld, Hh), 0.05, 1)
    al = np.maximum(rough_s ** 2, 0.004)
    Dg = al ** 2 / (np.pi * (ndh ** 2 * (al ** 2 - 1) + 1) ** 2)
    F = 0.04 + 0.96 * (1 - ldh) ** 5
    spec = Dg * F / (4 * ldh ** 2)
    atten = 1 / (dist ** 2 + 0.3)
    # sombras de contacto: marcho en pantalla del punto a la luz
    vis = np.ones_like(dist)
    for i in range(1, steps + 1):
        t = i / (steps + 1) * 0.85
        Q = P + l * t
        qz = -Q[..., 2]
        qu = Q[..., 0] / qz * f_s + SW / 2
        qv = -Q[..., 1] / qz * f_s + SH / 2
        inside = (qu >= 0) & (qu < SW - 1) & (qv >= 0) & (qv < SH - 1)
        sz = z_s[np.clip(qv.astype(int), 0, SH - 1), np.clip(qu.astype(int), 0, SW - 1)]
        occ = inside & (qz > sz + 0.08) & (qz < sz + 1.2)
        vis = np.where(occ, vis * 0.25, vis)
    col = (alb_s / np.pi * ndl[..., None] + spec[..., None] * ndl[..., None]) * (atten * vis)[..., None]
    return col


spill = [np.zeros((SH, SW, 3), np.float32) for _ in LAYERS]
emitters = []
for li, (u, v), c, push, wsc in EMIT:
    px, py = int(u * W), int(v * H)
    dv = float(np.median(dep[py - 4:py + 5, px - 4:px + 5]))
    z = 1 / (a * dv + b) - push
    pos = np.array([(px - W / 2) / f_px * z, -(py - H / 2) / f_px * z, -z], np.float32)
    if LAYERS[li][0] not in NOSPILL:
        spill[li] += shade(pos) * np.array(c, np.float32)
    emitters.append({"layer": li, "uv": [u, v], "pos": pos.tolist(), "color": list(c), "w": wsc})
    print("emisor", LAYERS[li][0], (u, v), np.round(pos, 2))

spill_scales = {}
spill_raw = {}
for li, (key, _) in enumerate(LAYERS):
    S = spill[li]
    sl = lum(S)
    if sl.max() <= 0:
        spill_scales[key] = 0.0
        S8 = np.zeros((SH, SW, 3), np.float32)
        S = S8
    else:
        top = sl > np.percentile(sl, 97)
        ratio = sl[top] / (lum(D_s)[top] + 1e-3)
        gainS = 0.7 / max(np.percentile(ratio, 75), 1e-6)
        S = np.minimum(S * gainS, D_s * 0.82)
        nzs = S[lum(S) > 0.001]
        sc = float(max(np.percentile(nzs, 99), 0.02)) if nzs.size else 1.0
        S8 = reinhard(S / sc)
        spill_scales[key] = sc
        save_srgb8(os.path.join(dbg, f"derrame_{key}.jpg"), S8 ** 0.5, 85)
    spill_raw[li] = S
    spill[li] = S8
atlas = np.concatenate(spill, 0)  # 960 x (540 * capas)
save_srgb8(os.path.join(dst, "derrame.webp"), atlas, 90)

# ---- Modo simple (sin WebGL): todo apagado + aporte de cada luz en sRGB, para sumar con canvas 2D ----
Ss = [cv2.resize(spill_raw[i], (1280, 720), interpolation=cv2.INTER_LINEAR) for i in range(len(LAYERS))]
Ds = rs(D, 1280, 720)
Ls = [rs(layers[k], 1280, 720) for k, _ in LAYERS]
def comp_s(kk):
    o = Ds.copy()
    for i in range(len(LAYERS)):
        o += kk[i] * Ls[i] + (kk[i] - 1) * Ss[i]
    return lin_to_srgb(reinhard(np.maximum(o, Ds * 0.08)))
NL = len(LAYERS)
full = comp_s([1] * NL)
off_all = comp_s([0] * NL)
cv2.imwrite(os.path.join(dst, "simple_apagado.jpg"), (off_all[:, :, ::-1] * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 86])
for i, (k, _) in enumerate(LAYERS):
    kk = [1] * NL; kk[i] = 0
    delta = np.clip(full - comp_s(kk), 0, 1)
    cv2.imwrite(os.path.join(dst, f"simple_{k}.jpg"), (delta[:, :, ::-1] * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 86])

meta = {
    "size": [OUT_W, OUT_H],
    "K": K,
    "layers": [{"key": k, "scale": scales[k], **{kk: v for kk, v in m.items() if kk != "key"}}
               for (k, _), m in zip(LAYERS, meta_layers)],
    "glowScale": gscale,
    "depth": {"a": float(a), "b": float(b), "horizon": float(v0 / H)},
    "camera": {"focal_mm": FOCAL_MM, "sensor_mm": SENSOR_MM, "height": CAM_H,
               "fovY_deg": float(np.degrees(2 * np.arctan(H / 2 / f_px)))},
    "emitters": emitters,
    "spill": {"size": [SW, SH], "scales": [spill_scales[k] for k, _ in LAYERS]},
}
with open(os.path.join(dst, "escena.json"), "w") as fh:
    json.dump(meta, fh, indent=1)
print("listo")
