/** Spec v1 §2: categories (two levels) and categorization rules (ADR 007). */

/** The 50/30/20 groups (spec v1 §6). */
export const BUDGET_GROUPS = ['needs', 'wants', 'savings'] as const;
export type BudgetGroup = (typeof BUDGET_GROUPS)[number];

export interface Category {
  id: string;
  name: string;
  /** Set on a subcategory; absent on a top-level category. */
  parentId?: string;
  /** Its 50/30/20 group; absent means its default (`DEFAULT_BUDGET_GROUPS`), then its parent's. */
  budgetGroup?: BudgetGroup;
}

export interface Rule {
  id: string;
  match: 'contains' | 'regex';
  pattern: string;
  /** Subcategory id. */
  categoryId: string;
  priority: number;
  origin: 'default' | 'user';
}
