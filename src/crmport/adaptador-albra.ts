import type { ConsentStore } from '../safety/consent-store.ts'
import type { LocalSuppressionStore } from '../safety/suppression.ts'
import type { LockCheckResult, LockChecker } from '../types.ts'
import type {
  AdquisicionCandado,
  Canal,
  CrmPort,
  CrmPortMode,
  DecisionEscritura,
  EstadoCandado,
  EstadoContacto,
  LiberacionCandado,
  ResultadoEscritura,
} from './tipos.ts'

/**
 * Adaptador `albra` del CrmPort para 2B (Parte C, D-041): envuelve las piezas
 * locales SIN CAMBIOS de comportamiento — el modo DEFAULT. 2B hoy solo CONSULTA
 * locks (jamás los adquiere: el arbitraje era de 2A); por eso las operaciones
 * de adquisición/liberación del candado NO están soportadas en este adaptador
 * (resultado fail-closed con error explícito — nunca un éxito fingido).
 */
export interface PiezasAlbra {
  consentStore: ConsentStore
  /** La tienda local CONCRETA: tiene isSuppressed + addSuppression/removeSuppression. */
  suppressionChecker: LocalSuppressionStore
  lockChecker?: LockChecker
}

export class AdaptadorAlbra implements CrmPort {
  readonly modo: CrmPortMode = 'albra'
  private consentStore: ConsentStore
  private suppressionChecker: LocalSuppressionStore
  private lockChecker?: LockChecker

  constructor(piezas: PiezasAlbra) {
    this.consentStore = piezas.consentStore
    this.suppressionChecker = piezas.suppressionChecker
    this.lockChecker = piezas.lockChecker
  }

  async consultarContacto(orgId: string, contacto: string, _canal?: Canal): Promise<EstadoContacto> {
    // Silencio NO es consentimiento (misma regla fail-closed que la dueña).
    const consentido: boolean | null = this.consentStore.hasActiveConsent(orgId, contacto) ? true : null
    let suprimido = false
    let contractError = false
    try {
      suprimido = await this.suppressionChecker.isSuppressed(contacto, orgId)
    } catch (err) {
      // La tienda local de 2B lanza sin organización (5.B): fail-closed auditable.
      suprimido = false
      contractError = true
      void err
    }
    return { consentido, suprimido, contactable: consentido === true && !suprimido, ...(contractError ? { contractError: true } : {}) }
  }

  async fijarConsentimiento(
    orgId: string,
    contacto: string,
    consentido: boolean,
    decision?: DecisionEscritura
  ): Promise<ResultadoEscritura> {
    if (!consentido) {
      const cambio = this.consentStore.revokeConsent(orgId, contacto, decision?.nota || 'Revocación vía CrmPort (albra)', 'crm-port')
      return { ok: cambio, error: cambio ? undefined : 'sin registro de consentimiento activo' }
    }
    this.consentStore.recordConsent({
      organizationId: orgId,
      contactPhone: contacto,
      whoAuthorized: decision?.fuente || 'crm-port',
      channel: 'whatsapp',
      textShown: decision?.nota || '',
      source: 'crm-port',
    })
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async suprimir(orgId: string, contacto: string, motivo: string, decision?: DecisionEscritura): Promise<ResultadoEscritura> {
    this.suppressionChecker.addSuppression(orgId, contacto, decision?.nota || motivo || 'Supresión vía CrmPort (albra)')
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async quitarSupresion(orgId: string, contacto: string): Promise<ResultadoEscritura> {
    this.suppressionChecker.removeSuppression(orgId, contacto)
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async consultarCandado(orgId: string, conversationId: string): Promise<EstadoCandado> {
    if (!this.lockChecker) {
      return { locked: false, holder: null, leaseUntil: null, conversationId, failClosed: true, error: 'sin checker de locks configurado', contractError: true }
    }
    const r: LockCheckResult = await this.lockChecker.checkLock(conversationId, orgId)
    if (r.contractError || (!r.available && !r.state && r.error)) {
      return { locked: false, holder: null, leaseUntil: null, conversationId, failClosed: true, error: r.error || 'lock check fail-closed', contractError: r.contractError === true }
    }
    return { locked: !r.available, holder: r.state ?? null, leaseUntil: null, conversationId }
  }

  async consultarCandadoPorContacto(orgId: string, contacto: string): Promise<EstadoCandado> {
    return this.consultarCandado(orgId, contacto)
  }

  async adquirirCandado(_orgId: string, _conversationId: string, _holder: string, _ttlSegundos?: number): Promise<AdquisicionCandado> {
    // 2B nunca adquirió candados: el arbitraje era de 2A. El acquire es del
    // dueño único (adaptador whatspower-crm) — jamás un éxito fingido aquí.
    return { ok: false, failClosed: true, error: 'OPERACION_NO_SOPORTADA_EN_ALBRA_2B: el candado se adquiere contra la dueña (whatspower-crm)' }
  }

  async liberarCandado(_orgId: string, _conversationId: string, _holder: string): Promise<LiberacionCandado> {
    return { ok: false, failClosed: true, error: 'OPERACION_NO_SOPORTADA_EN_ALBRA_2B: el candado se libera contra la dueña (whatspower-crm)' }
  }
}
