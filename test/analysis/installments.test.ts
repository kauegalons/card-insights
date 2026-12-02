import { describe, expect, it } from 'vitest';
import { futureInstallments } from '../../src/analysis/installments';
import { ELECTRONICS, ROWS, S1, S2, tx } from './fixture';

describe('futureInstallments', () => {
  it('projects the remaining charges by statement closing month, counting a plan seen in two statements once', () => {
    // Loja Exemplo 30000: 1/3 on S1 (Oct) and 2/3 on S2 (Nov) are one plan started in Oct, ending in Dec → Dec 30000.
    // Curso Exemplo 12000 1/4 on S2 (Nov) → Dec, Jan, Feb 12000 each.
    // Dec: 30000 + 12000 = 42000 (counting the 1/3 row as its own plan would give 72000).
    expect(futureInstallments(ROWS, S2)).toEqual([
      { month: '2026-12', amountCents: 42000 },
      { month: '2027-01', amountCents: 12000 },
      { month: '2027-02', amountCents: 12000 },
    ]);
  });

  it('only uses statements up to the given one', () => {
    // As of S1 (Oct): Loja Exemplo 1/3 → Nov and Dec 30000 each; the course from S2 isn't known yet.
    expect(futureInstallments(ROWS, S1)).toEqual([
      { month: '2026-11', amountCents: 30000 },
      { month: '2026-12', amountCents: 30000 },
    ]);
  });

  it('counts two identical plans bought together twice, and still twice when both show up next statement', () => {
    const plan = (date: string, statementId: string, n: number) =>
      tx(date, 'Loja Exemplo', 5000, statementId, { categoryId: ELECTRONICS, installment: { n, total: 3 } });
    const rows = [plan('2026-10-01', S1, 1), plan('2026-10-01', S1, 1), plan('2026-11-01', S2, 2), plan('2026-11-01', S2, 2)];
    // Two plans of 5000 started in Oct, ending in Dec → as of S2: Dec 2 × 5000 = 10000.
    expect(futureInstallments(rows, S2)).toEqual([{ month: '2026-12', amountCents: 10000 }]);
  });

  it('projects a plan from its latest row even when a statement in between was never imported', () => {
    // 1/4 on Sep (statement 2026-09-11) and 3/4 on Nov (S2): same plan started in Sep, ends in Dec → Dec 2000.
    const rows = [
      tx('2026-09-01', 'Loja Exemplo', 2000, '2026-09-11', { installment: { n: 1, total: 4 } }),
      tx('2026-11-01', 'Loja Exemplo', 2000, S2, { installment: { n: 3, total: 4 } }),
    ];
    expect(futureInstallments(rows, S2)).toEqual([{ month: '2026-12', amountCents: 2000 }]);
  });

  it('skips the last installment, tombstones, review rows and refunds', () => {
    const rows = [
      tx('2026-11-01', 'A', 1000, S2, { installment: { n: 3, total: 3 } }),
      tx('2026-11-01', 'B', 1000, S2, { installment: { n: 1, total: 2 }, deletedAt: '2026-11-02T00:00:00.000Z' }),
      tx('2026-11-01', 'C', 1000, S2, { installment: { n: 1, total: 2 }, status: 'review' }),
      tx('2026-11-01', 'D', -1000, S2, { installment: { n: 1, total: 2 } }),
    ];
    expect(futureInstallments(rows, S2)).toEqual([]);
  });
});
