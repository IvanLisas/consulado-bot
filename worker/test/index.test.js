// node --test worker/test/index.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { analizar, clasificar, revisar, diferencia, ciclo } from "../src/index.js";

const BASE = (c) => `<html><head><title>Solicitar cita para alta en matrícula</title>
<script src="/scripts/jquery.js"></script></head><body><nav><button class="navbar-toggler">menú</button></nav>${c}</body></html>`;
const SIN = "<p>En este momento no hay citas disponibles. Los turnos serán habilitados próximamente.</p>";
const ABIERTA = "<p>Elija fecha</p>";
const ver = async (cuerpo) => clasificar(await analizar(BASE(cuerpo)), (await analizar(BASE(SIN))).huella);

// ---- detección ----
test("sin citas es NADA", async () => assert.equal(await ver(SIN), "NADA"));
test("espacios, mayúsculas y entidades no cambian nada", async () =>
  assert.equal(await ver("<p>En este momento  NO hay&nbsp;citas\n disponibles.  Los turnos serán habilitados próximamente.</p>"), "NADA"));
test("entidades con tildes", async () => {
  const r = await analizar("<html><title>matr&iacute;cula</title><p>no hay citas disponibles</p></html>");
  assert.ok(r.marcador && r.cartel_visible);
});
test("cartel borrado", async () => assert.equal(await ver(ABIERTA), "CITAS"));
test("cartel oculto (style)", async () => assert.equal(await ver(`<div style="display: none">${SIN}</div><p>x</p>`), "CITAS"));
test("cartel oculto (clase)", async () => assert.equal(await ver(`<div class="alert d-none">${SIN}</div>`), "CITAS"));
test("cartel oculto (atributo)", async () => assert.equal(await ver(`<div hidden>${SIN}</div>`), "CITAS"));
test("cartel oculto en un padre", async () => assert.equal(await ver(`<div style="visibility:hidden"><section><p>${SIN}</p></section></div>`), "CITAS"));
test("aparece formulario", async () => assert.equal(await ver(SIN + "<form><select><option>1</option></select></form>"), "CITAS"));
test("aparece input", async () => assert.equal(await ver(SIN + '<input type="text">'), "CITAS"));
test("captcha o calendario", async () => {
  assert.equal(await ver(SIN + '<div class="g-recaptcha"></div>'), "CITAS");
  assert.equal(await ver(SIN + '<div id="calendario"></div>'), "CITAS");
});
test("cartel con otro texto", async () => assert.equal(await ver("<p>Por el momento no existen turnos.</p>"), "CITAS"));
test("cambio menor es CAMBIO", async () => assert.equal(await ver(SIN + "<p>Aviso de feriado.</p>"), "CAMBIO"));
test("link nuevo es CAMBIO", async () => assert.equal(await ver(SIN + '<a href="/solicitud.html">Solicitar</a>'), "CAMBIO"));
test("script nuevo es CAMBIO", async () => assert.equal(await ver(SIN + "<script>cargarTurnos();</script>"), "CAMBIO"));
test("primera corrida sin baseline", async () => assert.equal(clasificar(await analizar(BASE(SIN)), null), "NADA"));
test("marcador", async () => {
  assert.ok((await analizar(BASE(SIN))).marcador);
  assert.ok(!(await analizar("<html><body>Access denied</body></html>")).marcador);
});
test("botón de menú no es campo", async () => assert.deepEqual((await analizar(BASE(SIN))).campos, []));
test("comentarios y scripts con < no rompen el parser", async () => {
  const r = await analizar(BASE(SIN + "<!-- <form> --><script>if (a<b && c>d) {}</script>"));
  assert.deepEqual(r.campos, []);
  assert.ok(r.cartel_visible);
});
test("diferencia() recorta lo común", () => {
  assert.deepEqual(diferencia("hola mundo cruel", "hola nuevo mundo cruel"), { antes: "", despues: "nuevo" });
  assert.deepEqual(diferencia("igual", "igual"), { antes: "", despues: "" });
});

// ---- flujo completo con KV y fetch simulados ----
// Los 30 s entre chequeos no deben demorar los tests.
const setTimeoutReal = globalThis.setTimeout;
globalThis.setTimeout = (f, _ms, ...a) => setTimeoutReal(f, 0, ...a);

