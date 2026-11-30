// node --test worker/test
import test from "node:test";
import assert from "node:assert/strict";
import { analizar, clasificar, revisar, diferencia } from "../src/index.js";

const BASE = (c) => `<html><head><title>Solicitar cita para alta en matrícula</title>
<script src="/scripts/jquery.js"></script></head><body><nav><button class="navbar-toggler">menú</button></nav>${c}</body></html>`;
const SIN = "<p>En este momento no hay citas disponibles. Los turnos serán habilitados próximamente.</p>";
const ver = async (cuerpo) => clasificar(await analizar(BASE(cuerpo)), (await analizar(BASE(SIN))).huella);

test("sin citas es NADA", async () => assert.equal(await ver(SIN), "NADA"));
test("espacios, mayúsculas y entidades no cambian nada", async () =>
  assert.equal(await ver("<p>En este momento  NO hay&nbsp;citas\n disponibles.  Los turnos serán habilitados próximamente.</p>"), "NADA"));
test("entidades con tildes", async () => {
  const r = await analizar("<html><title>matr&iacute;cula</title><p>no hay citas disponibles</p></html>");
  assert.ok(r.marcador && r.cartel_visible);
});
test("cartel borrado", async () => assert.equal(await ver("<p>Elija fecha</p>"), "CITAS"));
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

// ---- flujo completo con KV y fetch simulados ----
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
function simular(html, enviados, { falla = false } = {}) {
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("telegram")) {
      const b = JSON.parse(opts.body);
      enviados.push([b.chat_id, b.text.slice(0, 12)]);
      return { ok: true, status: 200 };
    }
    if (falla) throw new Error("bloqueado");
    return { ok: true, status: 200, url: "https://x/cita-varios.html", text: async () => html };
  };
}
const MIN = 60_000;

// Los 30 s entre alertas no deben demorar los tests.
const setTimeoutReal = globalThis.setTimeout;
globalThis.setTimeout = (f, _ms, ...a) => setTimeoutReal(f, 0, ...a);

test("flujo: citas abren ventana de 10 alertas (2 por corrida), después repite cada 5 min", async () => {
  const { env } = entorno();
  const out = [];
  simular(BASE(SIN), out);
  assert.equal(await revisar(env, { ahora: 0 }), "NADA");
  assert.deepEqual(out.map((x) => x[0]), ["111"]); // "sigo vivo" solo al admin
  out.length = 0;

  simular(BASE("<p>Elija fecha</p>"), out);
  await revisar(env, { ahora: 1 * MIN });
  assert.deepEqual(out.map((x) => x[0]), ["111", "222", "111", "222"]); // alertas 1 y 2, a los dos
  for (const t of [2, 3, 4, 5]) await revisar(env, { ahora: t * MIN });
  assert.equal(out.length, 20); // 10 alertas x 2 destinatarios
  await revisar(env, { ahora: 6 * MIN });
  assert.equal(out.length, 22); // ventana terminada: vuelve el aviso único cada 5 min
  await revisar(env, { ahora: 7 * MIN });
  assert.equal(out.length, 22);
});

test("flujo: las alertas dicen 'N de 10' en orden", async () => {
  const { env } = entorno();
  const textos = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("telegram")) {
      const b = JSON.parse(opts.body);
      if (b.chat_id === "111") textos.push(b.text);
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200, url: "https://x/cita-varios.html", text: async () => BASE("<p>Elija fecha</p>") };
  };
  for (let t = 1; t <= 6; t++) await revisar(env, { ahora: t * MIN });
  const nums = textos.map((t) => Number(t.match(/ALERTA (\d+) de 10/)?.[1])).filter(Boolean);
  assert.deepEqual(nums, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.match(textos[0], /\(\d\d:\d\d:\d\d\)/); // hora
  assert.match(textos[0], /puede haber citas/);
});

