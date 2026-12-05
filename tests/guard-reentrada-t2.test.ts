/**
 * guard-reentrada-t2.test.ts — T2 (2026-12-05): justificación del guard de
 * reentrada del worker 2B tras la auditoría del patrón que causó el fallo
 * «1 solo tick».
 *
 * EL PATRÓN AUDITADO: una promesa en vuelo asignada a una función async que
 * se ejecuta de inmediato, cuyo finally limpia ESA MISMA variable. En un
 * cuerpo que completa SÍNCRONAMENTE (cola vacía, sin un solo await) el
 * finally corre ANTES de la asignación externa: la promesa YA RESUELTA (o
 * RECHAZADA) queda atrapada en el guard para siempre.
 *
 * La corrección (PR fix/worker-ticks-esperas) limpia desde FUERA, al
 * asentarse el promise y con chequeo de identidad:
 *
 *     void tick.then(() => { if (this.inFlight === tick) this.inFlight = null },
 *                    () => { if (this.inFlight === tick) this.inFlight = null })
 *
 * Estas pruebas justifican la corrección en los DOS caminos que el patrón
 * antiguo rompía (TE-01 cubre el camino del bucle con reloj controlado; aquí
 * se cubre la unidad y el camino de RECHAZO, que el patrón antiguo también
 * atascaba):
 *
 *   TR-01  Un tick que LANZA rechaza; el guard se libera y la siguiente
 *          runOnce ejecuta un tick NUEVO (con el patrón antiguo, la promesa
 *          RECHAZADA quedaba atrapada y TODAS las llamadas siguientes
 *          devolvían la misma rejection para siempre).
 *   TR-02  Un tick SÍNCRONO (cola vacía, sin un solo await) no deja la
 *          promesa pegada: llamadas CONCURRENTES comparten el mismo tick en
 *          vuelo (single-flight) y, una vez asentado, la siguiente runOnce
 *          ejecuta un tick NUEVO en vez de devolver la promesa vieja.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { createBroadcastDatabase } from '../src/db.ts'
import { ConsentStore } from '../src/safety/consent-store.ts'
import { BroadcastEngine } from '../src/queue/broadcast-worker.ts'
import { PersistentBroadcastWorker } from '../src/queue/persistent-worker.ts'
import { StandaloneLockChecker } from '../src/safety/lock-checker.ts'

/** Hora fija DENTRO del horario comercial (lunes 10:00 America/Bogota = 15:00Z). */
const BUSINESS_HOUR = new Date('2026-11-09T15:00:00Z')

function makeEngine(db: import('node:sqlite').DatabaseSync): BroadcastEngine {
  return new BroadcastEngine({
    consentStore: new ConsentStore(db),
    db,
    dispatcher: { dispatch: async () => ({ success: true, messageId: 'msg_tr' }) },
    lockChecker: new StandaloneLockChecker(),
  })
}

describe('T2 — guard de reentrada del worker: liberación por identidad desde fuera del cuerpo async', () => {
  it('TR-01: un tick que LANZA libera el guard — la siguiente runOnce ejecuta un tick nuevo (no devuelve la rejection vieja)', async () => {
    const db = createBroadcastDatabase(':memory:')
    const engine = makeEngine(db)
    const worker = new PersistentBroadcastWorker({ engine, now: () => BUSINESS_HOUR })

    // El mantenimiento del tick lanza (fallo de engine inyectado): el tick en
    // vuelo RECHAZA. runOnce debe propagar la rejection SIN pegar el guard.
    engine.resumeCooldownExpiredCampaigns = () => {
      throw new Error('fallo de mantenimiento inyectado')
    }
    await assert.rejects(() => worker.runOnce(), /fallo de mantenimiento inyectado/)
    assert.strictEqual(worker.tickCount, 1, 'el primer tick SÍ se contó (lanzó, pero ejecutó)')

    // Restablecido el engine, la siguiente llamada ejecuta un tick NUEVO:
    // con el patrón antiguo (finally dentro del cuerpo) la promesa RECHAZADA
    // quedaba atrapada en inFlight y esta llamada devolvería la misma
    // rejection para siempre.
    engine.resumeCooldownExpiredCampaigns = () => ({ resumed: 0 })
    const t2 = await worker.runOnce()
    assert.strictEqual(worker.tickCount, 2, 'guard liberado tras la rejection: el 2º tick ejecutó de verdad')
    assert.strictEqual(t2.cooldownResumed, 0, 'el 2º tick es un tick fresco de mantenimiento')
  })

  it('TR-02: un tick SÍNCRONO (cola vacía, sin un solo await) no deja la promesa pegada — un solo tick para llamadas concurrentes y tick NUEVO tras asentar', async () => {
    const db = createBroadcastDatabase(':memory:')
    const engine = makeEngine(db)
    const worker = new PersistentBroadcastWorker({ engine, now: () => BUSINESS_HOUR })

    // Cola vacía: el cuerpo del tick corre sin un solo await (completa de
    // inmediato) — exactamente el camino que rompía el patrón antiguo.
    // (Nota: runOnce es async, así que la identidad observable es el RESUMEN,
    // no el objeto promesa — el envoltorio externo siempre es nuevo.)
    const p1 = worker.runOnce()
    const p2 = worker.runOnce() // concurrente, en el mismo tramo síncrono
    const s1 = await p1
    const s2 = await p2
    assert.strictEqual(worker.tickCount, 1, 'las llamadas concurrentes comparten UN solo tick (single-flight)')
    assert.strictEqual(s1, s2, 'ambas llamadas reciben el MISMO resumen del tick en vuelo')

    // Una vez ASENTADO el promise, la siguiente llamada ejecuta un tick NUEVO:
    // con el patrón antiguo la promesa YA RESUELTA quedaba pegada en inFlight,
    // esta llamada devolvería el MISMO objeto congelado y tickCount seguiría 1.
    const s3 = await worker.runOnce()
    assert.strictEqual(worker.tickCount, 2, 'tras asentar, la siguiente runOnce ejecuta un tick NUEVO')
    assert.notStrictEqual(s3, s1, 'el 2º tick produce un resumen nuevo (jamás el objeto congelado)')
  })
})
