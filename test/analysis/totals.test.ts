import { describe, expect, it } from 'vitest';
import type { Period } from '../../src/analysis/period';
import { compareWithPrevious, monthlyTrend, topMerchants, totalsByCategory } from '../../src/analysis/totals';
import { UNCATEGORIZED } from '../../src/categorize/edit';
import {
  BAKERY, CATEGORIES, COURSES, EDUCATION, ELECTRONICS, FEES, FOOD, FUEL, GROCERIES, IOF, ROWS, S1, S2, SHOPPING,
  TRANSPORT, tx,
} from './fixture';

const statement = (statementId: string): Period => ({ kind: 'statement', statementId });
const month = (m: string): Period => ({ kind: 'month', month: m });

describe('totalsByCategory', () => {
  it('sums S1 by category and subcategory, without the payment', () => {
    // Mercado 20000 + Padaria 1500 = 21500; Combustível 10000; Eletrônicos 30000 (1/3).
    // Total 21500 + 10000 + 30000 = 61500; the -50000 payment is left out.
    expect(totalsByCategory(ROWS, CATEGORIES, statement(S1))).toEqual({
      totalCents: 61500,
      categories: [
        { categoryId: TRANSPORT, totalCents: 10000, subcategories: [{ categoryId: FUEL, totalCents: 10000 }] },
        { categoryId: FOOD, totalCents: 21500, subcategories: [{ categoryId: GROCERIES, totalCents: 20000 }, { categoryId: BAKERY, totalCents: 1500 }] },
        { categoryId: SHOPPING, totalCents: 30000, subcategories: [{ categoryId: ELECTRONICS, totalCents: 30000 }] },
      ],
    });
  });

  it('sums S2: refund subtracts, fee in Taxas, uncategorized bucket, review and tombstone left out', () => {
    // Mercado 25000 - 5000 (refund) = 20000; Padaria 1500 (the 999 tombstone is out) → Alimentação 21500.
    // Posto 8000 is in review → no Transporte. Eletrônicos 30000 (2/3); Cursos 12000 (1/4); IOF 312; Loja Desconhecida 4000.
    // Total 21500 + 30000 + 12000 + 312 + 4000 = 67812; the -80000 payment is left out.
    expect(totalsByCategory(ROWS, CATEGORIES, statement(S2))).toEqual({
      totalCents: 67812,
      categories: [
        { categoryId: FOOD, totalCents: 21500, subcategories: [{ categoryId: GROCERIES, totalCents: 20000 }, { categoryId: BAKERY, totalCents: 1500 }] },
        { categoryId: EDUCATION, totalCents: 12000, subcategories: [{ categoryId: COURSES, totalCents: 12000 }] },
        { categoryId: SHOPPING, totalCents: 30000, subcategories: [{ categoryId: ELECTRONICS, totalCents: 30000 }] },
        { categoryId: FEES, totalCents: 312, subcategories: [{ categoryId: IOF, totalCents: 312 }] },
        { categoryId: UNCATEGORIZED, totalCents: 4000, subcategories: [] },
      ],
    });
  });

  it('sums October by date: rows from both statements', () => {
    // From S1: Padaria 1500, Posto 10000, Loja 30000. From S2: Mercado 25000 - 5000, Loja Desconhecida 4000.
    // Alimentação 1500 + 20000 = 21500; total 21500 + 10000 + 30000 + 4000 = 65500.
    const totals = totalsByCategory(ROWS, CATEGORIES, month('2026-10'));
    expect(totals.totalCents).toBe(65500);
    expect(totals.categories.map((c) => [c.categoryId, c.totalCents])).toEqual([
      [TRANSPORT, 10000], [FOOD, 21500], [SHOPPING, 30000], [UNCATEGORIZED, 4000],
    ]);
  });

  it('a statement spanning two months sums the same total in both cuts', () => {
    // S2 rows dated October: 25000 + 4000 - 5000 = 24000; dated November: 312 + 1500 + 30000 + 12000 = 43812.
    // 24000 + 43812 = 67812 = the S2 total.
    const s2Rows = ROWS.filter((r) => r.statementId === S2);
    const oct = totalsByCategory(s2Rows, CATEGORIES, month('2026-10')).totalCents;
    const nov = totalsByCategory(s2Rows, CATEGORIES, month('2026-11')).totalCents;
    expect(oct).toBe(24000);
    expect(nov).toBe(43812);
    expect(oct + nov).toBe(totalsByCategory(ROWS, CATEGORIES, statement(S2)).totalCents);
    // Whole fixture: Sep 20000 + Oct 65500 + Nov 43812 = 129312 = S1 61500 + S2 67812.
    const byMonth = ['2026-09', '2026-10', '2026-11'].map((m) => totalsByCategory(ROWS, CATEGORIES, month(m)).totalCents);
    expect(byMonth).toEqual([20000, 65500, 43812]);
    expect(byMonth.reduce((a, b) => a + b, 0)).toBe(129312);
  });

  it('puts an unknown category in the uncategorized bucket and a top-level one in its category only', () => {
    const rows = [tx('2026-11-01', 'A', 700, S2, { categoryId: 'gone' }), tx('2026-11-01', 'B', 300, S2, { categoryId: FOOD })];
    expect(totalsByCategory(rows, CATEGORIES, statement(S2)).categories).toEqual([
      { categoryId: FOOD, totalCents: 300, subcategories: [] },
      { categoryId: UNCATEGORIZED, totalCents: 700, subcategories: [] },
    ]);
  });

  it('is empty for a period with no rows', () => {
    expect(totalsByCategory(ROWS, CATEGORIES, month('2027-01'))).toEqual({ totalCents: 0, categories: [] });
  });
});

