/** Category writes that span stores (spec v1 §5): seeding the defaults, deleting with reassignment, recategorizing. */
import { DEFAULT_RULES } from '../categorize/default-rules';
import { deleteCategory, nameKey, type CategoryDeletion } from '../categorize/edit';
import { applyToPast, otherMatchesFor, recategorize } from '../categorize/learn';
import { recategorizeAll, ruleMatcher } from '../categorize/rules';
import { DEFAULT_CATEGORIES } from '../categorize/tree';
import type { Category, Rule } from '../domain/category';
import type { Transaction } from '../domain/transaction';
import type { Limit } from '../domain/limit';
import { abortWith, isLive, runInTransaction, systemClock, type Clock, type Db, type Stored, type SyncFields } from './db';
import { nextStamp } from './stamp';

export interface Seed {
  categories: Category[];
  rules: Rule[];
  /** Live uncategorized, non-manual stored rows a seeded rule now decides, with its category. */
  transactions: Stored<Transaction>[];
}

/**
 * What seeding writes, given every stored category and rule (tombstones included): each default whose fixed id
 * isn't stored yet, so a renamed default stays renamed, a deleted one stays deleted, and a later app version can
 * add new defaults. A missing default whose parent category or rule target isn't live (the user deleted it) is
 * skipped, so seeding never points to a deleted category; so is one whose name a live sibling already has (as
 * `createCategory` checks it), with what hangs from it, so seeding never makes two "Transporte". That check runs
 * on every seed: if the user later renames or deletes their category, the default comes in then. When rules are added, a live uncategorized, non-manual
 * row gets a category only when a seeded rule wins over all live rules: seeding fills gaps, never overrides a
 * decided category, and never fills a row a higher-priority rule (e.g. a learned rule answered "no") leaves alone.
 * Known limit: a row the user sent to Uncategorized by deleting its category looks like a gap. `transactions`
 * reads the stored rows, only when rules are added.
 */
export async function planSeed(
  storedCategories: readonly Stored<Category>[],
  storedRules: readonly Stored<Rule>[],
  transactions: () => Promise<Stored<Transaction>[]>,
): Promise<Seed> {
  const stored = new Set(storedCategories.map((c) => c.id));
  const live = new Set(storedCategories.filter(isLive).map((c) => c.id));
  const siblingKey = (c: Category) => `${c.parentId ?? ''}/${nameKey(c.name)}`;
  const names = new Set(storedCategories.filter(isLive).map(siblingKey));
  // DEFAULT_CATEGORIES lists each parent before its subcategories, so one pass sees the parents it seeds.
  const categories = DEFAULT_CATEGORIES.filter((c) => {
    if (stored.has(c.id) || (c.parentId !== undefined && !live.has(c.parentId)) || names.has(siblingKey(c))) return false;
    live.add(c.id);
    names.add(siblingKey(c));
    return true;
  });
  const ruleIds = new Set(storedRules.map((r) => r.id));
  const rules = DEFAULT_RULES.filter((r) => !ruleIds.has(r.id) && live.has(r.categoryId));
  if (rules.length === 0) return { categories, rules, transactions: [] };
  const seeded = new Set(rules.map((r) => r.id));
  const match = ruleMatcher([...storedRules.filter(isLive), ...rules]);
  const filled = (await transactions()).flatMap((t) => {
    const rule = isLive(t) && t.categoryId === undefined && t.categorySource !== 'manual' ? match(t.merchant) : undefined;
    return rule && seeded.has(rule.id) ? [{ ...t, categoryId: rule.categoryId, categorySource: 'rule' as const }] : [];
  });
  return { categories, rules, transactions: filled };
}

/**
 * Seeds the defaults (`planSeed`) in one IndexedDB transaction with one stamp; writes nothing when there is
 * nothing to add. `commitImport` seeds the same way inside its own transaction, so no import runs without them.
 */
export async function seedDefaults(db: Db, clock: Clock = systemClock): Promise<void> {
  const tx = db.transaction(['categories', 'rules', 'transactions', 'settings'], 'readwrite');
  const categories = tx.objectStore('categories');
  const rules = tx.objectStore('rules');
  const transactions = tx.objectStore('transactions');
  const [storedCategories, storedRules] = await Promise.all([categories.getAll(), rules.getAll()]);
  const seed = await planSeed(storedCategories, storedRules, () => transactions.getAll());
  if (seed.categories.length === 0 && seed.rules.length === 0) return tx.done;
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  await runInTransaction(tx, [
    ...seed.categories.map((c) => () => categories.put({ ...c, ...stamp })),
    ...seed.rules.map((r) => () => rules.put({ ...r, ...stamp })),
    ...seed.transactions.map((t) => () => transactions.put({ ...t, ...stamp })),
  ]);
}

/**
 * Re-runs the live rules over every live non-manual transaction (`recategorizeAll`) and writes the changed ones in
 * one IndexedDB transaction with one stamp; writes nothing when all agree. It is the explicit "apply the rules
 * again" (e.g. after the user edits a rule), so it also moves rows kept out of a learned rule by a "no" (spec v1 §5).
 */
