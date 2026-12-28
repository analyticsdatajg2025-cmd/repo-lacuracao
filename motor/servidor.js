// Servidor mínimo del motor de feeds: lo levanta motor/publica.js dentro de GitHub Actions (nunca en una
// PC) para que auto.html dibuje las piezas en Chrome sin pantalla. Sirve las pantallas de app/, el proxy
// de feeds e imágenes de los sitios del grupo (no mandan CORS y sin él el lienzo no exporta) y las rutas
// /publicar/* de motor/publicar.js. Solo escucha en 127.0.0.1.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { publicar } = require('./publicar.js');

const PORT = Number(process.env.PORT) || 5192;
const APP = path.join(__dirname, '..', 'app');
const LOCAL = 'http://127.0.0.1:' + PORT;
// Mismo PERMITIDOS que nube/reglas.js.
const PERMITIDOS = ['lacuracao.pe', 'efe.com.pe', 'tiendasefe.com.pe', 'juntoz.com', 'motocorp.com.pe', 'efectiva.com.pe', 'juntozstgsrvproduction.blob.core.windows.net'];
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const SEGURO = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" };
// Solo para el simulacro local (pruebas/simulacro-cambio-marco.js): MOTOR_PRUEBA_LOCAL=1 deja pasar una tienda
// falsa en 127.0.0.1. Nunca vale dentro de GitHub Actions, aunque alguien la ponga en un workflow.
const PRUEBA_LOCAL = process.env.MOTOR_PRUEBA_LOCAL === '1' && !process.env.GITHUB_ACTIONS;
const permitido = u => {
  try {
    const x = new URL(u);
    if (PRUEBA_LOCAL && x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost')) return true;
    return /^https?:$/.test(x.protocol) && PERMITIDOS.some(d => x.hostname === d || x.hostname.endsWith('.' + d)); }
  catch { return false; }
};
const MAX_BYTES = 80e6;
// Baja una URL permitida. Un minuto para que responda; después, hasta 2 min para una imagen y 10
// para un feed (el de Juntoz pesa ~48 MB y tarda ~4 min).
// Nos presentamos como un navegador, no como un robot. No es un disfraz caprichoso: el WAF de
// lacuracao.pe corta en seco a las IP de datacenter que piden fotos con un User-Agent de programa,
// y entonces una maquina entera de Actions recibe 502 en TODAS las fotos y la parte se pierde
// (le paso a las partes 5 y 6 de la corrida 35827761529). El sistema que lleva dos meses corriendo
// usa exactamente estas tres cabeceras y baja con 48 hilos sin que lo frenen; las cabeceras
// *elaboradas* (sec-fetch-*, Referer inventado) son las que gatillan el WAF, asi que no se agregan.
const CABECERAS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'es-PE,es;q=0.9,en;q=0.8',
};
async function traer(destino) {
  const ctl = new AbortController();
  // Un feed grande puede tardar en empezar a responder mientras la tienda lo regenera (el de lacuracao
  // pasó los 60 s el 2026-11-12 y la corrida entera cayó): 4 min para feeds, 60 s para fotos.
  const espera = /\.(jpe?g|png|webp|gif)(\?|$)/i.test(destino) ? 60000 : 240000;
  let reloj = setTimeout(() => ctl.abort(new Error(`el sitio no respondió en ${espera / 1000} s`)), espera);
  try {
    // Redirecciones a mano: cada salto tiene que seguir dentro de PERMITIDOS.
    let r, url = destino;
    for (let salto = 0; ; salto++) {
      r = await fetch(url, { headers: CABECERAS, redirect: 'manual', signal: ctl.signal });
      if (r.status < 300 || r.status > 399) break;
      url = new URL(r.headers.get('location') || '', url).href;
      if (salto >= 4 || !permitido(url)) throw new Error('redirección fuera de los dominios permitidos');
    }
    const tipo = r.headers.get('content-type') || 'application/octet-stream';
    clearTimeout(reloj);
    reloj = setTimeout(() => ctl.abort(new Error('la descarga pasó el tiempo máximo')), tipo.startsWith('image/') ? 120000 : 600000);
    if (Number(r.headers.get('content-length')) > MAX_BYTES) throw new Error('archivo de más de 80 MB');
    const partes = []; let n = 0;
    for await (const p of r.body) { n += p.length; if (n > MAX_BYTES) throw new Error('archivo de más de 80 MB'); partes.push(p); }
    return { status: r.status, ok: r.ok, tipo, buf: Buffer.concat(partes) };
  } finally { clearTimeout(reloj); }
}

