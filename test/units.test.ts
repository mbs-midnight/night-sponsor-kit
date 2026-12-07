import { describe, expect, it } from 'vitest';
import { duration, fromBaseUnits, toBaseUnits } from '../src/units.js';

describe('toBaseUnits', () => {
  it('converts exact decimals without floating point error', () => {
    expect(toBaseUnits(106.54, 6)).toBe(106_540_000n);
    expect(toBaseUnits('0.1', 6)).toBe(100_000n);
    expect(toBaseUnits(7102.62, 6)).toBe(7_102_620_000n);
    expect(toBaseUnits('2.5', 6)).toBe(2_500_000n);
    expect(toBaseUnits(0, 6)).toBe(0n);
  });

  it('rounds excess precision up only when asked', () => {
    expect(toBaseUnits('1.0000001', 6, 'ceil')).toBe(1_000_001n);
    expect(toBaseUnits('1.0000000', 6, 'ceil')).toBe(1_000_000n);
    expect(() => toBaseUnits('1.0000001', 6)).toThrow(/more than 6 decimal places/);
  });

  it('reads numbers in exponent form', () => {
    expect(toBaseUnits(1e-7, 6, 'ceil')).toBe(1n);
    expect(toBaseUnits(1e21, 0)).toBe(10n ** 21n);
  });

  it('refuses negative and malformed amounts', () => {
    expect(() => toBaseUnits(-1, 6)).toThrow();
    expect(() => toBaseUnits('1e3', 6)).toThrow();
    expect(() => toBaseUnits('abc', 6)).toThrow();
  });
});

describe('fromBaseUnits', () => {
  it('trims trailing zeros', () => {
    expect(fromBaseUnits(1_586_080n, 6)).toBe('1.58608');
    expect(fromBaseUnits(2_000_000n, 6)).toBe('2');
    expect(fromBaseUnits(1n, 6)).toBe('0.000001');
    expect(fromBaseUnits(-5n, 6)).toBe('-0.000005');
  });
});

describe('duration', () => {
  it('uses hours below two days, days above', () => {
    expect(duration(4.43)).toBe('4.4 h');
    expect(duration(168.0042)).toBe('7 days');
  });
});