describe('compareWithPrevious', () => {
  it('compares S2 with S1 in cents and %, with null % when the previous is zero', () => {
    const result = compareWithPrevious(ROWS, CATEGORIES, statement(S2));
    expect(result.previous).toEqual(statement(S1));
    // Total: 67812 - 61500 = 6312; 6312 / 61500 × 100 = 10.2634...%.
    expect(result.total).toMatchObject({ currentCents: 67812, previousCents: 61500, deltaCents: 6312 });
    expect(result.total.deltaPercent).toBeCloseTo(10.2634, 4);
    expect(result.categories).toEqual([
      // Transporte 0 vs 10000: -10000, -100%.
      { categoryId: TRANSPORT, currentCents: 0, previousCents: 10000, deltaCents: -10000, deltaPercent: -100 },
      // Alimentação 21500 vs 21500.
      { categoryId: FOOD, currentCents: 21500, previousCents: 21500, deltaCents: 0, deltaPercent: 0 },
      // Educação 12000 vs 0: % undefined → null.
      { categoryId: EDUCATION, currentCents: 12000, previousCents: 0, deltaCents: 12000, deltaPercent: null },
      { categoryId: SHOPPING, currentCents: 30000, previousCents: 30000, deltaCents: 0, deltaPercent: 0 },
      { categoryId: FEES, currentCents: 312, previousCents: 0, deltaCents: 312, deltaPercent: null },
      { categoryId: UNCATEGORIZED, currentCents: 4000, previousCents: 0, deltaCents: 4000, deltaPercent: null },
    ]);
  });

  it('compares November with October', () => {
    const result = compareWithPrevious(ROWS, CATEGORIES, month('2026-11'));
    expect(result.previous).toEqual(month('2026-10'));
    // Total: 43812 - 65500 = -21688; -21688 / 65500 × 100 = -33.11145...%.
    expect(result.total.deltaCents).toBe(-21688);
    expect(result.total.deltaPercent).toBeCloseTo(-33.11145, 4);
    // Alimentação: Nov Padaria 1500 vs Oct 21500 → -20000; -20000 / 21500 × 100 = -93.0233%.
    const food = result.categories.find((c) => c.categoryId === FOOD);
    expect(food?.deltaCents).toBe(-20000);
    expect(food?.deltaPercent).toBeCloseTo(-93.0233, 4);
  });

  it('has no previous for the first statement: previous 0 and % null, never Infinity or NaN', () => {
    const result = compareWithPrevious(ROWS, CATEGORIES, statement(S1));
    expect(result.previous).toBeNull();
    expect(result.total).toEqual({ categoryId: 'total', currentCents: 61500, previousCents: 0, deltaCents: 61500, deltaPercent: null });
    expect(result.categories.every((c) => c.deltaPercent === null)).toBe(true);
  });

  it('gives null % when the previous total is negative (only refunds)', () => {
    const rows = [tx('2026-10-01', 'A', -1000, S1, { categoryId: GROCERIES }), tx('2026-11-01', 'A', 500, S2, { categoryId: GROCERIES })];
    expect(compareWithPrevious(rows, CATEGORIES, statement(S2)).total.deltaPercent).toBeNull();
  });
});

describe('topMerchants', () => {
  it('ranks S2 merchants by net spend, payments left out', () => {
    // Loja Exemplo 30000; Mercado Exemplo 25000 - 5000 = 20000; Curso Exemplo 12000.
    expect(topMerchants(ROWS, statement(S2), 3)).toEqual([
      { merchant: 'Loja Exemplo', totalCents: 30000 },
      { merchant: 'Mercado Exemplo', totalCents: 20000 },
      { merchant: 'Curso Exemplo', totalCents: 12000 },
    ]);
  });

  it('groups merchant spellings, breaks ties by normalized name and drops merchants with no net spend', () => {
    const rows = [
      tx('2026-11-01', 'Zeta Exemplo', 1000, S2),
      tx('2026-11-02', 'Café Exemplo', 600, S2),
      tx('2026-11-03', 'CAFE  exemplo', 400, S2),
      tx('2026-11-04', 'Só Estorno', -900, S2),
    ];
    expect(topMerchants(rows, statement(S2), 10)).toEqual([
      { merchant: 'Café Exemplo', totalCents: 1000 },
      { merchant: 'Zeta Exemplo', totalCents: 1000 },
    ]);
  });
});

describe('monthlyTrend', () => {
  it('lists the last N months up to the given one, oldest first, with totals per category', () => {
    expect(monthlyTrend(ROWS, CATEGORIES, '2026-11', 3)).toEqual([
      { month: '2026-09', totalCents: 20000, byCategory: { [FOOD]: 20000 } },
      { month: '2026-10', totalCents: 65500, byCategory: { [TRANSPORT]: 10000, [FOOD]: 21500, [SHOPPING]: 30000, [UNCATEGORIZED]: 4000 } },
      { month: '2026-11', totalCents: 43812, byCategory: { [FOOD]: 1500, [EDUCATION]: 12000, [SHOPPING]: 30000, [FEES]: 312 } },
    ]);
  });

  it('keeps months without rows, at zero', () => {
    expect(monthlyTrend(ROWS, CATEGORIES, '2027-01', 2)).toEqual([
      { month: '2026-12', totalCents: 0, byCategory: {} },
      { month: '2027-01', totalCents: 0, byCategory: {} },
    ]);
  });
});