function entorno() {
  const kv = new Map();
  return {
    kv,
    env: {
      TELEGRAM_TOKEN: "tok",
      TELEGRAM_CHAT_IDS: "111,222",
      STATE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) },
    },
  };
}
// `pagina` es una función para poder cambiar lo que devuelve el sitio entre chequeos.
function simular(pagina, enviados = []) {
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("telegram")) {
      const b = JSON.parse(opts.body);
      enviados.push({ chat: b.chat_id, texto: b.text });
      return { ok: true, status: 200 };
    }
    const html = typeof pagina === "function" ? pagina() : pagina;
    if (html === null) throw new Error("bloqueado");
    return { ok: true, status: 200, url: "https://x/cita-varios.html", text: async () => html };
  };
  return enviados;
}
const MIN = 60_000;
const estadoDe = (kv) => JSON.parse(kv.get("estado"));
const alertas = (out, chat = "111") => out.filter((x) => x.chat === chat && /ALERTA/.test(x.texto));

test("citas abiertas: una alerta por chequeo, a los dos, numeradas", async () => {
  const { env } = entorno();
  const out = simular(BASE(SIN));
  assert.equal(await revisar(env, { ahora: 0 }), "NADA");
  assert.deepEqual(out.map((x) => x.chat), ["111"]); // "sigo vivo" solo al admin
  out.length = 0;

  simular(BASE(ABIERTA), out);
  for (let t = 1; t <= 3; t++) await revisar(env, { ahora: t * 30_000 });
  assert.deepEqual(out.map((x) => x.chat), ["111", "222", "111", "222", "111", "222"]);
  assert.deepEqual(alertas(out).map((x) => Number(x.texto.match(/ALERTA (\d+)/)[1])), [1, 2, 3]);
  assert.match(out[0].texto, /HAY CITAS/);
  assert.match(out[0].texto, /\(\d\d:\d\d:\d\d\)/);
});

test("citas abiertas: 60 alertas cada 30 s y después una cada 5 min", async () => {
  const { env } = entorno();
  const out = simular(BASE(ABIERTA));
  for (let t = 1; t <= 70; t++) await revisar(env, { ahora: t * 30_000 });
  const nums = alertas(out).map((x) => Number(x.texto.match(/ALERTA (\d+)/)[1]));
  assert.equal(nums.length, 61); // 1..60 y el 70
  assert.deepEqual(nums.slice(-2), [60, 70]);
});

test("citas: si se cierran y vuelven a abrir, la numeración arranca de nuevo", async () => {
  const { env } = entorno();
  let abierta = true;
  const out = simular(() => BASE(abierta ? ABIERTA : SIN));
  for (let t = 1; t <= 3; t++) await revisar(env, { ahora: t * 30_000 });
  abierta = false;
  await revisar(env, { ahora: 4 * 30_000 }); // vuelve el cartel
  abierta = true;
  out.length = 0;
  await revisar(env, { ahora: 5 * 30_000 });
  assert.match(alertas(out)[0].texto, /ALERTA 1 /);
});

test("citas: si falla el envío no se pierde el número y se reintenta", async () => {
  const { env } = entorno();
  const out = simular(BASE(ABIERTA));
  const fetchOk = globalThis.fetch;
  globalThis.fetch = async (u, o) => (String(u).includes("telegram") ? { ok: false, status: 500 } : fetchOk(u, o));
  await revisar(env, { ahora: 30_000 });
  assert.equal(out.length, 0);
  globalThis.fetch = fetchOk;
  await revisar(env, { ahora: 60_000 });
  assert.match(alertas(out)[0].texto, /ALERTA 1 /);
});

test("el ciclo del cron hace 2 chequeos (cada 30 s) y comparten el estado", async () => {
  const { env } = entorno();
  const out = simular(BASE(ABIERTA));
  await ciclo(env);
  assert.deepEqual(alertas(out).map((x) => Number(x.texto.match(/ALERTA (\d+)/)[1])), [1, 2]);
  await ciclo(env);
  assert.deepEqual(alertas(out).map((x) => Number(x.texto.match(/ALERTA (\d+)/)[1])), [1, 2, 3, 4]);
});

