import { describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS } from '../../src/analysis/budget';
import { insights, type Insight, type InsightSettings } from '../../src/analysis/insights';
import type { AnalyzedTransaction, Period } from '../../src/analysis/period';
import { defaultSubcategoryId } from '../../src/categorize/tree';
import { CATEGORIES, ELECTRONICS, FOOD, FUEL, GROCERIES, IOF, TRANSPORT, tx } from './fixture';

/**
 * Fictitious statements, closing day 11: A..D close Aug..Nov 2026. D is the period under analysis; A, B and C are the
 * three previous statements the averages use.
 */
const A = '2026-08-11';
const B = '2026-09-11';
const C = '2026-10-11';
const D = '2026-11-11';
const STREAMING = defaultSubcategoryId('Assinaturas', 'Streaming');
const statement = (statementId: string): Period => ({ kind: 'statement', statementId });
const day = (statementId: string): string => `${statementId.slice(0, 8)}05`;

// Fictitious income: R$ 10.000,00 a month.
const SETTINGS: InsightSettings = { monthlyIncomeCents: 1_000_000, thresholds: DEFAULT_THRESHOLDS, limits: [] };

/** One row per statement (A, B, C, D) with the given cents. */
const groceries = (...cents: number[]): AnalyzedTransaction[] =>
  [A, B, C, D].map((s, i) => tx(day(s), 'Mercado Exemplo', cents[i] ?? 0, s, { categoryId: GROCERIES }));
const fuel = (...cents: number[]): AnalyzedTransaction[] =>
  [A, B, C, D].map((s, i) => tx(day(s), 'Posto Exemplo', cents[i] ?? 0, s, { categoryId: FUEL }));

const run = (rows: readonly AnalyzedTransaction[], settings: Partial<InsightSettings> = {}, period = statement(D)): Insight[] =>
  insights(rows, CATEGORIES, period, { ...SETTINGS, ...settings });
const ofKind = (list: Insight[], kind: Insight['kind']): Insight[] => list.filter((i) => i.kind === kind);

describe('every insight', () => {
  it('says why and how much, in whole cents, with a stable id', () => {
    const rows = [
      ...groceries(10000, 10000, 10000, 20000),
      tx(day(D), 'IOF de compra internacional', 312, D, { kind: 'fee', categoryId: IOF }),
    ];
    const list = run(rows);
    expect(list.length).toBeGreaterThan(0);
    for (const i of list) {
      expect(i.title).not.toBe('');
      expect(i.why).not.toBe('');
      expect(Number.isSafeInteger(i.amountCents)).toBe(true);
    }
    expect(run(rows).map((i) => i.id)).toEqual(list.map((i) => i.id));
  });

  it('is empty without rows', () => {
    expect(run([])).toEqual([]);
  });
});

describe('recurring subscription', () => {
  const sub = (statementId: string, cents: number, over: Partial<AnalyzedTransaction> = {}) =>
    tx(day(statementId), 'Streaming Exemplo', cents, statementId, { categoryId: STREAMING, ...over });

  it('fires for one similar charge of the same merchant in each of the last 3 periods, with the latest amount', () => {
    // 3990, 3990, 4190: spread 200 ≤ 10% of 4190.
    const list = ofKind(run([sub(B, 3990), sub(C, 3990), sub(D, 4190)]), 'subscription');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'subscription:streaming exemplo', amountCents: 4190 });
  });

  it('also fires by calendar month', () => {
    const rows = [
      tx('2026-09-20', 'Streaming Exemplo', 3990, B),
      tx('2026-10-20', 'Streaming Exemplo', 3990, C),
      tx('2026-11-20', 'Streaming Exemplo', 3990, D),
    ];
    expect(ofKind(run(rows, {}, { kind: 'month', month: '2026-11' }), 'subscription')).toHaveLength(1);
  });

  it('does not fire when a period is missing', () => {
    expect(ofKind(run([sub(B, 3990), sub(D, 3990)]), 'subscription')).toEqual([]);
    expect(ofKind(run([sub(B, 3990), sub(C, 3990)]), 'subscription')).toEqual([]);
  });

  it('does not fire when the amounts differ by more than 10%', () => {
    // 3990 vs 4500: spread 510 > 10% of 4500 (450).
    expect(ofKind(run([sub(B, 3990), sub(C, 3990), sub(D, 4500)]), 'subscription')).toEqual([]);
  });

  it('does not fire for a merchant charged more than once in a period', () => {
    expect(ofKind(run([sub(B, 3990), sub(C, 3990), sub(D, 3990), sub(D, 3990)]), 'subscription')).toEqual([]);
  });

  it('ignores installments, fees, review and deleted rows', () => {
    const plan = (s: string, n: number) => sub(s, 3990, { installment: { n, total: 6 } });
    expect(ofKind(run([plan(B, 1), plan(C, 2), plan(D, 3)]), 'subscription')).toEqual([]);
    expect(ofKind(run([sub(B, 3990), sub(C, 3990), sub(D, 3990, { status: 'review' })]), 'subscription')).toEqual([]);
    expect(
      ofKind(run([sub(B, 3990), sub(C, 3990), sub(D, 3990, { deletedAt: '2026-11-20T10:00:00.000Z' })]), 'subscription'),
    ).toEqual([]);
    const fee = (s: string) => sub(s, 312, { kind: 'fee' });
    expect(ofKind(run([fee(B), fee(C), fee(D)]), 'subscription')).toEqual([]);
  });
});

