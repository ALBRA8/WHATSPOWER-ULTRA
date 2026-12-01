/**
 * P5 — Regresión del acotado del cleanup de smoke-live (merge de
 * impl/fix-funcionales-20261112). El cleanup T10 debe borrar ÚNICAMENTE la
 * campaña creada por ESA ejecución (por id), nunca todas las campañas con
 * prefijo SMOKE-% (otras pruebas u organizaciones). Inspección estática,
 * mismo patrón que el resto del arnés. ANTES del merge este test FALLA
 * (smoke-live.mjs borraba por LIKE 'SMOKE-%'); DESPUÉS pasa.
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('P5-SMOKE-01: el cleanup de smoke-live borra por id de SU campaña, jamás por prefijo SMOKE-%', () => {
  const script = readFileSync(path.join(raiz, 'scripts', 'smoke-live.mjs'), 'utf8')
  assert.doesNotMatch(script, /DELETE FROM campaign_items WHERE campaign_id IN/i,
    'prohibido el borrado en cascada por prefijo')
  assert.doesNotMatch(script, /name LIKE 'SMOKE-%'/i, 'prohibido seleccionar campañas por prefijo SMOKE-%')
  assert.match(script, /DELETE FROM campaign_items WHERE campaign_id = \?/i,
    'el borrado de ítems debe acotarse al id de la campaña propia')
  assert.match(script, /DELETE FROM campaigns WHERE id = \?/i,
    'el borrado de la campaña debe ser por id')
})

test('P5-SMOKE-02: README no promete una prueba E2E real donde solo corre el ejecutor de pruebas', () => {
  const readme = readFileSync(path.join(raiz, 'README.md'), 'utf8')
  assert.match(readme, /no equivale por sí solo a una prueba E2E contra servicios vivos/i,
    'la honestidad documental del test:e2e debe estar en el README')
})
