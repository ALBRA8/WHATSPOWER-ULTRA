import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CrmWhatsPowerPort } from '../src/crmport/adaptador-crm-whatspower.ts'
import { AdaptadorAlbra } from '../src/crmport/adaptador-albra.ts'
import { modoCrmPortDeEntorno, puertoCrmWhatsPowerDeEntorno } from '../src/crmport/fabrica.ts'
import { levantarMockCrm } from './helpers/mock-crm-whatspower.ts'
import { createBroadcastDatabase } from '../src/db.ts'
import { ConsentStore } from '../src/safety/consent-store.ts'
import { LocalSuppressionStore } from '../src/safety/suppression.ts'
import { MockLockChecker } from '../src/safety/lock-checker.ts'

/**
 * B2 (D-041, Parte C) — CONTRATO del CrmPort de 2B, contra un CRM simulado
 * con el contrato real (eco de organización, 409 lock_held, 503 fail-closed).
 * Sin red externa; SENT=0 por naturaleza.
 */

const ORG = 'org_alpha'
const OTRO = 'org_beta'

test('T-PORT-U01: consultarContacto mapea al dueño; sin credencial de la org → fail-closed SIN red', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const estado = await puerto.consultarContacto(ORG, '573009998877')
    assert.equal(estado.contactable, true)
    assert.match(crm.peticiones[0].autorización || '', /^Bearer /)

    // mapa multi-org: la org SIN llave jamás usa la de otra
    const porOrg = new Map([[ORG, 'llave_a']])
    const sinLlave = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: (org) => porOrg.get(org) ?? null })
    const sin = await sinLlave.consultarContacto(OTRO, '573009998877')
    assert.equal(sin.failClosed, true)
    assert.match(sin.error || '', /TENANT_CREDENTIAL_MISSING/)
    assert.equal(crm.peticiones.length, 1, 'sin llave no hubo red')
  } finally { await crm.cerrar() }
})

test('T-PORT-U02: TENANT_UNVERIFIED / TENANT_MISMATCH / 503 → fail-closed (y el error jamás se cachea)', async () => {
  const sinEco = await levantarMockCrm({ organizationId: ORG, sinEcoOrg: true, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const p1 = new CrmWhatsPowerPort({ baseUrl: sinEco.url, credencialPorOrg: () => 'k'.repeat(20) })
    const e1 = await p1.consultarContacto(ORG, '573009998877')
    assert.equal(e1.failClosed, true)
    assert.match(e1.error || '', /TENANT_UNVERIFIED/)
    assert.equal(e1.contactable, false)
  } finally { await sinEco.cerrar() }

  const ecoAjeno = await levantarMockCrm({ organizationId: ORG, ecoOtraOrg: OTRO })
  try {
    const p2 = new CrmWhatsPowerPort({ baseUrl: ecoAjeno.url, credencialPorOrg: () => 'k'.repeat(20) })
    const e2 = await p2.consultarContacto(ORG, '573009998877')
    assert.equal(e2.failClosed, true)
    assert.match(e2.error || '', /TENANT_MISMATCH/)
    assert.equal(e2.contractError, true)
  } finally { await ecoAjeno.cerrar() }

  const caida = await levantarMockCrm({ organizationId: ORG, caida: true })
  try {
    const p3 = new CrmWhatsPowerPort({ baseUrl: caida.url, credencialPorOrg: () => 'k'.repeat(20) })
    await p3.consultarContacto(ORG, '573009998877')
    await p3.consultarContacto(ORG, '573009998877')
    assert.equal(caida.contar('GET', '/api/bot/consentimiento'), 2, 'el error NUNCA se cachea: cada llamada vuelve a la red')
  } finally { await caida.cerrar() }
})

test('T-PORT-U03: candados por contacto — el dueño resuelve la conversación; fail-closed si no responde', async () => {
  const leaseUntil = new Date(Date.now() + 60_000).toISOString()
  const crm = await levantarMockCrm({
    organizationId: ORG,
    candadosPorContacto: new Map([
      ['573001112233', { conversationId: 'cv_9', locked: true, holder: '2a-flujo', leaseUntil }],
      ['573004445555', { conversationId: null, locked: false, holder: null, leaseUntil: null }],
    ]),
  })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const ocupado = await puerto.consultarCandadoPorContacto(ORG, '573001112233')
    assert.deepEqual({ locked: ocupado.locked, holder: ocupado.holder, conversationId: ocupado.conversationId }, { locked: true, holder: '2a-flujo', conversationId: 'cv_9' })
    // contacto sin conversación en el CRM: no puede haber candado (respuesta definida)
    const libre = await puerto.consultarCandadoPorContacto(ORG, '573004445555')
    assert.equal(libre.locked, false)
    assert.equal(libre.conversationId, null)
  } finally { await crm.cerrar() }

  const caida = await levantarMockCrm({ organizationId: ORG, caida: true })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: caida.url, credencialPorOrg: () => 'k'.repeat(20) })
    const fc = await puerto.consultarCandadoPorContacto(ORG, '573001112233')
    assert.equal(fc.failClosed, true)
    assert.equal(fc.locked, false, 'fail-closed NO significa libre: el consumidor ve failClosed y no despacha')
    assert.ok(fc.error)
  } finally { await caida.cerrar() }
})

