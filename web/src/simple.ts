// Version de respaldo sin WebGPU ni WebGL: todo apagado + aporte de cada luz, sumados con canvas 2D.
export function startSimple(old: HTMLCanvasElement, base: string, keys: string[]) {
  const canvas = document.createElement('canvas');
  canvas.id = old.id; canvas.className = old.className;
  canvas.width = 1280; canvas.height = 720;
  old.replaceWith(canvas);
  const g = canvas.getContext('2d');
  if (!g) return;
  const load = (n: string) => new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = base + n; });
  const k = keys.map(() => ({ on: true, level: 1, val: 1 }));
  // reemplazo las filas para soltar los manejadores del modo completo
  document.querySelectorAll<HTMLElement>('#luces .luz').forEach((row) => {
    const fresh = row.cloneNode(true) as HTMLElement; row.replaceWith(fresh);
    const i = +fresh.dataset.i!;
    const cb = fresh.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    const rg = fresh.querySelector<HTMLInputElement>('input[type=range]')!;
    cb.addEventListener('change', () => { k[i].on = cb.checked; });
    rg.addEventListener('input', () => { k[i].level = +rg.value; });
  });
  const all = (on: boolean) => document.querySelectorAll<HTMLInputElement>('#luces input[type=checkbox]').forEach((cb, i) => { cb.checked = on; k[i].on = on; });
  for (const id of ['todas-off', 'todas-on']) {
    const b = document.getElementById(id)!; const f = b.cloneNode(true) as HTMLElement; b.replaceWith(f);
    f.addEventListener('click', () => all(id === 'todas-on'));
  }
  Promise.all([load('simple_apagado.jpg'), ...keys.map((key) => load(`simple_${key}.jpg`))]).then(([off, ...ls]) => {
    const draw = () => {
      g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
      g.drawImage(off, 0, 0, canvas.width, canvas.height);
      g.globalCompositeOperation = 'lighter';
      k.forEach((s, i) => {
        s.val += ((s.on ? 1 : 0) - s.val) * 0.12;
        let a = s.val * s.level;
        while (a > 0.001) { g.globalAlpha = Math.min(1, a); g.drawImage(ls[i], 0, 0, canvas.width, canvas.height); a -= 1; }
      });
      requestAnimationFrame(draw);
    };
    draw();
  }).catch(() => { /* sin imagenes no hay nada que mostrar */ });
}
