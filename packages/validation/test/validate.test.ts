import { describe, expect, it } from 'vitest';
import { validateDrawResult } from '@lekvero/shared';
import type { DrawResult } from '@lekvero/shared';
import { VALIDATION_LAYERS, layerName, validateImport } from '../src';
// SYNTHETIC draws shared with the matcher tests (not GLO data).
import { legacyDraw, modernDraw } from '../../shared/test/helpers/draws';

const edit = (d: DrawResult, category: string, numbers: string[]): DrawResult => ({
  ...d,
  prizes: d.prizes.map((p) => (p.category === category ? { ...p, numbers } : p)),
});

describe('validateImport', () => {
  it('a clean draw passes every layer, modern and legacy', () => {
    for (const draw of [modernDraw(), legacyDraw()]) {
      const r = validateImport({ draw, unknownKeys: [] });
      expect(r).toEqual({
        ok: true,
        issues: [],
        layers: {
          1: { errors: 0, warnings: 0 },
          2: { errors: 0, warnings: 0 },
          3: { errors: 0, warnings: 0 },
        },
      });
    }
  });

  it('layer 1: unknown draw keys are a recorded warning, de-duplicated and sorted, never blocking', () => {
    const r = validateImport({ draw: modernDraw(), unknownKeys: ['zeta', 'alpha', 'zeta'] });
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([
      {
        layer: 1,
        severity: 'warning',
        code: 'envelope_unknown_keys',
        message: 'Source sent unknown draw keys: alpha, zeta.',
      },
    ]);
    expect(r.layers[1]).toEqual({ errors: 0, warnings: 1 });
  });

  it('layer 2: wrong count and wrong digit length are structural errors', () => {
    const draw = edit(modernDraw(), 'second', ['111111', '222222', '33333']);
    const r = validateImport({ draw });
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => [i.layer, i.code])).toEqual([
      [2, 'wrong_count'],
      [2, 'wrong_digit_length'],
    ]);
    expect(r.layers[2].errors).toBe(2);
  });

  it('layer 2: a missing category is structural', () => {
    const draw = {
      ...modernDraw(),
      prizes: modernDraw().prizes.filter((p) => p.category !== 'last2'),
    };
    expect(validateImport({ draw }).issues).toMatchObject([
      { layer: 2, code: 'missing_category', category: 'last2', severity: 'error' },
    ]);
  });

  it('layer 3: duplicates and near1 that is not adjacent are semantic errors', () => {
    const dup = edit(modernDraw(), 'last3f', ['111', '111']);
    expect(validateImport({ draw: dup }).issues.map((i) => [i.layer, i.code])).toEqual([
      [3, 'duplicate_number'],
    ]);
    const near = modernDraw({ near1: ['123450', '123457'] });
    const r = validateImport({ draw: near });
    expect(r.issues.map((i) => [i.layer, i.code])).toEqual([[3, 'near1_not_adjacent']]);
    expect(r.layers[3].errors).toBe(1);
  });

  it('layer 3: the 000000/999999 near1 wrap-around is only a warning', () => {
    const r = validateImport({
      draw: modernDraw({ first: '999999', near1: ['999998', '000000'] }),
    });
    expect(r.ok).toBe(true);
    expect(r.issues).toMatchObject([
      { layer: 3, code: 'near1_boundary_unverified', severity: 'warning' },
    ]);
  });

  it('issues are ordered by layer and agree with validateDrawResult on ok', () => {
    const draw = edit(modernDraw({ near1: ['123450', '123457'] }), 'second', ['111111']);
    const r = validateImport({ draw, unknownKeys: ['x'] });
    const layers = r.issues.map((i) => i.layer);
    expect(layers).toEqual([...layers].sort());
    expect(layers[0]).toBe(1);
    expect(r.ok).toBe(validateDrawResult(draw).ok);
    expect(r.issues).toHaveLength(validateDrawResult(draw).issues.length + 1);
  });

  it('the layer catalog names all five layers of system design §4', () => {
    expect(Object.keys(VALIDATION_LAYERS)).toEqual(['1', '2', '3', '4', '5']);
    expect([1, 2, 3, 4, 5].map((l) => layerName(l as 1))).toEqual([
      'envelope',
      'structural',
      'semantic',
      'cross_source',
      'temporal',
    ]);
  });
});
