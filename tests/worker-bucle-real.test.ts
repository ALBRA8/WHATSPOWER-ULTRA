/**
 * worker-bucle-real.test.ts — T1 (2026-12-05): el BUCLE REAL del worker 2B
 * consume una campaña creada DESPUÉS de arrancar con la cola vacía.
 *
 * Diferencia con TE-01 (persistent-worker-ticks-esperas.test.ts): allí el
 * bucle se valida con mock.timers sobre el setInterval; aquí corre el bucle
 * REAL con temporizadores reales y el cableado real del worker (el mismo que
 * usa `npm run worker`): nada de `processNextItem` a mano ni del endpoint
 * `POST /api/campaigns/:id/step` — el escenario es:
 *
 *   1. Arrancar el worker con la COLA VACÍA (solo el bucle, sin campañas).
 *   2. DESPUÉS crear y activar (RUNNING) una campaña.
 *   3. Comprobar que el bucle real la procesa HASTA EL FINAL:
 *      COMPLETED, sent_count = total_targets, skipped_count = 0 y ningún
 *      ítem en estado SKIPPED_* (nada se pierde por el guard de reentrada).
 *
 * Que el fallo «1 solo tick» no pueda volver sin que una prueba lo detecte:
 * con el guard de reentrada pegado (la promesa YA RESUELTA atrapada en
 * `inFlight`, el fallo reproducido en TE-01 antes de la reparación del
 * 2026-12-05) el bucle se congela tras el primer tick: la FASE 1 falla con
 * diagnóstico (tickCount congelado en 1) y, si se pasara, la FASE 3 agota el
 * tiempo sin que la campaña tardía llegue a COMPLETED — la prueba falla en
 * ambos caminos.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { createBroadcastDatabase } from '../src/db.ts'
import { ConsentStore } from '../src/safety/consent-store.ts'
import { seedConsentForCampaign } from './helpers/consent.ts'
import { BroadcastEngine } from '../src/queue/broadcast-worker.ts'
import { PersistentBroadcastWorker } from '../src/queue/persistent-worker.ts'
import { StandaloneLockChecker } from '../src/safety/lock-checker.ts'
import { transitionCampaignStatus } from '../src/queue/campaign-lifecycle.ts'

/** Hora fija DENTRO del horario comercial (lunes 10:00 America/Bogota = 15:00Z). */
const BUSINESS_HOUR = new Date('2026-11-09T15:00:00Z')
const CSV_2 = 'phone,name\n573000006201,DosUno\n573000006202,DosDos\n'
const OK_DISPATCH = { success: true, messageId: 'msg_tb' }

function makeEngine(
  db: import('node:sqlite').DatabaseSync,
  dispatcher: any
): BroadcastEngine {
  return new BroadcastEngine({
    consentStore: new ConsentStore(db),
    db,
    dispatcher,
    lockChecker: new StandaloneLockChecker(),
  })
}

async function startCampaignAsync(engine: BroadcastEngine, organizationId: string, name: string, csv: string): Promise<string> {
  const c = await engine.createCampaign({ organizationId, name, templateSpintax: 'Hola {{nombre}}', csvContent: csv })
  seedConsentForCampaign(engine.db, engine.consentStore, organizationId, c.id)
  const res = transitionCampaignStatus(engine.db, c.id, null, 'RUNNING')
  assert.ok(res.ok, `la campaña ${name} debe poder pasar a RUNNING (desde ${c.status})`)
  return c.id
}

/** Espera activa con plazo (bucle real, sin relojes falsos). Falla con diagnóstico. */
async function esperarHasta(condicion: () => boolean, timeoutMs: number, mensaje: () => string): Promise<void> {
  const inicio = Date.now()
  while (!condicion()) {
    if (Date.now() - inicio > timeoutMs) throw new Error(`plazo agotado (${timeoutMs}ms): ${mensaje()}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe('T1 — el bucle REAL del worker 2B procesa una campaña creada después de arrancar con la cola vacía', () => {
  it('TB-01: cola vacía → ticks continúan; la campaña tardía se procesa hasta el final (SENT=2/2, SKIPPED=0) y el guard no queda pegado', { timeout: 30_000 }, async () => {
    const db = createBroadcastDatabase(':memory:')
    const engine = makeEngine(db, { dispatch: async () => OK_DISPATCH })
    const worker = new PersistentBroadcastWorker({
      engine,
      tickIntervalMs: 250, // el mínimo real del bucle (mismo camino de producción)
      itemsPerCampaignPerTick: 5,
      now: () => BUSINESS_HOUR,
    })
    worker.start()
    try {
      // FASE 1 — arrancado CON LA COLA VACÍA: el bucle sigue tick-eando.
      // Con el fallo «1 solo tick» (promesa resuelta atrapada en el guard),
      // tickCount se congela en 1 y esto falla con el diagnóstico.
      await esperarHasta(
        () => worker.tickCount >= 3,
        5_000,
        () => `el bucle debe seguir tick-eando con la cola vacía (tickCount=${worker.tickCount}, isRunning=${worker.isRunning})`
      )
      const ticksConColaVacia = worker.tickCount

      // FASE 2 — DESPUÉS se crea y activa una campaña (2 ítems).
      const campaignId = await startCampaignAsync(engine, 'org_tb01', 'Tardía', CSV_2)

      // FASE 3 — el bucle REAL la procesa HASTA EL FINAL (sin llamar a
      // processNextItem a mano ni al endpoint /step).
      await esperarHasta(
        () => {
          const fila = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status?: string } | undefined
          return fila?.status === 'COMPLETED'
        },
        15_000,
        () => 'la campaña tardía debe llegar a COMPLETED por el bucle real del worker'
      )
      const fila = db.prepare('SELECT status, sent_count, skipped_count, total_targets FROM campaigns WHERE id = ?').get(campaignId) as {
        status: string; sent_count: number; skipped_count: number; total_targets: number
      }
      assert.strictEqual(fila.status, 'COMPLETED')
      assert.strictEqual(fila.sent_count, fila.total_targets, `SENT=${fila.sent_count}/${fila.total_targets}`)
      assert.strictEqual(fila.skipped_count, 0, 'SKIPPED=0: el guard jamás tragó ítems')
      const items = engine.getItems(campaignId)
      assert.strictEqual(items.length, 2)
      assert.ok(items.every((i) => i.status === 'SENT'), `estados: ${items.map((i) => i.status).join(',')}`)
      assert.ok(items.every((i) => !String(i.status).startsWith('SKIPPED')), 'ningún ítem quedó SKIPPED_*')

      // FASE 4 — el guard de reentrada no quedó pegado: el bucle siguió
      // tick-eando durante el procesado (más ticks que con la cola vacía).
      assert.ok(worker.tickCount > ticksConColaVacia, `ticks crecieron (${ticksConColaVacia} → ${worker.tickCount})`)
      assert.ok(worker.isRunning, 'el bucle sigue vivo tras completar la campaña')
    } finally {
      await worker.stop()
    }
  })
})
