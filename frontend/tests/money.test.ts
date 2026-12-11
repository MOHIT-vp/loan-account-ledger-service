import { describe, expect, it } from 'vitest';
import { formatPaise, percentOf, rupeesToPaise, sumPaise } from '@/lib/money';

describe('formatPaise (display only, Indian grouping, no floating point)', () => {
  it.each([
    ['0', '₹0.00'], ['5', '₹0.05'], ['99', '₹0.99'], ['100', '₹1.00'], ['123456', '₹1,234.56'],
    ['12345678', '₹1,23,456.78'], ['1000000000000000', '₹1,00,00,00,00,00,000.00'], ['-250050', '−₹2,500.50'], ['007', '₹0.07'],
  ])('%s -> %s', (input, out) => expect(formatPaise(input)).toBe(out));

  it('keeps exactness beyond Number.MAX_SAFE_INTEGER', () => {
    expect(formatPaise('9007199254740993')).toBe('₹9,00,71,99,25,47,409.93');
    expect(formatPaise(9007199254740993n)).toBe('₹9,00,71,99,25,47,409.93');
  });

  it('renders invalid values as a dash instead of guessing', () => {
    for (const bad of ['12.5', '1e5', '', 'abc', null, undefined]) expect(formatPaise(bad as string)).toBe('—');
  });

  it('supports an explicit sign and no symbol', () => {
    expect(formatPaise('100', { sign: true })).toBe('+₹1.00');
    expect(formatPaise('100', { symbol: false })).toBe('1.00');
  });
});

describe('rupeesToPaise (user input to API paise)', () => {
  it.each([
    ['1', '100'], ['1.5', '150'], ['1.05', '105'], ['0.01', '1'], ['1,23,456.78', '12345678'], [' 50000 ', '5000000'], ['9999999999999.99', '999999999999999'],
  ])('%s -> %s', (input, out) => expect(rupeesToPaise(input)).toBe(out));

  it.each(['0', '0.00', '-1', '1.234', '1e3', 'abc', '', '.5', '1.', '0x10'])('rejects %s', (input) => expect(rupeesToPaise(input)).toBeNull());

  it('never goes through floating point (0.1 + 0.2 style inputs stay exact)', () => {
    expect(rupeesToPaise('0.29')).toBe('29');
    expect(rupeesToPaise('1.15')).toBe('115');
  });
});

describe('sumPaise / percentOf', () => {
  it('sums big values exactly and ignores invalid ones', () => {
    expect(sumPaise(['9007199254740993', '1', 'x', null])).toBe('9007199254740994');
  });
  it('computes bar percentages with clamping', () => {
    expect(percentOf('50', '200')).toBe(25);
    expect(percentOf('300', '200')).toBe(100);
    expect(percentOf('1', '0')).toBe(0);
  });
});