test("cambio de página: ventana de 10 alertas 'N de 10', una por chequeo, y no se repite", async () => {
  const { env } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Aviso de feriado.</p>"), out);
  for (let t = 1; t <= 14; t++) await revisar(env, { ahora: t * 30_000 });
  const nums = alertas(out).map((x) => x.texto.match(/ALERTA (\d+) de 10/)?.[1]);
  assert.deepEqual(nums, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  assert.equal(out.length, 20); // 10 alertas x 2 destinatarios; la 11 no existe
});

test("cambio de página: el aviso dice qué texto cambió y queda en el historial", async () => {
  const { env, kv } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Las citas se habilitan hoy a las 11:00.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.match(out[0].texto, /Texto nuevo: «las citas se habilitan hoy a las 11:00\.»/);
  assert.match(out[0].texto, /Antes decía: «\(nada\)»/);
  const h = estadoDe(kv).historial.at(-1);
  assert.equal(h.tipo, "CAMBIO");
  assert.match(h.despues, /11:00/);
});

test("cambio: si la página cambia y vuelve, el segundo cambio reinicia la ventana", async () => {
  const { env, kv } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Aviso temporal.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.equal(estadoDe(kv).ventana.inicio, MIN);
  simular(BASE(SIN), out); // vuelve a lo de antes: es otro cambio
  await revisar(env, { ahora: 2 * MIN });
  const v = estadoDe(kv).ventana;
  assert.equal(v.inicio, 2 * MIN);
  assert.equal(v.enviadas, 1); // numeración reiniciada
});

test("cambio: si la página falla en plena ventana, las alertas siguen", async () => {
  const { env } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Aviso.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.equal(alertas(out).length, 1);
  simular(null, out);
  await revisar(env, { ahora: MIN + 30_000 });
  assert.equal(alertas(out).length, 2);
});

test("citas tienen prioridad sobre una ventana de cambio en curso", async () => {
  const { env, kv } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  simular(BASE(SIN + "<p>Aviso.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.ok(estadoDe(kv).ventana);
  simular(BASE(ABIERTA), out);
  await revisar(env, { ahora: MIN + 30_000 });
  assert.equal(estadoDe(kv).ventana, undefined);
  assert.match(alertas(out).at(-1).texto, /HAY CITAS/);
});

test("fallo: avisa solo al admin tras 4 chequeos, recordatorio y recuperación", async () => {
  const { env } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(null, out);
  for (let t = 1; t <= 3; t++) await revisar(env, { ahora: t * 30_000 });
  assert.equal(out.length, 0); // todavía no avisa
  await revisar(env, { ahora: 4 * 30_000 });
  assert.deepEqual(out.map((x) => x.chat), ["111"]);
  await revisar(env, { ahora: 5 * 30_000 });
  assert.equal(out.length, 1); // sin repetir
  await revisar(env, { ahora: 7 * 3600_000 });
  assert.equal(out.length, 2); // recordatorio
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 7 * 3600_000 + 30_000 });
  assert.match(out[2].texto, /volvió a leer/);
});

test("al disparar un aviso se guarda una copia completa de la página", async () => {
  const { env, kv } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  simular(BASE(SIN + "<p>Aviso nuevo.</p>"), out);
  await revisar(env, { ahora: MIN });
  simular(BASE(ABIERTA), out);
  await revisar(env, { ahora: 2 * MIN });
  await revisar(env, { ahora: 2 * MIN + 30_000 }); // la segunda alerta no duplica la copia
  const copias = [...kv.keys()].filter((k) => k.startsWith("copia:"));
  assert.equal(copias.length, 2);
  assert.ok(copias.some((k) => k.endsWith(":CAMBIO") && kv.get(k).includes("Aviso nuevo")));
  assert.ok(copias.some((k) => k.endsWith(":CITAS") && kv.get(k).includes("Elija fecha")));
});

test("historial: cada aviso queda con hora y motivo", async () => {
  const { env, kv } = entorno();
  const out = simular(BASE(SIN));
  await revisar(env, { ahora: 0 });
  simular(BASE(ABIERTA), out);
  await revisar(env, { ahora: MIN });
  await revisar(env, { ahora: MIN + 30_000 }); // segunda alerta: no duplica la entrada
  const h = estadoDe(kv).historial;
  assert.deepEqual(h.map((x) => x.tipo), ["LATIDO", "CITAS"]);
  assert.equal(h[1].cartel, false);
  assert.match(h[1].extracto, /elija fecha/);
  assert.equal(h[1].t, new Date(MIN).toISOString());
});
