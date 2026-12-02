/**
 * 50/30/20 budget and category limits (spec v1 §6). Integer cents (ADR 005); a status is decided by
 * cross-multiplying integers, never by comparing a float percentage.
 */
import { UNCATEGORIZED } from '../categorize/edit';
import { DEFAULT_BUDGET_GROUPS } from '../categorize/tree';
import { BUDGET_GROUPS, type BudgetGroup, type Category } from '../domain/category';
import type { Limit } from '../domain/limit';
import type { AnalyzedTransaction, Period } from './period';
import { totalsByCategory, type PeriodTotals } from './totals';

/** Whole percentages of the monthly income per group, summing to 100. */
export type BudgetSplit = Record<BudgetGroup, number>;

export interface Thresholds {
  /** `warning` from this % of the target. */
  warnPercent: number;
  /** `over` above this % of the target. */
  overPercent: number;
  /** Spike insight (T12): a category this % above its 3-month average... */
  spikePercent: number;
  /** ...and at least this many cents above it. */
  spikeMinCents: number;
}

export type UsageStatus = 'ok' | 'warning' | 'over';

export const DEFAULT_BUDGET_SPLIT: Readonly<BudgetSplit> = { needs: 50, wants: 30, savings: 20 };
export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = { warnPercent: 80, overPercent: 100, spikePercent: 30, spikeMinCents: 5000 };

export interface BudgetSettings {
  monthlyIncomeCents: number;
  budgetSplit: BudgetSplit;
  thresholds: Thresholds;
}

const isPercent = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 100;

/** Throws unless the three are whole percentages from 0 to 100 summing to 100. */
export function validateBudgetSplit(split: BudgetSplit): void {
  const values = BUDGET_GROUPS.map((g) => split[g]);
  if (!values.every(isPercent)) {
    throw new Error(`Budget split must be whole percentages from 0 to 100 (got ${values.join(', ')})`);
  }
  const sum = values.reduce((a, b) => a + b, 0);
  if (sum !== 100) throw new Error(`Budget split must sum to 100 (got ${values.join(' + ')} = ${sum})`);
}

/** Throws unless all four are whole numbers ≥ 0 and 0 < warnPercent ≤ overPercent. */
export function validateThresholds(t: Thresholds): void {
  for (const key of ['warnPercent', 'overPercent', 'spikePercent', 'spikeMinCents'] as const) {
    if (!Number.isSafeInteger(t[key]) || t[key] < 0) throw new Error(`Thresholds: ${key} must be a whole number ≥ 0 (got ${t[key]})`);
  }
  if (t.warnPercent === 0 || t.warnPercent > t.overPercent) {
    throw new Error(`Thresholds: 0 < warnPercent ≤ overPercent is required (got ${t.warnPercent}, ${t.overPercent})`);
  }
}

/** Throws unless the monthly income is whole cents ≥ 0. */
export function validateIncome(income: number): void {
  if (!Number.isSafeInteger(income) || income < 0) throw new Error(`monthlyIncomeCents must be whole cents ≥ 0 (got ${income})`);
}

/** `a × b`, throwing if it isn't a safe integer, so a comparison never runs on a rounded product. */
export function product(a: number, b: number): number {
  const result = a * b;
  if (!Number.isSafeInteger(result)) throw new Error(`${a} × ${b} is not a safe integer`);
  return result;
}

/**
 * `ok` below `warnPercent` of `target`, `warning` from it up to `overPercent`, `over` above. Compares
 * `spent × 100` with `percent × target`. A zero target is `over` with any spend and `ok` without.
 */
export function usageStatus(spent: number, target: number, t: Thresholds): UsageStatus {
  if (target <= 0) return spent > 0 ? 'over' : 'ok';
  const used = product(spent, 100);
  if (used > product(t.overPercent, target)) return 'over';
  if (used >= product(t.warnPercent, target)) return 'warning';
  return 'ok';
}

/**
 * A category's group: its own `budgetGroup`, else its default (`DEFAULT_BUDGET_GROUPS`), else its parent's,
 * resolved the same way. Undefined for Uncategorized (`undefined`), an id not in `categories` and a category with
 * none of these (one the user created and never mapped).
 */