export async function commitRecategorizeAll(db: Db, clock: Clock = systemClock): Promise<Stored<Transaction>[]> {
  const tx = db.transaction(['transactions', 'rules', 'settings'], 'readwrite');
  const transactions = tx.objectStore('transactions');
  const [storedTransactions, storedRules] = await Promise.all([transactions.getAll(), tx.objectStore('rules').getAll()]);
  const changed = recategorizeAll(storedTransactions.filter(isLive), storedRules.filter(isLive));
  if (changed.length === 0) {
    await tx.done;
    return [];
  }
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  const written = changed.map((t) => ({ ...t, ...stamp }));
  await runInTransaction(tx, written.map((t) => () => transactions.put(t)));
  return written;
}

/** What `undoCategoryDeletion` needs: the deletion's stamp and every record it changed, as stored before it. */
export interface CategoryDeletionUndo {
  /** The deletion's stamp: a record whose `updatedAt` or `updatedBy` differs was written again since. */
  stamp: Pick<SyncFields, 'updatedAt' | 'updatedBy'>;
  categories: Stored<Category>[];
  transactions: Stored<Transaction>[];
  rules: Stored<Rule>[];
  limits: Stored<Limit>[];
}

/**
 * Deletes category `id` (with its subcategories if top-level) and moves what points to it to `target`, a
 * subcategory or `UNCATEGORIZED` (see `deleteCategory`), in one IndexedDB transaction with one stamp: reads and
 * writes together, so no transaction or rule is left pointing to a deleted category; the deleted categories' limits
 * become tombstones too. Deletes are tombstones.
 * An invalid id or target throws and writes nothing. Returns the deletion with the moved records as stored, and
 * `undo`, the records as they were, for `undoCategoryDeletion`.
 */
export async function commitCategoryDeletion(
  db: Db,
  id: string,
  target: string,
  clock: Clock = systemClock,
): Promise<CategoryDeletion<Stored<Transaction>> & { rules: Stored<Rule>[]; undo: CategoryDeletionUndo }> {
  const tx = db.transaction(['categories', 'transactions', 'rules', 'limits', 'settings'], 'readwrite');
  const categories = tx.objectStore('categories');
  const transactions = tx.objectStore('transactions');
  const rules = tx.objectStore('rules');
  const limits = tx.objectStore('limits');
  const [storedCategories, storedTransactions, storedRules, storedLimits] = await Promise.all([
    categories.getAll(), transactions.getAll(), rules.getAll(), limits.getAll(),
  ]);
  let deletion: CategoryDeletion<Stored<Transaction>>;
  try {
    deletion = deleteCategory(storedCategories.filter(isLive), storedTransactions.filter(isLive), storedRules.filter(isLive), id, target);
  } catch (error) {
    return abortWith(tx, error);
  }
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  const tombstone = { ...stamp, deletedAt: stamp.updatedAt };
  const deletedCategories = new Set(deletion.deletedIds);
  const deletedRules = new Set(deletion.deletedRuleIds);
  const moved = {
    transactions: deletion.transactions.map((t) => ({ ...t, ...stamp })),
    rules: deletion.rules.map((r) => ({ ...r, ...stamp })),
  };
  const movedRules = new Set(deletion.rules.map((r) => r.id));
  const movedTransactions = new Set(deletion.transactions.map((t) => t.id));
  const undo: CategoryDeletionUndo = {
    stamp,
    categories: storedCategories.filter((c) => isLive(c) && deletedCategories.has(c.id)),
    transactions: storedTransactions.filter((t) => isLive(t) && movedTransactions.has(t.id)),
    rules: storedRules.filter((r) => isLive(r) && (deletedRules.has(r.id) || movedRules.has(r.id))),
    limits: storedLimits.filter((l) => isLive(l) && deletedCategories.has(l.categoryId)),
  };
  await runInTransaction(tx, [
    ...undo.categories.map((c) => () => categories.put({ ...c, ...tombstone })),
    ...moved.transactions.map((t) => () => transactions.put(t)),
    ...moved.rules.map((r) => () => rules.put(r)),
    ...undo.rules.filter((r) => deletedRules.has(r.id)).map((r) => () => rules.put({ ...r, ...tombstone })),
    ...undo.limits.map((l) => () => limits.put({ ...l, ...tombstone })),
  ]);
  return { ...deletion, ...moved, undo };
}

/**
 * Why `undo` can't be applied over the stored `categories` (all, tombstones included), or undefined: a record it
 * restores was written again after the deletion (missing, or another stamp, from this device or another), a
 * restored subcategory's parent is no longer live (it would come back orphaned), or a live sibling took a
 * restored category's name since (two "Transporte").
 */
