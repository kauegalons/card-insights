import { describe, expect, it } from 'vitest';
import {
  budgetGroupOf, budgetSplit, DEFAULT_BUDGET_SPLIT, DEFAULT_THRESHOLDS, limitStatus, usageStatus, validateBudgetSplit,
  validateThresholds, type BudgetSettings,
} from '../../src/analysis/budget';
import type { Period } from '../../src/analysis/period';
import { defaultSubcategoryId, DEFAULT_CATEGORIES } from '../../src/categorize/tree';
import type { Category } from '../../src/domain/category';
import { BAKERY, CATEGORIES, FOOD, GROCERIES, S1, S2, tx } from './fixture';

const statement = (statementId: string): Period => ({ kind: 'statement', statementId });
const RESTAURANT = defaultSubcategoryId('Alimentação', 'Restaurante');
const DELIVERY = defaultSubcategoryId('Alimentação', 'Delivery');
const BARS = defaultSubcategoryId('Lazer e viagem', 'Bares');
const RENT = defaultSubcategoryId('Moradia', 'Aluguel e condomínio');

// Fictitious income: R$ 10.000,00 a month, so needs 50% = R$ 5.000,00 = 500000 cents.
const INCOME = 1_000_000;
const settings: BudgetSettings = { monthlyIncomeCents: INCOME, budgetSplit: DEFAULT_BUDGET_SPLIT, thresholds: DEFAULT_THRESHOLDS };

describe('defaults', () => {
  it('splits 50/30/20 and warns at 80%, over above 100%', () => {
    expect(DEFAULT_BUDGET_SPLIT).toEqual({ needs: 50, wants: 30, savings: 20 });
    expect(DEFAULT_THRESHOLDS).toEqual({ warnPercent: 80, overPercent: 100, spikePercent: 30, spikeMinCents: 5000 });
  });
});

describe('usageStatus', () => {
  const t = DEFAULT_THRESHOLDS;
  it.each([
    [7900, 'ok'], // 79%
    [7999, 'ok'],
    [8000, 'warning'], // 80%
    [10000, 'warning'], // 100%
    [10001, 'over'],
    [10100, 'over'], // 101%
    [0, 'ok'],
    [-500, 'ok'],
  ] as const)('spent %i of 10000 is %s', (spent, status) => {
    expect(usageStatus(spent, 10000, t)).toBe(status);
  });

  it('follows edited thresholds', () => {
    const edited = { ...t, warnPercent: 50, overPercent: 120 };
    expect(usageStatus(4999, 10000, edited)).toBe('ok');
    expect(usageStatus(5000, 10000, edited)).toBe('warning');
    expect(usageStatus(12000, 10000, edited)).toBe('warning');
    expect(usageStatus(12001, 10000, edited)).toBe('over');
  });

  it('is over for any spend against a zero target, ok for none', () => {
    expect(usageStatus(1, 0, t)).toBe('over');
    expect(usageStatus(0, 0, t)).toBe('ok');
  });

  it('refuses products beyond safe integers instead of comparing floats', () => {
    expect(() => usageStatus(Number.MAX_SAFE_INTEGER, 10000, t)).toThrow(/safe integer/);
  });
});

describe('validateBudgetSplit', () => {
  it('accepts whole percentages summing to 100', () => {
    expect(() => validateBudgetSplit({ needs: 60, wants: 20, savings: 20 })).not.toThrow();
    expect(() => validateBudgetSplit({ needs: 100, wants: 0, savings: 0 })).not.toThrow();
  });

  it.each([
    [{ needs: 50, wants: 30, savings: 30 }, /sum to 100 \(got 50 \+ 30 \+ 30 = 110\)/],
    [{ needs: 50, wants: 30, savings: 10 }, /sum to 100 \(got 50 \+ 30 \+ 10 = 90\)/],
    [{ needs: 49.5, wants: 30.5, savings: 20 }, /whole percentages/],
    [{ needs: 120, wants: -40, savings: 20 }, /whole percentages from 0 to 100/],
  ])('rejects %o with a clear error', (split, message) => {
    expect(() => validateBudgetSplit(split)).toThrow(message);
  });
});

describe('validateThresholds', () => {
  it('accepts the defaults and warn equal to over', () => {
    expect(() => validateThresholds(DEFAULT_THRESHOLDS)).not.toThrow();
    expect(() => validateThresholds({ ...DEFAULT_THRESHOLDS, warnPercent: 100 })).not.toThrow();
  });

  it.each([
    [{ warnPercent: 90, overPercent: 80 }, /warnPercent .* overPercent/],
    [{ warnPercent: 0 }, /warnPercent/],
    [{ warnPercent: 80.5 }, /warnPercent/],
    [{ spikePercent: -1 }, /spikePercent/],
    [{ spikeMinCents: 12.5 }, /spikeMinCents/],
  ])('rejects %o', (over, message) => {
    expect(() => validateThresholds({ ...DEFAULT_THRESHOLDS, ...over })).toThrow(message);
  });
});