describe('category above its 3-period average', () => {
  it('fires when more than 30% and at least R$ 50 above the average, with the excess', () => {
    // Average of A, B, C = 10000; D = 20000 → +100%, +R$ 100.
    const list = ofKind(run(groceries(10000, 10000, 10000, 20000)), 'spike');
    expect(list).toEqual([expect.objectContaining({ id: `spike:${FOOD}`, categoryId: FOOD, amountCents: 10000 })]);
  });

  it('fires just above both thresholds', () => {
    // Average 20000; 26100 is +30.5% and +R$ 61.
    expect(ofKind(run(groceries(20000, 20000, 20000, 26100)), 'spike')).toHaveLength(1);
  });

  it('does not fire at +30% exactly', () => {
    expect(ofKind(run(groceries(20000, 20000, 20000, 26000)), 'spike')).toEqual([]);
  });

  it('does not fire above 30% but under R$ 50', () => {
    // Average 10000; 13100 is +31% but only +R$ 31.
    expect(ofKind(run(groceries(10000, 10000, 10000, 13100)), 'spike')).toEqual([]);
  });

  it('does not fire at R$ 50 or more but not above 30%', () => {
    // Average 100000; 129000 is +R$ 290 but +29%.
    expect(ofKind(run(groceries(100000, 100000, 100000, 129000)), 'spike')).toEqual([]);
  });

  it('follows the thresholds in settings', () => {
    const thresholds = { ...DEFAULT_THRESHOLDS, spikePercent: 10, spikeMinCents: 1000 };
    expect(ofKind(run(groceries(10000, 10000, 10000, 11100), { thresholds }), 'spike')).toHaveLength(1);
  });

  it('needs three previous periods and an average above zero', () => {
    expect(ofKind(run(groceries(10000, 10000, 10000, 40000).slice(1)), 'spike')).toEqual([]);
    const fresh = [...fuel(10000, 10000, 10000, 10000), tx(day(D), 'Mercado Exemplo', 40000, D, { categoryId: GROCERIES })];
    expect(ofKind(run(fresh), 'spike')).toEqual([]);
  });

  it('works by calendar month', () => {
    const rows = [
      tx('2026-08-15', 'Mercado Exemplo', 10000, A, { categoryId: GROCERIES }),
      tx('2026-09-15', 'Mercado Exemplo', 10000, B, { categoryId: GROCERIES }),
      tx('2026-10-15', 'Mercado Exemplo', 10000, C, { categoryId: GROCERIES }),
      tx('2026-11-15', 'Mercado Exemplo', 20000, D, { categoryId: GROCERIES }),
    ];
    expect(ofKind(run(rows, {}, { kind: 'month', month: '2026-11' }), 'spike')).toHaveLength(1);
  });
});

