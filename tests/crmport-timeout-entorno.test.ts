import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CrmWhatsPowerPort,
  TIMEOUT_DEFAULT_MS,
  TIMEOUT_ENV_VAR,
  timeoutCrmPortDeEntorno,
} from '../src/crmport/adaptador-crm-whatspower.ts'

/**
 * TAREA 2026-12-05 B — el timeout del CrmPort deja de ser un número fijo.
 *
 * Cobertura pedida por el encargo:
 *  1. Sin variable → el default histórico (TIMEOUT_DEFAULT_MS = 2000) intacto.
 *  2. Configurada con un valor corto → la llamada corta EN ESE valor
 *     (AbortSignal real del runtime: la prueba mide el reloj, sin dormir 2 s).
 *  3. Configurada con un valor inválido (0, negativo, no numérico) → se
 *     ignora, se usa el default y se avisa en UNA línea.
 *  4. Un `timeoutMs` explícito en código manda sobre el entorno (pruebas
 *     deterministas).
 *
 * El adaptador concentra TODAS sus llamadas (consentimiento, supresiones,
 * candados) en `pedir()`, único punto donde vive el AbortSignal: la
 * resolución del timeout en el constructor cubre cada llamada que hoy usa la
 * constante. Las pruebas 2 lo demuestran sobre DOS operaciones distintas.
 */

const ORG = 'org_timeout'

