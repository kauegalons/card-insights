/** Savings insights (spec v1 §6, T12). Not implemented yet: the tests describe it. */
import type { Category } from '../domain/category';
import type { Thresholds, UsageStatus } from './budget';
import type { AnalyzedTransaction, Period } from './period';

export type InsightKind = 'subscription' | 'spike' | 'back-to-average' | 'limit' | 'installments' | 'iof';

export interface Insight {
  id: string;
  kind: InsightKind;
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

export function insights(
  _tx: readonly AnalyzedTransaction[],
  _categories: readonly Category[],
  _period: Period,
  _settings: InsightSettings,
): Insight[] {
  throw new Error('insights: not implemented');
}
