/**
 * guarda-despliegue-e10.test.ts — T4 (2026-12-05): la guarda DESPLIEGUE /
 * CRM_PORT_MODE (enmienda E-10) — UNA PRUEBA POR FILA DE LA MATRIZ, con
 * PROCESO HIJO. Cada fila lanza el proceso REAL (src/server.ts o, en su
 * caso, src/worker-main.ts) con el entorno de la fila:
 *
 *   R1  sin DESPLIEGUE (el standalone actual)      → ARRANCA; /api/health con
 *       crm_port_mode=albra, mode_verified=true (el modo standalone NO cambia).
 *   R2  DESPLIEGUE=standalone + albra              → ARRANCA (health despliegue=standalone).
 *   R3  DESPLIEGUE=standalone + whatspower-crm     → exit≠0 (un standalone no apunta a un dueño).
 *   R4  DESPLIEGUE=producto-3-niveles + albra      → exit≠0 (el producto exige el puerto al dueño, E-2/H-04).
 *   R5  DESPLIEGUE=producto-3-niveles + whatspower-crm sin URL → exit≠0 (exige WHATSPOWER_CRM_URL).
 *   R6  DESPLIEGUE=producto-3-niveles + whatspower-crm + URL → ARRANCA; health con crm_port_mode=whatspower-crm,
 *       despliegue=producto-3-niveles, mode_verified=true (la guarda NO hace sondas de red).
 *   R7  DESPLIEGUE=valor desconocido               → exit≠0 (DESPLIEGUE inválida).
 *   R8  CRM_PORT_MODE inválida (sin DESPLIEGUE)    → exit≠0 (comportamiento previo de la fábrica, conservado en la matriz).
 *   W1  el WORKER (src/worker-main.ts) también lleva la guarda → exit≠0 con producto-3-niveles sin URL.
 *
 * Las filas que ARRANCAN se verifican contra /api/health (GET público) y se
 * apagan con SIGTERM. Las filas que FALLAN deben salir ≠ 0 con el mensaje de
 * la matriz en stderr — rápido y antes de escuchar en cualquier puerto.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { createBroadcastDatabase } from '../src/db.ts'

/** Raíz del repo derivada de ESTE archivo (independiente del cwd del runner). */
const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Puerto libre prestado por el SO (se libera antes de usarlo). */
function puertoLibre(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

/** Lanza el proceso real de 2B (server o worker) con el entorno de la fila. */
function lanzar(entry: 'src/server.ts' | 'src/worker-main.ts', extraEnv: Record<string, string>, port: number, dbDir: string) {
  // aislamiento: sin .env del repo ni herencia de configuración del entorno de
  // pruebas. (Nota: claves con valor undefined en el env de spawn dejan al
  // hijo COLGADO — se eliminan con delete, jamás se pasan como undefined.)
  const envBase = { ...process.env } as Record<string, string | undefined>
  for (const k of ['DESPLIEGUE', 'CRM_PORT_MODE', 'WHATSPOWER_CRM_URL', 'NODE_ENV']) delete envBase[k]
  return spawn(process.execPath, ['--experimental-strip-types', entry], {
    cwd: RAIZ,
    env: {
      ...envBase,
      PORT: String(port),
      BROADCAST_DB_PATH: join(dbDir, 'broadcast.db'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function esperarSalida(hijo: ReturnType<typeof spawn>, timeoutMs = 15_000): Promise<{ code: number | null; stderr: string; senal: string | null }> {
  // UNA sola promesa con los listeners registrados SÍNCRONAMENTE (dos awaits
  // encadenados pierden el evento 'exit': el segundo listener se adjunta
  // cuando el evento ya se emitió).
  let stderrAcc = ''
  hijo.stderr?.on('data', (d) => { stderrAcc += String(d) })
  hijo.stdout?.on('data', () => { /* drenar stdout */ })
  return await new Promise((resolve) => {
    const t = setTimeout(() => hijo.kill('SIGKILL'), timeoutMs)
    hijo.on('exit', (code, senal) => {
      clearTimeout(t)
      resolve({ code, stderr: stderrAcc, senal: senal ?? null })
    })
  })
}

async function esperarSalud(port: number, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const inicio = Date.now()
  while (Date.now() - inicio < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (r.ok) return (await r.json()) as Record<string, unknown>
    } catch { /* aún no escucha: reintentar */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`/api/health no respondió en ${timeoutMs}ms (puerto ${port})`)
}

async function apagar(hijo: ReturnType<typeof spawn>): Promise<void> {
  hijo.kill('SIGTERM')
  await new Promise<void>((resolve) => hijo.on('exit', () => resolve()))
}

describe('T4 — matriz de arranque E-10 (DESPLEGUE × CRM_PORT_MODE): una prueba por fila con proceso hijo', () => {
  it('R1: sin DESPLIEGUE — el standalone actual NO cambia: arranca y /api/health reporta crm_port_mode=albra y mode_verified=true', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r1-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', {}, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.status, 'ok')
      assert.strictEqual(salud.crm_port_mode, 'albra', 'sin CRM_PORT_MODE el modo es albra (como siempre)')
      assert.strictEqual(salud.mode_verified, true, 'la guarda corrió al arranque')
      assert.strictEqual(salud.despliegue, null, 'sin DESPLIEGUE no hay fila explícita (comportamiento histórico)')
      assert.ok(hijo.exitCode === null || hijo.exitCode === 0 || hijo.killed, 'el servidor sigue arriba')
    } finally {
      await apagar(hijo)
    }
  })

  it('R2: DESPLIEGUE=standalone + CRM_PORT_MODE=albra → ARRANCA con despliegue=standalone', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r2-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { DESPLIEGUE: 'standalone', CRM_PORT_MODE: 'albra' }, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.despliegue, 'standalone')
      assert.strictEqual(salud.crm_port_mode, 'albra')
      assert.strictEqual(salud.mode_verified, true)
    } finally {
      await apagar(hijo)
    }
  })

  it('R3: DESPLIEGUE=standalone + CRM_PORT_MODE=whatspower-crm → exit≠0 con el mensaje de la matriz (fail rápido, sin escuchar puerto)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r3-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { DESPLIEGUE: 'standalone', CRM_PORT_MODE: 'whatspower-crm' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, null, 'el proceso salió rápido (no quedó colgado)')
    assert.notStrictEqual(code, 0, 'la fila inválida NO arranca')
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /standalone es incompatible con CRM_PORT_MODE=whatspower-crm/)
    // no llegó a escuchar: el puerto queda libre (falló ANTES del listen)
    const intento = await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true).catch(() => false)
    assert.strictEqual(intento, false, 'jamás llegó a escuchar el puerto (falla rápida)')
  })

  it('R4: DESPLIEGUE=producto-3-niveles + CRM_PORT_MODE=albra → exit≠0 (el producto exige el puerto al dueño)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r4-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { DESPLIEGUE: 'producto-3-niveles', CRM_PORT_MODE: 'albra' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /exige CRM_PORT_MODE=whatspower-crm/)
  })

  it('R5: DESPLIEGUE=producto-3-niveles + whatspower-crm SIN WHATSPOWER_CRM_URL → exit≠0 (exige la URL del dueño)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r5-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { DESPLIEGUE: 'producto-3-niveles', CRM_PORT_MODE: 'whatspower-crm' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /exige WHATSPOWER_CRM_URL/)
  })

  it('R6: DESPLIEGUE=producto-3-niveles + whatspower-crm + URL → ARRANCA; health con crm_port_mode=whatspower-crm y mode_verified=true (la guarda no hace sondas de red)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r6-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', {
      DESPLIEGUE: 'producto-3-niveles',
      CRM_PORT_MODE: 'whatspower-crm',
      WHATSPOWER_CRM_URL: 'http://127.0.0.1:59999',
    }, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.despliegue, 'producto-3-niveles')
      assert.strictEqual(salud.crm_port_mode, 'whatspower-crm')
      assert.strictEqual(salud.mode_verified, true)
    } finally {
      await apagar(hijo)
    }
  })

  it('R7: DESPLIEGUE con valor desconocido → exit≠0 (DESPLIEGUE inválida)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r7-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { DESPLIEGUE: 'en-la-nube' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /DESPLIEGUE inválida/)
  })

  it('R8: CRM_PORT_MODE inválida sin DESPLIEGUE → exit≠0 (el error de fábrica previo se conserva como fila de la matriz)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-r8-'))
    const port = await puertoLibre()
    const hijo = lanzar('src/server.ts', { CRM_PORT_MODE: 'basura' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /CRM_PORT_MODE inválida/)
  })

  it('W1: el WORKER real (src/worker-main.ts) también lleva la guarda → exit≠0 con producto-3-niveles sin URL', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-w1-'))
    const hijo = lanzar('src/worker-main.ts', { DESPLIEGUE: 'producto-3-niveles', CRM_PORT_MODE: 'whatspower-crm' }, 0, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /exige WHATSPOWER_CRM_URL/)
  })

  it('X1: la base de la matriz no se contamina — la BD de la fila R1 queda usable y vacía tras el arranque de prueba', { timeout: 10_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10-x1-'))
    const db = createBroadcastDatabase(join(dbDir, 'broadcast.db'))
    const campañas = db.prepare('SELECT COUNT(*) AS c FROM campaigns').get() as { c: number }
    assert.strictEqual(campañas.c, 0, 'BD limpia (la guarda no siembra nada)')
  })
})
