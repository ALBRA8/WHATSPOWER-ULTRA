/**
 * persistent-worker-ticks-esperas.test.ts — Bucle vivo y esperas de pacing
 * FUERA del tick (reparación 2026-12-05 tras la prueba general del PC).
 *
 *   TE-01  El bucle SIGUE tick-eando tras VACIAR la cola (reloj controlado:
 *          la cola drenada no apaga el bucle ni lo atasca).
 *   TE-02  Un retryAfterMs desmesurado queda ACOTADO (techo default 60 s): la
 *          campaña reintenta al vencer el techo y el engine informa el resto
 *          (el intervalo real jamás se evada: solo se trocea la espera).
 *   TE-03  Una org en PACING_DELAY NO bloquea a las demás en el MISMO tick
 *          (el sleep inline desapareció: durationMs sin esperas reales).
 *   TE-04  Tras un SENT, la campaña espera el pacing FUERA del tick y la
 *          siguiente org avanza en el mismo tick; su 2º ítem sale al vencer.
 */
import { describe, it, mock } from 'node:test'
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
const CSV_1 = 'phone,name\n573000006101,Solo\n'
const CSV_2 = 'phone,name\n573000006201,DosUno\n573000006202,DosDos\n'
const OK_DISPATCH = { success: true, messageId: 'msg_te' }

function makeEngine(
  db: import('node:sqlite').DatabaseSync,
  dispatcher: any,
  opts?: { durablePacing?: boolean; throttler?: Partial<import('../src/queue/throttler.ts').ThrottlerOptions>; nowMs?: () => number }
): BroadcastEngine {
  return new BroadcastEngine({
    consentStore: new ConsentStore(db),
    db,
    dispatcher,
    lockChecker: new StandaloneLockChecker(),
    durablePacing: opts?.durablePacing,
    throttlerOptions: opts?.throttler,
    nowMs: opts?.nowMs,
  })
}

async function startCampaignAsync(engine: BroadcastEngine, organizationId: string, name: string, csv: string): Promise<string> {
  const c = await engine.createCampaign({ organizationId, name, templateSpintax: 'Hola {{nombre}}', csvContent: csv })
  seedConsentForCampaign(engine.db, engine.consentStore, organizationId, c.id)
  const res = transitionCampaignStatus(engine.db, c.id, null, 'RUNNING')
  assert.ok(res.ok, `la campaña ${name} debe poder pasar a RUNNING (desde ${c.status})`)
  return c.id
}

/** Deja correr las microtareas del tick en vuelo (sin tocar el reloj falso). */
async function ceder(): Promise<void> {
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
}