async function undoConflict(
  undo: CategoryDeletionUndo,
  current: (store: 'categories' | 'transactions' | 'rules' | 'limits', id: string) => Promise<SyncFields | undefined>,
  categories: readonly Stored<Category>[],
): Promise<string | undefined> {
  for (const store of ['categories', 'transactions', 'rules', 'limits'] as const) {
    for (const record of undo[store]) {
      const now = await current(store, record.id);
      if (now?.updatedAt !== undo.stamp.updatedAt || now.updatedBy !== undo.stamp.updatedBy) {
        return `${store} ${record.id} changed after the deletion`;
      }
    }
  }
  const restored = new Set(undo.categories.map((c) => c.id));
  const live = categories.filter((c) => isLive(c) && !restored.has(c.id));
  const liveIds = new Set([...live.map((c) => c.id), ...restored]);
  for (const c of undo.categories) {
    if (c.parentId !== undefined && !liveIds.has(c.parentId)) return `the parent ${c.parentId} of ${c.id} is not a live category`;
    if (live.some((s) => s.parentId === c.parentId && nameKey(s.name) === nameKey(c.name))) {
      return `a category named ${JSON.stringify(c.name)} already exists there`;
    }
  }
  return undefined;
}

/**
 * Undoes `commitCategoryDeletion` (spec v1 §5): writes back every record it changed, as it was, with a new stamp,
 * in one IndexedDB transaction, so sync sees the restore as newer than the deletion. On a conflict (`undoConflict`)
 * it throws `Cannot undo: <reason>` and writes nothing.
 */
export async function undoCategoryDeletion(db: Db, undo: CategoryDeletionUndo, clock: Clock = systemClock): Promise<void> {
  const tx = db.transaction(['categories', 'transactions', 'rules', 'limits', 'settings'], 'readwrite');
  const conflict = await undoConflict(undo, (store, id) => tx.objectStore(store).get(id), await tx.objectStore('categories').getAll());
  if (conflict !== undefined) return abortWith(tx, new Error(`Cannot undo: ${conflict}`));
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  await runInTransaction(tx, [
    ...undo.categories.map((c) => () => tx.objectStore('categories').put({ ...c, ...stamp })),
    ...undo.transactions.map((t) => () => tx.objectStore('transactions').put({ ...t, ...stamp })),
    ...undo.rules.map((r) => () => tx.objectStore('rules').put({ ...r, ...stamp })),
    ...undo.limits.map((l) => () => tx.objectStore('limits').put({ ...l, ...stamp })),
  ]);
}

/**
 * Changes transaction `id` to `categoryId` (spec v1 §5, §8.2) in one IndexedDB transaction with one stamp: the
 * transaction as a manual choice, the learned rule for its merchant (`recategorize`, `newId` for a new rule; its
 * duplicates become tombstones) and, only with `applyPast` (the user's yes), the other transactions `otherMatchesFor` lists. An unknown or deleted
 * transaction, or a category that isn't a live subcategory, throws and writes nothing.
 */
export async function commitRecategorization(
  db: Db,
  id: string,
  categoryId: string,
  applyPast: boolean,
  clock: Clock = systemClock,
  newId?: () => string,
): Promise<{ transaction: Stored<Transaction>; rule: Stored<Rule>; past: Stored<Transaction>[]; deletedRuleIds: string[] }> {
  const tx = db.transaction(['categories', 'transactions', 'rules', 'settings'], 'readwrite');
  const transactions = tx.objectStore('transactions');
  const rules = tx.objectStore('rules');
  const [category, target, storedRules, storedTransactions] = await Promise.all([
    tx.objectStore('categories').get(categoryId),
    transactions.get(id),
    rules.getAll(),
    applyPast ? transactions.getAll() : [],
  ]);
  if (target === undefined || !isLive(target)) return abortWith(tx, new Error(`No transaction ${JSON.stringify(id)}`));
  if (category === undefined || !isLive(category) || category.parentId === undefined) {
    return abortWith(tx, new Error(`Category ${JSON.stringify(categoryId)} is not a live subcategory`));
  }
  let learned: ReturnType<typeof recategorize<Stored<Transaction>>>;
  try {
    learned = recategorize(target, categoryId, storedRules.filter(isLive), newId);
  } catch (error) {
    return abortWith(tx, error); // a blank merchant can't have a learned rule
  }
  const past = applyToPast(otherMatchesFor(target, categoryId, storedTransactions), categoryId);
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  const duplicates = new Set(learned.deletedRuleIds);
  const written = {
    deletedRuleIds: learned.deletedRuleIds,
    transaction: { ...learned.transaction, ...stamp },
    rule: { ...learned.rule, ...stamp },
    past: past.map((t) => ({ ...t, ...stamp })),
  };
  await runInTransaction(tx, [
    () => transactions.put(written.transaction),
    () => rules.put(written.rule),
    ...written.past.map((t) => () => transactions.put(t)),
    ...storedRules.filter((r) => duplicates.has(r.id)).map((r) => () => rules.put({ ...r, ...stamp, deletedAt: stamp.updatedAt })),
  ]);
  return written;
}
