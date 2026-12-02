import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBroadcastDatabase } from '../src/db.ts'
import { BroadcastEngine } from '../src/queue/broadcast-worker.ts'
import { LocalSuppressionStore } from '../src/safety/suppression.ts'
import { levantarMockCrm, type MockCrmWhatsPower } from './helpers/mock-crm-whatspower.ts'
import { puertoCrmWhatsPowerDeEntorno } from '../src/crmport/fabrica.ts'
import { SupresionPorCrmPort, ConsentimientoPorCrmPort, CandadosPorCrmPort } from '../src/crmport/capas-crm.ts'
import { ConsentStore } from '../src/safety/consent-store.ts'

/**
 * B2 (D-041, Parte C) — el wiring de 2B end to end: los checks JIT del worker
 * de campañas contra el DUEÑO ÚNICO. El despacho es un dispatcher falso de
 * sala limpia: SENT=0 por naturaleza (guard ALLOW_REAL_DISPATCH intacto).
 */

function motorConDueño(crm: MockCrmWhatsPower) {
  const db = createBroadcastDatabase(':memory:')
  const puerto = puertoCrmWhatsPowerDeEntorno({
    env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
  })
  const dispatcher = { dispatch: async () => ({ success: true, externalMessageId: 'mock_b2_1' }) }
  const engine = new BroadcastEngine({
    db,
    dispatcher: dispatcher as never,
    lockChecker: new CandadosPorCrmPort(puerto),
    suppressionStore: new SupresionPorCrmPort(puerto, new LocalSuppressionStore(db, new ConsentStore(db))),
    consentStore: new ConsentimientoPorCrmPort(puerto),
  })
  return { db, engine, puerto }
}

async function campañaDe(engine: BroadcastEngine, orgId: string, phone: string) {
  return engine.createCampaign({
    organizationId: orgId,
    name: 'Campaña B2',
    templateSpintax: 'Hola {amigo|cliente}',
    csvContent: `phone,name,consent_origin\n${phone},Prueba,sintetica_b2`,
  })
}

test('T-WIRE-U01: default albra → CERO llamadas al CRM-WHATSPOWER (camino histórico intacto)', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha' })
  try {
    const db = createBroadcastDatabase(':memory:')
    const engine = new BroadcastEngine({
      db,
      dispatcher: { dispatch: async () => ({ success: true, externalMessageId: 'x' }) } as never,
      lockChecker: { checkLock: async () => ({ available: true }) } as never,
      suppressionStore: new LocalSuppressionStore(db, new ConsentStore(db)),
      // (fusión B2×repair) el consentStore es OBLIGATORIO en el engine; en el
      // camino albra de este test, la tienda local de siempre.
      consentStore: new ConsentStore(db),
    })
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    const inBusinessHours = new Date('2026-11-16T15:00:00Z')
    await engine.processNextItem(c.id, inBusinessHours)
    assert.equal(crm.peticiones.length, 0, 'el modo albra jamás consulta al dueño por HTTP')
  } finally { await crm.cerrar() }
})

test('T-WIRE-U02: whatspower-crm — sin decisión de consentimiento en el CRM → SKIPPED_NO_CONSENT (silencio ≠ consentimiento)', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: { consentido: null, suprimido: false, contactable: false } })
  try {
    const { engine } = motorConDueño(crm)
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    const res = await engine.processNextItem(c.id, new Date('2026-11-16T15:00:00Z'))
    assert.equal(res.status, 'SKIPPED_NO_CONSENT')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 1)
  } finally { await crm.cerrar() }
})

test('T-WIRE-U03: whatspower-crm — consentimiento vigente y sin supresión en el CRM → despacho (SENT local, SENT=0 real)', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const { engine } = motorConDueño(crm)
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    const res = await engine.processNextItem(c.id, new Date('2026-11-16T15:00:00Z'))
    assert.equal(res.status, 'SENT')
    // la cadena JIT consultó consentimiento y candados al dueño
    assert.equal(crm.contar('GET', '/api/bot/consentimiento') >= 1, true)
    assert.equal(crm.contar('GET', '/api/bot/lock') >= 1, true)
  } finally { await crm.cerrar() }
})

test('T-WIRE-U04: whatspower-crm — la baja llega DESPUÉS de crear la campaña → JIT SUPPRESSED (caché invalidada)', async () => {
  const estado = { consentido: true, suprimido: false, contactable: true }
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: estado })
  try {
    const db = createBroadcastDatabase(':memory:')
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const engine = new BroadcastEngine({
      db,
      dispatcher: { dispatch: async () => ({ success: true, externalMessageId: 'x' }) } as never,
      lockChecker: new CandadosPorCrmPort(puerto),
      suppressionStore: new SupresionPorCrmPort(puerto, new LocalSuppressionStore(db, new ConsentStore(db))),
      consentStore: new ConsentimientoPorCrmPort(puerto),
    })
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento') >= 1, true, 'createCampaign leyó al dueño')
    // la baja llega al DUEÑO entre la creación y el JIT → el espejo del mock cambia
    estado.suprimido = true
    estado.contactable = false
    puerto.invalidarCachéContacto('org_alpha', '573009998877')
    const res = await engine.processNextItem(c.id, new Date('2026-11-16T15:00:00Z'))
    assert.equal(res.status, 'SUPPRESSED')
  } finally { await crm.cerrar() }
})

