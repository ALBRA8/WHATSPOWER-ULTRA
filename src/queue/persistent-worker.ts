/**
 * persistent-worker.ts — PROCESO PERSISTENTE de Capa 2B
 * (OLEADA 2: procesos persistentes ULTRA — decisión de negocio 2026-11-11).
 *
 * Hasta ahora `BroadcastEngine.processNextItem(campaignId)` solo se invocaba
 * de forma puntual (API/piloto): la cola no avanzaba sin un llamador externo.
 * Este módulo añade el bucle PERSISTENTE que convierte ULTRA en un servicio:
 *
 *   - `runOnce()`  → un tick: mantenimiento (reconciliación de claims
 *                    expirados + cuarentena B4) y consumo ROUND-ROBIN de
 *                    campañas RUNNING agrupadas por organización (equidad
 *                    multi-empresa: una org con 1000 ítems no espera detrás
 *                    de otra con 10).
 *   - `start()`    → bucle por intervalo con guard de solapamiento (un tick
 *                    largo jamás encadena otro encima de sí mismo). El bucle
 *                    SIGUE tick-eando con la cola vacía (2026-12-05: verificado
 *                    con reloj controlado — la cola drenada no apaga el bucle).
 *   - `stop()`     → parada graciosa: deja de programar y espera el tick en
 *                    vuelo (los ítems DISPATCHING terminan su ciclo).
 *
 * PACING FUERA DEL TICK (2026-12-05): las esperas de pacing (PACING_DELAY
 * informado por el engine y el intervalo inter-SENT) ya NO duermen dentro del
 * tick — un sleep inline bloqueaba a TODAS las demás organizaciones detrás de
 * la campaña en espera. Ahora se anota `pacingUntil[campana] = reloj + espera`
 * y el tick pasa a la siguiente organización; la campaña en espera simplemente
 * no se visita hasta vencer la espera (el engine re-valida el intervalo real
 * en cada intento, así que acotar la espera jamás evada el pacing). Cada espera
 * queda ACOTADA a `maxPacingWaitMs` (default 60 s): un retryAfterMs enorme
 * (cooldown, reloj desfasado) no congela el avance de la campaña por más de
 * un techo fijo — pasado el techo se re-consulta al engine, que informa el
 * resto que falta.
 *
 * REGLAS QUE EL WORKER NO ROMPE (heredadas, verificadas en pruebas):
 *   - NO auto-arranca campañas DRAFT (la puesta en marcha es una decisión
 *     explícita de la org vía API; el worker solo consume RUNNING).
 *   - NO reanuda campañas PAUSED_* (PAUSED / PAUSED_OFF_HOURS / PAUSED_COOLDOWN)
 *     por su cuenta (pausas respetadas; las transiciones de estado siguen siendo
 *     CONDICIONALES vía transitionCampaignStatus).
 *   - Cada despacho pasa por processNextItem: claim atómico, supresión JIT,
 *     lock 2A JIT, re-check de estado/ownership pre-despacho, cuarentena B4
 *     y clasificación honesta SENT/UNCERTAIN/FAILED.
 */
import type { BroadcastEngine } from './broadcast-worker.ts'

export interface TickSummary {
  tickAt: number
  durationMs: number
  /** Campañas visitadas en este tick (id → organización). */
  campaignsVisited: Array<{ campaignId: string; organizationId: string; itemsProcessed: number }>
  reconciledStaleClaims: number
  quarantinedOrgless: number
  /** (hallazgo 10) campañas PAUSED_COOLDOWN reanudadas por cooldown vencido en este tick. */
  cooldownResumed: number
  /** Conteo por resultado de ítem (SENT, UNCERTAIN_DISPATCH, …). */
  itemOutcomes: Record<string, number>
  /** (2026-12-05) esperas de pacing PROGRAMADAS en este tick (fuera del tick, no bloquean). */
  pacingWaits: number
  errors: string[]
}