describe('worker 2B — bucle vivo y esperas fuera del tick (2026-12-05)', () => {
  it('TE-01: el bucle sigue tick-eando tras VACIAR la cola (reloj controlado)', async () => {
    const db = createBroadcastDatabase(':memory:')
    const engine = makeEngine(db, { dispatch: async () => OK_DISPATCH })
    const campaignId = await startCampaignAsync(engine, 'org_te01', 'Drena y sigue', CSV_1)

    const worker = new PersistentBroadcastWorker({ engine, tickIntervalMs: 250, now: () => BUSINESS_HOUR })
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      worker.start()
      assert.ok(worker.isRunning)
      // 1er tick: drena la cola (1 ítem) → campaña COMPLETED.
      mock.timers.tick(250)
      await ceder()
      const st = (db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as any).status
      assert.strictEqual(st, 'COMPLETED', 'el primer tick drena la única campaña')
      const ticksAlDrenar = worker.tickCount
      // 6 intervalos más CON LA COLA VACÍA: el bucle sigue vivo y tick-eando.
      for (let i = 0; i < 6; i++) {
        mock.timers.tick(250)
        await ceder()
      }
      assert.strictEqual(worker.tickCount, ticksAlDrenar + 6, 'la cola vacía NO apaga el bucle: 6 ticks más')
      assert.ok(worker.isRunning, 'el bucle sigue corriendo tras vaciar la cola')
    } finally {
      mock.timers.reset()
      await worker.stop()
    }
  })

  it('TE-02: un retryAfterMs desmesurado (~309 s) queda ACOTADO al techo (60 s) y la campaña reintenta al vencerlo', async () => {
    const db = createBroadcastDatabase(':memory:')
    let clock = BUSINESS_HOUR.getTime()
    const engine = makeEngine(
      db,
      { dispatch: async () => OK_DISPATCH },
      { durablePacing: true, throttler: { minIntervalMs: 310_000, maxIntervalMs: 310_000, batchSize: 100_000, cooldownMs: 600_000 }, nowMs: () => clock }
    )
    const campaignId = await startCampaignAsync(engine, 'org_te02', 'Techo', CSV_1)
    // SENT "histórico" de otra réplica hace 1 s → el engine pediría ~309 s.
    const hist = await engine.createCampaign({ organizationId: 'org_te02', name: 'Histórica', templateSpintax: 'x', csvContent: CSV_1 })
    db.prepare("UPDATE campaign_items SET status='SENT', dispatched_at = ? WHERE campaign_id = ?").run(Math.floor((clock - 1000) / 1000), hist.id)
    db.prepare("UPDATE campaigns SET status='COMPLETED', sent_count=1 WHERE id = ?").run(hist.id)

    const worker = new PersistentBroadcastWorker({ engine, now: () => new Date(clock), nowMs: () => clock, respectPacing: true })
    const tick1 = await worker.runOnce()
    assert.strictEqual(tick1.itemOutcomes['PACING_DELAY'] ?? 0, 1)
    assert.strictEqual(tick1.pacingWaits, 1)
    assert.strictEqual(worker.pacingWaitMs(campaignId), 60_000, 'la espera queda ACOTADA al techo de 60 s (no 309 s)')

    clock += 59_000 // dentro del techo: la campaña sigue en espera y NO se visita
    const tick2 = await worker.runOnce()
    assert.strictEqual(tick2.pacingWaits, 0, 'la campaña en espera no se visita ni se re-programa')
    assert.strictEqual(tick2.itemOutcomes['PACING_DELAY'] ?? 0, 0)
    assert.strictEqual(worker.pacingWaitMs(campaignId), 1_000, 'le queda 1 s de espera')

    clock += 2_000 // 61 s > techo: la campaña vuelve a visitarse y el engine informa el RESTO
    const tick3 = await worker.runOnce()
    assert.strictEqual(tick3.itemOutcomes['PACING_DELAY'] ?? 0, 1, 'el engine fue RE-CONSULTADO al vencer el techo')
    assert.strictEqual(worker.pacingWaitMs(campaignId), 60_000, 'nueva espera acotada (el resto real ~249 s se trocea)')
    assert.strictEqual(tick3.itemOutcomes['SENT'] ?? 0, 0, 'jamás se despacha antes del intervalo REAL de 310 s')
  })

  it('TE-03: una org en PACING_DELAY NO bloquea a las demás organizaciones en el MISMO tick (sin sleep inline)', async () => {
    const db = createBroadcastDatabase(':memory:')
    let clock = BUSINESS_HOUR.getTime()
    const engine = makeEngine(
      db,
      { dispatch: async () => OK_DISPATCH },
      { durablePacing: true, throttler: { minIntervalMs: 310_000, maxIntervalMs: 310_000, batchSize: 100_000, cooldownMs: 600_000 }, nowMs: () => clock }
    )
    // org_lenta con pacing durable vivo (SENT histórico hace 1 s):
    const lenta = await startCampaignAsync(engine, 'org_lenta', 'Lenta', CSV_1)
    const hist = await engine.createCampaign({ organizationId: 'org_lenta', name: 'Histórica', templateSpintax: 'x', csvContent: CSV_1 })
    db.prepare("UPDATE campaign_items SET status='SENT', dispatched_at = ? WHERE campaign_id = ?").run(Math.floor((clock - 1000) / 1000), hist.id)
    db.prepare("UPDATE campaigns SET status='COMPLETED', sent_count=1 WHERE id = ?").run(hist.id)
    // org_rápida sin historial: drena completa.
    const rapida = await startCampaignAsync(engine, 'org_rapida', 'Rápida', CSV_1)

    const worker = new PersistentBroadcastWorker({ engine, now: () => new Date(clock), nowMs: () => clock, respectPacing: true })
    const summary = await worker.runOnce()

    assert.strictEqual(summary.itemOutcomes['SENT'] ?? 0, 1, 'la org_rápida despachó en el MISMO tick')
    assert.strictEqual(summary.itemOutcomes['PACING_DELAY'] ?? 0, 1, 'la org_lenta quedó en espera programada')
    assert.ok(summary.campaignsVisited.some((c) => c.organizationId === 'org_rapida'), 'la org_rápida se atendió sin esperar detrás de la lenta')
    assert.ok(worker.pacingWaitMs(lenta) > 0, 'la lenta espera FUERA del tick')
    assert.ok(worker.pacingWaitMs(rapida) > 0, 'la rápida también programa su espera inter-SENT (no bloqueó a nadie: la lenta ya está apartada)')
    assert.ok(summary.durationMs < 2_000, `el tick NO durmió (duración real ${summary.durationMs}ms) — con el sleep inline histórico habría dormido ~309 s`)

    // Al vencer las esperas: la rápida drenada se CIERRA (drain-detect) sin
    // despachos extra y la lenta re-consulta al engine (nueva espera acotada).
    clock += 61_000
    const tick2 = await worker.runOnce()
    const stRapida = (db.prepare('SELECT status FROM campaigns WHERE id = ?').get(rapida) as any).status
    assert.strictEqual(stRapida, 'COMPLETED', 'la campaña drenada se cierra al vencer su espera (sin despachos)')
    assert.strictEqual(tick2.itemOutcomes['SENT'] ?? 0, 0, 'la espera expirada NO provoca despachos (el intervalo real sigue vigente)')
    clock += 1_000
    await worker.runOnce() // la entrada de la campaña COMPLETED se PODA del mapa
    assert.strictEqual(worker.pacingWaitMs(rapida), 0, 'la espera de la campaña completada queda PODADA')
    assert.ok(worker.pacingWaitMs(lenta) > 0, 'la lenta sigue en espera acotada (nuevo techo de 60 s)')
  })

  it('TE-04: tras un SENT la campaña espera el pacing FUERA del tick, la siguiente org avanza en el mismo tick y el 2º ítem sale al vencer', async () => {
    const db = createBroadcastDatabase(':memory:')
    let clock = BUSINESS_HOUR.getTime()
    const engine = makeEngine(
      db,
      { dispatch: async () => OK_DISPATCH },
      { durablePacing: true, throttler: { minIntervalMs: 5000, maxIntervalMs: 5000, batchSize: 100_000, cooldownMs: 600_000 }, nowMs: () => clock }
    )
    const a = await startCampaignAsync(engine, 'org_a', 'Org A', CSV_2)
    const b = await startCampaignAsync(engine, 'org_b', 'Org B', CSV_1)

    const worker = new PersistentBroadcastWorker({ engine, now: () => new Date(clock), nowMs: () => clock, respectPacing: true })
    const tick1 = await worker.runOnce()
    assert.strictEqual(tick1.itemOutcomes['SENT'] ?? 0, 2, 'A (1 ítem + espera) y B (1 ítem + espera) en el MISMO tick')
    assert.strictEqual(tick1.pacingWaits, 2, 'cada org con SENT programa su PROPIA espera inter-SENT')
    assert.ok(worker.pacingWaitMs(a) >= 5000, `A espera su intervalo de pacing (5000ms): ${worker.pacingWaitMs(a)}`)
    assert.ok(worker.pacingWaitMs(b) >= 5000, `B también programa la suya: ${worker.pacingWaitMs(b)}`)
    assert.ok(tick1.durationMs < 2_000, `sin sleeps reales (duración ${tick1.durationMs}ms)`)

    clock += 5_100
    const tick2 = await worker.runOnce()
    assert.strictEqual(tick2.itemOutcomes['SENT'] ?? 0, 1, 'el 2º ítem de A sale al vencer su espera')
    assert.ok(engine.getItems(a).every((i) => i.status === 'SENT'), 'A completó su campaña con el pacing respetado')
    const stB = (db.prepare('SELECT status FROM campaigns WHERE id = ?').get(b) as any).status
    assert.strictEqual(stB, 'COMPLETED', 'B, drenada, se cierra al vencer su espera (drain-detect) sin bloqueos')
  })
})
