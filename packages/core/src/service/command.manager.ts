// packages/core/src/service/command.manager.ts
import { Duplex } from 'stream';
import { HomenetBridgeConfig } from '../config/types.js';
import { EntityConfig } from '../domain/entities/base.entity.js';
import { logger } from '../utils/logger.js';
import { PacketProcessor } from '../protocol/packet-processor.js';
import { PacketDefaults, StateSchema } from '../protocol/types.js';
import { matchesPacket } from '../utils/packet-matching.js';
import { hasExplicitSchemaIndex } from '../protocol/schema-index.js';
import { getCommandCoalesceKind } from '../utils/command-kind.js';
import { eventBus } from './event-bus.js';

interface RetryConfig {
  attempts: number;
  timeout: number;
  interval: number;
  /** Multiplier applied to `interval` for every further retry (1 = constant). */
  backoff: number;
}

/**
 * Bus-safety settings resolved per job (entity `packet_defaults` override,
 * then port `packet_defaults`). All zero/false = legacy behavior.
 */
interface BusConfig {
  idleGap: number;
  idleMaxWait: number;
  minInterval: number;
}

interface CommandJob {
  entity?: EntityConfig; // Optional to support raw commands
  ackMatch?: StateSchema; // For raw commands
  packet: number[];
  attemptsLeft: number;
  retryConfig: RetryConfig;
  busConfig: BusConfig;
  /** `${entityId}::${kind}`; only set when tx_coalesce is enabled for this job. */
  coalesceKey?: string;
  command?: string;
  packetMatcher?: (packet: Buffer) => void;
  timer: NodeJS.Timeout | null;
  /** True between an ACK timeout and the next physical write of this job. */
  awaitingRetry: boolean;
  resolve: () => void;
  reject: (reason?: any) => void;
  isSettled: boolean;
}

export interface CommandManagerStats {
  /** Jobs started (one job = one command incl. its retries). */
  jobs: number;
  /** Physical writes to the port (first attempts + retries). */
  writes: number;
  /** Writes that were retries. */
  retries: number;
  /** Queued jobs replaced by a newer command of the same entity + kind. */
  coalesced: number;
  /** Retries skipped because the ACK arrived during the retry delay. */
  lateAcks: number;
  /** Writes that had to wait for the bus to go idle. */
  idleWaits: number;
  /** Total time spent waiting for bus idle (ms). */
  idleWaitMs: number;
  /** Writes sent anyway because the bus never went idle within tx_idle_max_wait. */
  idleTimeouts: number;
  /** Times a job start was deferred by tx_min_interval. */
  minIntervalWaits: number;
  /** Total time spent waiting for tx_min_interval (ms). */
  minIntervalWaitMs: number;
  /** Largest number of jobs waiting in the queues at once. */
  maxQueueDepth: number;
}

const emptyStats = (): CommandManagerStats => ({
  jobs: 0,
  writes: 0,
  retries: 0,
  coalesced: 0,
  lateAcks: 0,
  idleWaits: 0,
  idleWaitMs: 0,
  idleTimeouts: 0,
  minIntervalWaits: 0,
  minIntervalWaitMs: 0,
  maxQueueDepth: 0,
});

const DEFAULT_IDLE_MAX_WAIT = 1000;

const toNonNegative = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

export class CommandManager {
  private queue: CommandJob[] = [];
  private lowPriorityQueue: CommandJob[] = [];
  private isProcessing = false;
  private serialPort: Duplex;
  private config: HomenetBridgeConfig;
  private ackListeners: Map<string, () => void> = new Map();
  private packetAckListeners: Set<(packet: Buffer) => void> = new Set();
  private portId: string;
  private packetProcessor?: PacketProcessor;

  /** Time (Date.now) the last RX chunk arrived on this port; null = never. */
  private lastRxAt: number | null = null;
  /** Time (Date.now) the last job finished (ACK, final failure or fire-and-forget). */
  private lastJobEndAt: number | null = null;
  private minIntervalTimer: NodeJS.Timeout | null = null;
  private stats: CommandManagerStats = emptyStats();
  /** Stats of the current queue burst; logged at debug level when the queue drains. */
  private burstStats: CommandManagerStats = emptyStats();