// Plan B para las fotos: algunas tiendas (su WAF) cortan a las IP de las máquinas de GitHub y entonces
// no se dibuja ni una pieza nueva (pasó días enteros con 0 nuevas). La nube del sistema (Cloudflare) sí
// tiene paso: si la foto falla directo, se pide por su /proxy. Tras varias fallas seguidas se va directo
// por la nube, para no pagar dos intentos por foto. Sin PROXY_NUBE todo sigue como antes.
const NUBE = /^https:\/\/[\w.-]+\/proxy$/.test(process.env.PROXY_NUBE || '') ? process.env.PROXY_NUBE : '';
let directasMalas = 0;
const esFoto = u => /\.(jpe?g|png|webp|gif)(\?|$)/i.test(u);
// Lo mismo para el feed: el 2026-11-12 una de las 8 partes recibió una página de error HTML de la tienda
// en vez del CSV (su WAF cortó esa máquina) y la corrida entera cayó. Si el feed no llega bien directo
// (error, o una página HTML donde va un CSV/TXT), se pide una vez por la nube.
const esPaginaHtml = buf => /^\s*(<!doctype html|<html|<head|<body|<HTML>)/i.test(buf.subarray(0, 300).toString('utf8'));
// Copia única del feed (I-18, 2026-12-24): el job «recetas» baja el feed una sola vez y lo revisa
// (motor/feed-ti.js); todas las partes leen esa misma copia. Así ninguna parte puede quedar con una
// versión distinta (vieja) que las demás. Si la copia no está, se baja como antes.
const FEEDS_LOCAL = process.env.FEEDS_LOCAL || '';
function feedLocal(destino) {
  if (!FEEDS_LOCAL) return null;
  try {
    const buf = fs.readFileSync(path.join(FEEDS_LOCAL, require('crypto').createHash('sha1').update(destino).digest('hex')));
    console.log(`  Feed: copia única de esta corrida (${buf.length} bytes)`);
    return { status: 200, ok: true, tipo: 'text/csv; charset=utf-8', buf };
  } catch { console.log('  Feed: no hay copia única para esta URL, se baja directo'); return null; }
}
async function traerFeed(destino) {
  const local = feedLocal(destino);
  if (local) return local;
  let motivo = '';
  try {
    const r = await traer(destino);
    if (r.ok && !esPaginaHtml(r.buf)) return r;
    motivo = r.ok ? 'la tienda devolvió una página HTML' : 'la tienda respondió ' + r.status;
  } catch (e) { motivo = e.message; }
  if (!NUBE) throw new Error(motivo);
  console.log(`  Feed directo falló (${motivo}): se pide por la nube`);
  // Con ?_= nadie en el camino (la caché de la tienda ni la de Cloudflare) puede devolver una copia guardada.
  const fresco = destino + (destino.includes('?') ? '&' : '?') + '_=' + Date.now();
  return traer(NUBE + '?url=' + encodeURIComponent(fresco));
}
// Caché de fotos originales en disco (I-13, 2026-11-16): en un cambio de marco se redibuja todo el
// catálogo, y bajar 17 mil fotos de golpe hizo que la tienda cortara las descargas. Con FOTOS_CACHE
// (lo restaura publica.yml con actions/cache, una carpeta por parte) cada foto se baja una sola vez y
// se reusa hasta 30 días; un cambio de marco ya casi no le pide nada a la tienda. La clave es la URL:
// Magento cambia el nombre del archivo cuando cambia la foto.
const crypto = require('crypto');
const CACHE = process.env.FOTOS_CACHE || '';
// Con el almacén de fotos por tienda (motor/almacen.js) la vida la decide si el producto sigue en el feed;
// el workflow sube este tope con FOTOS_VIDA_DIAS. Sin variable, 30 días desde el último uso, como antes.
const VIDA_CACHE = (Number(process.env.FOTOS_VIDA_DIAS) || 30) * 86400e3;
const enCache = u => path.join(CACHE, crypto.createHash('sha1').update(u).digest('hex'));
function leerCache(u) {
  if (!CACHE) return null;
  try {
    const f = enCache(u), st = fs.statSync(f + '.img');
    if (Date.now() - st.mtimeMs > VIDA_CACHE) return null;
    // Cada uso renueva la foto (2026-12-28): antes vencía a los 30 días de bajada aunque se usara a diario,
    // y el cambio de marco After Navidad encontró vencida casi toda la caché armada a mediados de noviembre
    // (15 de 1.111 fotos útiles en una parte). Lo que se sigue usando no vence; solo se poda lo que dejó de usarse.
    try { const ahora = new Date(); fs.utimesSync(f + '.img', ahora, ahora); fs.utimesSync(f + '.tipo', ahora, ahora); } catch { /* igual sirve */ }
    return { status: 200, ok: true, tipo: fs.readFileSync(f + '.tipo', 'utf8') || 'image/jpeg', buf: fs.readFileSync(f + '.img') };
  } catch { return null; }
}
function guardarCache(u, r) {
  if (!CACHE || !r.ok || !r.tipo.startsWith('image/') || !r.buf.length) return;
  try {
    fs.mkdirSync(CACHE, { recursive: true }); const f = enCache(u); fs.writeFileSync(f + '.img', r.buf); fs.writeFileSync(f + '.tipo', r.tipo);
    // Lista de las fotos bajadas en esta corrida: cada parte sube solo estas y «unir» las junta en el almacén.
    fs.appendFileSync(path.join(CACHE, '.nuevas.txt'), path.basename(f) + '\n');
  } catch { /* sin caché igual funciona */ }
}
const stats = { cache: 0, directo: 0, nube: 0 };

