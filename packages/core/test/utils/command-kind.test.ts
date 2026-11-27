import { describe, it, expect } from 'vitest';
import { getCommandCoalesceKind } from '../../src/utils/command-kind.js';

describe('getCommandCoalesceKind', () => {
  it('groups climate HVAC mode commands into one kind', () => {
    for (const name of ['off', 'heat', 'cool', 'auto', 'dry', 'fan_only', 'command_heat']) {
      expect(getCommandCoalesceKind('climate', name)).toBe('mode');
    }
  });

  it('separates climate temperature, fan, preset and swing kinds', () => {
    expect(getCommandCoalesceKind('climate', 'temperature')).toBe('temperature');
    expect(getCommandCoalesceKind('climate', 'command_temperature')).toBe('temperature');
    expect(getCommandCoalesceKind('climate', 'fan_low')).toBe('fan_mode');
    expect(getCommandCoalesceKind('climate', 'custom_fan')).toBe('fan_mode');
    expect(getCommandCoalesceKind('climate', 'preset_eco')).toBe('preset_mode');
    expect(getCommandCoalesceKind('climate', 'preset_none')).toBe('preset_mode');
    expect(getCommandCoalesceKind('climate', 'custom_preset')).toBe('preset_mode');
    expect(getCommandCoalesceKind('climate', 'swing_both')).toBe('swing_mode');
    expect(getCommandCoalesceKind('climate', 'humidity')).toBe('humidity');
  });

  it('groups on/off style commands of other entity types into the state kind', () => {
    expect(getCommandCoalesceKind('light', 'on')).toBe('state');
    expect(getCommandCoalesceKind('light', 'off')).toBe('state');
    expect(getCommandCoalesceKind('switch', 'command_on')).toBe('state');
    expect(getCommandCoalesceKind('valve', 'close')).toBe('state');
    expect(getCommandCoalesceKind('lock', 'unlock')).toBe('state');
  });

  it('maps attribute commands to their own kinds', () => {
    expect(getCommandCoalesceKind('light', 'brightness')).toBe('brightness');
    expect(getCommandCoalesceKind('light', 'color_temp_kelvin')).toBe('color_temp');
    expect(getCommandCoalesceKind('fan', 'percentage')).toBe('speed');
    expect(getCommandCoalesceKind('fan', 'speed')).toBe('speed');
    expect(getCommandCoalesceKind('fan', 'preset_mode')).toBe('preset_mode');
    expect(getCommandCoalesceKind('valve', 'position')).toBe('position');
    expect(getCommandCoalesceKind('number', 'number')).toBe('number');
    expect(getCommandCoalesceKind('select', 'option')).toBe('option');
  });

  it('never coalesces impulse commands or unnamed commands', () => {
    expect(getCommandCoalesceKind('button', 'press')).toBeUndefined();
    expect(getCommandCoalesceKind('button', 'on')).toBeUndefined();
    expect(getCommandCoalesceKind('switch', 'press')).toBeUndefined();
    expect(getCommandCoalesceKind('light', 'toggle')).toBeUndefined();
    expect(getCommandCoalesceKind('light', undefined)).toBeUndefined();
    expect(getCommandCoalesceKind('light', 'command_')).toBeUndefined();
  });
});