describe('budgetGroupOf', () => {
  it('maps the default tree: food needs, eating out wants, leisure wants', () => {
    expect(budgetGroupOf(GROCERIES, CATEGORIES)).toBe('needs');
    expect(budgetGroupOf(FOOD, CATEGORIES)).toBe('needs');
    expect(budgetGroupOf(RESTAURANT, CATEGORIES)).toBe('wants');
    expect(budgetGroupOf(DELIVERY, CATEGORIES)).toBe('wants');
    expect(budgetGroupOf(BARS, CATEGORIES)).toBe('wants');
    expect(budgetGroupOf(RENT, CATEGORIES)).toBe('needs');
  });

  it('gives every default top-level category a group', () => {
    for (const c of DEFAULT_CATEGORIES.filter((c) => c.parentId === undefined)) expect(budgetGroupOf(c.id, CATEGORIES)).toBeDefined();
  });

  it('prefers the stored group: the subcategory, then its parent', () => {
    const edited: Category[] = CATEGORIES.map((c) =>
      c.id === FOOD ? { ...c, budgetGroup: 'wants' } : c.id === BAKERY ? { ...c, budgetGroup: 'savings' } : c,
    );
    expect(budgetGroupOf(BAKERY, edited)).toBe('savings');
    expect(budgetGroupOf(GROCERIES, edited)).toBe('wants');
  });

  it('leaves Uncategorized, unknown ids and new categories without a group unassigned', () => {
    const custom: Category[] = [...CATEGORIES, { id: 'c1', name: 'Projeto' }, { id: 'c2', name: 'Peças', parentId: 'c1' }];
    expect(budgetGroupOf(undefined, custom)).toBeUndefined();
    expect(budgetGroupOf('gone', custom)).toBeUndefined();
    expect(budgetGroupOf('c2', custom)).toBeUndefined();
  });
});

describe('budgetSplit', () => {
  // Needs target 500000, wants 300000, savings 200000.
  const rows = [
    tx('2026-10-15', 'Mercado Exemplo', 300000, S2, { categoryId: GROCERIES }),
    tx('2026-10-16', 'Mercado Exemplo', 100000, S2, { categoryId: FOOD }), // top-level row: needs
    tx('2026-10-20', 'Restaurante Exemplo', 240000, S2, { categoryId: RESTAURANT }),
    tx('2026-10-21', 'Restaurante Exemplo', -10000, S2, { categoryId: RESTAURANT, kind: 'refund' }),
    tx('2026-10-22', 'Loja Desconhecida', 7000, S2),
    tx('2026-10-23', 'Pagamento recebido', -900000, S2, { kind: 'payment' }),
    tx('2026-10-24', 'Mercado Exemplo', 999999, S2, { categoryId: GROCERIES, status: 'review' }),
    tx('2026-10-01', 'Mercado Exemplo', 5000, S1, { categoryId: GROCERIES }),
  ];

  it('sums spend per group against income × percentage, with statuses', () => {
    // needs 300000 + 100000 = 400000 → 80% of 500000: warning. wants 240000 - 10000 = 230000 → 76.7% of 300000: ok.
    // savings 0 of 200000: ok. Loja Desconhecida 7000 is uncategorized: unassigned.
    expect(budgetSplit(rows, CATEGORIES, statement(S2), settings)).toEqual({
      incomeCents: INCOME,
      groups: [
        { group: 'needs', percent: 50, targetCents: 500000, spentCents: 400000, status: 'warning' },
        { group: 'wants', percent: 30, targetCents: 300000, spentCents: 230000, status: 'ok' },
        { group: 'savings', percent: 20, targetCents: 200000, spentCents: 0, status: 'ok' },
      ],
      unassignedCents: 7000,
    });
  });

  it.each([
    [395000, 'ok'], // 79%
    [400000, 'warning'], // 80%
    [500000, 'warning'], // 100%
    [505000, 'over'], // 101%
  ] as const)('needs at %i cents is %s', (spent, status) => {
    const result = budgetSplit([tx('2026-10-15', 'Aluguel Exemplo', spent, S2, { categoryId: RENT })], CATEGORIES, statement(S2), settings);
    expect(result.groups[0]).toMatchObject({ group: 'needs', spentCents: spent, status });
  });

  it('decides the status exactly when income × percentage is not whole cents', () => {
    // Income 333 cents, needs 50% → target 166.5 cents; 80% of it is 133.2.
    const odd = { ...settings, monthlyIncomeCents: 333 };
    const at = (spent: number) =>
      budgetSplit([tx('2026-10-15', 'Aluguel Exemplo', spent, S2, { categoryId: RENT })], CATEGORIES, statement(S2), odd).groups[0];
    expect(at(133)?.status).toBe('ok');
    expect(at(134)?.status).toBe('warning');
    expect(at(166)?.status).toBe('warning');
    expect(at(167)?.status).toBe('over');
    expect(at(0)?.targetCents).toBe(167); // display only, rounded
  });

  it('uses the edited split', () => {
    const edited = { ...settings, budgetSplit: { needs: 40, wants: 40, savings: 20 } };
    const result = budgetSplit(rows, CATEGORIES, statement(S2), edited);
    expect(result.groups[0]).toMatchObject({ group: 'needs', targetCents: 400000, spentCents: 400000, status: 'warning' });
    expect(result.groups[1]).toMatchObject({ group: 'wants', targetCents: 400000, status: 'ok' });
  });

  it('rejects a split that does not sum to 100', () => {
    const bad = { ...settings, budgetSplit: { needs: 50, wants: 30, savings: 30 } };
    expect(() => budgetSplit(rows, CATEGORIES, statement(S2), bad)).toThrow(/sum to 100/);
  });

  it('rejects an income that is not whole cents', () => {
    expect(() => budgetSplit(rows, CATEGORIES, statement(S2), { ...settings, monthlyIncomeCents: 10.5 })).toThrow(/monthlyIncomeCents/);
  });

  it('cuts a calendar month the same way', () => {
    const result = budgetSplit(rows, CATEGORIES, { kind: 'month', month: '2026-10' }, settings);
    expect(result.groups[0]).toMatchObject({ group: 'needs', spentCents: 405000 }); // S1's 5000 is in October too
  });
});