// Máquina lenta (I-11, 2026-11-15): a algunas IP de GitHub la tienda les entrega cada foto en ~4 s
// en vez de 0,1 s, sin llegar a fallar, y esa parte tarda 30+ min. Se mide cuánto tarda cada foto
// directa (promedio móvil); si pasa de 1,5 s se piden por la nube, y cada 40 fotos se vuelve a probar
// directo por si la tienda ya respondió normal.
const LENTA_MS = Number(process.env.FOTOS_LENTA_MS) || 1500;
let msDirecto = 0, msNube = 0, desdePrueba = 0, avisoLenta = false;
const media = (m, x) => m ? m * 0.8 + x * 0.2 : x;
async function medir(url, cual) {
  const t0 = Date.now(), r = await traer(url);
  if (cual === 'directo') msDirecto = media(msDirecto, Date.now() - t0); else msNube = media(msNube, Date.now() - t0);
  return r;
}
// Tope de la nube (I-15, 2026-11-16): la nube es el mismo Worker que la app, y el plan gratuito de
// Cloudflare da 100.000 consultas al día. Un cambio de marco con la tienda cortando mandó decenas de
// miles de fotos por ahí y agotó la cuota. Cada parte tiene un cupo (FOTOS_NUBE_MAX, lo reparte
// publica.yml: 1.500 por corrida entre todas las partes) y cada intento cuenta, salga bien o mal. Si la
// tienda también corta a la nube (5 fallas seguidas), se deja de usar en esta parte. Sin nube, la
// foto que falla directo la resuelve app/js/auto.js: pieza anterior si el precio es el mismo, o la foto
// original con el precio de hoy, y el repaso automático la vuelve a intentar desde otra máquina.
const NUBE_MAX = Number.isFinite(Number(process.env.FOTOS_NUBE_MAX)) && process.env.FOTOS_NUBE_MAX !== '' ? Number(process.env.FOTOS_NUBE_MAX) : 100;
let nubeUsadas = 0, nubeMalas = 0, avisoNube = '';
function nubeDisponible() {
  if (!NUBE) return false;
  const motivo = nubeUsadas >= NUBE_MAX ? `se usó el cupo de la nube (${NUBE_MAX} fotos)` : nubeMalas >= 5 ? 'la nube también falla (5 seguidas)' : '';
  if (motivo && !avisoNube) { avisoNube = motivo; console.log(`  Nube apagada en esta parte: ${motivo}. Sigue solo directo.`); }
  return !motivo;
}
async function traerFoto(destino) {
  if (!esFoto(destino)) return traerFeed(destino);
  const c = leerCache(destino);
  if (c) { stats.cache++; return c; }
  let r = null;
  const nube = nubeDisponible();
  const lenta = nube && msDirecto > LENTA_MS && (!msNube || msNube < msDirecto);
  const probar = ++desdePrueba >= 40;
  if (lenta && !avisoLenta) { avisoLenta = true; console.log(`  Fotos directas lentas (${Math.round(msDirecto)} ms c/u): se piden por la nube`); }
  // Directo siempre, salvo que la nube esté disponible y directo venga fallando o lento; cada 40 fotos
  // se vuelve a probar directo igual, por si la tienda ya soltó a esta máquina.
  if (!nube || probar || (directasMalas < 5 && !lenta)) {
    if (probar) desdePrueba = 0;
    try {
      const d = await medir(destino, 'directo');
      if (d.ok && d.tipo.startsWith('image/')) { directasMalas = 0; r = d; stats.directo++; }
      else if (!nube) r = d;
    } catch (e) { if (!nube) throw e; }
    if (!r || !r.ok) directasMalas++;
  }
  if ((!r || !r.ok) && nubeDisponible()) {
    nubeUsadas++;
    try {
      const n = await medir(NUBE + '?url=' + encodeURIComponent(destino), 'nube');
      if (n.ok && n.tipo.startsWith('image/')) { nubeMalas = 0; stats.nube++; r = n; } else { nubeMalas++; r = r || n; }
    } catch (e) { nubeMalas++; if (!r) throw e; }
  }
  if (!r) throw new Error('la foto no bajó directo y la nube no está disponible');
  guardarCache(destino, r);
  return r;
}
const resumenFotos = () => { if (stats.cache + stats.directo + stats.nube) console.log(`  Fotos: ${stats.cache} de la caché, ${stats.directo} directas, ${stats.nube} por la nube (${nubeUsadas} de ${NUBE_MAX} intentos de nube usados)`); };
process.on('exit', resumenFotos);
process.on('SIGTERM', () => process.exit(0)); // publica.js cierra el servidor así: que igual deje el resumen

