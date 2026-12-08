/**
 * db-busy-timeout.test.ts — 2026-12-08: el ORDEN de los PRAGMA de apertura.
 *
 * Defecto real: al arrancar el ecosistema, el worker de 2B moría con
 * `SQLITE_ERROR: database is locked` (errcode 261) y las campañas quedaban en
 * PENDING. La causa: `createBroadcastDatabase` aplicaba
 * `PRAGMA journal_mode=WAL` ANTES de `PRAGMA busy_timeout`. El cambio a WAL
 * necesita bloqueo exclusivo; si server y worker abren a la vez, el segundo
 * falla antes de llegar a configurar la espera.
 *
 * Estas pruebas fijan la garantía que impide la regresión:
 *   1. busy_timeout queda configurado (5000 ms) en la conexión devuelta;
 *   2. journal_mode es WAL;
 *   3. abrir dos conexiones al MISMO archivo no lanza (el busy_timeout hace
 *      que la segunda espere en vez de fallar).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBroadcastDatabase } from '../src/db.ts'

function baseTemporal(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ultra-db-'))
  return join(dir, 'broadcast.db')
}

describe('apertura de la BD de difusión', () => {
  it('configura busy_timeout (lo que evita SQLITE_BUSY al arrancar)', () => {
    const db = createBroadcastDatabase(baseTemporal())
    try {
      const fila = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined
      assert.equal(Number(fila?.timeout), 5000)
    } finally {
      db.close()
    }
  })

  it('deja la BD en WAL', () => {
    const db = createBroadcastDatabase(baseTemporal())
    try {
      const fila = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      assert.equal(String(fila?.journal_mode).toLowerCase(), 'wal')
    } finally {
      db.close()
    }
  })

  it('dos conexiones al mismo archivo no se pisan (server y worker)', () => {
    const ruta = baseTemporal()
    const server = createBroadcastDatabase(ruta)
    const worker = createBroadcastDatabase(ruta)
    try {
      worker.exec(`INSERT INTO campaigns (id, organization_id, name, template_spintax, status, created_at)
                   VALUES ('cmp_bt', 'org_bt', 'prueba', 'hola', 'DRAFT', 1)`)
      const fila = server.prepare(`SELECT count(*) AS n FROM campaigns`).get() as { n: number }
      assert.equal(Number(fila.n), 1)
    } finally {
      worker.close()
      server.close()
    }
  })
})
