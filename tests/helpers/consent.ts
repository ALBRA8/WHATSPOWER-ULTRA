/**
 * consent.ts — helper de pruebas para el ConsentStore obligatorio.
 *
 * (reparación 2026-11-17) Con el consentStore OBLIGATORIO en BroadcastEngine,
 * las pruebas que esperan despachos exitosos deben SEMBRAR consentimiento
 * previo vigente (Ley 1581) para los contactos de cada campaña.
 * Sembrar por campaña (leyendo los ítems reales en la BD) evita duplicar los
 * teléfonos ficticios y funciona tanto con campañas creadas vía CSV como con
 * ítems insertados directamente.
 */
import type { DatabaseSync } from 'node:sqlite'
import { ConsentStore } from '../../src/safety/consent-store.ts'
import type { ConsentimientoJit } from '../../src/queue/broadcast-worker.ts'

/**
 * (fusión B2×repair) El engine expone su consentStore como `ConsentimientoJit`
 * (la forma mínima: tienda local O shim del dueño único por CrmPort). Sembrar
 * consentimiento exige la tienda local REAL: este helper la estrecha con un
 * check de ejecución explícito en vez de un cast silencioso.
 */
function tiendaLocalReal(consentStore: ConsentimientoJit): ConsentStore {
  if (!(consentStore instanceof ConsentStore)) {
    throw new Error('seedConsent* exige la tienda local REAL de consentimiento (modo albra); el shim del dueño único (CrmPort) no es sembrable desde el arnés de pruebas')
  }
  return consentStore
}

/** Otorga consentimiento ACTIVE a todos los contactos de una campaña. */
export function seedConsentForCampaign(
  db: DatabaseSync,
  consentStore: ConsentimientoJit,
  organizationId: string,
  campaignId: string,
): void {
  const store = tiendaLocalReal(consentStore)
  const rows = db.prepare(
    'SELECT DISTINCT contact_phone FROM campaign_items WHERE campaign_id = ?'
  ).all(campaignId) as Array<{ contact_phone: string }>
  for (const row of rows) {
    store.recordConsent({
      organizationId,
      contactPhone: row.contact_phone,
      whoAuthorized: 'Usuario Demo',
      channel: 'WHATSAPP_OPTIN',
      textShown: 'Autorizo recibir comunicaciones de la organización (datos de prueba)',
      source: 'test_seed',
    })
  }
}

/** Otorga consentimiento ACTIVE a un teléfono concreto (datos de prueba). */
export function seedConsentPhone(
  consentStore: ConsentimientoJit,
  organizationId: string,
  phone: string,
): void {
  tiendaLocalReal(consentStore).recordConsent({
    organizationId,
    contactPhone: phone,
    whoAuthorized: 'Usuario Demo',
    channel: 'WHATSAPP_OPTIN',
    textShown: 'Autorizo recibir comunicaciones de la organización (datos de prueba)',
    source: 'test_seed',
  })
}
