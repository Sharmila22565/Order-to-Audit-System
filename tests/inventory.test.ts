import { describe, expect, it } from 'vitest';
import {
  costPerUnitPaise, roundRatio, toBaseQuantity, varianceBasisPoints,
  weightedAverageCostMicroPaise,
} from '../src/domain/inventory';

describe('inventory and production arithmetic', () => {
  it('converts only compatible units and scales cartons by twenty packets', () => {
    expect(toBaseQuantity(1.2, 'kg', 'g')).toBe(1200);
    expect(toBaseQuantity(10.5, 'l', 'ml')).toBe(10500);
    expect(toBaseQuantity(2, 'carton', 'packet')).toBe(40);
    expect(() => toBaseQuantity(1, 'kg', 'ml')).toThrow('Unsupported unit conversion');
  });

  it('rounds negative yield variance symmetrically', () => {
    expect(varianceBasisPoints(188, 200)).toBe(-600);
    expect(varianceBasisPoints(210, 200)).toBe(500);
    expect(roundRatio(-120000n, 200n)).toBe(-600n);
  });

  it('calculates weighted average cost and cost per good packet in integer paise', () => {
    const flourMicroPaise = weightedAverageCostMicroPaise(100000, 4200000, 60000, 270000);
    expect(flourMicroPaise).toBe(4312500);
    expect(costPerUnitPaise(587000, 188)).toBe(3122);
  });
});
