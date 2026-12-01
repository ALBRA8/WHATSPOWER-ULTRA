import type { LockCheckResult, LockChecker, SuppressionChecker } from '../types.ts'
import type { LocalSuppressionStore } from '../safety/suppression.ts'
import type { CrmPort } from './tipos.ts'
import { SupresionNoDisponible } from './tipos.ts'

/**
 * Las capas que inyecta el modo `whatspower-crm` en los puntos donde 2B
 * consume consentimiento / bajas / locks (Parte C, D-041):
 *
 *  - worker de campañas: checks JIT D1 (supresión), D1.5 (consentimiento) y
 *    D2 (lock) de `processNextItem`;
 *  - chat del panel: JIT de supresión y lock antes de responder;
 *  - opt-out / opt-in del panel: escrituras al dueño único + espejo local.
 *
 * Reglas congeladas (idénticas a las de 2A):
 *  1. LECTURA = el CRM manda; el espejo local SOLO ACOTA (unión conservadora:
 *     suprimido = crm.suprimido || local.suprimido). El especo jamás autoriza.
 *  2. FAIL-CLOSED: dueño no disponible → excepción `SupresionNoDisponible` /
 *     available:false con error — los checks JIT de 2B ya la convierten en
 *     SKIPPED_SUPPRESSION_UNAVAILABLE / SKIPPED_LOCK_UNAVAILABLE (y ahora
 *     SKIPPED_CONSENT_UNAVAILABLE para el consentimiento, que antes era local
 *     y no podía fallar de red).
 *  3. ESCRITURA = espejo local SIEMPRE (una baja jamás se pierde) + CRM
 *     mejor-esfuerzo con el resultado reportado.
 */
export class SupresionPorCrmPort implements SuppressionChecker {
  private puerto: CrmPort
  private local: LocalSuppressionStore

  constructor(puerto: CrmPort, local: LocalSuppressionStore) {
    this.puerto = puerto
    this.local = local
  }

  /** Firma de 2B: (phone, org) — el dueño único responde por (org, contacto). */
  async isSuppressed(phone: string, org: string): Promise<boolean> {
    if (!org) throw new Error('ORG_REQUIRED: la supresión es por organización (5.B)')
    const estado = await this.puerto.consultarContacto(org, phone)
    if (estado.failClosed) {
      throw new SupresionNoDisponible(
        `el dueño del consentimiento no respondió: ${estado.error || 'fail-closed'}`,
        estado.contractError === true
      )
    }
    return estado.suprimido || this.local.isSuppressed(phone, org)
  }

  async addSuppression(org: string, phone: string, reason: string): Promise<{ crmSincronizado: boolean }> {
    // LOCAL SIEMPRE (revoca consentimiento local además — comportamiento 5.B)
    this.local.addSuppression(org, phone, reason)
    const motivo = esBajaVoluntaria(reason) ? 'baja' : 'supresion'
    const r = await this.puerto.suprimir(org, phone, motivo, { fuente: '2b', nota: reason.slice(0, 1000) })
    if (!r.ok) {
      console.warn(`[crmport] baja de ${org} no sincronizada con el CRM (el espejo local la protege): ${r.error}`)
    }
    return { crmSincronizado: r.ok }
  }

  async removeSuppression(org: string, phone: string): Promise<{ crmSincronizado: boolean }> {
    this.local.removeSuppression(org, phone)
    const r = await this.puerto.quitarSupresion(org, phone)
    if (!r.ok) {
      console.warn(`[crmport] reactivación de ${org} no sincronizada con el CRM (el espejo local quedó limpia): ${r.error}`)
    }
    return { crmSincronizado: r.ok }
  }
}

/** El consentimiento del dueño único: async y fail-closed (el local era sync). */
export class ConsentimientoPorCrmPort {
  private puerto: CrmPort
  constructor(puerto: CrmPort) {
    this.puerto = puerto
  }
  /** `true` SOLO con decisión positiva vigente según la dueña (silencio ≠ consentimiento). */
  async hasActiveConsent(orgId: string, contactPhone: string): Promise<boolean> {
    const estado = await this.puerto.consultarContacto(orgId, contactPhone)
    if (estado.failClosed) {
      throw new SupresionNoDisponible(
        `el dueño del consentimiento no respondió: ${estado.error || 'fail-closed'}`,
        estado.contractError === true
      )
    }
    return estado.consentido === true
  }
}

/** El check JIT de locks consultando al dueño único (por contacto). */
export class CandadosPorCrmPort implements LockChecker {
  private puerto: CrmPort
  constructor(puerto: CrmPort) {
    this.puerto = puerto
  }
  async checkLock(phone: string, organizationId: string): Promise<LockCheckResult> {
    if (!organizationId) {
      return { available: false, contractError: true, error: 'TENANT_CONTEXT_INVALID: checkLock exige la organización de la campaña' }
    }
    const estado = await this.puerto.consultarCandadoPorContacto(organizationId, phone)
    if (estado.failClosed) {
      // Fail-closed: estado del hilo desconocido → NO despachar (jamás flag).
      return { available: false, error: `CRM_LOCK_UNAVAILABLE: ${estado.error || 'sin respuesta del dueño'}`, contractError: estado.contractError === true }
    }
    if (estado.locked) {
      return { available: false, state: estado.holder || 'CRM_LOCKED' }
    }
    return { available: true }
  }
}

/** ¿La razón corresponde a una baja voluntaria del contacto (y no una administrativa)? */
function esBajaVoluntaria(reason: string): boolean {
  const r = reason.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  return r.includes('baja') || r.includes('opt-out') || r.includes('opt_out') || r.includes('voluntaria')
}
