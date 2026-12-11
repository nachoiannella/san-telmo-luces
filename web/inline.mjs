// Post-build: mete el JS y el CSS dentro de dist/index.html (las imagenes quedan como archivos).
import fs from 'fs';
import path from 'path';
const dist = process.argv[2] || 'dist';
let html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
html = html.replace(/<script type="module" crossorigin src="\.\/(assets\/[^"]+\.js)"><\/script>/, (_, f) => {
  const js = fs.readFileSync(path.join(dist, f), 'utf8').replace(/<\/script/gi, '<\\/script');
  return '';  // se agrega al final del body
}).replace(/<link rel="stylesheet" crossorigin href="\.\/(assets\/[^"]+\.css)">/, (_, f) =>
  `<style>\n${fs.readFileSync(path.join(dist, f), 'utf8')}\n</style>`);
const jsFile = fs.readdirSync(path.join(dist, 'assets')).find((f) => f.endsWith('.js'));
const js = fs.readFileSync(path.join(dist, 'assets', jsFile), 'utf8').replace(/<\/script/gi, '<\\/script');
html = html.replace('</body>', `<script type="module">\n${js}\n</script>\n</body>`);
fs.writeFileSync(path.join(dist, 'index.html'), html);
console.log('index.html', html.length, 'bytes');
