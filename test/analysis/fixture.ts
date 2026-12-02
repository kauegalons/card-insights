/**
 * Fictitious statements for the analysis tests (no real data). Closing day 11:
 * S1 closes 2026-10-11 (rows 2026-09-12..2026-10-11), S2 closes 2026-11-11 (rows 2026-10-12..2026-11-11),
 * so S1 spans September and October and S2 spans October and November.
 */
import type { AnalyzedTransaction } from '../../src/analysis/period';
import { defaultSubcategoryId, DEFAULT_CATEGORIES } from '../../src/categorize/tree';

export const S1 = '2026-10-11';
export const S2 = '2026-11-11';

export const CATEGORIES = DEFAULT_CATEGORIES;
const top = (name: string): string => {
  const id = DEFAULT_CATEGORIES.find((c) => c.name === name && c.parentId === undefined)?.id;
  if (id === undefined) throw new Error(`No category ${name}`);
  return id;
};

export const FOOD = top('Alimentação');
export const TRANSPORT = top('Transporte');
export const SHOPPING = top('Compras');
export const EDUCATION = top('Educação');
export const FEES = top('Taxas');
export const GROCERIES = defaultSubcategoryId('Alimentação', 'Mercado');
export const BAKERY = defaultSubcategoryId('Alimentação', 'Padaria');
export const FUEL = defaultSubcategoryId('Transporte', 'Combustível');
export const ELECTRONICS = defaultSubcategoryId('Compras', 'Eletrônicos');
export const COURSES = defaultSubcategoryId('Educação', 'Cursos');
export const IOF = defaultSubcategoryId('Taxas', 'IOF');

type Over = Partial<AnalyzedTransaction>;
export const tx = (
  date: string,
  merchant: string,
  amountCents: number,
  statementId: string,
  over: Over = {},
): AnalyzedTransaction => ({
  date,
  merchant,
  amountCents,
  statementId,
  kind: amountCents < 0 ? 'refund' : 'purchase',
  status: 'ok',
  ...over,
});

export const ROWS: readonly AnalyzedTransaction[] = [
  // S1
  tx('2026-09-20', 'Mercado Exemplo', 20000, S1, { categoryId: GROCERIES }),
  tx('2026-10-05', 'Padaria Exemplo', 1500, S1, { categoryId: BAKERY }),
  tx('2026-10-08', 'Posto Exemplo', 10000, S1, { categoryId: FUEL }),
  tx('2026-10-09', 'Pagamento recebido', -50000, S1, { kind: 'payment' }),
  tx('2026-10-10', 'Loja Exemplo', 30000, S1, { categoryId: ELECTRONICS, installment: { n: 1, total: 3 } }),
  // S2
  tx('2026-10-15', 'Mercado Exemplo', 25000, S2, { categoryId: GROCERIES }),
  tx('2026-10-20', 'Loja Desconhecida', 4000, S2),
  tx('2026-10-25', 'Mercado Exemplo', -5000, S2, { categoryId: GROCERIES }),
  tx('2026-11-02', 'IOF de compra internacional', 312, S2, { kind: 'fee', categoryId: IOF }),
  tx('2026-11-03', 'Padaria Exemplo', 1500, S2, { categoryId: BAKERY }),
  tx('2026-11-05', 'Loja Exemplo', 30000, S2, { categoryId: ELECTRONICS, installment: { n: 2, total: 3 } }),
  tx('2026-11-06', 'Pagamento recebido', -80000, S2, { kind: 'payment' }),
  tx('2026-11-07', 'Posto Exemplo', 8000, S2, { categoryId: FUEL, status: 'review' }),
  tx('2026-11-08', 'Padaria Exemplo', 999, S2, { categoryId: BAKERY, deletedAt: '2026-11-20T10:00:00.000Z' }),
  tx('2026-11-09', 'Curso Exemplo', 12000, S2, { categoryId: COURSES, installment: { n: 1, total: 4 } }),
];
