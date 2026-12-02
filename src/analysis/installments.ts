/** Future installments (spec v1 §6): cents already committed to the next statements. */
import { normalizeMerchant } from '../domain/merchant';
import { addMonths, counted, monthOf, type AnalyzedTransaction } from './period';

/**
 * Cents committed per future month, as of statement `fromStatement`, from the rows on that statement or earlier.
 * Months are statement closing months: charge `n` of a plan lands on the statement closing in
 * `month(statementId) + (k − n)` for charge `k`, so a row at `n/total` adds `total − n` charges of its amount, one per
 * month after its statement. A plan shows up once per statement (1/3, then 2/3...), so rows are grouped into plans by
 * normalized merchant, amount, total and start month (`month(statementId) − (n − 1)`); every row of a plan points to
 * the same last month, so it is counted once. Two identical plans bought together have two rows in each statement:
 * a group counts as many plans as its largest number of rows in one statement. Only `purchase` rows are projected.
 * Returns the months after `fromStatement`'s month that have charges, in order.
 */
export function futureInstallments(tx: readonly AnalyzedTransaction[], fromStatement: string): { month: string; amountCents: number }[] {
  const plans = new Map<string, { amountCents: number; lastMonth: string; rowsPerStatement: Map<string, number> }>();
  for (const t of tx) {
    const i = t.installment;
    if (!counted(t) || t.kind !== 'purchase' || i === undefined || t.statementId > fromStatement) continue;
    const start = addMonths(monthOf(t.statementId), 1 - i.n);
    const key = [normalizeMerchant(t.merchant), t.amountCents, i.total, start].join('|');
    const plan = plans.get(key) ?? { amountCents: t.amountCents, lastMonth: addMonths(start, i.total - 1), rowsPerStatement: new Map() };
    plan.rowsPerStatement.set(t.statementId, (plan.rowsPerStatement.get(t.statementId) ?? 0) + 1);
    plans.set(key, plan);
  }
  const fromMonth = monthOf(fromStatement);
  const byMonth = new Map<string, number>();
  for (const plan of plans.values()) {
    const count = Math.max(...plan.rowsPerStatement.values());
    for (let month = addMonths(fromMonth, 1); month <= plan.lastMonth; month = addMonths(month, 1)) {
      byMonth.set(month, (byMonth.get(month) ?? 0) + count * plan.amountCents);
    }
  }
  return [...byMonth]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([month, amountCents]) => ({ month, amountCents }));
}
