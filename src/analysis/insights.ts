/**
 * Savings insights (spec v1 §6, T12): explainable rules, no AI (ADR 007). Each insight says why and how much, in
 * integer cents (ADR 005); thresholds are decided by integer cross-multiplication, never a float percentage.
 */
import type { Category } from '../domain/category';
import { normalizeMerchant } from '../domain/merchant';
import { formatBrl } from '../domain/money';
import { limitStatus, product, validateIncome, validateThresholds, type Thresholds, type UsageStatus } from './budget';
import { futureInstallments } from './installments';
import { counted, inPeriod, monthOf, previousPeriod, type AnalyzedTransaction, type Period } from './period';
import { totalsByCategory } from './totals';

/** A subscription is charged in this many consecutive periods, the current one included. */
export const SUBSCRIPTION_PERIODS = 3;
/** ...with its charges at most this % of the largest apart. */
export const SUBSCRIPTION_SPREAD_PERCENT = 10;
/** A category's average is over this many periods before the current one. */
export const AVERAGE_PERIODS = 3;

export type InsightKind = 'subscription' | 'spike' | 'back-to-average' | 'limit' | 'installments' | 'iof';

export interface Insight {
  /** Stable across runs: the kind, plus the merchant or category it is about. */
  id: string;
  kind: InsightKind;
  /** pt-BR, for the UI. */
  title: string;
  why: string;
  amountCents: number;
  categoryId?: string;
  status?: UsageStatus;
}

export interface InsightSettings {
  monthlyIncomeCents: number;
  thresholds: Thresholds;
  limits: readonly { categoryId: string; amountCents: number; deletedAt?: string }[];
}

/** The period and up to `n` previous ones (`previousPeriod`), most recent first. */
function lastPeriods(period: Period, tx: readonly AnalyzedTransaction[], n: number): Period[] {
  const periods = [period];
  for (let p = previousPeriod(period, tx); p !== null && periods.length <= n; p = previousPeriod(p, tx)) periods.push(p);
  return periods;
}

const hasRows = (tx: readonly AnalyzedTransaction[], p: Period): boolean => tx.some((t) => counted(t) && inPeriod(t, p));
const nameOf = (categories: readonly Category[], id: string): string => categories.find((c) => c.id === id)?.name ?? id;

/**
 * Same merchant (normalized), exactly one `purchase` without installment in each of the last `SUBSCRIPTION_PERIODS`
 * periods, charges at most `SUBSCRIPTION_SPREAD_PERCENT` of the largest apart. The amount is the current charge.
 */
function subscriptions(tx: readonly AnalyzedTransaction[], period: Period): Insight[] {
  const periods = lastPeriods(period, tx, SUBSCRIPTION_PERIODS - 1);
  if (periods.length < SUBSCRIPTION_PERIODS) return [];
  const byMerchant = new Map<string, { merchant: string; charges: number[][] }>();
  for (const t of tx) {
    if (!counted(t) || t.kind !== 'purchase' || t.installment !== undefined) continue;
    const i = periods.findIndex((p) => inPeriod(t, p));
    if (i < 0) continue;
    const key = normalizeMerchant(t.merchant);
    const entry = byMerchant.get(key) ?? { merchant: t.merchant, charges: periods.map(() => []) };
    entry.charges[i]?.push(t.amountCents);
    byMerchant.set(key, entry);
  }
  return [...byMerchant]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([key, { merchant, charges }]) => {
      if (!charges.every((c) => c.length === 1)) return [];
      const amounts = charges.flat().reverse(); // oldest first
      const max = Math.max(...amounts);
      const min = Math.min(...amounts);
      if (min <= 0 || product(max - min, 100) > product(SUBSCRIPTION_SPREAD_PERCENT, max)) return [];
      return [{
        id: `subscription:${key}`,
        kind: 'subscription' as const,
        title: `Assinatura: ${merchant}`,
        why: `Cobrança parecida nos últimos ${SUBSCRIPTION_PERIODS} períodos: ${amounts.map(formatBrl).join(', ')}.`,
        amountCents: amounts[amounts.length - 1] ?? 0,
      }];
    });
}

/** Per top-level category, the current cents and the sum over the `AVERAGE_PERIODS` before; empty without them. */
function againstAverage(
  tx: readonly AnalyzedTransaction[],
  categories: readonly Category[],
  period: Period,
): { categoryId: string; current: number; previousSum: number }[] {
  const periods = lastPeriods(period, tx, AVERAGE_PERIODS);
  if (periods.length <= AVERAGE_PERIODS || !periods.slice(1).every((p) => hasRows(tx, p))) return [];
  const [current, ...previous] = periods.map((p) => new Map(totalsByCategory(tx, categories, p).categories.map((c) => [c.categoryId, c.totalCents])));
  return categories
    .filter((c) => c.parentId === undefined)
    .map((c) => ({
      categoryId: c.id,
      current: current?.get(c.id) ?? 0,
      previousSum: previous.reduce((sum, m) => sum + (m.get(c.id) ?? 0), 0),
    }));
}

/** `current − average`, rounded to whole cents (the average is `previousSum / AVERAGE_PERIODS`). */
const excess = (current: number, previousSum: number): number => Math.round((current * AVERAGE_PERIODS - previousSum) / AVERAGE_PERIODS);

/**
 * More than `spikePercent` above the average and at least `spikeMinCents` above it, with an average above zero:
 * `current × 100 × n > sum × (100 + spikePercent)` and `current × n − sum ≥ spikeMinCents × n`.
 */
