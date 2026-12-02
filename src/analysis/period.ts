/** Periods and the rows analysis counts (spec v1 §6). Pure: no DOM, no storage. */
import type { Transaction } from '../domain/transaction';

/** The fields analysis reads; `deletedAt` is the storage tombstone. */
export type AnalyzedTransaction = Pick<
  Transaction,
  'date' | 'merchant' | 'amountCents' | 'kind' | 'installment' | 'categoryId' | 'statementId' | 'status'
> & { deletedAt?: string };

/** A statement (by closing date, the default) or a calendar month (by `date`). */
export type Period = { kind: 'statement'; statementId: string } | { kind: 'month'; month: string };

/**
 * Rows analysis counts: live and not waiting for duplicate review. A `review` row is a likely duplicate of a stored
 * row (spec v1 §4 step 3), so counting it would count that spend twice; it counts once the user keeps it (`ok`).
 */
export function counted(t: AnalyzedTransaction): boolean {
  return t.deletedAt === undefined && t.status === 'ok';
}

/** `YYYY-MM` of a `YYYY-MM-DD` date. */
export function monthOf(date: string): string {
  return date.slice(0, 7);
}

/** `YYYY-MM` plus `k` months (negative goes back). */
export function addMonths(month: string, k: number): string {
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + k;
  const year = Math.floor(index / 12);
  return `${year}-${String(index - year * 12 + 1).padStart(2, '0')}`;
}

export function inPeriod(t: AnalyzedTransaction, period: Period): boolean {
  return period.kind === 'statement' ? t.statementId === period.statementId : monthOf(t.date) === period.month;
}

/**
 * The previous calendar month, or the latest statement before this one among the counted rows (`statementId` is a
 * `YYYY-MM-DD` closing date, so string order is date order); `null` when there is no earlier statement.
 */
export function previousPeriod(period: Period, tx: readonly AnalyzedTransaction[]): Period | null {
  if (period.kind === 'month') return { kind: 'month', month: addMonths(period.month, -1) };
  let previous: string | undefined;
  for (const t of tx) {
    if (counted(t) && t.statementId < period.statementId && (previous === undefined || t.statementId > previous)) {
      previous = t.statementId;
    }
  }
  return previous === undefined ? null : { kind: 'statement', statementId: previous };
}