describe('limitStatus', () => {
  const limit = (categoryId: string, amountCents: number, over: { deletedAt?: string } = {}) => ({ categoryId, amountCents, ...over });

  it.each([
    [7900, 'ok'], // 79%
    [8000, 'warning'], // 80%
    [10000, 'warning'], // 100%
    [10100, 'over'], // 101%
  ] as const)('a R$ 100,00 limit with %i cents spent is %s', (spent, status) => {
    const rows = [tx('2026-10-15', 'Mercado Exemplo', spent, S2, { categoryId: GROCERIES })];
    expect(limitStatus(rows, CATEGORIES, statement(S2), [limit(GROCERIES, 10000)], DEFAULT_THRESHOLDS)).toEqual([
      { categoryId: GROCERIES, limitCents: 10000, spentCents: spent, status },
    ]);
  });

  it('counts a top-level limit over its subcategories, in tree order, and leaves categories without a limit out', () => {
    const rows = [
      tx('2026-10-15', 'Mercado Exemplo', 6000, S2, { categoryId: GROCERIES }),
      tx('2026-10-16', 'Padaria Exemplo', 2000, S2, { categoryId: BAKERY }),
      tx('2026-10-17', 'Restaurante Exemplo', 9000, S2, { categoryId: RESTAURANT }),
    ];
    const result = limitStatus(rows, CATEGORIES, statement(S2), [limit(BAKERY, 5000), limit(FOOD, 20000)], DEFAULT_THRESHOLDS);
    expect(result).toEqual([
      { categoryId: FOOD, limitCents: 20000, spentCents: 17000, status: 'warning' },
      { categoryId: BAKERY, limitCents: 5000, spentCents: 2000, status: 'ok' },
    ]);
    expect(result.find((r) => r.categoryId === GROCERIES)).toBeUndefined();
  });

  it('shows a limit with no spend at zero, and skips tombstoned limits and unknown categories', () => {
    const result = limitStatus([], CATEGORIES, statement(S2), [limit(GROCERIES, 10000), limit(BAKERY, 1, { deletedAt: '2026-11-01T00:00:00.000Z' }), limit('gone', 100)], DEFAULT_THRESHOLDS);
    expect(result).toEqual([{ categoryId: GROCERIES, limitCents: 10000, spentCents: 0, status: 'ok' }]);
  });

  it('compares the monthly limit with one statement, or with one calendar month', () => {
    const rows = [
      tx('2026-10-01', 'Mercado Exemplo', 9000, S1, { categoryId: GROCERIES }),
      tx('2026-10-15', 'Mercado Exemplo', 2000, S2, { categoryId: GROCERIES }),
    ];
    const at = (period: Period) => limitStatus(rows, CATEGORIES, period, [limit(GROCERIES, 10000)], DEFAULT_THRESHOLDS)[0];
    expect(at(statement(S1))).toMatchObject({ spentCents: 9000, status: 'warning' });
    expect(at(statement(S2))).toMatchObject({ spentCents: 2000, status: 'ok' });
    expect(at({ kind: 'month', month: '2026-10' })).toMatchObject({ spentCents: 11000, status: 'over' });
  });

  it('rejects invalid thresholds', () => {
    expect(() => limitStatus([], CATEGORIES, statement(S2), [], { ...DEFAULT_THRESHOLDS, warnPercent: 120 })).toThrow(/warnPercent/);
  });
});