function spikes(rows: ReturnType<typeof againstAverage>, categories: readonly Category[], t: Thresholds): Insight[] {
  const n = AVERAGE_PERIODS;
  return rows.flatMap(({ categoryId, current, previousSum }) => {
    if (previousSum <= 0) return [];
    const above = product(current, 100 * n) > product(previousSum, 100 + t.spikePercent);
    const enough = product(current, n) - previousSum >= product(t.spikeMinCents, n);
    if (!above || !enough) return [];
    const amountCents = excess(current, previousSum);
    return [{
      id: `spike:${categoryId}`,
      kind: 'spike' as const,
      title: `${nameOf(categories, categoryId)} subiu`,
      why: `${formatBrl(current)} no período, ${formatBrl(amountCents)} acima da média dos ${n} anteriores (${formatBrl(Math.round(previousSum / n))}).`,
      amountCents,
      categoryId,
    }];
  });
}

/** What returning every category above its average (an average above zero) would save, from `spikeMinCents`. */
function backToAverage(rows: ReturnType<typeof againstAverage>, categories: readonly Category[], t: Thresholds): Insight[] {
  const above = rows.filter((r) => r.previousSum > 0 && r.current * AVERAGE_PERIODS > r.previousSum);
  const amountCents = above.reduce((sum, r) => sum + excess(r.current, r.previousSum), 0);
  if (above.length === 0 || amountCents < t.spikeMinCents) return [];
  return [{
    id: 'back-to-average',
    kind: 'back-to-average',
    title: 'Quanto daria para guardar',
    why: `Se ${above.map((r) => nameOf(categories, r.categoryId)).join(', ')} voltassem à média dos ${AVERAGE_PERIODS} períodos anteriores.`,
    amountCents,
  }];
}

/** Limits in `warning` (amount: what is left) or `over` (amount: the excess). */
function limits(tx: readonly AnalyzedTransaction[], categories: readonly Category[], period: Period, settings: InsightSettings): Insight[] {
  return limitStatus(tx, categories, period, settings.limits, settings.thresholds).flatMap(({ categoryId, limitCents, spentCents, status }) => {
    if (status === 'ok') return [];
    const name = nameOf(categories, categoryId);
    const over = status === 'over';
    return [{
      id: `limit:${categoryId}`,
      kind: 'limit' as const,
      title: over ? `${name} passou do limite` : `${name} perto do limite`,
      why: `${formatBrl(spentCents)} de um limite de ${formatBrl(limitCents)}.`,
      amountCents: over ? spentCents - limitCents : limitCents - spentCents,
      categoryId,
      status,
    }];
  });
}

/**
 * Installments committed after the period's month (a statement's closing month, or the calendar month), as of the
 * period's statement (for a month, the latest statement closing in it or before). The amount is the first such
 * month; needs an income above zero to weigh against.
 */
function installmentWeight(tx: readonly AnalyzedTransaction[], period: Period, income: number): Insight[] {
  if (income <= 0) return [];
  const month = period.kind === 'statement' ? monthOf(period.statementId) : period.month;
  let reference = period.kind === 'statement' ? period.statementId : undefined;
  if (reference === undefined) {
    for (const t of tx) if (counted(t) && monthOf(t.statementId) <= month && (reference === undefined || t.statementId > reference)) reference = t.statementId;
  }
  if (reference === undefined) return [];
  const ahead = futureInstallments(tx, reference).filter((m) => m.month > month);
  const next = ahead[0];
  if (next === undefined) return [];
  const total = ahead.reduce((sum, m) => sum + m.amountCents, 0);
  const share = Math.round((next.amountCents * 100) / income); // display only
  return [{
    id: 'installments',
    kind: 'installments',
    title: 'Parcelas já comprometidas',
    why: `${formatBrl(next.amountCents)} em ${next.month.slice(5)}/${next.month.slice(0, 4)}, ${share}% da renda de ${formatBrl(income)}; ${formatBrl(total)} em ${ahead.length} ${ahead.length === 1 ? 'mês' : 'meses'}.`,
    amountCents: next.amountCents,
  }];
}

/** `fee` rows whose merchant starts with "IOF" in the period (spec v1 §3.3). */
function iofPaid(tx: readonly AnalyzedTransaction[], period: Period): Insight[] {
  const rows = tx.filter((t) => counted(t) && t.kind === 'fee' && inPeriod(t, period) && normalizeMerchant(t.merchant).startsWith('iof'));
  const amountCents = rows.reduce((sum, t) => sum + t.amountCents, 0);
  if (amountCents <= 0) return [];
  return [{
    id: 'iof',
    kind: 'iof',
    title: 'IOF pago',
    why: `Custo de compras internacionais no período, em ${rows.length} ${rows.length === 1 ? 'cobrança' : 'cobranças'}.`,
    amountCents,
  }];
}

/**
 * Every insight that fires for the period, in this order: subscriptions, categories above their average, what
 * returning to the average would save, limits, installments, IOF. Throws on invalid thresholds or income.
 */
export function insights(
  tx: readonly AnalyzedTransaction[],
  categories: readonly Category[],
  period: Period,
  settings: InsightSettings,
): Insight[] {
  validateIncome(settings.monthlyIncomeCents);
  validateThresholds(settings.thresholds);
  const average = againstAverage(tx, categories, period);
  return [
    ...subscriptions(tx, period),
    ...spikes(average, categories, settings.thresholds),
    ...backToAverage(average, categories, settings.thresholds),
    ...limits(tx, categories, period, settings),
    ...installmentWeight(tx, period, settings.monthlyIncomeCents),
    ...iofPaid(tx, period),
  ];
}