/** fetch inyectable que NUNCA responde: rechaza cuando el AbortSignal corta. */
function fetchQueCuelga(): typeof fetch {
  return ((url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise<Response>((_resolve, reject) => {
      // 2026-12-10 — Node 22: los temporizadores de `AbortSignal.timeout` NO
      // mantienen vivo el bucle de eventos. Con la petición colgada y nada más
      // pendiente, el runner cancelaba T-PORT-TO02/03/04 con «Promise resolution
      // is still pending but the event loop has already resolved» y la suite
      // salía con 1. Este intervalo CON ref es solo un ancla: mantiene el bucle
      // vivo mientras dura la petición y se limpia al abortar. No cambia lo que
      // se verifica (el adaptador debe cortar por su propio timeout).
      const ancla = setInterval(() => {}, 1000)
      const limpiar = () => clearInterval(ancla)
      init?.signal?.addEventListener(
        'abort',
        () => {
          limpiar()
          reject(new Error(`simulado: abort a ${String(url).slice(-40)}`))
        },
        { once: true }
      )
      // Red de seguridad: si nadie aborta, el ancla no queda viva para siempre.
      setTimeout(limpiar, 60_000).unref?.()
    })) as unknown as typeof fetch
}

/** Guarda y restaura la variable de entorno que toca cada prueba. */
function conEnv(crudo: string | undefined, cuerpo: () => Promise<void> | void): Promise<void> {
  const previo = process.env[TIMEOUT_ENV_VAR]
  if (crudo === undefined) delete process.env[TIMEOUT_ENV_VAR]
  else process.env[TIMEOUT_ENV_VAR] = crudo
  return Promise.resolve()
    .then(cuerpo)
    .finally(() => {
      if (previo === undefined) delete process.env[TIMEOUT_ENV_VAR]
      else process.env[TIMEOUT_ENV_VAR] = previo
    })
}

test('T-PORT-TO01: sin variable → el default histórico (2000 ms) sin aviso', async () => {
  assert.equal(TIMEOUT_DEFAULT_MS, 2000, 'el default histórico no se cambió')

  // Resolución pura: sin variable y vacía = «no configurada».
  assert.deepEqual(timeoutCrmPortDeEntorno({}), { ms: 2000, aviso: null })
  assert.deepEqual(timeoutCrmPortDeEntorno({ [TIMEOUT_ENV_VAR]: '' }), { ms: 2000, aviso: null })
  assert.deepEqual(timeoutCrmPortDeEntorno({ [TIMEOUT_ENV_VAR]: '   ' }), { ms: 2000, aviso: null })

  // Constructor sin variable: el puerto usa el default y no avisa.
  await conEnv(undefined, () => {
    const avisos: string[] = []
    const original = console.warn
    console.warn = (m: unknown) => avisos.push(String(m))
    try {
      const puerto = new CrmWhatsPowerPort({ baseUrl: 'http://127.0.0.1:1', credencialPorOrg: () => 'k'.repeat(20) })
      assert.equal(puerto.timeoutOperaciónMs, TIMEOUT_DEFAULT_MS)
      assert.equal(avisos.length, 0, 'sin variable no hay aviso')
    } finally {
      console.warn = original
    }
  })
})

test('T-PORT-TO02: configurado corto → la llamada corta en ESE valor, en TODAS las operaciones', async () => {
  await conEnv('150', async () => {
    const puerto = new CrmWhatsPowerPort({
      baseUrl: 'http://crm-simulado.invalid',
      credencialPorOrg: () => 'k'.repeat(20),
      fetchImpl: fetchQueCuelga(),
    })
    assert.equal(puerto.timeoutOperaciónMs, 150)

    // Operación 1: consentimiento (GET). 2 intentos (reintento único de red)
    // × 150 ms + pausa de reintento 250 ms ≈ 550 ms; si el puerto ignorara la
    // variable usaría 2000 ms y tardaría ≈ 4,25 s.
    const t0 = Date.now()
    const contacto = await puerto.consultarContacto(ORG, '573000000001')
    const t1 = Date.now()
    assert.equal(contacto.failClosed, true)
    assert.match(contacto.error ?? '', /CRM_INALCANZABLE/)
    assert.ok(t1 - t0 >= 100, `el abort debió esperar el timeout configurado (tardó ${t1 - t0} ms)`)
    assert.ok(
      t1 - t0 < 1500,
      `cortó en ${t1 - t0} ms: si el runtime aplicara el default 2000 ms serían ~4250 ms`
    )

    // Operación 2: candado (POST /api/bot/lock) — mismo timeout de entorno.
    const t2 = Date.now()
    const candado = await puerto.adquirirCandado(ORG, 'cv_timeout', 'prueba-hold')
    const t3 = Date.now()
    assert.equal(candado.ok, false)
    assert.match(candado.error ?? '', /CRM_INALCANZABLE/)
    assert.ok(t3 - t2 < 1500, `el candado también corta con el timeout configurado (${t3 - t2} ms)`)
  })
})

test('T-PORT-TO03: inválida (0, negativa, no numérica) → default + aviso en UNA línea', async () => {
  for (const invalida of ['0', '-5', 'abc', '10s', 'NaN']) {
    const r = timeoutCrmPortDeEntorno({ [TIMEOUT_ENV_VAR]: invalida })
    assert.equal(r.ms, TIMEOUT_DEFAULT_MS, `"${invalida}" cae al default`)
    assert.ok(r.aviso, `"${invalida}" produce aviso`)
    assert.equal(r.aviso?.includes('\n'), false, 'el aviso es UNA línea')
    assert.match(r.aviso ?? '', new RegExp(TIMEOUT_ENV_VAR))
    assert.match(r.aviso ?? '', /2000 ms/)
  }

  // El constructor emite EXACTAMENTE un aviso y usa el default.
  await conEnv('abc', () => {
    const avisos: string[] = []
    const original = console.warn
    console.warn = (m: unknown) => avisos.push(String(m))
    try {
      const puerto = new CrmWhatsPowerPort({ baseUrl: 'http://127.0.0.1:1', credencialPorOrg: () => 'k'.repeat(20) })
      assert.equal(puerto.timeoutOperaciónMs, TIMEOUT_DEFAULT_MS)
      assert.equal(avisos.length, 1, 'un solo aviso, una línea')
      assert.match(avisos[0] ?? '', /CRM_PORT_TIMEOUT_MS/)
      assert.match(avisos[0] ?? '', /"abc"/)
    } finally {
      console.warn = original
    }
  })
})

test('T-PORT-TO04: un timeoutMs explícito del código manda sobre el entorno', async () => {
  await conEnv('5000', async () => {
    const puerto = new CrmWhatsPowerPort({
      baseUrl: 'http://crm-simulado.invalid',
      credencialPorOrg: () => 'k'.repeat(20),
      timeoutMs: 120,
      fetchImpl: fetchQueCuelga(),
    })
    assert.equal(puerto.timeoutOperaciónMs, 120)

    const t0 = Date.now()
    const contacto = await puerto.consultarContacto(ORG, '573000000002')
    const t1 = Date.now()
    assert.equal(contacto.failClosed, true)
    assert.match(contacto.error ?? '', /CRM_INALCANZABLE/)
    assert.ok(t1 - t0 < 1500, `cortó con el valor del código (${t1 - t0} ms), no con el del entorno (5000 ms)`)
  })
})
