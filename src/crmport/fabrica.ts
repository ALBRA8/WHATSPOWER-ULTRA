import { AdaptadorAlbra, type PiezasAlbra } from './adaptador-albra.ts'
import { CrmWhatsPowerPort, type CrmWhatsPowerConfig } from './adaptador-crm-whatspower.ts'
import type { CrmPort, CrmPortMode } from './tipos.ts'

/**
 * Fábrica del CrmPort para 2B (Parte C, D-041). Selección POR ENTORNO, mismo
 * estilo que TRANSPORT_ENGINE/WHATSPOWER_ENABLED:
 *
 * - `CRM_PORT_MODE=albra` (DEFAULT, y cualquier valor no fijado): el camino
 *   de siempre (locales + puente 2A), byte a byte el comportamiento histórico.
 * - `CRM_PORT_MODE=whatspower-crm`: HTTP contra la dueña (B1). Exige
 *   `WHATSPOWER_CRM_URL` y una llave de bot por organización
 *   (`WHATSPOWER_CRM_BOT_API_KEYS="orgId:llave,..."` con fallback a
 *   `WHATSPOWER_CRM_BOT_API_KEY` para mono-organización). Un modo desconocido
 *   es un error de ARRANQUE — nunca un modo silencioso.
 *
 * Nota E-2/H-04 del ADR-001: el interruptor `WHATSPOWER_ENABLED=false`
 * (StandaloneLockChecker que responde siempre available:true) está PROHIBIDO
 * para campañas de origen CRM; sigue siendo válido SOLO para 2B standalone
 * sin CRM. El modo `whatspower-crm` NO lo usa: la verificación con la dueña
 * es la condición de envío.
 */
export function modoCrmPortDeEntorno(env: NodeJS.ProcessEnv = process.env): CrmPortMode {
  const modo = env.CRM_PORT_MODE
  if (modo === undefined || modo === '' || modo === 'albra') return 'albra'
  if (modo === 'whatspower-crm') return 'whatspower-crm'
  throw new Error(`CRM_PORT_MODE inválida: "${modo}" (valores: albra | whatspower-crm)`)
}

export interface OpcionesEntornoCrmPort {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  cacheTtlMs?: number
  fetchImpl?: typeof fetch
}

/** El puerto `whatspower-crm` a partir del entorno (error de ARRANQUE si falta la URL). */
export function puertoCrmWhatsPowerDeEntorno(opciones: OpcionesEntornoCrmPort = {}): CrmWhatsPowerPort {
  const env = opciones.env ?? process.env
  const baseUrl = env.WHATSPOWER_CRM_URL
  if (!baseUrl) {
    throw new Error('CRM_PORT_MODE=whatspower-crm exige WHATSPOWER_CRM_URL (la base del CRM-WHATSPOWER, p. ej. http://127.0.0.1:3000)')
  }
  const porOrg = new Map<string, string>()
  const crudo = env.WHATSPOWER_CRM_BOT_API_KEYS || ''
  for (const par of crudo.split(',')) {
    const recortado = par.trim()
    if (!recortado) continue
    const idx = recortado.indexOf(':')
    if (idx <= 0) continue
    porOrg.set(recortado.slice(0, idx).trim(), recortado.slice(idx + 1).trim())
  }
  const single = env.WHATSPOWER_CRM_BOT_API_KEY || null
  const config: CrmWhatsPowerConfig = {
    baseUrl,
    credencialPorOrg: (orgId) => {
      const propia = porOrg.get(orgId)
      if (propia) return propia
      if (porOrg.size > 0) return null // jamás la credencial de otra org
      return single
    },
    ...(opciones.timeoutMs !== undefined ? { timeoutMs: opciones.timeoutMs } : {}),
    // TTL de la caché fail-closed por env (acotado 5..60 s por el adaptador):
    // útil para laboratorio/E2E; producción usa el default de 30 s.
    ...(opciones.cacheTtlMs !== undefined
      ? { cacheTtlMs: opciones.cacheTtlMs }
      : env.WHATSPOWER_CRM_CACHE_TTL_MS
        ? { cacheTtlMs: Number(env.WHATSPOWER_CRM_CACHE_TTL_MS) }
        : {}),
    ...(opciones.fetchImpl ? { fetchImpl: opciones.fetchImpl } : {}),
  }
  return new CrmWhatsPowerPort(config)
}

/** El puerto para 2B según el entorno. */
export function crearCrmPort(piezasAlbra: PiezasAlbra, opciones: OpcionesEntornoCrmPort = {}): CrmPort {
  const modo = modoCrmPortDeEntorno(opciones.env ?? process.env)
  if (modo === 'albra') return new AdaptadorAlbra(piezasAlbra)
  return puertoCrmWhatsPowerDeEntorno(opciones)
}
