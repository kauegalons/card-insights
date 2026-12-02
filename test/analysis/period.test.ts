import { describe, expect, it } from 'vitest';
import { addMonths, counted, inPeriod, previousPeriod } from '../../src/analysis/period';
import { ROWS, S1, S2, tx } from './fixture';

describe('addMonths', () => {
  it('moves across years both ways', () => {
    expect(addMonths('2026-11', 2)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(addMonths('2026-05', 0)).toBe('2026-05');
    expect(addMonths('2026-12', 13)).toBe('2028-01');
  });
});

describe('counted', () => {
  it('skips tombstones and rows waiting for duplicate review', () => {
    expect(counted(tx('2026-11-01', 'A', 100, S2))).toBe(true);
    expect(counted(tx('2026-11-01', 'A', 100, S2, { status: 'review' }))).toBe(false);
    expect(counted(tx('2026-11-01', 'A', 100, S2, { deletedAt: '2026-11-02T00:00:00.000Z' }))).toBe(false);
  });
});

describe('inPeriod', () => {
  const row = tx('2026-10-20', 'A', 100, S2);
  it('groups a statement by statementId and a month by date', () => {
    expect(inPeriod(row, { kind: 'statement', statementId: S2 })).toBe(true);
    expect(inPeriod(row, { kind: 'statement', statementId: S1 })).toBe(false);
    expect(inPeriod(row, { kind: 'month', month: '2026-10' })).toBe(true);
    expect(inPeriod(row, { kind: 'month', month: '2026-11' })).toBe(false);
  });
});

describe('previousPeriod', () => {
  it('is the previous calendar month, across a year', () => {
    expect(previousPeriod({ kind: 'month', month: '2026-01' }, ROWS)).toEqual({ kind: 'month', month: '2025-12' });
  });

  it('is the latest earlier statement among the rows, or null for the first', () => {
    const rows = [...ROWS, tx('2026-08-01', 'A', 100, '2026-08-11')];
    expect(previousPeriod({ kind: 'statement', statementId: S2 }, rows)).toEqual({ kind: 'statement', statementId: S1 });
    expect(previousPeriod({ kind: 'statement', statementId: S1 }, rows)).toEqual({ kind: 'statement', statementId: '2026-08-11' });
    expect(previousPeriod({ kind: 'statement', statementId: S1 }, ROWS)).toBeNull();
  });

  it('ignores a statement whose rows are all tombstones', () => {
    const rows = [...ROWS, tx('2026-08-01', 'A', 100, '2026-08-11', { deletedAt: '2026-11-02T00:00:00.000Z' })];
    expect(previousPeriod({ kind: 'statement', statementId: S1 }, rows)).toBeNull();
  });
});