async function proxy(req, res, destino) {
  if (!permitido(destino)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Dominio no permitido'); }
  try {
    const { status, tipo, buf } = await traerFoto(destino);
    res.writeHead(status, { ...SEGURO, 'Content-Type': tipo, 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('No se pudo leer: ' + e.message);
  }
}

function atender(req, res) {
  const u = new URL(req.url, 'http://x');
  const out = (code, d) => { if (res.headersSent) return; res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(d)); };
  if (u.pathname === '/proxy') return proxy(req, res, u.searchParams.get('url') || '');
  if (u.pathname.startsWith('/publicar/')) {
    // Escrituras solo desde la propia página (o de publica.js, que manda el mismo Origin).
    if (req.method !== 'GET' && req.headers.origin !== LOCAL && req.headers.origin !== 'http://localhost:' + PORT) return out(403, { error: 'Origen no permitido' });
    const cuerpo = max => new Promise((ok, mal) => {
      const partes = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > max) { mal(new Error('Archivo demasiado grande')); req.destroy(); } else partes.push(c); });
      req.on('end', () => ok(Buffer.concat(partes)));
      req.on('error', mal);
    });
    return publicar(req, res, u, { out, cuerpo }).catch(e => out(400, { error: e.message }));
  }
  const f = path.join(APP, decodeURIComponent(u.pathname === '/' ? '/auto.html' : u.pathname));
  const rel = path.relative(APP, f);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('No existe'); }
    res.writeHead(200, { 'Content-Type': TIPOS[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(d);
  });
}

http.createServer((req, res) => {
  try { atender(req, res); }
  catch { if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Petición inválida'); }
}).listen(PORT, '127.0.0.1', () => console.log('Motor de feeds en ' + LOCAL));
