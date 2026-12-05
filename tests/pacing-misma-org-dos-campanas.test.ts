/**
 * pacing-misma-org-dos-campanas.test.ts — T3 (2026-12-05): el espaciado por
 * organización lo impone el ENGINE (durable, por BD), no el worker —
 * demostrado con DOS campañas de la MISMA organización en el MISMO ciclo.
 *
 * H9-07: dos campañas RUNNING de org_h9doble se visitan en el MISMO tick
 * (round-robin FIFO por org). El mapa de esperas del worker es POR CAMPAÑA —
 * es el ENGINE quien bloquea a la segunda campaña (pacing durable POR
 * ORGANIZACIÓN: el último SENT de la org, cualquier campaña y cualquier
 * réplica, impone minIntervalMs). Nada envía con menos del intervalo mínimo
 * configurado:
 *
 *   1. tick 1: la 1ª campaña envía (SENT a t0); la 2ª entra PACING_DELAY —
 *      su ítem vuelve a PENDING (claim liberado), jamás despachado.
 *   2. Llamada DIRECTA al engine a t0+1 s (< intervalo): PACING_DELAY — el
 *      engine impone el espaciado aunque el mapa del worker diga otra cosa.
 *   3. tick 2 a t0+5.2 s (≥ intervalo): la 2ª envía; el hueco REAL entre los
 *      dos SENT de la org (dispatched_at en BD) es ≥ 5 s.
 *
 * TABLA T3 — garantía de las tres pruebas reescritas en fix/worker-ticks-esperas
 * (versión de main → versión reescrita):
 *
 * | Prueba  | Antes (main, sleep inline)                                                                 | Ahora (reescrita)                                                                                        |
 * |---------|---------------------------------------------------------------------------------------------|----------------------------------------------------------------------------------------------------------|
 * | H9-05a  | el worker RESPETA el intervalo inter-SENT durmiendo DENTRO del tick (sleep inyectado)      | el espaciado inter-SENT se impone FUERA del tick (espera programada por campaña; el tick no duerme)       |
 * | H9-05b  | el worker ATiende el PACING_DELAY durable durmiendo retryAfterMs dentro del tick (sin techo)| el PACING_DELAY se atiende como espera programada FUERA del tick, ACOTADA al techo (60 s); claim liberado |
 * | H9-06   | sin respectPacing: dos SENT seguidos, cero esperas                                          | sin respectPacing: dos SENT seguidos, cero esperas programadas (compatibilidad conservada)                |
 *
 * La garantía que las tres comparten (el intervalo por organización) la sigue
 * imponiendo el ENGINE: este H9-07 lo demuestra con dos campañas de la misma
 * org en el mismo ciclo.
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
/** Teléfonos DISTINTOS por campaña: la fatiga (1 despacho por teléfono/7 días) es por organización. */
const CSV_A = 'phone,name\n573000008101,UnoA\n'
const CSV_B = 'phone,name\n573000008201,UnoB\n'
const OK_DISPATCH = { success: true, messageId: 'msg_h9_07' }

function makeEngine(
  db: import('node:sqlite').DatabaseSync,
  dispatcher: any,
  opts?: { throttler?: Partial<import('../src/queue/throttler.ts').ThrottlerOptions>; nowMs?: () => number }
): BroadcastEngine {
  return new BroadcastEngine({
    consentStore: new ConsentStore(db),
    db,
    dispatcher,
    lockChecker: new StandaloneLockChecker(),
    durablePacing: true,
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

describe('T3 — el engine impone el espaciado por organización entre DOS campañas de la misma org en el mismo ciclo', () => {
  it('H9-07: mismo ciclo → 1 SENT y 1 PACING_DELAY; jamás menos del intervalo mínimo entre los SENT de la org', async () => {
    const db = createBroadcastDatabase(':memory:')
    let clock = BUSINESS_HOUR.getTime()
    const engine = makeEngine(
      db,
      { dispatch: async () => OK_DISPATCH },
      { throttler: { minIntervalMs: 5000, maxIntervalMs: 5000, batchSize: 100, cooldownMs: 600_000 }, nowMs: () => clock }
    )
    // DOS campañas de la MISMA organización, un ítem cada una.
    const c1 = await startCampaignAsync(engine, 'org_h9doble', 'Primera', CSV_A)
    const c2 = await startCampaignAsync(engine, 'org_h9doble', 'Segunda', CSV_B)

    const worker = new PersistentBroadcastWorker({
      engine,
      tickIntervalMs: 250,
      itemsPerCampaignPerTick: 5,
      now: () => new Date(clock),
      nowMs: () => clock,
      respectPacing: true,
    })

    // 1. MISMO CICLO: el tick visita ambas campañas de la org (FIFO por org;
    //    el orden concreto depende de started_at/id — la prueba es agnóstica).
    const tick1 = await worker.runOnce()
    assert.ok(tick1.campaignsVisited.length >= 1, `campañas visitadas en el ciclo: ${JSON.stringify(tick1.campaignsVisited.map((c) => c.campaignId))}`)
    assert.strictEqual(tick1.itemOutcomes['SENT'] ?? 0, 1, 'solo UNA campaña de la org envía en el ciclo')
    assert.strictEqual(tick1.itemOutcomes['PACING_DELAY'] ?? 0, 1, 'la OTRA campaña de la org entra en PACING_DELAY (el engine la bloquea)')
    const items1 = engine.getItems(c1)[0]
    const items2 = engine.getItems(c2)[0]
    const [enviada, esperando] = items1.status === 'SENT' ? [c1, c2] : [c2, c1]
    assert.strictEqual(engine.getItems(esperando)[0].status, 'PENDING', 'el ítem de la campaña en espera jamás despachó (claim liberado, vuelve a PENDING)')

    // 2. El ENGINE impone el espaciado aunque nadie más lo haga: llamada
    //    DIRECTA a processNextItem a t0+1 s (< intervalo de 5 s) → PACING_DELAY.
    clock += 1000
    const directo = await engine.processNextItem(esperando, new Date(clock))
    assert.strictEqual(directo.status, 'PACING_DELAY', 'el ENGINE bloquea la 2ª campaña de la org antes del intervalo (guard durable, no el mapa del worker)')
    assert.ok((directo as { retryAfterMs?: number }).retryAfterMs! > 0 && (directo as { retryAfterMs?: number }).retryAfterMs! <= 5000, `retryAfterMs = resto real del intervalo: ${(directo as { retryAfterMs?: number }).retryAfterMs}`)

    // 3. Vencido el intervalo REAL (t0+5.2 s ≥ 5 s), la 2ª envía y el hueco
    //    real entre los SENT de la org (dispatched_at en BD) es ≥ 5 s.
    clock += 4200
    const tick2 = await worker.runOnce()
    assert.strictEqual(tick2.itemOutcomes['SENT'] ?? 0, 1, 'la campaña en espera envía al vencer el intervalo mínimo')
    const itEnviada = engine.getItems(enviada)[0]
    const itEsperando = engine.getItems(esperando)[0]
    assert.strictEqual(itEnviada.status, 'SENT')
    assert.strictEqual(itEsperando.status, 'SENT')
    const huecoSegundos = (itEsperando.dispatchedAt ?? 0) - (itEnviada.dispatchedAt ?? 0)
    assert.ok(huecoSegundos >= 5, `espaciado REAL entre los SENT de la misma org: ${huecoSegundos}s ≥ minInterval (5s)`)
    assert.strictEqual(tick2.itemOutcomes['PACING_DELAY'] ?? 0, 0, 'nadie volvió a entrar en espera tras vencer el intervalo')
  })
})