test('T-WIRE-U05: whatspower-crm — candado vivo en el CRM → ABORTED_LOCK_ACTIVE (la dueña arbitra)', async () => {
  const candados = new Map<string, { conversationId: string | null; locked: boolean; holder: string | null; leaseUntil: string | null }>()
  const crm = await levantarMockCrm({
    organizationId: 'org_alpha',
    estadoContacto: { consentido: true, suprimido: false, contactable: true },
    candadosPorContacto: candados,
  })
  try {
    const db = createBroadcastDatabase(':memory:')
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const engine = new BroadcastEngine({
      db,
      dispatcher: { dispatch: async () => ({ success: true, externalMessageId: 'x' }) } as never,
      lockChecker: new CandadosPorCrmPort(puerto),
      suppressionStore: new SupresionPorCrmPort(puerto, new LocalSuppressionStore(db, new ConsentStore(db))),
      consentStore: new ConsentimientoPorCrmPort(puerto),
    })
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    // el lock aparece EN EL DUEÑO antes del despacho (2A tomó el hilo).
    // El pre-filtro de creación ya había consultado el candado → la caché de
    // esa lectura se invalida (equivalente a que expire el TTL ≤ 60 s).
    candados.set('573009998877', { conversationId: 'cv_1', locked: true, holder: '2a-flujo', leaseUntil: new Date(Date.now() + 60_000).toISOString() })
    puerto.invalidarCachéCandado('org_alpha', 'c:573009998877')
    const res = await engine.processNextItem(c.id, new Date('2026-11-16T15:00:00Z'))
    assert.equal(res.status, 'ABORTED_LOCK_ACTIVE')
    assert.equal(crm.contar('GET', '/api/bot/lock') >= 1, true)
  } finally { await crm.cerrar() }
})

test('T-WIRE-U06: whatspower-crm — dueño CAÍDO tras crear la campaña → SKIPPED_SUPPRESSION_UNAVAILABLE', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  const db = createBroadcastDatabase(':memory:')
  const puerto = puertoCrmWhatsPowerDeEntorno({
    env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
  })
  try {
    const engine = new BroadcastEngine({
      db,
      dispatcher: { dispatch: async () => ({ success: true, externalMessageId: 'x' }) } as never,
      lockChecker: new CandadosPorCrmPort(puerto),
      suppressionStore: new SupresionPorCrmPort(puerto, new LocalSuppressionStore(db, new ConsentStore(db))),
      consentStore: new ConsentimientoPorCrmPort(puerto),
    })
    const c = await campañaDe(engine, 'org_alpha', '573009998877')
    // el dueño CAE (apagamos el mock): el estado del contacto es DESCONOCIDO.
    // La lectura de creación quedó en caché (TTL ≤ 60 s documentado); se
    // invalida para que el JIT re-consulte — con la dueña caída, fail-closed.
    await new Promise<void>((r) => crm.server.close(() => r()))
    puerto.invalidarCachéContacto('org_alpha', '573009998877')
    const res = await engine.processNextItem(c.id, new Date('2026-11-16T15:00:00Z'))
    assert.equal(res.status, 'SKIPPED_SUPPRESSION_UNAVAILABLE')
  } finally { await crm.cerrar() }
})

test('T-WIRE-U07: whatspower-crm — degradación parcial (503 solo en consentimiento) → fail-closed en creación y en JIT', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', caidaSoloConsentimiento: true, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const db = createBroadcastDatabase(':memory:')
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const engine = new BroadcastEngine({
      db,
      dispatcher: { dispatch: async () => ({ success: true, externalMessageId: 'x' }) } as never,
      lockChecker: new CandadosPorCrmPort(puerto),
      suppressionStore: new SupresionPorCrmPort(puerto, new LocalSuppressionStore(db, new ConsentStore(db))),
      consentStore: new ConsentimientoPorCrmPort(puerto),
    })
    // el pre-filtro usa el MISMO endpoint → 503: la creación no puede pre-filtrar
    // con el dueño degradado → lanza (fail-closed honesto, jamás inventa).
    await assert.rejects(() => campañaDe(engine, 'org_alpha', '573009998877'))
    const consent = new ConsentimientoPorCrmPort(puerto)
    await assert.rejects(() => consent.hasActiveConsent('org_alpha', '573009998877'), /dueño del consentimiento no respondió/)
  } finally { await crm.cerrar() }
})
