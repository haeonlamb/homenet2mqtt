// packages/core/src/utils/command-kind.ts

/**
 * Climate commands that all select the HVAC mode (one mode wins).
 */
const CLIMATE_MODE_COMMANDS = new Set([
  'off',
  'heat',
  'cool',
  'auto',
  'dry',
  'fan_only',
  'heat_cool',
  'mode',
]);

/**
 * Map an entity command name to the "kind" used for queue coalescing
 * (`packet_defaults.tx_coalesce`).
 *
 * Two queued commands for the same entity with the same kind are mutually
 * exclusive: only the newest one matters (e.g. `heat` then `off`, or
 * `temperature=22` then `temperature=23`). Different kinds (mode vs
 * temperature) are never merged.
 *
 * Returns `undefined` for commands that must never be coalesced because each
 * invocation is an event rather than a target state (button presses, toggles).
 *
 * @param entityType - Entity type (`climate`, `light`, ...).
 * @param commandName - Command name with or without the `command_` prefix.
 */
export function getCommandCoalesceKind(
  entityType: string | undefined,
  commandName: string | undefined,
): string | undefined {
  if (!commandName) return undefined;
  const name = commandName.replace(/^command_/, '').toLowerCase();
  if (!name) return undefined;

  // Impulse-style commands: two presses/toggles are not the same as one.
  if (entityType === 'button' || name === 'press' || name.includes('toggle')) {
    return undefined;
  }

  if (entityType === 'climate') {
    if (CLIMATE_MODE_COMMANDS.has(name)) return 'mode';
    if (name === 'temperature' || name === 'target_temperature') return 'temperature';
    if (name === 'custom_fan' || name === 'fan_mode' || name.startsWith('fan_')) return 'fan_mode';
    if (name === 'custom_preset' || name === 'preset_mode' || name.startsWith('preset_')) {
      return 'preset_mode';
    }
    if (name === 'swing_mode' || name.startsWith('swing_')) return 'swing_mode';
    return name;
  }

  switch (name) {
    case 'on':
    case 'off':
    case 'open':
    case 'close':
    case 'stop':
    case 'lock':
    case 'unlock':
      return 'state';
    case 'speed':
    case 'percentage':
      return 'speed';
    case 'color_temp':
    case 'color_temp_kelvin':
      return 'color_temp';
    case 'option':
    case 'select':
      return 'option';
  }

  if (name === 'preset_mode' || name.startsWith('preset_')) return 'preset_mode';

  // Everything else (brightness, position, number, text, update, custom
  // commands): same command name means same target attribute.
  return name;
}
