/**
 * Spending totals (spec v1 §6). Integer cents throughout (ADR 005); a percentage is the last step and is left
 * unrounded for the UI to round when displaying it.
 */
import { UNCATEGORIZED } from '../categorize/edit';
import type { Category } from '../domain/category';
import { normalizeMerchant } from '../domain/merchant';
import { addMonths, counted, inPeriod, previousPeriod, type AnalyzedTransaction, type Period } from './period';

export interface SubcategoryTotal {
  categoryId: string;
  totalCents: number;
}

/** A top-level category (or `UNCATEGORIZED`) with its subcategories that had rows. */
export interface CategoryTotal extends SubcategoryTotal {
  subcategories: SubcategoryTotal[];
}

export interface PeriodTotals {
  totalCents: number;
  /** Tree order, `UNCATEGORIZED` last; only categories with rows in the period. */
  categories: CategoryTotal[];
}

export interface Delta {
  categoryId: string;
  currentCents: number;
  previousCents: number;
  deltaCents: number;
  /** `deltaCents / previousCents × 100`, unrounded; `null` when the previous is not above zero. */
  deltaPercent: number | null;
}

export interface Comparison {
  previous: Period | null;
  total: Delta;
  categories: Delta[];
}

/** Counted rows that are spending: a payment moves money to the card, it isn't spent; a refund subtracts. */
function spending(tx: readonly AnalyzedTransaction[], period: Period): AnalyzedTransaction[] {
  return tx.filter((t) => counted(t) && t.kind !== 'payment' && inPeriod(t, period));
}

/** Top-level ids in tree order, then `UNCATEGORIZED`. */
function topOrder(categories: readonly Category[]): string[] {
  return [...categories.filter((c) => c.parentId === undefined).map((c) => c.id), UNCATEGORIZED];
}

/**
 * Cents per top-level category and subcategory. A row in a subcategory counts in it and in its parent; a row in a
 * top-level category counts only there; a row without a category, or whose category (or its parent) isn't in
 * `categories`, counts in `UNCATEGORIZED`. Fees are categorized by rules like any row (Taxas by default).
 */
export function totalsByCategory(tx: readonly AnalyzedTransaction[], categories: readonly Category[], period: Period): PeriodTotals {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const tops = new Map<string, number>();
  const subs = new Map<string, number>();
  let totalCents = 0;
  for (const t of spending(tx, period)) {
    const category = t.categoryId === undefined ? undefined : byId.get(t.categoryId);
    const parent = category?.parentId === undefined ? category : byId.get(category.parentId);
    const top = parent?.id ?? UNCATEGORIZED;
    if (category !== undefined && parent !== undefined && category !== parent) {
      subs.set(category.id, (subs.get(category.id) ?? 0) + t.amountCents);
    }
    tops.set(top, (tops.get(top) ?? 0) + t.amountCents);
    totalCents += t.amountCents;
  }
  const result = topOrder(categories).flatMap((id) => {
    const total = tops.get(id);
    if (total === undefined) return [];
    const subcategories = categories
      .filter((c) => c.parentId === id && subs.has(c.id))
      .map((c) => ({ categoryId: c.id, totalCents: subs.get(c.id) ?? 0 }));
    return [{ categoryId: id, totalCents: total, subcategories }];
  });
  return { totalCents, categories: result };
}

function delta(categoryId: string, currentCents: number, previousCents: number): Delta {
  const deltaCents = currentCents - previousCents;
  return { categoryId, currentCents, previousCents, deltaCents, deltaPercent: previousCents > 0 ? (deltaCents * 100) / previousCents : null };
}

/** Each top-level category (in either period) and the total against the previous statement or month. */
export function compareWithPrevious(tx: readonly AnalyzedTransaction[], categories: readonly Category[], period: Period): Comparison {
  const previous = previousPeriod(period, tx);
  const current = totalsByCategory(tx, categories, period);
  const before = previous === null ? { totalCents: 0, categories: [] } : totalsByCategory(tx, categories, previous);
  const cents = (totals: PeriodTotals, id: string) => totals.categories.find((c) => c.categoryId === id)?.totalCents;
  return {
    previous,
    total: delta('total', current.totalCents, before.totalCents),
    categories: topOrder(categories).flatMap((id) => {
      const now = cents(current, id);
      const then = cents(before, id);
      return now === undefined && then === undefined ? [] : [delta(id, now ?? 0, then ?? 0)];
    }),
  };
}

/**
 * The `n` merchants with the most net spend (refunds subtract) in the period, grouped by normalized merchant and
 * named as their first row; merchants at zero or below are left out. Ties go by normalized merchant, so the order
 * doesn't depend on the order rows were read in.
 */
export function topMerchants(tx: readonly AnalyzedTransaction[], period: Period, n: number): { merchant: string; totalCents: number }[] {
  const byKey = new Map<string, { merchant: string; totalCents: number }>();
  for (const t of spending(tx, period)) {
    const key = normalizeMerchant(t.merchant);
    const entry = byKey.get(key) ?? { merchant: t.merchant, totalCents: 0 };
    entry.totalCents += t.amountCents;
    byKey.set(key, entry);
  }
  return [...byKey]
    .filter(([, e]) => e.totalCents > 0)
    .sort(([ka, a], [kb, b]) => b.totalCents - a.totalCents || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .slice(0, n)
    .map(([, e]) => e);
}

/** The `months` calendar months ending at `endMonth` (`YYYY-MM`), oldest first, with cents per top-level category. */
export function monthlyTrend(
  tx: readonly AnalyzedTransaction[],
  categories: readonly Category[],
  endMonth: string,
  months: number,
): { month: string; totalCents: number; byCategory: Record<string, number> }[] {
  return Array.from({ length: months }, (_, i) => addMonths(endMonth, i - months + 1)).map((month) => {
    const totals = totalsByCategory(tx, categories, { kind: 'month', month });
    return {
      month,
      totalCents: totals.totalCents,
      byCategory: Object.fromEntries(totals.categories.map((c) => [c.categoryId, c.totalCents])),
    };
  });
}
