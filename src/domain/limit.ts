/** Spec v1 §2: a monthly spending limit for one category (T11). At most one live limit per category. */
export interface Limit {
  id: string;
  /** A category or subcategory id. */
  categoryId: string;
  /** Integer cents per month (ADR 005), zero or more. */
  amountCents: number;
  /** `assistant` when written by `/organizar` (spec v1 §6.1); editing it in the app makes it `user`. */
  source: 'user' | 'assistant';
}
