import { describe, it, expect, vi } from 'vitest';
import { calculateChecksum2, verifyChecksum2FromBuffer } from '../src/protocol/utils/checksum.js';
import { PacketParser } from '../src/protocol/packet-parser.js';
import { GenericDevice } from '../src/protocol/devices/generic.device.js';

describe('2-Byte Checksum', () => {
  it('should calculate xor_add checksum correctly', () => {
    // Example packet: 0xF7 0x0e 0x11 0x81 0x00 0x00 0x01
    // Expected: XOR and ADD of header + data
    const header = Buffer.from([0xf7]);
    const data = Buffer.from([0x0e, 0x11, 0x81, 0x00, 0x00, 0x01]);

    const result = calculateChecksum2(header, data, 'xor_add');

    // Manual calculation:
    // XOR: 0xF7 ^ 0x0e ^ 0x11 ^ 0x81 ^ 0x00 ^ 0x00 ^ 0x01 = 0x68
    // ADD: 0xF7 + 0x0e + 0x11 + 0x81 + 0x00 + 0x00 + 0x01 = 0x198
    // ADD += XOR(0x68): 0x198 + 0x68 = 0x200
    // Result: [XOR(0x68), ADD&0xFF(0x00)]

    expect(result).toHaveLength(2);
    expect(result).toEqual([0x68, 0x00]);
  });

  it('should handle different packet sizes', () => {
    const header = Buffer.from([0xf7]);
    const data = Buffer.from([0x39, 0x1f, 0x81, 0x00, 0x00, 0x10]);

    const result = calculateChecksum2(header, data, 'xor_add');

    // Manual calculation for this packet
    // XOR: 0xF7 ^ 0x39 ^ 0x1f ^ 0x81 ^ 0x00 ^ 0x00 ^ 0x10 = 0x40
    // ADD: 0xF7 + 0x39 + 0x1f + 0x81 + 0x00 + 0x00 + 0x10 = 0x1E0
    // ADD += XOR(0x40): 0x1E0 + 0x40 = 0x220
    // Result: [XOR(0x40), ADD&0xFF(0x20)]

    expect(result).toEqual([0x40, 0x20]);
  });

  describe('verifyChecksum2FromBuffer', () => {
    it('should verify xor_add checksum correctly', () => {
      // Packet: 0xF7 0x0e 0x11 0x81 0x00 0x00 0x01
      // Checksum: [0x68, 0x00]
      const buffer = Buffer.from([0xf7, 0x0e, 0x11, 0x81, 0x00, 0x00, 0x01, 0x68, 0x00]);

      const isValid = verifyChecksum2FromBuffer(
        buffer,
        'xor_add',
        1, // headerLength
        buffer.length - 2, // dataEnd (checksum starts here)
        0, // baseOffset
        0x68, // expectedHigh
        0x00, // expectedLow
      );

      expect(isValid).toBe(true);
    });

    it('should reject invalid xor_add checksum', () => {
      const buffer = Buffer.from([0xf7, 0x0e, 0x11, 0x81, 0x00, 0x00, 0x01, 0x68, 0x01]); // Invalid low byte

      const isValid = verifyChecksum2FromBuffer(
        buffer,
        'xor_add',
        1,
        buffer.length - 2,
        0,
        0x68,
        0x01,
      );

      expect(isValid).toBe(false);
    });

    it('should handle offset and baseOffset correctly', () => {
      // Packet embedded in a larger buffer at index 2
      // FF FF [F7 0e 11 81 00 00 01 68 00]
      const buffer = Buffer.from([
        0xff, 0xff, 0xf7, 0x0e, 0x11, 0x81, 0x00, 0x00, 0x01, 0x68, 0x00,
      ]);

      const baseOffset = 2;
      const packetLen = 9;
      const dataEnd = packetLen - 2;

      const isValid = verifyChecksum2FromBuffer(
        buffer,
        'xor_add',
        1,
        dataEnd,
        baseOffset,
        0x68,
        0x00,
      );

      expect(isValid).toBe(true);
    });
  });

  describe('CEL checksum2 support', () => {
    it('should support CEL expression for rx_checksum2 (simple validation)', () => {
      // Freeze Date.now so the tiny rx_timeout doesn't drop bytes when the scheduler pauses.
      const nowSpy = vi.spyOn(Date, 'now');
      let fakeNow = 0;
      nowSpy.mockImplementation(() => fakeNow++);

      // Simple CEL script: checksum is last 2 bytes, check if they equal 0xAA, 0xBB
      // data passed to CEL excludes checksum bytes
      // Wait, verifyChecksum logic passes 'checksumStart' as 'len', and data slice up to checksumStart.
      // So CEL calculates checksum and returns it (1 or 2 bytes).
      // Let's implement a dummy checksum: return [0xAA, 0xBB]
      const celScript = '[0xAA, 0xBB]';

      const parser = new PacketParser({
        rx_header: [0xf7],
        rx_checksum2: celScript,
        rx_timeout: 10,
      });

      try {
        // Test packet: 0xF7 0x01 0xAA 0xBB
        const bytes = [0xf7, 0x01, 0xaa, 0xbb];

        let result = null;
        for (const byte of bytes) {
          const packet = parser.parse(byte);
          if (packet) {
            result = packet;
          }
        }

        expect(result).toEqual(Buffer.from(bytes));
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('should support CEL expression for tx_checksum2', () => {
      const celScript = '[0xAA, 0xBB]';

      const serial = {
        portId: 'main',
        path: '/dev/ttyUSB0',
        baud_rate: 9600,
        data_bits: 8 as const,
        parity: 'none' as const,
        stop_bits: 1 as const,
      };

      const mockConfig = {
        packet_defaults: {
          tx_header: [0xf7],
          tx_checksum2: celScript,
        },
      };

      const mockEntity = {
        id: 'test',
        type: 'light',
        name: 'Test',
        command_on: {
          data: [0x01],
        },
      };

      const device = new GenericDevice(mockEntity as any, mockConfig as any);
      const packet = device.constructCommand('on');

      // Expected: 0xF7 0x01 [0xAA 0xBB]
      expect(packet).toEqual([0xf7, 0x01, 0xaa, 0xbb]);
    });
  });

  describe('crc16_xmodem_nasa', () => {
    // Samsung NASA HVAC variant. CRC over `data[3:-3]`:
    //   skip header(1) + size(2) at start; CRC(2) + footer(1) at end auto-excluded.
    // Real captured frames from Samsung indoor unit (port samsung_aircon).
    const realFrames: Array<[string, number]> = [
      ['320011100100b0ffffc0141501200f00e96d34', 0xe96d],
      ['3200116aeeffb0ffffc0146e0120040097d734', 0x97d7],
      [
        '320030100100b001ffc0140e0782080064829f005f821cfff682f30007841700000043841b00000000841c0000000000a934',
        0x00a9,
      ],
      [
        '32003c100100b001ffc014120c020200000410000000002400ff05ffff240100010000800d00801000801700800301800100804601809d0180b281efdc34',
        0xefdc,
      ],
    ];

    // verifyChecksum2FromBuffer signature: (buf, type, headerLength, dataEnd, baseOffset, hi, lo)
    // where dataEnd = checksumStart - baseOffset (= position of first CRC byte relative to baseOffset).
    // For our self-contained frame: baseOffset=0, dataEnd = length - 2(crc) - 1(footer).
    for (const [hex, expected] of realFrames) {
      it(`verifies real Samsung NASA frame (size=${parseInt(hex.substring(2, 6), 16)})`, () => {
        const buf = Buffer.from(hex, 'hex');
        const checksumStart = buf.length - 2 - 1; // -2 CRC, -1 footer (0x34)
        const ok = verifyChecksum2FromBuffer(
          buf,
          'crc16_xmodem_nasa',
          1, // headerLength (0x32)
          checksumStart,
          0,
          buf[checksumStart],
          buf[checksumStart + 1],
        );
        expect(ok).toBe(true);
        expect((buf[checksumStart] << 8) | buf[checksumStart + 1]).toBe(expected);
      });
    }

    it('rejects frame with corrupted byte', () => {
      const buf = Buffer.from('320011100100b0ffffc0141501200f00e96d34', 'hex');
      buf[5] = 0xaa;
      const checksumStart = buf.length - 2 - 1;
      const ok = verifyChecksum2FromBuffer(
        buf,
        'crc16_xmodem_nasa',
        1,
        checksumStart,
        0,
        buf[checksumStart],
        buf[checksumStart + 1],
      );
      expect(ok).toBe(false);
    });
  });
});
