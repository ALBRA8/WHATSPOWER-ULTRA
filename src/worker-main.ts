/**
 * worker-main.ts — PUNTO DE ENTRADA del proceso persistente de ULTRA
 * (OLEADA 2: procesos persistentes — decisión de negocio 2026-11-11).
 *
 * Proceso daemon que consume la cola de difusión de forma CONTINUA:
 *
 *   node --experimental-strip-types src/worker-main.ts
 *   (o: npm run worker)
 *
 * Cableado de producción (mismos adaptadores que server.ts, sin duplicar
 * lógica — regla 1 del proyecto):
 *   - Dispatcher POR ORGANIZACIÓN: TRANSPORT_ENGINE=meta_cloud →
 *     MetaCloudDispatcher (credenciales Meta de CADA org, decisión
 *     2026-11-11 #7); en su defecto HttpCrmDaemonDispatcher (puente al
 *     daemon del CRM), ambos con salvaguarda ALLOW_REAL_DISPATCH.
 *   - Locks 2A y supresiones JIT (Composite: local + servicio 2A) —
 *     desactivables solo para desarrollo aislado (WHATSPOWER_ENABLED=false).
 *   - Recuperación ante caídas al arrancar (recoverFromCrash) y
 *     reconciliación de claims expirados en cada tick.
 *
 * Fail-closed de producción (orden de cierre 2026-11-06): con
 * NODE_ENV=production, si la configuración es insegura el proceso NO arranca
 * (productionConfigProblems) y la salvaguarda de despacho queda activa.
 * Parada graciosa: SIGTERM/SIGINT detienen el bucle y ESPERAN el tick en
 * vuelo antes de salir (los ítems DISPATCHING terminan su ciclo; nada se
 * pierde ni se duplica).
 */
import { createBroadcastDatabase } from './db.ts'
import { BroadcastEngine } from './queue/broadcast-worker.ts'
import { PersistentBroadcastWorker } from './queue/persistent-worker.ts'
import { HttpCrmDaemonDispatcher } from './adapters/dispatcher.ts'
import { MetaCloudDispatcher } from './adapters/meta-cloud-dispatcher.ts'
import { Http2ALockChecker, StandaloneLockChecker } from './safety/lock-checker.ts'
import { LocalSuppressionStore, Http2ASuppressionChecker, CompositeSuppressionChecker } from './safety/suppression.ts'
import { ConsentStore } from './safety/consent-store.ts'
import { ConsentimientoPorCrmPort, CandadosPorCrmPort, SupresionPorCrmPort } from './crmport/capas-crm.ts'
import { modoCrmPortDeEntorno, puertoCrmWhatsPowerDeEntorno } from './crmport/fabrica.ts'
import { verificarDespliegue } from './crmport/guarda.ts'
import { productionConfigProblems } from './security.ts'

// Carga el .env del repo si existe (mismo patrón que Capa 2A/3).
try { process.loadEnvFile() } catch { /* sin .env: se usa el entorno del proceso */ }

// GUARDA DE DESPLIEGUE / CRM_PORT_MODE (enmienda E-10): matriz de arranque
// que falla rápido — una combinación inválida (DESPLEGUE × CRM_PORT_MODE ×
// URL del dueño) NO arranca el worker. Sin DESPLIEGUE el comportamiento es
// el histórico byte a byte. Va PRIMERO, antes de cualquier otro guard.
try {
  verificarDespliegue()
} catch (err) {
  console.error(`[worker 2B ✋] ${(err as Error).message}`)
  process.exit(1)
}

const isProduction = process.env.NODE_ENV === 'production'

// Guard fail-closed: en producción la configuración insegura NO arranca el
// worker (jamás valores en el log — solo los nombres de las variables).
if (isProduction) {
  const problems = productionConfigProblems()
  if (problems.length > 0) {
    console.error('[worker 2B ✋] Arranque bloqueado por configuración insegura/incompleta:')
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(1)
  }
}

// (reparación 2026-11-17, FASE 1.D) Guard EXPLÍCITO de pacing: el throttling
// anti-baneo es OBLIGATORIO en producción. WORKER_DISABLE_PACING=1|true aborta
// el proceso con código 1 aunque el guard general hubiese sido omitido.
// Sin pacing el número acaba bloqueado por Meta — es una puerta de protección
// del canal, no una preferencia de rendimiento.
const pacingDisabled = ['1', 'true'].includes(String(process.env.WORKER_DISABLE_PACING || '').trim().toLowerCase())
if (isProduction && pacingDisabled) {
  console.error('[worker 2B ✋] Arranque bloqueado: WORKER_DISABLE_PACING está prohibido en producción (el pacing anti-baneo protege el número)')
  process.exit(1)
}

if (process.env.ALLOW_REAL_DISPATCH !== 'true') {
  console.warn('[worker 2B AVISO] ALLOW_REAL_DISPATCH != true: todo despacho quedará BLOQUEADO por la salvaguarda (fail-closed).')
}

const db = createBroadcastDatabase(process.env.BROADCAST_DB_PATH)

// (reparación 2026-11-17) ConsentStore OBLIGATORIO en el worker: sin registro de
// consentimiento (Ley 1581) el engine ni siquiera se construye y las bajas
// procesadas aquí revocan el consentimiento en el store.
const consentStore = new ConsentStore(db)

