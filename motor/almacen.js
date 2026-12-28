// Almacén de fotos por tienda (solución D, 2026-12-28): un cambio de marco no tiene que bajar ninguna foto.
//
// Por qué: el 2026-12-28 el cambio de marco After Navidad tardó más de 2 h porque casi todas las fotos se
// bajaron otra vez por la nube (la tienda corta las descargas directas desde GitHub). La caché anterior
// estaba partida por número de partes y por parte (fotos-<tienda>-16-3, fotos-<tienda>-4-1…): un repaso de 4
// partes nunca veía lo que bajó la corrida de 16, y cada foto vencía a los 30 días.
//
// Ahora hay UN almacén por repo de tienda con las fotos originales (mismo formato que la caché de
// motor/servidor.js: <sha1 de la URL>.img y .tipo). Lo restauran todas las partes y todos los repasos, sin
// importar en cuántas partes se repartan. Cada parte anota en .nuevas.txt lo que bajó; «unir» junta lo nuevo
// en el almacén y lo guarda para la próxima corrida. Una foto vive mientras su producto siga en el feed de la
// tienda (o se haya usado en los últimos 30 días): no vence por edad.
//
// Se descartó guardar la «capa de contenido» de cada pieza (todo menos el marco): en las recetas reales el
// marco va ENCIMA de la foto y DEBAJO de los textos (fondo.encima) y el logo puede recortar el marco
// (logo.delMarco), así que harían falta dos capas PNG con transparencia por producto (~10 veces más pesadas
// que la foto) y cualquier cambio del orden de capas las invalidaría. Con la foto original guardada el motor
// dibuja la pieza exactamente igual que siempre, sin red.
//
// Uso (lo llama auto/publica.yml):
//   node motor/almacen.js nuevas <caché de la parte> <carpeta de salida>
//        copia las fotos bajadas en esta parte (las de .nuevas.txt) para subirlas como artefacto
//   node motor/almacen.js unir <almacén> <carpeta con lo nuevo> [<copia del feed de la tienda> ...]
//        junta lo nuevo en el almacén y poda lo que ya no está en ningún feed y no se usó en 30 días
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USO_RECIENTE = 30 * 86400e3;
const clave = url => crypto.createHash('sha1').update(url).digest('hex');
const esClave = n => /^[0-9a-f]{40}$/.test(n);

// Lo que bajó una parte: las claves de .nuevas.txt que existen de verdad.
function nuevas(cache, salida) {
  fs.mkdirSync(salida, { recursive: true });
  let lista = [];
  try { lista = fs.readFileSync(path.join(cache, '.nuevas.txt'), 'utf8').split('\n').map(s => s.trim()).filter(esClave); } catch { /* nada nuevo */ }
  let n = 0;
  for (const k of new Set(lista)) {
    const img = path.join(cache, k + '.img'), tipo = path.join(cache, k + '.tipo');
    if (!fs.existsSync(img) || !fs.existsSync(tipo)) continue;
    fs.copyFileSync(img, path.join(salida, k + '.img')); fs.copyFileSync(tipo, path.join(salida, k + '.tipo')); n++;
  }
  return n;
}

// URLs de foto de las copias del feed de la tienda (mismo lector que el motor: app/js/feeds.js).
async function urlsDeFeeds(archivos) {
  if (!archivos.length) return null;
  const feeds = await import(path.join(__dirname, '..', 'app', 'js', 'feeds.js'));
  const urls = new Set();
  for (const f of archivos) {
    let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const p of feeds.parsear(txt)) if (p.image) urls.add(p.image);
  }
  return urls;
}

// Junta y poda. Sin copias del feed no se poda nada: nunca se borra sin saber qué sigue vigente.
async function unir(almacen, dirNuevas, archivosFeed = [], ahora = Date.now()) {
  fs.mkdirSync(almacen, { recursive: true });
  let agregadas = 0;
  for (const d of [].concat(dirNuevas)) {
    let nombres = []; try { nombres = fs.readdirSync(d); } catch { continue; }
    for (const n of nombres) {
      const m = /^([0-9a-f]{40})\.img$/.exec(n);
      if (!m || !fs.existsSync(path.join(d, m[1] + '.tipo'))) continue;
      fs.copyFileSync(path.join(d, n), path.join(almacen, n));
      fs.copyFileSync(path.join(d, m[1] + '.tipo'), path.join(almacen, m[1] + '.tipo'));
      agregadas++;
    }
  }
  const urls = await urlsDeFeeds(archivosFeed);
  const vigentes = urls ? new Set([...urls].map(clave)) : null;
  let podadas = 0, quedan = 0, bytes = 0;
  for (const n of fs.readdirSync(almacen)) {
    const m = /^([0-9a-f]{40})\.img$/.exec(n);
    if (!m) continue;
    const f = path.join(almacen, n), st = fs.statSync(f);
    if (vigentes && !vigentes.has(m[1]) && ahora - st.mtimeMs > USO_RECIENTE) {
      fs.rmSync(f, { force: true }); fs.rmSync(path.join(almacen, m[1] + '.tipo'), { force: true }); podadas++;
    } else { quedan++; bytes += st.size; }
  }
  fs.rmSync(path.join(almacen, '.nuevas.txt'), { force: true });
  return { agregadas, podadas, quedan, mb: Math.round(bytes / 1e5) / 10, podo: !!vigentes };
}

if (require.main === module) {
  const [orden, a, b, ...resto] = process.argv.slice(2);
  (async () => {
    if (orden === 'nuevas' && a && b) console.log(`Fotos nuevas de esta parte: ${nuevas(a, b)}`);
    else if (orden === 'unir' && a && b) {
      const r = await unir(a, b, resto);
      console.log(`Almacén de fotos: ${r.agregadas} nuevas, ${r.podadas} podadas, ${r.quedan} guardadas (${r.mb} MB)` + (r.podo ? '' : ' · sin copia del feed: no se podó'));
    } else { console.error('Uso: node motor/almacen.js nuevas <caché> <salida> | unir <almacén> <nuevas> [<feed> ...]'); process.exitCode = 1; }
  })().catch(e => { console.error('ERROR: ' + e.message); process.exitCode = 1; });
}
module.exports = { nuevas, unir, clave };
