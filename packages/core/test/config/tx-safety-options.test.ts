import { describe, it, expect } from 'vitest';
import { normalizeConfig, validateConfig } from '../../src/config/index.js';
import { HomenetBridgeConfig } from '../../src/config/types.js';

const baseConfig = (
  packetDefaults: Record<string, unknown>,
  lightExtra = {},
): HomenetBridgeConfig =>
  ({
    serial: {
      portId: 'default',
      path: '/dev/ttyUSB0',
      baud_rate: 9600,
      data_bits: 8,
      parity: 'even',
      stop_bits: 1,
    },
    packet_defaults: packetDefaults,
    light: [{ id: 'light_1', name: 'Light 1', optimistic: true, ...lightExtra }],
  }) as unknown as HomenetBridgeConfig;

describe('packet_defaults TX bus-safety options', () => {
  it('parses duration strings for global and per-entity options', () => {
    const config = normalizeConfig(
      baseConfig(
        { tx_idle_gap: '30ms', tx_idle_max_wait: '1s', tx_min_interval: 300, tx_coalesce: true },
        { packet_defaults: { tx_min_interval: '0.5s' } },
      ),
    );

    expect(config.packet_defaults).toMatchObject({
      tx_idle_gap: 30,
      tx_idle_max_wait: 1000,
      tx_min_interval: 300,
      tx_coalesce: true,
    });
    expect(config.light?.[0].packet_parameters?.tx_min_interval).toBe(500);
    expect(() => validateConfig(config)).not.toThrow();
  });

  it('leaves configs without the new options untouched', () => {
    const config = normalizeConfig(baseConfig({ tx_delay: '50ms', tx_retry_cnt: 3 }));
    expect(config.packet_defaults).toEqual({ tx_delay: 50, tx_retry_cnt: 3 });
    expect(() => validateConfig(config)).not.toThrow();
  });

  it('rejects invalid values', () => {
    expect(() => validateConfig(normalizeConfig(baseConfig({ tx_idle_gap: -5 })))).toThrow(
      'packet_defaults.tx_idle_gap',
    );
    expect(() => validateConfig(normalizeConfig(baseConfig({ tx_min_interval: 'soon' })))).toThrow(
      'packet_defaults.tx_min_interval',
    );
    expect(() => validateConfig(normalizeConfig(baseConfig({ tx_coalesce: 'yes' })))).toThrow(
      'packet_defaults.tx_coalesce',
    );
    expect(() => validateConfig(normalizeConfig(baseConfig({ tx_retry_backoff: 0.5 })))).toThrow(
      'packet_defaults.tx_retry_backoff',
    );
    expect(() =>
      validateConfig(
        normalizeConfig(baseConfig({}, { packet_defaults: { tx_idle_max_wait: -1 } })),
      ),
    ).toThrow('light[0] (light_1).packet_defaults.tx_idle_max_wait');
  });
});