export interface PersistentWorkerOptions {
  engine: BroadcastEngine
  /** Intervalo entre ticks (ms). Default 5_000; mínimo 250. */
  tickIntervalMs?: number
  /** Máximo de ítems por campaña y tick (equidad intra-org). Default 5. */
  itemsPerCampaignPerTick?: number
  /** Máximo de campañas distintas atendidas por tick. Default 20. */
  maxCampaignsPerTick?: number
  /** Antigüedad (s) a partir de la cual un claim DISPATCHING se reconcilia. Default 900. */
  staleClaimSeconds?: number
  /** Reloj inyectable (pruebas de horario comercial). Default: hora actual. */
  now?: () => Date
  logger?: (line: string) => void
  /**
   * (hallazgo 7) Mantiene vivo el PROCESO mientras el worker corre: el intervalo
   * NO se unref-ea (por defecto el timer se unref-ea para no colgar procesos de
   * prueba). `npm run worker` (worker-main) lo activa — sin esto el proceso
   * puede terminar inmediatamente tras arrancar si no hay otros recursos refs.
   */
  keepProcessAlive?: boolean
  /**
   * (hallazgo 9) Respeta el PACING entre despachos: tras cada SENT y ante un
   * PACING_DELAY la campaña QUEDA EN ESPERA (pacingUntil) — la espera es
   * fuera del tick y las demás organizaciones siguen avanzando. El engine
   * re-valida el intervalo real en cada intento. Default FALSE por
   * compatibilidad (pruebas previas); worker-main lo activa.
   */
  respectPacing?: boolean
  /**
   * (2026-12-05) TECHO de cada espera de pacing, sea PACING_DELAY
   * (retryAfterMs) o el intervalo inter-SENT. Default 60_000 (60 s); mínimo 0.
   * Con un retryAfterMs mayor al techo, la campaña reintenta al vencer el
   * techo y el engine vuelve a informar el resto (el intervalo REAL jamás se
   * evada: solo se trocea la espera).
   */
  maxPacingWaitMs?: number
  /** Reloj de bookkeeping de pacing (ms). Inyectable (pruebas). Default: Date.now. */
  nowMs?: () => number
}

export class PersistentBroadcastWorker {
  private engine: BroadcastEngine
  private tickIntervalMs: number
  private itemsPerCampaignPerTick: number
  private maxCampaignsPerTick: number
  private staleClaimSeconds: number
  private now: () => Date
  private logger: (line: string) => void

  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<TickSummary> | null = null
  private ticksStarted = 0
  private stopped = false
  private keepProcessAlive: boolean
  private respectPacing: boolean
  private maxPacingWaitMs: number
  private nowMsClock: () => number
  /**
   * (2026-12-05) Esperas de pacing por campaña, FUERA del tick: campaignId →
   * instante (reloj nowMs) en el que la campaña vuelve a ser visitable. Las
   * entradas de campañas que dejan de ser despachables se podan en cada tick.
   */
  private pacingUntil = new Map<string, number>()

  constructor(options: PersistentWorkerOptions) {
    this.engine = options.engine
    this.tickIntervalMs = Math.max(250, options.tickIntervalMs ?? 5_000)
    this.itemsPerCampaignPerTick = Math.max(1, options.itemsPerCampaignPerTick ?? 5)
    this.maxCampaignsPerTick = Math.max(1, options.maxCampaignsPerTick ?? 20)
    this.staleClaimSeconds = Math.max(30, options.staleClaimSeconds ?? 900)
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? (() => {})
    this.keepProcessAlive = options.keepProcessAlive ?? false
    this.respectPacing = options.respectPacing ?? false
    this.maxPacingWaitMs = Math.max(0, options.maxPacingWaitMs ?? 60_000)
    this.nowMsClock = options.nowMs ?? (() => Date.now())
  }

  /**
   * Anota una espera de pacing ACOTADA: `min(pedido, maxPacingWaitMs)` desde
   * AHORA. El engine re-valida el intervalo real en el próximo intento, así
   * que acotar la espera no evada el pacing — solo evita congelar el avance
   * de la campaña (y del tick) por esperas desmesuradas.
   */
  private registrarEsperaPacing(campaignId: string, pedidoMs: number): void {
    const espera = Math.max(0, Math.min(pedidoMs, this.maxPacingWaitMs))
    this.pacingUntil.set(campaignId, this.nowMsClock() + espera)
    this.logger(`[worker 2B] pacing: campaña ${campaignId} en espera ${espera}ms (pedido ${Math.round(pedidoMs)}ms, techo ${this.maxPacingWaitMs}ms) — fuera del tick, las demás orgs siguen`)
  }

  /** (observabilidad) ms que la campaña sigue en espera de pacing; 0 si no espera. */
  pacingWaitMs(campaignId: string): number {
    const hasta = this.pacingUntil.get(campaignId)
    if (hasta === undefined) return 0
    return Math.max(0, hasta - this.nowMsClock())
  }