test("flujo: si la página falla en plena ventana, las alertas siguen", async () => {
  const { env } = entorno();
  const out = [];
  simular(BASE("<p>Elija fecha</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.equal(out.length, 4);
  simular("", out, { falla: true });
  await revisar(env, { ahora: 2 * MIN });
  assert.equal(out.length, 8);
});

test("flujo: fallo avisa solo al admin tras 3 corridas, recordatorio y recuperación", async () => {
  const { env } = entorno();
  const out = [];
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular("", out, { falla: true });
  const orig = globalThis.setTimeout; globalThis.setTimeout = (f) => orig(f, 0);
  await revisar(env, { ahora: 1 * MIN });
  await revisar(env, { ahora: 2 * MIN });
  assert.equal(out.length, 0); // todavía no avisa
  await revisar(env, { ahora: 3 * MIN });
  assert.deepEqual(out.map((x) => x[0]), ["111"]);
  await revisar(env, { ahora: 4 * MIN });
  assert.equal(out.length, 1); // sin repetir
  await revisar(env, { ahora: 3 * MIN + 7 * 3600_000 });
  assert.equal(out.length, 2); // recordatorio
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 3 * MIN + 7 * 3600_000 + MIN });
  assert.equal(out[2][1], "✅ El bot vol");
  globalThis.setTimeout = orig;
});

test("flujo: cada aviso queda en el historial con el motivo", async () => {
  const { env, kv } = entorno();
  const out = [];
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 0 });
  simular(BASE("<p>Elija fecha</p>"), out);
  await revisar(env, { ahora: MIN });
  const h = JSON.parse(kv.get("estado")).historial;
  assert.deepEqual(h.map((x) => x.tipo), ["LATIDO", "CITAS"]);
  assert.equal(h[1].cartel, false);
  assert.match(h[1].extracto, /elija fecha/);
  assert.equal(h[1].t, new Date(MIN).toISOString());
});

test("flujo: el aviso de cambio dice qué texto cambió", async () => {
  const { env, kv } = entorno();
  const mensajes = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("telegram")) { mensajes.push(JSON.parse(opts.body).text); return { ok: true, status: 200 }; }
    return { ok: true, status: 200, url: "https://x/cita-varios.html", text: async () => pagina };
  };
  let pagina = BASE(SIN);
  await revisar(env, { ahora: 0 });
  pagina = BASE(SIN + "<p>Las citas se habilitan hoy a las 11:00.</p>");
  mensajes.length = 0;
  await revisar(env, { ahora: MIN });
  assert.match(mensajes[0], /Texto nuevo: «las citas se habilitan hoy a las 11:00\.»/);
  assert.match(mensajes[0], /Antes decía: «\(nada\)»/);
  const h = JSON.parse(kv.get("estado")).historial.at(-1);
  assert.equal(h.tipo, "CAMBIO");
  assert.match(h.despues, /11:00/);
});

test("diferencia() recorta lo común", () => {
  assert.deepEqual(diferencia("hola mundo cruel", "hola nuevo mundo cruel"), { antes: "", despues: "nuevo" });
  assert.deepEqual(diferencia("igual", "igual"), { antes: "", despues: "" });
});

test("flujo: un cambio abre UNA ventana de 10 alertas y no se repite", async () => {
  const { env } = entorno();
  const out = [];
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Aviso de feriado.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.equal(out.length, 4); // alertas 1 y 2, a los dos
  for (const t of [2, 3, 4, 5]) await revisar(env, { ahora: t * MIN });
  assert.equal(out.length, 20);
  for (const t of [6, 7, 8]) await revisar(env, { ahora: t * MIN });
  assert.equal(out.length, 20); // terminó: la página nueva ya es la referencia
});

test("flujo: si la página cambia y vuelve, el segundo cambio reinicia la ventana", async () => {
  const { env, kv } = entorno();
  const out = [];
  simular(BASE(SIN), out);
  await revisar(env, { ahora: 0 });
  out.length = 0;
  simular(BASE(SIN + "<p>Aviso temporal.</p>"), out);
  await revisar(env, { ahora: MIN });
  assert.equal(JSON.parse(kv.get("estado")).ventana.inicio, MIN);
  simular(BASE(SIN), out); // vuelve a lo de antes: es otro cambio
  await revisar(env, { ahora: 2 * MIN });
  const v = JSON.parse(kv.get("estado")).ventana;
  assert.equal(v.inicio, 2 * MIN); // ventana nueva
  assert.equal(v.enviadas, 2); // numeración reiniciada: 1 y 2
  assert.equal(out.length, 8); // 2 corridas x 2 alertas x 2 destinatarios
});