  constructor(
    serialPort: Duplex,
    config: HomenetBridgeConfig,
    portId: string,
    packetProcessor?: PacketProcessor,
  ) {
    this.serialPort = serialPort;
    this.config = config;
    this.portId = portId;
    this.packetProcessor = packetProcessor;

    // Listen for state updates to resolve pending commands
    eventBus.on('state:changed', ({ entityId, portId }) => {
      if (portId && portId !== this.portId) return;
      this.handleAck(entityId);
    });

    if (this.packetProcessor) {
      this.packetProcessor.on('packet', (packet: Buffer) => {
        this.handlePacketAck(packet);
      });
    }
  }

  /**
   * Record RX activity on this port. Must be called for every raw chunk read
   * from the serial/TCP stream (not only for parsed packets) so partial frames
   * keep the bus "busy" for `tx_idle_gap`.
   */
  public recordRxActivity(): void {
    this.lastRxAt = Date.now();
  }

  /** Cumulative TX statistics since this manager was created. */
  public getStats(): CommandManagerStats {
    return { ...this.stats };
  }

  public send(
    entity: EntityConfig,
    packet: number[],
    options?: {
      priority?: 'normal' | 'low';
      ackMatch?: StateSchema;
      /** Entity command name (e.g. `temperature`, `heat`); enables tx_coalesce. */
      command?: string;
    },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const retryConfig = this.getRetryConfig(entity);
      const job: CommandJob = {
        entity,
        ackMatch: options?.ackMatch,
        packet,
        retryConfig,
        busConfig: this.getBusConfig(entity),
        coalesceKey: this.getCoalesceKey(entity, options?.command),
        command: options?.command,
        attemptsLeft: (retryConfig.attempts ?? 5) + 1,
        timer: null,
        awaitingRetry: false,
        resolve,
        reject,
        isSettled: false,
      };
      this.enqueue(job, options?.priority);
    });
  }

  public sendRaw(
    packet: number[],
    options?: {
      priority?: 'normal' | 'low';
      ackMatch?: StateSchema;
      retry?: number;
      timeout?: number;
      interval?: number;
    },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const defaults = this.config.packet_defaults || {};
      const retryConfig = {
        attempts: options?.retry ?? defaults.tx_retry_cnt ?? 5,
        timeout: options?.timeout ?? defaults.tx_timeout ?? 100,
        interval: options?.interval ?? defaults.tx_delay ?? 50,
        backoff: this.resolveBackoff(defaults.tx_retry_backoff),
      };

      // Raw sends never carry a coalesce key: they are never merged.
      const job: CommandJob = {
        ackMatch: options?.ackMatch,
        packet,
        retryConfig,
        busConfig: this.getBusConfig(),
        attemptsLeft: options?.ackMatch ? retryConfig.attempts + 1 : 1,
        timer: null,
        awaitingRetry: false,
        resolve,
        reject,
        isSettled: false,
      };

      this.enqueue(job, options?.priority);
    });
  }

  private getRetryConfig(entity?: EntityConfig): RetryConfig {
    const defaults = this.config.packet_defaults || {};
    if (!entity) {
      return {
        attempts: defaults.tx_retry_cnt ?? 5,
        timeout: defaults.tx_timeout ?? 100,
        interval: defaults.tx_delay ?? 50,
        backoff: this.resolveBackoff(defaults.tx_retry_backoff),
      };
    }
    const overrides = entity.packet_parameters || {};

    return {
      attempts: overrides.tx_retry_cnt ?? defaults.tx_retry_cnt ?? 5,
      timeout: overrides.tx_timeout ?? defaults.tx_timeout ?? 100,
      interval: overrides.tx_delay ?? defaults.tx_delay ?? 50,
      backoff: this.resolveBackoff(overrides.tx_retry_backoff ?? defaults.tx_retry_backoff),
    };
  }

  private resolveBackoff(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : 1;
  }

  private getBusConfig(entity?: EntityConfig): BusConfig {
    const defaults: PacketDefaults = this.config.packet_defaults || {};
    const overrides: PacketDefaults = entity?.packet_parameters || {};
    return {
      idleGap: toNonNegative(overrides.tx_idle_gap ?? defaults.tx_idle_gap, 0),
      idleMaxWait: toNonNegative(
        overrides.tx_idle_max_wait ?? defaults.tx_idle_max_wait,
        DEFAULT_IDLE_MAX_WAIT,
      ),
      minInterval: toNonNegative(overrides.tx_min_interval ?? defaults.tx_min_interval, 0),
    };
  }

  private getCoalesceKey(entity: EntityConfig, command?: string): string | undefined {
    if (!command) return undefined;
    const enabled =
      entity.packet_parameters?.tx_coalesce ?? this.config.packet_defaults?.tx_coalesce ?? false;
    if (enabled !== true) return undefined;
    const kind = getCommandCoalesceKind(entity.type, command);
    return kind ? `${entity.id}::${kind}` : undefined;
  }

  private enqueue(job: CommandJob, priority?: 'normal' | 'low') {
    const target = priority === 'low' ? this.lowPriorityQueue : this.queue;
    if (!(job.coalesceKey && this.tryCoalesce(job, target))) {
      target.push(job);
    }
    this.processQueue();
    // Depth = jobs still waiting (the running job is not counted).
    const depth = this.queue.length + this.lowPriorityQueue.length;
    if (depth > this.stats.maxQueueDepth) this.stats.maxQueueDepth = depth;
    if (depth > this.burstStats.maxQueueDepth) this.burstStats.maxQueueDepth = depth;
  }

  /**
   * Replace a still-waiting job of the same entity + command kind with `job`.
   * The waiting job keeps its queue position unless another command for the same
   * entity is queued behind it; then the new job moves to the tail so per-entity
   * command order (e.g. temperature before off) is preserved.
   * Jobs already started are not in the queues, so they are never replaced.
   */
  private tryCoalesce(job: CommandJob, queue: CommandJob[]): boolean {
    const index = queue.findIndex((queued) => queued.coalesceKey === job.coalesceKey);
    if (index < 0) return false;

    const superseded = queue[index];
    const entityId = job.entity?.id;
    const reorders =
      entityId !== undefined &&
      queue.slice(index + 1).some((queued) => queued.entity?.id === entityId);
    if (reorders) {
      queue.splice(index, 1);
      queue.push(job);
    } else {
      queue[index] = job;
    }

    this.stats.coalesced++;
    this.burstStats.coalesced++;
    const entityName = job.entity?.name ?? job.entity?.id ?? 'raw';
    logger.info(
      {
        portId: this.portId,
        entity: entityName,
        command: job.command,
        superseded: superseded.command,
        position: reorders ? queue.length - 1 : index,
      },
      `[CommandManager] Coalesced queued command for ${entityName} (${job.command ?? '?'} replaces ${superseded.command ?? '?'})`,
    );

    superseded.isSettled = true;
    logger.debug(
      { entity: entityName, command: superseded.command },
      '[CommandManager] Command superseded by a newer command of the same kind (not sent)',
    );
    superseded.resolve();
    return true;
  }

  /** Remaining tx_min_interval wait (ms) before `job` may start; 0 = start now. */
  private getMinIntervalWait(job: CommandJob): number {
    const minInterval = job.busConfig.minInterval;
    if (!(minInterval > 0) || this.lastJobEndAt === null) return 0;
    const elapsed = Math.max(0, Date.now() - this.lastJobEndAt);
    return Math.min(minInterval, Math.max(0, minInterval - elapsed));
  }

  private processQueue() {
    if (this.isProcessing || this.minIntervalTimer) {
      return;
    }

    // Process normal queue first, then low priority queue
    const next = this.queue[0] ?? this.lowPriorityQueue[0];
    if (!next) {
      this.onQueueDrained();
      return;
    }

    const wait = this.getMinIntervalWait(next);
    if (wait > 0) {
      this.stats.minIntervalWaits++;
      this.stats.minIntervalWaitMs += wait;
      this.burstStats.minIntervalWaits++;
      this.burstStats.minIntervalWaitMs += wait;
      logger.debug(
        { portId: this.portId, entity: next.entity?.name ?? 'raw', wait },
        `[CommandManager] Waiting ${wait}ms (tx_min_interval) before next command`,
      );
      this.minIntervalTimer = setTimeout(() => {
        this.minIntervalTimer = null;
        this.processQueue();
      }, wait);
      return;
    }

    const job = this.queue.length > 0 ? this.queue.shift()! : this.lowPriorityQueue.shift()!;

    this.isProcessing = true;

    this.executeJob(job)
      .then(job.resolve)
      .catch(job.reject)
      .finally(() => {
        this.lastJobEndAt = Date.now();
        this.isProcessing = false;
        this.processQueue();
      });
  }

  private onQueueDrained() {
    const burst = this.burstStats;
    this.burstStats = emptyStats();
    // Only summarize bursts where queueing or a bus-safety feature mattered, so a
    // single isolated command does not add log noise.
    const noteworthy =
      burst.jobs > 1 ||
      burst.retries > 0 ||
      burst.coalesced > 0 ||
      burst.idleWaits > 0 ||
      burst.minIntervalWaits > 0;
    if (!noteworthy) return;
    logger.debug(
      {
        portId: this.portId,
        burst,
        total: this.getStats(),
      },
      `[CommandManager] TX queue drained: ${burst.jobs} jobs, ${burst.writes} writes, ` +
        `${burst.coalesced} coalesced, max depth ${burst.maxQueueDepth}, ` +
        `idle wait ${burst.idleWaitMs}ms (${burst.idleTimeouts} timeouts), ` +
        `min-interval wait ${burst.minIntervalWaitMs}ms`,
    );
  }

  /**
   * Call `proceed` once the bus has been silent for `tx_idle_gap` ms (measured
   * from the arrival of the last RX chunk), or after `tx_idle_max_wait` ms at
   * the latest. Calls `proceed` synchronously when gating is off or the bus is
   * already idle, so the legacy timing is unchanged.
   */
  private waitForBusIdle(job: CommandJob, proceed: () => void) {
    const { idleGap, idleMaxWait } = job.busConfig;
    if (!(idleGap > 0)) {
      proceed();
      return;
    }

    // Accumulate the scheduled sleeps instead of reading the wall clock twice so
    // a clock jump can neither stall the wait nor skip the max-wait bound.
    let waited = 0;
    const entityName = job.entity?.name ?? 'raw';

    const check = () => {
      job.timer = null;
      if (job.isSettled) return; // late ACK arrived while waiting

      const silentFor = this.lastRxAt === null ? Infinity : Math.max(0, Date.now() - this.lastRxAt);
      if (silentFor >= idleGap) {
        if (waited > 0) {
          this.recordIdleWait(waited, false);
          logger.debug(
            { portId: this.portId, entity: entityName, waited, idleGap },
            `[CommandManager] Bus idle after ${waited}ms wait`,
          );
        }
        proceed();
        return;
      }

      if (waited >= idleMaxWait) {
        this.recordIdleWait(waited, true);
        logger.warn(
          {
            portId: this.portId,
            entity: entityName,
            waited,
            idleGap,
            idleTimeouts: this.stats.idleTimeouts,
          },
          `[CommandManager] Bus did not go idle within ${idleMaxWait}ms (tx_idle_max_wait); sending anyway`,
        );
        proceed();
        return;
      }

      const sleep = Math.max(1, Math.ceil(Math.min(idleGap - silentFor, idleMaxWait - waited)));
      waited += sleep;
      job.timer = setTimeout(check, sleep);
    };

    check();
  }

  private recordIdleWait(waited: number, timedOut: boolean) {
    for (const stats of [this.stats, this.burstStats]) {
      stats.idleWaits++;
      stats.idleWaitMs += waited;
      if (timedOut) stats.idleTimeouts++;
    }
  }

  private executeJob(job: CommandJob): Promise<void> {
    return new Promise((resolve, _reject) => {
      const retryConfig = job.retryConfig;
      const totalAttempts = job.attemptsLeft;
      let attemptNumber = 0;

      this.stats.jobs++;
      this.burstStats.jobs++;

      const onAck = () => {
        if (job.isSettled) return;
        job.isSettled = true;
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        if (job.awaitingRetry) {
          // ACK arrived after tx_timeout but before the retry went out: do not resend.
          this.stats.lateAcks++;
          this.burstStats.lateAcks++;
          logger.info(
            { entity: job.entity?.name ?? 'raw', attempt: attemptNumber },
            `[CommandManager] Late ACK received before retry; retry skipped`,
          );
        }
        logger.info(
          { entity: job.entity?.name ?? 'raw' },
          `[CommandManager] Command succeeded: ACK received`,
        );
        this.cleanupListeners(job);
        resolve();
      };

      const transmit = () => {
        if (job.isSettled) return;
        job.awaitingRetry = false;

        // The previous attempt's listeners stay active through the retry delay
        // (late ACK); replace them right before the new write.
        this.cleanupListeners(job);
        this.setupListener(job, onAck);

        logger.debug(
          { entity: job.entity?.name ?? 'raw' },
          `[CommandManager] Trying to send command (${attemptNumber}/${totalAttempts})`,
        );
        const packetBuffer = Buffer.from(job.packet);
        this.serialPort.write(packetBuffer);
        this.stats.writes++;
        this.burstStats.writes++;
        if (attemptNumber > 1) {
          this.stats.retries++;
          this.burstStats.retries++;
        }
        if (logger.isLevelEnabled?.('trace')) {
          const packetHex = job.packet
            .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
            .join(' ');
          logger.trace?.(
            { entity: job.entity?.name ?? 'raw' },
            `[CommandManager] packet sended: ${packetHex}`,
          );
        }

        // Emit raw-tx-packet event for logging
        setImmediate(() => {
          eventBus.emit('raw-tx-packet', {
            portId: this.portId,
            payload: packetBuffer.toString('hex'),
            timestamp: new Date().toISOString(),
          });
        });

        // sendRaw without ackMatch is fire-and-forget (attemptsLeft is 1).
        if (!job.entity && !job.ackMatch) {
          job.isSettled = true;
          this.cleanupListeners(job);
          resolve();
          return;
        }

        job.timer = setTimeout(() => {
          job.timer = null;
          if (job.isSettled) return;
          job.awaitingRetry = true;
          const delay = retryConfig.interval * Math.pow(retryConfig.backoff, attemptNumber - 1);
          job.timer = setTimeout(attempt, delay);
        }, retryConfig.timeout);
      };

      const attempt = () => {
        job.timer = null;
        if (job.isSettled) return;

        job.attemptsLeft--;
        if (job.attemptsLeft < 0) {
          job.isSettled = true;
          logger.warn(
            {
              entity: job.entity?.name ?? 'raw',
              attempts: totalAttempts,
              timeout: retryConfig.timeout,
              interval: retryConfig.interval,
            },
            `[CommandManager] Command failed: sent ${totalAttempts} times but no ACK received`,
          );
          this.cleanupListeners(job);
          return resolve(); // Resolve instead of reject to avoid throwing error
        }

        attemptNumber++;
        this.waitForBusIdle(job, transmit);
      };

      attempt();
    });
  }

  private setupListener(job: CommandJob, callback: () => void) {
    // If entity exists, always set up state:changed listener
    if (job.entity) {
      this.setAckListener(job.entity.id, callback);
    }

    // If ackMatch exists, also set up packet matcher
    // This allows both state:changed and ack packet to trigger ACK
    if (job.ackMatch) {
      // offset이 명시되지 않은 경우에만 headerLen을 baseOffset으로 사용
      // offset이 명시된 경우(0 포함)는 헤더 포함 전체 패킷 기준
      const headerLen = this.config.packet_defaults?.rx_header?.length ?? 0;
      const baseOffset = hasExplicitSchemaIndex(job.ackMatch) ? 0 : headerLen;
      const matcher = (packet: Buffer) => {
        if (job.ackMatch && matchesPacket(job.ackMatch, packet, { baseOffset })) {
          callback();
        }
      };
      job.packetMatcher = matcher;
      this.packetAckListeners.add(matcher);
    }
  }

  private cleanupListeners(job: CommandJob) {
    // Clean up entity listener if exists
    if (job.entity) {
      this.removeAckListener(job.entity.id);
    }
    // Clean up packet matcher if exists
    if (job.packetMatcher) {
      this.packetAckListeners.delete(job.packetMatcher);
      job.packetMatcher = undefined;
    }
  }

  private setAckListener(entityId: string, callback: () => void) {
    this.ackListeners.set(entityId, callback);
  }

  private removeAckListener(entityId: string) {
    this.ackListeners.delete(entityId);
  }

  private handleAck(entityId: string) {
    const listener = this.ackListeners.get(entityId);
    if (listener) {
      listener();
    }
  }

  private handlePacketAck(packet: Buffer) {
    for (const listener of this.packetAckListeners) {
      listener(packet);
    }
  }
}