describe('savings if categories returned to their average', () => {
  it('fires with the sum of every category above its average', () => {
    // Food +10000 over its average, Transport +3000: R$ 130 could be saved.
    const list = ofKind(run([...groceries(10000, 10000, 10000, 20000), ...fuel(10000, 10000, 10000, 13000)]), 'back-to-average');
    expect(list).toEqual([expect.objectContaining({ id: 'back-to-average', amountCents: 13000 })]);
  });

  it('does not fire when no category is above its average', () => {
    const rows = [...groceries(10000, 10000, 10000, 10000), ...fuel(10000, 10000, 10000, 9000)];
    expect(ofKind(run(rows), 'back-to-average')).toEqual([]);
  });

  it('does not fire when the total is under spikeMinCents', () => {
    // Only Transport, +3000 < R$ 50.
    expect(ofKind(run(fuel(10000, 10000, 10000, 13000)), 'back-to-average')).toEqual([]);
  });
});

describe('category at or above its limit', () => {
  const limit = (amountCents: number) => [{ categoryId: TRANSPORT, amountCents }];

  it('fires in warning with what is left of the limit', () => {
    // 17000 of 20000 = 85%.
    const list = ofKind(run(fuel(0, 0, 0, 17000), { limits: limit(20000) }), 'limit');
    expect(list).toEqual([
      expect.objectContaining({ id: `limit:${TRANSPORT}`, categoryId: TRANSPORT, status: 'warning', amountCents: 3000 }),
    ]);
  });

  it('fires over the limit with the excess', () => {
    const list = ofKind(run(fuel(0, 0, 0, 25000), { limits: limit(20000) }), 'limit');
    expect(list).toEqual([expect.objectContaining({ status: 'over', amountCents: 5000 })]);
  });

  it('does not fire under the warning threshold or without a limit', () => {
    expect(ofKind(run(fuel(0, 0, 0, 15800), { limits: limit(20000) }), 'limit')).toEqual([]); // 79%
    expect(ofKind(run(fuel(0, 0, 0, 25000)), 'limit')).toEqual([]);
  });
});

describe('installments weight on income', () => {
  const plan = (n: number, total: number) =>
    tx(day(D), 'Loja Exemplo', 30000, D, { categoryId: ELECTRONICS, installment: { n, total } });

  it('fires with the next month already committed and its share of income', () => {
    // 1/3 on D (Nov) → Dec and Jan 30000 each: 3% of R$ 10.000,00.
    const list = ofKind(run([plan(1, 3)]), 'installments');
    expect(list).toEqual([expect.objectContaining({ id: 'installments', amountCents: 30000 })]);
    expect(list[0]?.why).toMatch(/3%/);
  });

  it('does not fire without charges after the period or without income', () => {
    expect(ofKind(run([plan(3, 3)]), 'installments')).toEqual([]);
    expect(ofKind(run([plan(1, 3)], { monthlyIncomeCents: 0 }), 'installments')).toEqual([]);
  });

  it('by calendar month, counts only charges after that month', () => {
    // As of D (closes Nov): Dec and Jan. For the month Dec, only Jan is still ahead.
    const list = ofKind(run([plan(1, 3)], {}, { kind: 'month', month: '2026-12' }), 'installments');
    expect(list).toEqual([expect.objectContaining({ amountCents: 30000 })]);
    expect(ofKind(run([plan(2, 3)], {}, { kind: 'month', month: '2026-12' }), 'installments')).toEqual([]);
  });
});

describe('IOF paid', () => {
  const iof = (statementId: string, cents: number) =>
    tx(day(statementId), 'IOF de compra internacional', cents, statementId, { kind: 'fee', categoryId: IOF });

  it('fires with the IOF paid in the period', () => {
    expect(ofKind(run([iof(D, 312), iof(D, 188), iof(C, 999)]), 'iof')).toEqual([
      expect.objectContaining({ id: 'iof', amountCents: 500 }),
    ]);
  });

  it('does not fire without IOF in the period', () => {
    expect(ofKind(run([iof(C, 312), tx(day(D), 'Juros de atraso', 1000, D, { kind: 'fee' })]), 'iof')).toEqual([]);
  });
});

describe('validation', () => {
  it('throws on invalid thresholds or income', () => {
    expect(() => run([], { thresholds: { ...DEFAULT_THRESHOLDS, spikeMinCents: -1 } })).toThrow(/spikeMinCents/);
    expect(() => run([], { monthlyIncomeCents: 10.5 })).toThrow(/monthlyIncomeCents/);
  });
});