  /** Campañas RUNNING (FIFO por arranque). DRAFT/PAUSED* jamás se consumen aquí. */
  listDispatchableCampaigns(): Array<{ id: string; organizationId: string }> {
    const db = (this.engine as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const rows = db.prepare(`
      SELECT id, organization_id FROM campaigns
      WHERE status = 'RUNNING'
      ORDER BY COALESCE(started_at, created_at) ASC, id ASC
    `).all() as Array<{ id: string; organization_id: string }>
    return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }))
  }

  /**
   * Orden ROUND-ROBIN entre organizaciones: intercala las campañas por org
   * (primera campaña de cada org, luego la segunda de cada org, …) para que
   * ninguna empresa monopolice el worker. Preserva FIFO dentro de cada org.
   */
  private interleaveByOrg(campaigns: Array<{ id: string; organizationId: string }>): Array<{ id: string; organizationId: string }> {
    const byOrg = new Map<string, Array<{ id: string; organizationId: string }>>()
    for (const c of campaigns) {
      const list = byOrg.get(c.organizationId) ?? []
      list.push(c)
      byOrg.set(c.organizationId, list)
    }
    const order: Array<{ id: string; organizationId: string }> = []
    let added = true
    while (added) {
      added = false
      for (const list of byOrg.values()) {
        const next = list.shift()
        if (next) {
          order.push(next)
          added = true
        }
      }
    }
    return order
  }

  /** UN tick del worker: mantenimiento + consumo. Concurrency-safe (1 a la vez). */
  async runOnce(): Promise<TickSummary> {
    if (this.inFlight) return this.inFlight
    this.ticksStarted++
    const startedAt = Date.now()
    // Arrays FRESCOS por tick (jamás spread de constantes: los arrays se
    // compartirían por referencia entre workers y tests).
    const summary: TickSummary = {
      tickAt: Math.floor(startedAt / 1000),
      durationMs: 0,
      campaignsVisited: [],
      reconciledStaleClaims: 0,
      quarantinedOrgless: 0,
      cooldownResumed: 0,
      itemOutcomes: {},
      pacingWaits: 0,
      errors: [],
    }
    this.inFlight = (async () => {
      // 1. Mantenimiento: claims expirados → UNCERTAIN_DISPATCH (resultado
      //    incierto, JAMÁS reintento a ciegas), cuarentena B4 y — (hallazgo 10)
      //    reanudación AUTOMÁTICA de campañas pausadas SOLO por cooldown
      //    DURABLE vencido (nunca pausas manuales ni estados terminales).
      const resumed = this.engine.resumeCooldownExpiredCampaigns()
      summary.cooldownResumed = resumed.resumed
      const reconciled = this.engine.reconcileStaleClaims(this.staleClaimSeconds)
      const quarantined = this.engine.quarantineOrglessItems()
      summary.reconciledStaleClaims = reconciled.reconciledCount
      summary.quarantinedOrgless = quarantined.quarantined

      // 2. Consumo round-robin por organización. (2026-12-05) Las campañas
      //    EN ESPERA de pacing se apartan ANTES del reparto de cupos: no
      //    consumen cupo ni bloquean a las demás organizaciones — la espera
      //    vive fuera del tick. Las entradas de campañas que ya no son
      //    despachables (pausadas, completadas, borradas) se PODAN.
      const despachables = this.listDispatchableCampaigns()
      const vivas = new Set(despachables.map((c) => c.id))
      // Borrar del Map mientras se itera es seguro en JS (las entradas aún no
      // visitadas se saltan); no hace falta copiar las claves.
      for (const id of this.pacingUntil.keys()) {
        if (!vivas.has(id)) this.pacingUntil.delete(id)
      }
      const reloj = this.nowMsClock()
      const campaigns = this.interleaveByOrg(despachables)
        .filter((c) => (this.pacingUntil.get(c.id) ?? 0) <= reloj)
        .slice(0, this.maxCampaignsPerTick)

      for (const campaign of campaigns) {
        let processedForCampaign = 0
        for (let i = 0; i < this.itemsPerCampaignPerTick; i++) {
          let res
          try {
            res = await this.engine.processNextItem(campaign.id, this.now())
          } catch (err) {
            // Un error inesperado de UNA campaña no detiene al worker ni a
            // las demás organizaciones (aislamiento de fallos).
            summary.errors.push(`campaign ${campaign.id}: ${err instanceof Error ? err.message : String(err)}`)
            break
          }
          if (res.status === 'PACING_DELAY' && this.respectPacing) {
            // (2026-12-05) la espera sale del TICK: se anota la campaña
            // (ACOTADA a maxPacingWaitMs) y se atiende la siguiente — una
            // org en pacing jamás congela a las demás. El claim del ítem ya
            // lo libera el engine al informar PACING_DELAY.
            const pedido = (res as { retryAfterMs?: number }).retryAfterMs ?? this.engine.throttler.nextPacingDelayMs()
            this.registrarEsperaPacing(campaign.id, pedido)
            summary.itemOutcomes['PACING_DELAY'] = (summary.itemOutcomes['PACING_DELAY'] ?? 0) + 1
            summary.pacingWaits++
            break
          }
          if (!res.processed) break // cola drenada, pausada, completada o en vuelo
          processedForCampaign++
          summary.itemOutcomes[res.status ?? 'UNKNOWN'] = (summary.itemOutcomes[res.status ?? 'UNKNOWN'] ?? 0) + 1
          // (hallazgo 9) tras un despacho SENT se respeta el INTERVALO de
          // pacing configurado antes del siguiente ítem — (2026-12-05) como
          // ESPERA programada fuera del tick: la campaña se deja de visitar
          // en este tick y las demás organizaciones avanzan sin esperar.
          if (this.respectPacing && res.status === 'SENT') {
            this.registrarEsperaPacing(campaign.id, this.engine.throttler.nextPacingDelayMs())
            summary.pacingWaits++
            break
          }
          // Una campaña pausada/enfriada a mitad de tick deja de consumirse.
          if (res.status && res.status.startsWith('PAUSED')) break
        }
        if (processedForCampaign > 0) {
          summary.campaignsVisited.push({ campaignId: campaign.id, organizationId: campaign.organizationId, itemsProcessed: processedForCampaign })
        }
      }

      summary.durationMs = Date.now() - startedAt
      const outcomeLine = Object.entries(summary.itemOutcomes).map(([k, v]) => `${k}=${v}`).join(' ') || 'sin ítems'
      this.logger(`[worker 2B] tick=${summary.tickAt} campañas=${summary.campaignsVisited.length} reconciliados=${summary.reconciledStaleClaims} cuarentena=${summary.quarantinedOrgless} esperas=${summary.pacingWaits} ${outcomeLine}${summary.errors.length ? ` errores=${summary.errors.length}` : ''}`)
      return summary
    })()
    const tick = this.inFlight
    // (2026-12-05) El guard de solapamiento se libera CUANDO EL PROMISE SE
    // ASIENTA, no dentro del cuerpo: en un tick SÍNCRONO (cola vacía, sin un
    // solo await) el patrón anterior (`try/finally` dentro de la IIFE) ponía
    // inFlight=null ANTES de la asignación externa, el promise YA RESUELTO
    // quedaba PEGADO en el guard y el bucle dejaba de tick-ear para siempre
    // tras vaciar la cola — exactamente lo que reproduce TE-01.
    void tick.then(
      () => { if (this.inFlight === tick) this.inFlight = null },
      () => { if (this.inFlight === tick) this.inFlight = null }
    )
    return tick
  }

  /**
   * Arranca el bucle persistente. Idempotente.
   * (hallazgo 7) con keepProcessAlive el timer se QUEDA referenciado (ref): el
   * proceso worker permanece vivo hasta stop(); sin la opción el timer se
   * unref-ea (comportamiento previo, pensado para procesos de prueba).
   */
  start(): void {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => {
      if (this.inFlight) return // guard de solapamiento
      void this.runOnce().catch((err) => this.logger(`[worker 2B] error de tick: ${err instanceof Error ? err.message : String(err)}`))
    }, this.tickIntervalMs)
    if (!this.keepProcessAlive) {
      ;(this.timer as unknown as { unref?: () => void }).unref?.()
    }
    this.logger(`[worker 2B] bucle persistente iniciado (intervalo=${this.tickIntervalMs}ms, ítems/campaña/tick=${this.itemsPerCampaignPerTick}${this.keepProcessAlive ? ', mantiene el proceso vivo' : ''})`)
  }

  /** Parada graciosa: deja de programar y ESPERA el tick en vuelo. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.inFlight) {
      try { await this.inFlight } catch { /* el error ya quedó logueado */ }
    }
    this.logger('[worker 2B] bucle persistente detenido (parada graciosa)')
  }

  get isRunning(): boolean { return this.timer !== null }
  get tickCount(): number { return this.ticksStarted }
  get wasStopped(): boolean { return this.stopped }
}
