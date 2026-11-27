// packages/core/test/service/command.manager.tx-safety.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Duplex } from 'stream';
import { CommandManager } from '../../src/service/command.manager';
import { HomenetBridgeConfig } from '../../src/config/types';
import { EntityConfig } from '../../src/domain/entities/base.entity';
import { PacketDefaults } from '../../src/protocol/types';
import { eventBus } from '../../src/service/event-bus';
import { logger } from '../../src/utils/logger';

vi.mock('../../src/utils/logger', () => ({
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    isLevelEnabled: vi.fn(() => false),
  },
}));

class MockStream extends Duplex {
  _write(_chunk: any, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    callback();
  }
  _read(_size: number): void {}
}

interface WriteRecord {
  t: number;
  data: number[];
}

let portSeq = 0;

describe('CommandManager TX bus safety', () => {
  let serialPort: MockStream;
  let writes: WriteRecord[];
  let t0: number;
  let portId: string;

  const light: EntityConfig = { id: 'light_1', name: 'Light 1', type: 'light' };
  const light2: EntityConfig = { id: 'light_2', name: 'Light 2', type: 'light' };
  const heater1: EntityConfig = { id: 'heater_1', name: 'Heater 1', type: 'climate' };
  const heater2: EntityConfig = { id: 'heater_2', name: 'Heater 2', type: 'climate' };

  const makeManager = (packetDefaults: PacketDefaults) => {
    const config: HomenetBridgeConfig = {
      serial: {
        portId,
        path: '/dev/ttyUSB0',
        baud_rate: 9600,
        data_bits: 8,
        parity: 'even',
        stop_bits: 1,
      },
      packet_defaults: packetDefaults,
    };
    return new CommandManager(serialPort, config, portId);
  };

  const ack = (entityId: string) => eventBus.emit('state:changed', { entityId, portId, state: {} });

  const elapsed = () => Date.now() - t0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.clearAllMocks();
    t0 = Date.now();
    portId = `tx-safety-${++portSeq}`;
    serialPort = new MockStream();
    writes = [];
    vi.spyOn(serialPort, 'write').mockImplementation((chunk: any) => {
      writes.push({ t: elapsed(), data: [...(chunk as Buffer)] });
      return true;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('backward compatibility (defaults)', () => {
    it('writes synchronously and keeps the exact legacy retry timing', async () => {
      const cm = makeManager({ tx_retry_cnt: 2, tx_timeout: 100, tx_delay: 50 });
      // Continuous RX traffic must not influence the legacy path.
      const rx = setInterval(() => cm.recordRxActivity(), 5);
      cm.recordRxActivity();

      let settledAt: number | null = null;
      const p = cm.send(light, [0x01], { command: 'on' }).then(() => {
        settledAt = elapsed();
      });
      expect(writes.map((w) => w.t)).toEqual([0]);

      await vi.advanceTimersByTimeAsync(1000);
      clearInterval(rx);
      await p;

      expect(writes.map((w) => w.t)).toEqual([0, 150, 300]);
      expect(settledAt).toBe(450);
    });

    it('starts the next job right after the previous ACK and never coalesces', async () => {
      const cm = makeManager({ tx_retry_cnt: 2, tx_timeout: 100, tx_delay: 50 });
      const p1 = cm.send(heater1, [0xa1], { command: 'temperature' });
      const p2 = cm.send(heater2, [0xb1], { command: 'temperature' });
      const p3 = cm.send(heater2, [0xb2], { command: 'temperature' });

      await vi.advanceTimersByTimeAsync(10);
      ack('heater_1');
      await p1;
      await vi.advanceTimersByTimeAsync(0);
      expect(writes.map((w) => [w.t, w.data[0]])).toEqual([
        [0, 0xa1],
        [10, 0xb1],
      ]);

      await vi.advanceTimersByTimeAsync(10);
      ack('heater_2');
      await p2;
      await vi.advanceTimersByTimeAsync(0);
      ack('heater_2');
      await p3;

      expect(writes.map((w) => w.data[0])).toEqual([0xa1, 0xb1, 0xb2]);
      expect(cm.getStats().coalesced).toBe(0);
    });
  });

  describe('tx_idle_gap', () => {
    it('waits while RX activity continues and writes once the bus has been idle for the gap', async () => {
      const cm = makeManager({ tx_retry_cnt: 0, tx_timeout: 100, tx_idle_gap: 20 });
      const rx = setInterval(() => cm.recordRxActivity(), 10);
      cm.recordRxActivity();

      const p = cm.send(light, [0x01]);
      await vi.advanceTimersByTimeAsync(55);
      expect(writes).toHaveLength(0);
      clearInterval(rx); // last RX chunk at t=50

      await vi.advanceTimersByTimeAsync(14);
      expect(writes).toHaveLength(0); // t=69, only 19ms of silence

      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([70]);

      ack('light_1');
      await p;
      expect(cm.getStats().idleWaits).toBe(1);
      expect(cm.getStats().idleWaitMs).toBe(70);
      expect(cm.getStats().idleTimeouts).toBe(0);
    });

    it('writes immediately when the bus is already idle or has never been active', async () => {
      const cm = makeManager({ tx_retry_cnt: 0, tx_timeout: 100, tx_idle_gap: 20 });
      cm.send(light, [0x01]);
      expect(writes.map((w) => w.t)).toEqual([0]);
      ack('light_1');
      await vi.advanceTimersByTimeAsync(0);

      cm.recordRxActivity();
      await vi.advanceTimersByTimeAsync(25);
      cm.send(light2, [0x02]);
      expect(writes.map((w) => w.t)).toEqual([0, 25]);
      ack('light_2');
    });

    it('sends anyway after tx_idle_max_wait and counts the timeout', async () => {
      const cm = makeManager({
        tx_retry_cnt: 0,
        tx_timeout: 100,
        tx_idle_gap: 20,
        tx_idle_max_wait: 100,
      });
      const rx = setInterval(() => cm.recordRxActivity(), 5);
      cm.recordRxActivity();

      const p = cm.send(light, [0x01]);
      await vi.advanceTimersByTimeAsync(99);
      expect(writes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([100]);
      clearInterval(rx);

      ack('light_1');
      await p;
      expect(cm.getStats().idleTimeouts).toBe(1);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ idleTimeouts: 1, waited: 100 }),
        expect.stringContaining('tx_idle_max_wait'),
      );
    });

    it('gates retries as well', async () => {
      const cm = makeManager({
        tx_retry_cnt: 1,
        tx_timeout: 100,
        tx_delay: 50,
        tx_idle_gap: 20,
      });
      for (const at of [140, 150, 160, 170]) {
        setTimeout(() => cm.recordRxActivity(), at);
      }

      const p = cm.send(light, [0x01]);
      await vi.advanceTimersByTimeAsync(189);
      expect(writes.map((w) => w.t)).toEqual([0]); // retry was due at 150
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([0, 190]);

      await vi.advanceTimersByTimeAsync(1000);
      await p;
    });
  });

  describe('tx_min_interval', () => {
    it('keeps the minimum time between the end of one job and the start of the next', async () => {
      const cm = makeManager({ tx_retry_cnt: 0, tx_timeout: 100, tx_min_interval: 300 });
      const p1 = cm.send(light, [0x01]);
      const p2 = cm.send(light2, [0x02]);

      await vi.advanceTimersByTimeAsync(10);
      ack('light_1'); // job 1 ends at t=10
      await p1;

      await vi.advanceTimersByTimeAsync(299);
      expect(writes.map((w) => w.t)).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([0, 310]);

      ack('light_2');
      await p2;
      expect(cm.getStats().minIntervalWaits).toBe(1);
      expect(cm.getStats().minIntervalWaitMs).toBe(300);
    });

    it('measures from the final failure of a job that never got an ACK', async () => {
      const cm = makeManager({
        tx_retry_cnt: 0,
        tx_timeout: 100,
        tx_delay: 50,
        tx_min_interval: 300,
      });
      cm.send(light, [0x01]);
      cm.send(light2, [0x02]);

      // job 1: write at 0, timeout at 100, gives up at 150 -> job 2 at 450
      await vi.advanceTimersByTimeAsync(449);
      expect(writes.map((w) => w.t)).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([0, 450]);
      ack('light_2');
    });

    it('honors a per-entity override for commands of that entity', async () => {
      const slowHeater: EntityConfig = {
        ...heater1,
        packet_parameters: { tx_min_interval: 1000 },
      };
      const cm = makeManager({ tx_retry_cnt: 0, tx_timeout: 100 });
      cm.send(light, [0x01]);
      cm.send(slowHeater, [0x02]);
      cm.send(light2, [0x03]);

      await vi.advanceTimersByTimeAsync(10);
      ack('light_1');
      await vi.advanceTimersByTimeAsync(999);
      expect(writes.map((w) => w.t)).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.t)).toEqual([0, 1010]);

      await vi.advanceTimersByTimeAsync(10);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(0);
      // light_2 uses the port default (0): starts right away
      expect(writes.map((w) => w.t)).toEqual([0, 1010, 1020]);
      ack('light_2');
    });
  });

  describe('tx_coalesce', () => {
    const coalesceDefaults: PacketDefaults = {
      tx_retry_cnt: 0,
      tx_timeout: 100,
      tx_coalesce: true,
    };

    it('replaces a waiting job of the same entity and kind in place and resolves the superseded promise', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' }); // running, blocks the queue
      let supersededResolved = false;
      cm.send(heater1, [0xa1], { command: 'temperature' }).then(() => {
        supersededResolved = true;
      });
      cm.send(heater2, [0xb1], { command: 'temperature' });
      const pNew = cm.send(heater1, [0xa2], { command: 'temperature' });

      await vi.advanceTimersByTimeAsync(0);
      expect(supersededResolved).toBe(true);
      expect(cm.getStats().coalesced).toBe(1);
      expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
        expect.objectContaining({ entity: 'Heater 1', command: 'temperature', position: 0 }),
        expect.stringContaining('Coalesced'),
      );

      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await pNew;
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_2');

      // heater_1 kept its slot ahead of heater_2, with the newer packet
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0xa2, 0xb1]);
    });

    it('treats climate mode commands (heat/off) as one kind', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.send(heater1, [0x11], { command: 'heat' });
      cm.send(heater1, [0x10], { command: 'off' });

      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0x10]);
    });

    it('does not merge different kinds of the same entity', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.send(heater1, [0x11], { command: 'heat' });
      cm.send(heater1, [0x22], { command: 'temperature' });

      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0x11, 0x22]);
      expect(cm.getStats().coalesced).toBe(0);
    });

    it('moves the newer job to the tail when keeping the slot would reorder commands of the entity', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.send(heater1, [0x11], { command: 'heat' });
      cm.send(heater1, [0x22], { command: 'temperature' });
      cm.send(heater1, [0x10], { command: 'off' });

      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      // temperature before off, as the user issued them; heat was dropped
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0x22, 0x10]);
      expect(cm.getStats().coalesced).toBe(1);
    });

    it('never coalesces raw sends', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.sendRaw([0x55]);
      cm.sendRaw([0x55]);

      ack('light_1');
      await vi.advanceTimersByTimeAsync(5);
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0x55, 0x55]);
    });

    it('never coalesces jobs without a command name or button presses', async () => {
      const button: EntityConfig = { id: 'door_bell', name: 'Door bell', type: 'button' };
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.send(light2, [0x02]);
      cm.send(light2, [0x03]);
      cm.send(button, [0x04], { command: 'press' });
      cm.send(button, [0x05], { command: 'press' });

      ack('light_1');
      for (const id of ['light_2', 'light_2', 'door_bell', 'door_bell']) {
        await vi.advanceTimersByTimeAsync(1);
        ack(id);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0x02, 0x03, 0x04, 0x05]);
      expect(cm.getStats().coalesced).toBe(0);
    });

    it('does not replace a job that already started', async () => {
      const cm = makeManager(coalesceDefaults);
      cm.send(heater1, [0xa1], { command: 'temperature' }); // starts immediately
      cm.send(heater1, [0xa2], { command: 'temperature' });

      await vi.advanceTimersByTimeAsync(10);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.data[0])).toEqual([0xa1, 0xa2]);
      expect(cm.getStats().coalesced).toBe(0);
    });

    it('coalesces jobs held back by tx_min_interval', async () => {
      const cm = makeManager({ ...coalesceDefaults, tx_min_interval: 300 });
      cm.send(light, [0x01], { command: 'on' });
      await vi.advanceTimersByTimeAsync(10);
      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);

      // Queue is empty but the next job must wait until t=310
      cm.send(heater1, [0xa1], { command: 'temperature' });
      cm.send(heater1, [0xa2], { command: 'temperature' });
      cm.send(heater1, [0xa3], { command: 'temperature' });
      await vi.advanceTimersByTimeAsync(300);
      expect(writes.map((w) => [w.t, w.data[0]])).toEqual([
        [0, 0x01],
        [310, 0xa3],
      ]);
      expect(cm.getStats().coalesced).toBe(2);
      ack('heater_1');
    });

    it('can be disabled per entity', async () => {
      const noCoalesce: EntityConfig = {
        ...heater1,
        packet_parameters: { tx_coalesce: false },
      };
      const cm = makeManager(coalesceDefaults);
      cm.send(light, [0x01], { command: 'on' });
      cm.send(noCoalesce, [0xa1], { command: 'temperature' });
      cm.send(noCoalesce, [0xa2], { command: 'temperature' });

      ack('light_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      ack('heater_1');
      await vi.advanceTimersByTimeAsync(1);
      expect(writes.map((w) => w.data[0])).toEqual([0x01, 0xa1, 0xa2]);
    });
  });

  describe('retry hygiene', () => {
    it('does not resend when the ACK arrives during the retry delay', async () => {
      const cm = makeManager({ tx_retry_cnt: 3, tx_timeout: 100, tx_delay: 50 });
      let settledAt: number | null = null;
      const p = cm.send(light, [0x01]).then(() => {
        settledAt = elapsed();
      });

      await vi.advanceTimersByTimeAsync(120); // timed out at 100, retry due at 150
      ack('light_1');
      await p;
      await vi.advanceTimersByTimeAsync(1000);

      expect(writes.map((w) => w.t)).toEqual([0]);
      expect(settledAt).toBe(120);
      expect(cm.getStats().lateAcks).toBe(1);
    });

    it('does not resend when the ACK arrives while the retry waits for bus idle', async () => {
      const cm = makeManager({
        tx_retry_cnt: 3,
        tx_timeout: 100,
        tx_delay: 50,
        tx_idle_gap: 20,
      });
      const p = cm.send(light, [0x01]);
      await vi.advanceTimersByTimeAsync(140);
      const rx = setInterval(() => cm.recordRxActivity(), 5);
      await vi.advanceTimersByTimeAsync(20); // retry due at 150 is waiting for idle
      ack('light_1');
      await p;
      clearInterval(rx);
      await vi.advanceTimersByTimeAsync(1000);

      expect(writes.map((w) => w.t)).toEqual([0]);
      expect(cm.getStats().lateAcks).toBe(1);
    });

    it('applies tx_retry_backoff to tx_delay between attempts', async () => {
      const cm = makeManager({
        tx_retry_cnt: 3,
        tx_timeout: 100,
        tx_delay: 50,
        tx_retry_backoff: 2,
      });
      let settledAt: number | null = null;
      const p = cm.send(light, [0x01]).then(() => {
        settledAt = elapsed();
      });
      await vi.advanceTimersByTimeAsync(5000);
      await p;

      // delays 50, 100, 200 (and 400 before giving up)
      expect(writes.map((w) => w.t)).toEqual([0, 150, 350, 650]);
      expect(settledAt).toBe(1150);
      expect(cm.getStats().retries).toBe(3);
    });
  });

  it('logs a debug summary when a burst drains', async () => {
    const cm = makeManager({ tx_retry_cnt: 0, tx_timeout: 100, tx_coalesce: true });
    cm.send(light, [0x01], { command: 'on' });
    cm.send(heater1, [0xa1], { command: 'temperature' });
    cm.send(heater2, [0xb1], { command: 'temperature' });
    cm.send(heater1, [0xa2], { command: 'temperature' });
    ack('light_1');
    await vi.advanceTimersByTimeAsync(1);
    ack('heater_1');
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(logger.debug)).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('TX queue drained'),
    );
    ack('heater_2');
    await vi.advanceTimersByTimeAsync(1);

    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(
      expect.objectContaining({
        burst: expect.objectContaining({ jobs: 3, writes: 3, coalesced: 1, maxQueueDepth: 2 }),
      }),
      expect.stringContaining('TX queue drained'),
    );
  });
});