test('T-PORT-U04: escrituras de baja/reactivación llegan al dueño con motivo y canal', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const r1 = await puerto.suprimir(ORG, '573009998877', 'baja', { fuente: '2b', nota: 'opt-out del panel' })
    assert.equal(r1.ok, true)
    assert.equal(r1.estado?.suprimido, true)
    const r2 = await puerto.quitarSupresion(ORG, '573009998877')
    assert.equal(r2.ok, true)
    assert.equal(r2.estado?.suprimido, false)
    const post = crm.peticiones.find((p) => p.método === 'POST' && p.ruta.split('?')[0] === '/api/bot/supresion')
    assert.equal(post?.cuerpo?.motivo, 'baja')
    assert.equal(post?.cuerpo?.channel, 'whatsapp')
  } finally { await crm.cerrar() }
})

test('T-PORT-U05: fábrica — default albra, desconocido lanza, whatspower-crm exige URL', () => {
  assert.equal(modoCrmPortDeEntorno({}), 'albra')
  assert.throws(() => modoCrmPortDeEntorno({ CRM_PORT_MODE: 'otra-cosa' }), /CRM_PORT_MODE inválida/)
  assert.throws(() => puertoCrmWhatsPowerDeEntorno({ env: { CRM_PORT_MODE: 'whatspower-crm' } }), /WHATSPOWER_CRM_URL/)
})

test('T-PORT-U06: adaptador albra — paridad con las tiendas locales; acquire NO soportado (jamás éxito fingido)', async () => {
  const db = createBroadcastDatabase(':memory:')
  const consentStore = new ConsentStore(db)
  const local = new LocalSuppressionStore(db, consentStore)
  const lock = new MockLockChecker()
  const puerto = new AdaptadorAlbra({ consentStore, suppressionChecker: local, lockChecker: lock })
  assert.equal(puerto.modo, 'albra')

  const antes = await puerto.consultarContacto(ORG, '573009998877')
  assert.equal(antes.consentido, null) // silencio ≠ consentimiento
  await puerto.fijarConsentimiento(ORG, '573009998877', true, { fuente: 'prueba' })
  const con = await puerto.consultarContacto(ORG, '573009998877')
  assert.equal(con.contactable, true)
  await puerto.suprimir(ORG, '573009998877', 'baja')
  const supr = await puerto.consultarContacto(ORG, '573009998877')
  assert.equal(supr.contactable, false) // la supresión gana siempre
  await puerto.quitarSupresion(ORG, '573009998877')
  const limpio = await puerto.consultarContacto(ORG, '573009998877')
  assert.equal(limpio.suprimido, false)

  // candado local: el MockLockChecker de sala limpia
  lock.setLock('573009998877', 'LOCKED_UNKNOWN', ORG)
  const cand = await puerto.consultarCandadoPorContacto(ORG, '573009998877')
  assert.equal(cand.locked, true)
  lock.releaseLock('573009998877', ORG)
  const libre = await puerto.consultarCandadoPorContacto(ORG, '573009998877')
  assert.equal(libre.locked, false)

  // acquire/liberar NO son operaciones de 2B en el modo albra: fail-closed explícito
  const a = await puerto.adquirirCandado(ORG, '573009998877', '2b')
  assert.equal(a.ok, false)
  assert.equal(a.failClosed, true)
  assert.match(a.error || '', /OPERACION_NO_SOPORTADA/)
  const l = await puerto.liberarCandado(ORG, '573009998877', '2b')
  assert.equal(l.ok, false)
  assert.equal(l.failClosed, true)
})
