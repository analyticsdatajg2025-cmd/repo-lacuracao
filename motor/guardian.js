// Guardián de precios (I-18, 2026-12-24): cada 15 min compara el feed publicado con el feed actual de la
// tienda. Si un producto cambió de precio, de precio anterior o de disponibilidad, o salió o entró al
// feed de la tienda, reescribe feed.csv en el momento con los datos de hoy:
//   - el producto que mantiene su precio conserva su pieza con marco;
//   - el que cambió de precio sale con la foto original de la tienda (su pieza vieja muestra otro precio);
//   - el agotado sale «out of stock», como lo manda la tienda, y el que ya no está en la tienda se quita.
// Después pide una corrida de «Feeds a Pages» para ese feed, que dibuja con marco solo lo que cambió.
// Así el feed nunca queda más de ~15 min detrás de la tienda, aunque la próxima hora programada sea en 8 h.
//
// No escribe historial.json: ahí cada corrida marca la hora que publicó, y una entrada del guardián haría
// creer a publica.yml que la hora programada ya salió. Lleva su propio log en docs/<slug>/guardian.json.
// Usa la misma lectura revisada que las corridas (motor/feed-ti.js): una copia más vieja que la última
// usada no se acepta, y entonces no toca nada.
//
// Uso (lo llama auto/guardian.yml): node motor/guardian.js [tienda/nombre ...]   (sin nombres: todas las recetas activas)
//   escribe en GITHUB_OUTPUT `cambiados=<slugs separados por espacio>`.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { leerUna, anterior, fecha } = require('./feed-ti.js');

const RAIZ = path.join(__dirname, '..');
const PAGES = path.resolve(process.env.PAGES_DIR || path.join(RAIZ, 'docs'));
const RECETAS = path.join(RAIZ, 'auto', 'recetas');
const COLS = ['id', 'title', 'description', 'availability', 'condition', 'price', 'sale_price', 'link', 'image_link',
  'additional_image_link', 'brand', 'google_product_category', 'product_type', 'custom_label_0', 'custom_label_1', 'custom_label_2',
  'custom_label_3', 'custom_label_4'];
const RUTA = /^[a-z][a-z0-9-]{1,39}\/[A-Za-z0-9][A-Za-z0-9_-]{1,59}$/;
const esc = v => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const leerJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
// Misma huella del precio que app/js/auto.js y motor/respaldo.js.
const huella = p => crypto.createHash('sha256').update(JSON.stringify([p.price, p.oldPrice])).digest('hex').slice(0, 16);
function raizPages(slug) {
  const r = String(process.env.PAGES_URL || '').replace(/\/+$/, '');
  if (r) return r + '/' + slug;
  const [o, n] = String(process.env.GITHUB_REPOSITORY || '/').split('/');
  return o && n ? `https://${o.toLowerCase()}.github.io/${n}/${slug}` : '';
}

