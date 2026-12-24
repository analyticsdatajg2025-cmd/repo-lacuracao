// Una sola lectura del feed de la tienda por corrida (I-18, 2026-12-24).
// Antes cada parte de «dibujar» bajaba el feed por su cuenta. El 2026-12-24 a las 02:00 la parte 14 de 16
// de efe recibió un 503, lo bajó por la nube y le llegó una copia de días atrás: 28 productos salieron
// con precios del 18-20 dic (uno, S/ 899 en vez de S/ 999) y Meta los tomó. Ahora el feed se baja UNA vez
// en el job «recetas», se revisa y las partes usan esa misma copia (FEEDS_LOCAL en motor/servidor.js).
//
// Revisiones antes de aceptar una copia:
//   1. Que sea un feed: respuesta 200, no una página HTML, al menos 50 filas.
//   2. Que no venga de una caché: cada pedido lleva ?_=<hora> para que ningún intermediario (la caché de
//      la tienda, de un año, ni la de Cloudflare) devuelva una copia guardada.
//   3. Que no sea más vieja que la última aceptada: si trae Last-Modified anterior al de la corrida pasada
//      (o no trae fecha y no se puede comparar) se reintenta, y si sigue así el feed NO se publica en esta
//      corrida (queda el anterior, que es más nuevo). Nunca se publica un feed vacío ni más viejo.
//   4. Que no se haya encogido de golpe: menos de la mitad de las filas de la corrida pasada se reintenta.
//
// Uso (lo llama auto/publica.yml): node motor/feed-ti.js <carpeta de salida>
//   entrada: FEEDS (JSON [{slug, de}]) y MATRIZ (JSON) en el entorno; recetas en auto/recetas/,
//            historial en docs/<slug>/historial.json.
//   salida:  <carpeta>/<sha1 de la URL> (el feed tal cual), <carpeta>/ti.json (de dónde salió cada uno) y
//            matriz/feeds sin los feeds rechazados en GITHUB_OUTPUT.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RAIZ = path.join(__dirname, '..');
const CABECERAS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'es-PE,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
};
const NUBE = /^https:\/\/[\w.-]+\/proxy$/.test(process.env.PROXY_NUBE || '') ? process.env.PROXY_NUBE : '';
const INTENTOS = 3;
const ESPERA_MS = Number(process.env.FEED_ESPERA_MS) || 30000;
const MIN_FILAS = 50;

