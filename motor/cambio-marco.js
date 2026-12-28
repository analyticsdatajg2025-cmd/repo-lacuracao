// Reglas del modo «cambio de marco» y de los repasos (I-19, 2026-12-28). Las usa auto/publica.yml
// (jobs «recetas», «dibujar» y «repasar») y se prueban en pruebas/cambio-marco.test.js.
//
// Por qué existe: el cambio de marco After Navidad tardó 1 h 40 min (lacuracao) y más de 2 h 30 min
// (efe) cuando lo normal eran 10-30 min. La caché de fotos estaba vencida, la tienda corta las
// descargas directas desde GitHub, el tope de nube era el de un día normal (1.500 por corrida), los
// repasos esperaban 4-15 min entre uno y otro aunque sí avanzaran, y había que lanzar corridas a mano,
// que chocaban con los repasos en la cola de GitHub. Con estas reglas el cambio de marco corre solo.
'use strict';

const TOPE_NORMAL = 1500;   // fotos por la nube en una corrida normal (I-15)
const TOPE_MAX = 20000;     // nunca más: la cuota gratis de Cloudflare es 100.000 consultas al día
const VENTANA_MARCO = 24 * 3600e3; // un cambio de marco que no se publicó en 24 h ya no se trata como tal
const PARTES_MARCO = 16;

const acotar = n => Math.min(TOPE_MAX, Math.max(TOPE_NORMAL, Math.ceil(n)));

// Tope de nube para redibujar todo el catálogo: ~1,1 foto por producto (los reintentos cuentan).
function topeCambioMarco(productos) {
  const n = Number(productos) || 0;
  return n > 0 ? acotar(n * 1.1) : TOPE_MAX;
}

// Tope de nube de un repaso: solo dibuja lo pendiente, ~1,3 foto por pendiente. Con pocos pendientes
// queda en el tope normal, así que un día normal no cambia.
function topeRepaso(pendientes) {
  return acotar((Number(pendientes) || 0) * 1.3);
}

const pendientesDe = e => (Number(e && e.atrasadas) || 0) + (Number(e && e.originales) || 0);
const corridas = h => (Array.isArray(h) ? h : (h && h.corridas) || []).filter(e => e && e.cuando);

// Espera antes del repaso n+1, en minutos. La espera solo sirve si la tienda cortó a la máquina y la
// corrida no avanzó: entonces conviene darle tiempo y pedir otra máquina. Si la corrida dibujó piezas
// nuevas (avanzó), esperar no aporta nada y solo atrasa (2026-12-28: 15 min de espera por repaso).
function esperaRepaso(n, entrada) {
  const avanzo = (Number(entrada && entrada.nuevas) || 0) > 0;
  if (avanzo) return 0;
  return Math.min(15, (Number(n) + 1) * 4);
}

// ¿La próxima corrida de esta receta es un cambio de marco? Sí si la receta trae `cambio_marco` (lo
// pone la nube al guardar un fondo distinto, nube/cambio-marco.js), es de las últimas 24 h y todavía no
// hay una corrida completa («Unir») publicada después. Devuelve { partes, tope } o null.
function modoMarco(receta, historial, ahoraMs = Date.now()) {
  const t = Date.parse(receta && receta.cambio_marco);
  if (!t || ahoraMs - t > VENTANA_MARCO || t > ahoraMs + 60e3) return null;
  const lista = corridas(historial);
  if (lista.some(e => e.paso === 'Unir' && Date.parse(e.cuando) > t)) return null;
  const ult = lista.find(e => e.paso === 'Unir') || lista[0] || {};
  const productos = Number(ult.productos) || Number(ult.leidos) || 0;
  return { partes: PARTES_MARCO, tope: topeCambioMarco(productos) };
}

module.exports = { topeCambioMarco, topeRepaso, esperaRepaso, modoMarco, pendientesDe, TOPE_NORMAL, TOPE_MAX, PARTES_MARCO };