// CSV simple (el que escribimos nosotros): comillas dobles, sin saltos de línea dentro de los campos.
function leerCsv(texto) {
  const lineas = texto.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const campos = l => { const out = []; let c = '', q = false; for (let i = 0; i < l.length; i++) { const ch = l[i];
    if (q) { if (ch === '"' && l[i + 1] === '"') { c += '"'; i++; } else if (ch === '"') q = false; else c += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { out.push(c); c = ''; } else c += ch; } out.push(c); return out; };
  const cab = campos(lineas[0] || '');
  return lineas.slice(1).map(l => { const v = campos(l); return Object.fromEntries(cab.map((k, i) => [k, v[i] ?? ''])); });
}
const clave = f => [f.price, f.sale_price, f.availability].join('|');

async function revisar(slug, feeds) {
  const receta = leerJson(path.join(RECETAS, slug + '.json'), null);
  if (!receta || !receta.feed_url || receta.activo === false) return null;
  const dir = path.join(PAGES, slug), archivo = path.join(dir, 'feed.csv');
  if (!fs.existsSync(archivo)) return null; // nunca se publicó: lo hace la primera corrida
  const log = leerJson(path.join(dir, 'guardian.json'), []);
  const anotar = e => fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify([{ cuando: new Date().toISOString(), ...e }, ...(Array.isArray(log) ? log : [])].slice(0, 200), null, 1));

  let copia;
  try { copia = await leerUna(receta.feed_url, anterior([slug])); }
  catch (e) { console.log(`::warning::${slug}: el guardián no aceptó la copia de la tienda (${e.message}); no se toca el feed`); return null; }
  const prods = feeds.parsear(copia.texto);
  const estado = leerJson(path.join(dir, 'estado.json'), {}).productos || {}, raiz = raizPages(slug);
  const nuevas = [], filas = new Map();
  let conMarco = 0;
  for (const p of prods) {
    if (!p.image || !(p.price?.v > 0) || !/^https?:\/\//.test(p.link || '')) continue;
    const { fila } = feeds.filaMeta(p);
    if (filas.has(fila.id)) continue;
    const v = estado[fila.id];
    if (raiz && v && v[1] && v[2] === huella(p)) { fila.image_link = raiz + '/img/' + v[1]; conMarco++; }
    else fila.image_link = p.image;
    filas.set(fila.id, fila); nuevas.push(fila);
  }
  if (nuevas.length < 50) { console.log(`::warning::${slug}: la tienda trae solo ${nuevas.length} productos; el guardián no toca el feed`); return null; }

  const publicado = new Map(leerCsv(fs.readFileSync(archivo, 'utf8')).map(f => [f.id, f]));
  const cambiaron = [], entraron = [], salieron = [];
  for (const [id, f] of filas) { const a = publicado.get(id); if (!a) entraron.push(id); else if (clave(a) !== clave(f)) cambiaron.push(id); }
  for (const id of publicado.keys()) if (!filas.has(id)) salieron.push(id);
  // Un feed que se vacía de golpe es un error de la tienda, no una rebaja: no se publica.
  if (salieron.length > publicado.size / 2) { console.log(`::warning::${slug}: saldrían ${salieron.length} de ${publicado.size} productos; el guardián no toca el feed`); return null; }

  const base = { ti_modificado: copia.lm ? new Date(copia.lm).toISOString() : '', ti_via: copia.via, productos: nuevas.length };
  if (!cambiaron.length && !entraron.length && !salieron.length) {
    console.log(`${slug}: al día con la tienda (${nuevas.length} productos, copia del ${fecha(copia.lm)})`);
    anotar({ ...base, cambios: 0 });
    return null;
  }
  fs.writeFileSync(archivo, '\uFEFF' + [COLS.join(','), ...nuevas.map(f => COLS.map(c => esc(f[c])).join(','))].join('\n') + '\n');
  const muestra = cambiaron.slice(0, 5).map(id => `${id}: ${clave(publicado.get(id))} → ${clave(filas.get(id))}`);
  console.log(`${slug}: ${cambiaron.length} con precio o stock distinto, ${entraron.length} nuevos, ${salieron.length} retirados. Feed reescrito (${conMarco} con marco, ${nuevas.length - conMarco} con foto original).`);
  for (const m of muestra) console.log('  ' + m);
  anotar({ ...base, cambios: cambiaron.length, entraron: entraron.length, salieron: salieron.length, con_marco: conMarco, muestra: cambiaron.slice(0, 20) });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `## ${slug}\n\n${cambiaron.length} con precio o stock distinto, ${entraron.length} nuevos, ${salieron.length} retirados. Copia de la tienda del ${fecha(copia.lm)}.\n\n` + muestra.map(m => '- ' + m).join('\n') + '\n');
  return slug;
}

(async () => {
  let slugs = process.argv.slice(2).filter(s => RUTA.test(s));
  if (!slugs.length) for (const t of fs.existsSync(RECETAS) ? fs.readdirSync(RECETAS, { withFileTypes: true }) : [])
    if (t.isDirectory()) for (const f of fs.readdirSync(path.join(RECETAS, t.name))) if (f.endsWith('.json')) slugs.push(t.name + '/' + f.slice(0, -5));
  const feeds = await import(path.join(RAIZ, 'app', 'js', 'feeds.js'));
  const cambiados = [];
  for (const s of slugs) { try { const r = await revisar(s, feeds); if (r) cambiados.push(r); } catch (e) { console.log(`::warning::${s}: ${e.message}`); } }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'cambiados=' + cambiados.join(' ') + '\n');
  console.log(cambiados.length ? 'Feeds reescritos: ' + cambiados.join(', ') : 'Ningún feed necesitó cambios');
})();