const claveFeed = url => crypto.createHash('sha1').update(url).digest('hex');
const leerJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const dormir = ms => new Promise(r => setTimeout(r, ms));
const esHtml = t => /^\s*(<!doctype html|<html|<head|<body)/i.test(t.slice(0, 300));
const sinCache = url => url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
// Filas de datos: líneas no vacías que no son comentario (el de Meta trae «# ref_...» arriba) menos la cabecera.
const filas = t => Math.max(0, t.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')).length - 1);

async function bajar(url, via) {
  const destino = via === 'nube' ? NUBE + '?url=' + encodeURIComponent(sinCache(url)) : sinCache(url);
  const r = await fetch(destino, { headers: CABECERAS, cache: 'no-store', signal: AbortSignal.timeout(600e3) });
  const texto = await r.text();
  if (!r.ok) throw new Error(`respondió ${r.status}`);
  if (esHtml(texto)) throw new Error('devolvió una página HTML');
  const lm = Date.parse(r.headers.get('last-modified') || '') || 0;
  return { texto, lm, filas: filas(texto), via };
}

// La última copia aceptada de esta URL, según el historial de los feeds que la usan.
function anterior(slugs) {
  let lm = 0, n = 0;
  for (const slug of slugs) {
    const h = leerJson(path.join(RAIZ, 'docs', slug, 'historial.json'), []);
    const lista = (Array.isArray(h) ? h : h.corridas || []).filter(e => e && e.paso === 'Unir');
    if (lista[0]) n = Math.max(n, Number(lista[0].leidos) || 0);
    const conFecha = lista.find(e => e.ti_modificado);
    if (conFecha) lm = Math.max(lm, Date.parse(conFecha.ti_modificado) || 0);
    // El guardián de precios (motor/guardian.js) también anota la copia que usó.
    const g = leerJson(path.join(RAIZ, 'docs', slug, 'guardian.json'), []);
    const gu = Array.isArray(g) ? g.find(e => e && e.ti_modificado) : null;
    if (gu) lm = Math.max(lm, Date.parse(gu.ti_modificado) || 0);
  }
  return { lm, n };
}

const fecha = ms => ms ? new Date(ms - 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') + ' (Lima)' : 'sin fecha';

async function leerUna(url, prev) {
  const motivos = [];
  for (let i = 1; i <= INTENTOS; i++) {
    for (const via of NUBE ? ['directo', 'nube'] : ['directo']) {
      let c;
      try { c = await bajar(url, via); }
      catch (e) { motivos.push(`${via}: ${e.message}`); console.log(`  intento ${i}, ${via}: ${e.message}`); continue; }
      if (c.filas < MIN_FILAS) { motivos.push(`${via}: solo ${c.filas} filas`); console.log(`  intento ${i}, ${via}: solo ${c.filas} filas`); continue; }
      if (prev.lm && c.lm && c.lm < prev.lm) {
        motivos.push(`${via}: copia del ${fecha(c.lm)}, más vieja que la usada antes (${fecha(prev.lm)})`);
        console.log(`  intento ${i}, ${via}: copia VIEJA (${fecha(c.lm)} < ${fecha(prev.lm)})`); continue;
      }
      if (prev.n && c.filas < prev.n / 2) {
        motivos.push(`${via}: ${c.filas} filas, menos de la mitad de las ${prev.n} de la corrida pasada`);
        console.log(`  intento ${i}, ${via}: se encogió de ${prev.n} a ${c.filas} filas`); continue;
      }
      if (!c.lm && prev.lm) {
        motivos.push(`${via}: la respuesta no dice de cuándo es y no se puede comparar con la usada antes (${fecha(prev.lm)})`);
        console.log(`  intento ${i}, ${via}: sin Last-Modified, no se acepta a ciegas`); continue;
      }
      if (!c.lm) console.log(`  ${via}: la respuesta no trae Last-Modified (primera corrida con revisión); se acepta por filas (${c.filas})`);
      return c;
    }
    if (i < INTENTOS) { console.log(`  reintento en ${ESPERA_MS / 1000} s`); await dormir(ESPERA_MS); }
  }
  throw new Error(motivos.slice(-3).join(' · ') || 'no se pudo bajar');
}

async function main() {
  const salida = path.resolve(process.argv[2] || 'feeds-ti');
  fs.mkdirSync(salida, { recursive: true });
  const feeds = JSON.parse(process.env.FEEDS || '[]');
  let matriz = JSON.parse(process.env.MATRIZ || '[]');
  const porUrl = new Map();
  for (const f of feeds) {
    const r = leerJson(path.join(RAIZ, 'auto', 'recetas', f.slug + '.json'), null);
    if (!r || !r.feed_url) continue;
    if (!porUrl.has(r.feed_url)) porUrl.set(r.feed_url, []);
    porUrl.get(r.feed_url).push(f.slug);
  }
  const ti = {}, rechazados = new Set();
  for (const [url, slugs] of porUrl) {
    console.log(`Feed ${url} (para ${slugs.join(', ')})`);
    try {
      const c = await leerUna(url, anterior(slugs));
      fs.writeFileSync(path.join(salida, claveFeed(url)), c.texto);
      ti[url] = { via: c.via, filas: c.filas, modificado: c.lm ? new Date(c.lm).toISOString() : '', leido: new Date().toISOString() };
      console.log(`  OK: ${c.filas} filas, ${c.via}, modificado ${fecha(c.lm)}`);
    } catch (e) {
      console.log(`::warning::${slugs.join(', ')}: no se publica en esta corrida, el feed de la tienda no pasó la revisión (${e.message}). Queda el feed anterior.`);
      for (const s of slugs) rechazados.add(s);
    }
  }
  fs.writeFileSync(path.join(salida, 'ti.json'), JSON.stringify(ti, null, 1));
  const quedan = feeds.filter(f => !rechazados.has(f.slug));
  matriz = matriz.filter(m => !rechazados.has(m.slug));
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'matriz=' + JSON.stringify(matriz) + '\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'feeds=' + JSON.stringify(quedan) + '\n');
  }
  console.log(`${quedan.length} de ${feeds.length} feeds siguen a dibujar`);
}

if (require.main === module) main().catch(e => { console.error('ERROR: ' + e.message); process.exitCode = 1; });
module.exports = { claveFeed, leerUna, anterior, fecha };