const whatsPowerEnabled = process.env.WHATSPOWER_ENABLED !== 'false'
const useMetaCloud = process.env.TRANSPORT_ENGINE === 'meta_cloud'
const dispatcher = useMetaCloud
  ? new MetaCloudDispatcher()
  : new HttpCrmDaemonDispatcher({ allowRealDispatch: process.env.ALLOW_REAL_DISPATCH === 'true' })

// B2 (D-041, Parte C): con CRM_PORT_MODE=whatspower-crm los checks JIT de
// consentimiento/bajas/locks van al DUEÑO ÚNICO (CRM-WHATSPOWER) con caché
// fail-closed ≤ 60 s. El default `albra` construye exactamente los objetos de
// siempre — byte a byte el comportamiento histórico. El modo whatspower-crm
// NO usa el puente 2A ni el interruptor standalone (E-2/H-04: prohibido para
// campañas de origen CRM).
const modoCrmPort = modoCrmPortDeEntorno()
const crmPort = modoCrmPort === 'whatspower-crm' ? puertoCrmWhatsPowerDeEntorno() : undefined
if (crmPort) console.log('[worker 2B · CrmPort] modo whatspower-crm: consentimiento, bajas y candados viven en el CRM-WHATSPOWER')

const lockChecker = crmPort
  ? new CandadosPorCrmPort(crmPort)
  : whatsPowerEnabled ? new Http2ALockChecker({ enabled: true }) : new StandaloneLockChecker()
const suppressionStore = crmPort
  ? new SupresionPorCrmPort(crmPort, new LocalSuppressionStore(db, consentStore))
  : whatsPowerEnabled
    ? new CompositeSuppressionChecker(new LocalSuppressionStore(db, consentStore), new Http2ASuppressionChecker())
    : new LocalSuppressionStore(db, consentStore)

const engine = new BroadcastEngine({
  db,
  dispatcher,
  lockChecker,
  suppressionStore,
  // (reparación 2026-11-17) OBLIGATORIO: el engine YA NO se construye sin
  // registro de consentimiento. B2 (D-041): con el dueño único el check JIT
  // es async fail-closed vía CrmPort; en modo albra, la tienda local de
  // siempre (las bajas procesadas aquí revocan el consentimiento local).
  consentStore: crmPort ? new ConsentimientoPorCrmPort(crmPort) : consentStore,
  // (hallazgo 9) pacing DURABLE por organización activo en el worker de
  // producción (WORKER_DISABLE_PACING=1 lo desactiva SOLO para laboratorio).
  durablePacing: process.env.WORKER_DISABLE_PACING !== '1',
})

// Recuperación ante caídas ANTES de consumir (ítems transitorios de una
// ejecución anterior vuelven a un estado honesto y reclamable).
const recovery = engine.recoverFromCrash()
if (recovery.recoveredCount > 0) {
  console.log(`[worker 2B] Recuperación ante caídas: ${recovery.recoveredCount} ítems transitorios restablecidos`)
}

const worker = new PersistentBroadcastWorker({
  engine,
  tickIntervalMs: Number(process.env.WORKER_TICK_MS || 5_000),
  itemsPerCampaignPerTick: Number(process.env.WORKER_ITEMS_PER_CAMPAIGN || 5),
  maxCampaignsPerTick: Number(process.env.WORKER_MAX_CAMPAIGNS || 20),
  staleClaimSeconds: Number(process.env.WORKER_STALE_SECONDS || 900),
  logger: (line) => console.log(line),
  // (hallazgo 7) el proceso worker PERMANECE VIVO: el timer del bucle queda
  // referenciado hasta la parada graciosa (SIGTERM/SIGINT). Sin esto el proceso
  // podía terminar inmediatamente tras arrancar (timer unref + sin otros refs).
  keepProcessAlive: true,
  // (hallazgo 9) el worker respeta el pacing entre despachos (interrumpible
  // SOLO para laboratorio con WORKER_DISABLE_PACING=1). (2026-12-05) las
  // esperas de pacing viven FUERA del tick y quedan ACOTADAS a
  // WORKER_MAX_PACING_WAIT_MS (default 60 s): el engine re-valida el intervalo
  // real en cada intento, así que el techo solo trocea la espera — jamás la
  // evada.
  respectPacing: process.env.WORKER_DISABLE_PACING !== '1',
  maxPacingWaitMs: Number(process.env.WORKER_MAX_PACING_WAIT_MS || 60_000),
})

console.log(`[worker 2B] proceso persistente ULTRA iniciado (transporte=${useMetaCloud ? 'meta_cloud POR ORGANIZACIÓN' : 'crm_daemon'}, db=${process.env.BROADCAST_DB_PATH || '<repo>/db/broadcast.db'})`)
worker.start()

async function gracefulShutdown(signal: string): Promise<void> {
  console.log(`[worker 2B] ${signal} recibido: parada graciosa (esperando tick en vuelo)…`)
  try {
    await worker.stop()
  } finally {
    process.exit(0)
  }
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM') })
process.on('SIGINT', () => { void gracefulShutdown('SIGINT') })

// Errores no capturados: el worker NO muere por un fallo de un tick/campaña,
// pero un fallo del propio bucle de eventos se reporta y termina limpio.
process.on('uncaughtException', (err) => {
  console.error('[worker 2B] excepción no capturada (parada de emergencia):', err.message)
  void gracefulShutdown('uncaughtException')
})
process.on('unhandledRejection', (reason) => {
  // (A5-08) Una rejection suelta NO tumba el worker (los ticks capturan sus
  // propios errores); se loguea para observabilidad sin perder el bucle.
  console.error('[worker 2B] unhandledRejection:', reason instanceof Error ? reason.message : reason)
})