export function budgetGroupOf(categoryId: string | undefined, categories: readonly Category[]): BudgetGroup | undefined {
  const category = categories.find((c) => c.id === categoryId);
  if (category === undefined) return undefined;
  const own = category.budgetGroup ?? DEFAULT_BUDGET_GROUPS.get(category.id);
  if (own !== undefined || category.parentId === undefined) return own;
  return budgetGroupOf(category.parentId, categories);
}

/** Cents per category in `totals` counted once: each subcategory, plus each top-level's rows outside them. */
function centsByOwnCategory(totals: PeriodTotals): Map<string, number> {
  const cents = new Map<string, number>();
  for (const top of totals.categories) {
    let rest = top.totalCents;
    for (const sub of top.subcategories) {
      cents.set(sub.categoryId, sub.totalCents);
      rest -= sub.totalCents;
    }
    cents.set(top.categoryId, rest);
  }
  return cents;
}

export interface GroupUsage {
  group: BudgetGroup;
  percent: number;
  /** `income × percent / 100`, rounded, for display; the status uses the exact value. */
  targetCents: number;
  spentCents: number;
  status: UsageStatus;
}

/**
 * Spend in the period per 50/30/20 group (`budgetGroupOf`) against its share of the monthly income. A statement
 * is compared with one month of income, like a calendar month. Rows without a group (Uncategorized included) go
 * to `unassignedCents`, in no group. Throws on an invalid split, thresholds or income.
 */
export function budgetSplit(
  tx: readonly AnalyzedTransaction[],
  categories: readonly Category[],
  period: Period,
  settings: BudgetSettings,
): { incomeCents: number; groups: GroupUsage[]; unassignedCents: number } {
  const { monthlyIncomeCents: income, budgetSplit: split, thresholds } = settings;
  validateIncome(income);
  validateBudgetSplit(split);
  validateThresholds(thresholds);
  const spent = new Map<string, number>();
  for (const [id, cents] of centsByOwnCategory(totalsByCategory(tx, categories, period))) {
    const group = budgetGroupOf(id, categories) ?? UNCATEGORIZED;
    spent.set(group, (spent.get(group) ?? 0) + cents);
  }
  const groups = BUDGET_GROUPS.map((group): GroupUsage => {
    const percent = split[group];
    const spentCents = spent.get(group) ?? 0;
    const target100 = product(income, percent); // the target × 100, exact
    const status = usageStatus(product(spentCents, 100), target100, thresholds);
    return { group, percent, targetCents: Math.round(target100 / 100), spentCents, status };
  });
  return { incomeCents: income, groups, unassignedCents: spent.get(UNCATEGORIZED) ?? 0 };
}

export interface LimitUsage {
  categoryId: string;
  limitCents: number;
  spentCents: number;
  status: UsageStatus;
}

/**
 * Spend in the period against each live limit, in tree order; a top-level category's spend includes its
 * subcategories. The limit is monthly and a statement is compared with it as one month. Categories without a
 * limit, tombstoned limits and limits on a category not in `categories` are left out.
 */
export function limitStatus(
  tx: readonly AnalyzedTransaction[],
  categories: readonly Category[],
  period: Period,
  limits: readonly (Pick<Limit, 'categoryId' | 'amountCents'> & { deletedAt?: string })[],
  thresholds: Thresholds,
): LimitUsage[] {
  validateThresholds(thresholds);
  const byCategory = new Map(limits.filter((l) => l.deletedAt === undefined).map((l) => [l.categoryId, l.amountCents]));
  const totals = totalsByCategory(tx, categories, period);
  const spent = new Map(totals.categories.flatMap((top) => [top, ...top.subcategories]).map((c) => [c.categoryId, c.totalCents]));
  return categories.flatMap((c) => {
    const limitCents = byCategory.get(c.id);
    if (limitCents === undefined) return [];
    const spentCents = spent.get(c.id) ?? 0;
    return [{ categoryId: c.id, limitCents, spentCents, status: usageStatus(spentCents, limitCents, thresholds) }];
  });
}
