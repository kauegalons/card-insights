import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES } from '../../src/categorize/default-rules';
import { UNCATEGORIZED } from '../../src/categorize/edit';
import { DEFAULT_CATEGORIES } from '../../src/categorize/tree';
import { commitCategoryDeletion, seedDefaults, undoCategoryDeletion } from '../../src/storage/categories';
import { openDatabase, type Db } from '../../src/storage/db';
import { createRepository } from '../../src/storage/repository';
import { ensureDeviceId, getSetting } from '../../src/storage/settings';
import { category, fakeClock, limit, rule, stamped, transaction } from './helpers';

async function open(name?: string): Promise<Db> {
  const db = await openDatabase(name);
  await ensureDeviceId(db, () => 'device-1');
  return db;
}

const ids = (records: readonly { id: string }[]) => records.map((r) => r.id).sort();

/** Every stored record (tombstones included) of the stores a deletion touches. */
const exportAll = async (db: Db) => ({
  categories: await db.getAll('categories'),
  transactions: await db.getAll('transactions'),
  rules: await db.getAll('rules'),
});

describe('seedDefaults', () => {
  it('writes the default tree and rules, live, with one stamp', async () => {
    const db = await open();
    await seedDefaults(db, fakeClock('2026-11-24T10:00:00.000Z').clock);
    const categories = await createRepository(db, 'categories').list();
    const rules = await createRepository(db, 'rules').list();
    expect(categories).toEqual(
      expect.arrayContaining(DEFAULT_CATEGORIES.map((c) => ({ ...c, ...stamped('2026-11-24T10:00:00.000Z') }))),
    );
    expect(categories).toHaveLength(DEFAULT_CATEGORIES.length);
    expect(ids(rules)).toEqual(ids(DEFAULT_RULES));
    db.close();
  });

  it('gives two devices the same ids, so sync merges defaults instead of duplicating them', async () => {
    const a = await open('device-a');
    const b = await open('device-b');
    await seedDefaults(a);
    await seedDefaults(b);
    expect(ids(await createRepository(a, 'categories').list())).toEqual(ids(await createRepository(b, 'categories').list()));
    expect(ids(await createRepository(a, 'rules').list())).toEqual(ids(await createRepository(b, 'rules').list()));
    a.close();
    b.close();
  });

  it('never overwrites a renamed default nor brings back a deleted one', async () => {
    const db = await open();
    const time = fakeClock('2026-11-24T10:00:00.000Z');
    await seedDefaults(db, time.clock);
    const categories = createRepository(db, 'categories', time.clock);
    const [first, second] = DEFAULT_CATEGORIES;
    if (!first || !second) throw new Error('empty default tree');
    time.set('2026-11-24T11:00:00.000Z');
    const renamed = await categories.put({ ...first, name: 'Mobilidade' });
    await categories.remove(second.id);
    const changes = await categories.changedSince('2026-11-24T11:00:00.000Z');

    time.set('2026-11-24T12:00:00.000Z');
    await seedDefaults(db, time.clock);

    expect(await categories.get(first.id)).toEqual(renamed);
    expect(await categories.get(second.id)).toBeUndefined();
    expect(await categories.changedSince('2026-11-24T11:00:00.000Z')).toEqual(changes);
    db.close();
  });

  it('skips a new default whose parent the user deleted, and the rules pointing to it, so nothing is orphaned', async () => {
    const db = await open();
    await seedDefaults(db);
    const transport = DEFAULT_CATEGORIES.find((c) => c.name === 'Transporte');
    const fuel = DEFAULT_CATEGORIES.find((c) => c.name === 'Combustível');
    const fuelRules = DEFAULT_RULES.filter((r) => r.categoryId === fuel?.id);
    if (!transport || !fuel || fuelRules.length === 0) throw new Error('default tree changed');
    await createRepository(db, 'categories').remove(transport.id);
    // As if a later version added "Combustível" and its rule: neither is stored yet.
    await db.delete('categories', fuel.id);
    for (const r of fuelRules) await db.delete('rules', r.id);

    await seedDefaults(db);

    expect(await db.get('categories', fuel.id)).toBeUndefined();
    for (const r of fuelRules) expect(await db.get('rules', r.id)).toBeUndefined();
    db.close();
  });
});

describe('seedDefaults and names the user already uses', () => {
  it('skips a default whose name a live sibling already has (ignoring case and accents), and what hangs from it', async () => {
    const db = await open();
    const categories = createRepository(db, 'categories');
    await categories.put({ id: 'my-transport', name: '  transporte ' });
    await categories.put({ id: 'my-food', name: 'ALIMENTACAO' });
    await categories.put({ id: 'my-bakery', name: 'padária', parentId: 'my-food' });

    await seedDefaults(db);

    const live = await categories.list();
    const named = (name: string) => live.filter((c) => c.name.trim().toLowerCase() === name.toLowerCase());
    expect(named('transporte')).toHaveLength(1);
    expect(named('alimentação')).toHaveLength(0);
    const transport = DEFAULT_CATEGORIES.find((c) => c.name === 'Transporte');
    const fuel = DEFAULT_CATEGORIES.find((c) => c.name === 'Combustível');
    expect(await categories.get(transport?.id ?? '')).toBeUndefined();
    expect(await categories.get(fuel?.id ?? '')).toBeUndefined();
    expect((await createRepository(db, 'rules').list()).some((r) => r.categoryId === fuel?.id)).toBe(false);
    expect(live.some((c) => c.name === 'Saúde')).toBe(true);
    db.close();
  });
});

describe('commitCategoryDeletion', () => {
  async function setup(): Promise<Db> {
    const db = await open();
    const { clock } = fakeClock('2026-11-24T10:00:00.000Z');
    const categories = createRepository(db, 'categories', clock);
    for (const c of [category('food'), category('bakery', 'food'), category('grocery', 'food'), category('health'), category('pharmacy', 'health')]) {
      await categories.put(c);
    }
    const transactions = createRepository(db, 'transactions', clock);
    await transactions.put(transaction('t1', { categoryId: 'bakery', categorySource: 'rule' }));
    await transactions.put(transaction('t2', { categoryId: 'bakery', categorySource: 'manual' }));
    await transactions.put(transaction('t3', { categoryId: 'pharmacy', categorySource: 'rule' }));
    await transactions.put(transaction('t4', { categoryId: 'bakery', categorySource: 'rule' }));
    await transactions.remove('t4');
    const rules = createRepository(db, 'rules', clock);
    await rules.put(rule('r1')); // points to bakery
    await rules.put({ ...rule('r2'), categoryId: 'pharmacy' });
    return db;
  }

  async function expectNoOrphans(db: Db): Promise<void> {
    const live = new Set(ids(await createRepository(db, 'categories').list()));
    for (const t of await createRepository(db, 'transactions').list()) if (t.categoryId) expect(live.has(t.categoryId)).toBe(true);
    for (const r of await createRepository(db, 'rules').list()) expect(live.has(r.categoryId)).toBe(true);
  }

  it('tombstones the category and moves its transactions and rules to the target, in one stamp', async () => {
    const db = await setup();
    await commitCategoryDeletion(db, 'food', 'pharmacy', fakeClock('2026-11-25T10:00:00.000Z').clock);

    const at = '2026-11-25T10:00:00.000Z';
    const changed = await createRepository(db, 'categories').changedSince('2026-11-24T23:00:00.000Z');
    expect(ids(changed)).toEqual(['bakery', 'food', 'grocery']);
    for (const c of changed) expect(c.deletedAt).toBe(at);
    const transactions = createRepository(db, 'transactions');
    expect(await transactions.get('t1')).toEqual({ ...transaction('t1', { categoryId: 'pharmacy', categorySource: 'rule' }), ...stamped(at) });
    expect((await transactions.get('t2'))?.categorySource).toBe('manual');
    expect((await transactions.get('t2'))?.categoryId).toBe('pharmacy');
    expect(ids(await transactions.changedSince('2026-11-24T23:00:00.000Z'))).toEqual(['t1', 't2']);
    expect(await createRepository(db, 'rules').get('r1')).toEqual({ ...rule('r1'), categoryId: 'pharmacy', ...stamped(at) });
    await expectNoOrphans(db);
    db.close();
  });

  it('with Uncategorized, removes the transactions\' category and tombstones the rules', async () => {
    const db = await setup();
    await commitCategoryDeletion(db, 'bakery', UNCATEGORIZED);
    const t1 = await createRepository(db, 'transactions').get('t1');
    expect(t1?.categoryId).toBeUndefined();
    expect(t1?.categorySource).toBeUndefined();
    expect(await createRepository(db, 'rules').get('r1')).toBeUndefined();
    expect(ids(await createRepository(db, 'rules').list())).toEqual(['r2']);
    await expectNoOrphans(db);
    db.close();
  });

  it('writes nothing when the target is invalid', async () => {
    const db = await setup();
    const before = await createRepository(db, 'categories').changedSince('');
    const rulesBefore = await createRepository(db, 'rules').changedSince('');
    const stampBefore = await getSetting(db, 'lastStampAt');
    await expect(commitCategoryDeletion(db, 'bakery', 'food')).rejects.toThrow(
      `Target food must be a subcategory that is not being deleted, or "${UNCATEGORIZED}"`,
    );
    expect(await createRepository(db, 'categories').changedSince('')).toEqual(before);
    expect((await createRepository(db, 'transactions').get('t1'))?.categoryId).toBe('bakery');
    expect(await createRepository(db, 'rules').changedSince('')).toEqual(rulesBefore);
    expect(await getSetting(db, 'lastStampAt')).toBe(stampBefore);
    db.close();
  });

  it('returns the moved records as stored, with the new stamp', async () => {
    const db = await setup();
    const at = '2026-11-25T10:00:00.000Z';
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', fakeClock(at).clock);
    const transactions = createRepository(db, 'transactions');
    expect(result.transactions).toEqual([await transactions.get('t1'), await transactions.get('t2')]);
    expect(result.rules).toEqual([await createRepository(db, 'rules').get('r1')]);
    expect(result.rules[0]?.updatedAt).toBe(at);
    db.close();
  });

  it('undo restores every record the deletion changed, in one stamp', async () => {
    const db = await setup();
    const before = await exportAll(db);
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'food', UNCATEGORIZED, time.clock);
    time.set('2026-11-25T11:00:00.000Z');

    await undoCategoryDeletion(db, result.undo, time.clock);

    const after = await exportAll(db);
    const at = stamped('2026-11-25T11:00:00.000Z');
    for (const store of ['categories', 'transactions', 'rules'] as const) {
      const changed = new Set([...result.undo[store].map((r) => r.id)]);
      expect(changed.size).toBeGreaterThan(0);
      for (const record of after[store]) {
        const old = before[store].find((r) => r.id === record.id);
        expect(record).toEqual(changed.has(record.id) ? { ...old, ...at } : old);
      }
    }
    await expectNoOrphans(db);
    db.close();
  });

  it('tombstones the limits of the deleted categories, and undo brings them back', async () => {
    const db = await setup();
    const limits = createRepository(db, 'limits', fakeClock('2026-11-24T10:00:00.000Z').clock);
    await limits.put(limit('l-food', 'food'));
    await limits.put(limit('l-bakery', 'bakery'));
    await limits.put(limit('l-health', 'health'));
    const before = await db.getAll('limits');
    const time = fakeClock('2026-11-25T10:00:00.000Z');

    const result = await commitCategoryDeletion(db, 'food', 'pharmacy', time.clock);

    expect(ids(await limits.list())).toEqual(['l-health']);
    expect(await db.get('limits', 'l-bakery')).toMatchObject({ ...stamped('2026-11-25T10:00:00.000Z'), deletedAt: '2026-11-25T10:00:00.000Z' });
    expect(ids(result.undo.limits)).toEqual(['l-bakery', 'l-food']);

    time.set('2026-11-25T11:00:00.000Z');
    await undoCategoryDeletion(db, result.undo, time.clock);
    const at = stamped('2026-11-25T11:00:00.000Z');
    expect(await db.getAll('limits')).toEqual(before.map((l) => (l.id === 'l-health' ? l : { ...l, ...at })));
    db.close();
  });

  it('undo writes nothing when a deleted limit was written again after the deletion (e.g. by sync)', async () => {
    const db = await setup();
    await createRepository(db, 'limits', fakeClock('2026-11-24T10:00:00.000Z').clock).put(limit('l-bakery', 'bakery'));
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', time.clock);
    const restamped = { ...(await db.get('limits', 'l-bakery'))!, ...stamped('2026-11-25T10:30:00.000Z') }; // exists: just tombstoned
    await db.put('limits', restamped);
    const before = await exportAll(db);

    await expect(undoCategoryDeletion(db, result.undo, time.clock)).rejects.toThrow('Cannot undo: limits l-bakery changed after the deletion');

    expect(await exportAll(db)).toEqual(before);
    expect(await db.get('limits', 'l-bakery')).toEqual(restamped);
    db.close();
  });

  it('undo writes nothing when a record changed after the deletion', async () => {
    const db = await setup();
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', time.clock);
    time.set('2026-11-25T11:00:00.000Z');
    await createRepository(db, 'transactions', time.clock).put({ ...transaction('t1'), categoryId: 'pharmacy' });
    const snapshot = await exportAll(db);
    const stampBefore = await getSetting(db, 'lastStampAt');

    await expect(undoCategoryDeletion(db, result.undo, time.clock)).rejects.toThrow('Cannot undo: transactions t1 changed after the deletion');

    expect(await exportAll(db)).toEqual(snapshot);
    expect(await getSetting(db, 'lastStampAt')).toBe(stampBefore);
    db.close();
  });

  it('undo of a move to a subcategory puts transactions and rules back, a manual choice still manual', async () => {
    const db = await setup();
    const before = await exportAll(db);
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', time.clock);
    expect(result.undo.rules.map((r) => r.id)).toEqual(['r1']);
    time.set('2026-11-25T11:00:00.000Z');

    await undoCategoryDeletion(db, result.undo, time.clock);

    const transactions = createRepository(db, 'transactions');
    expect(await transactions.get('t1')).toMatchObject({ categoryId: 'bakery', categorySource: 'rule' });
    expect(await transactions.get('t2')).toMatchObject({ categoryId: 'bakery', categorySource: 'manual' });
    expect(await createRepository(db, 'rules').get('r1')).toEqual({ ...before.rules.find((r) => r.id === 'r1'), ...stamped('2026-11-25T11:00:00.000Z') });
    expect(await createRepository(db, 'categories').get('bakery')).toBeDefined();
    db.close();
  });

  const rejectsUndo = async (db: Db, undo: Parameters<typeof undoCategoryDeletion>[1], message: string) => {
    const snapshot = await exportAll(db);
    const stampBefore = await getSetting(db, 'lastStampAt');
    await expect(undoCategoryDeletion(db, undo, fakeClock('2026-11-26T10:00:00.000Z').clock)).rejects.toThrow(message);
    expect(await exportAll(db)).toEqual(snapshot);
    expect(await getSetting(db, 'lastStampAt')).toBe(stampBefore);
  };

  it('undo writes nothing when a category or rule changed after the deletion, or a record is gone', async () => {
    const db = await setup();
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', time.clock);
    time.set('2026-11-25T11:00:00.000Z');
    await createRepository(db, 'rules', time.clock).put({ ...rule('r1'), categoryId: 'pharmacy' });
    await rejectsUndo(db, result.undo, 'Cannot undo: rules r1 changed after the deletion');
    await db.delete('categories', 'bakery');
    await rejectsUndo(db, result.undo, 'Cannot undo: categories bakery changed after the deletion');
    db.close();
  });

  it('undo writes nothing when another device wrote a record with the same updatedAt', async () => {
    const db = await setup();
    const result = await commitCategoryDeletion(db, 'bakery', 'grocery', fakeClock('2026-11-25T10:00:00.000Z').clock);
    const t1 = await db.get('transactions', 't1');
    if (!t1) throw new Error('missing t1');
    await db.put('transactions', { ...t1, categoryId: 'pharmacy', updatedBy: 'device-2' });
    await rejectsUndo(db, result.undo, 'Cannot undo: transactions t1 changed after the deletion');
    db.close();
  });

  it('undo writes nothing when the parent of a restored subcategory was deleted since', async () => {
    const db = await setup();
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'bakery', UNCATEGORIZED, time.clock);
    time.set('2026-11-25T11:00:00.000Z');
    await commitCategoryDeletion(db, 'food', UNCATEGORIZED, time.clock);
    await rejectsUndo(db, result.undo, 'Cannot undo: the parent food of bakery is not a live category');
    db.close();
  });

  it('undo writes nothing when a live sibling took the name since', async () => {
    const db = await setup();
    const time = fakeClock('2026-11-25T10:00:00.000Z');
    const result = await commitCategoryDeletion(db, 'health', UNCATEGORIZED, time.clock);
    time.set('2026-11-25T11:00:00.000Z');
    await createRepository(db, 'categories', time.clock).put({ id: 'health-2', name: ' categoria HEALTH' });
    await rejectsUndo(db, result.undo, 'Cannot undo: a category named "Categoria health" already exists there');
    db.close();
  });

  it('ignores deleted categories and transactions', async () => {
    const db = await setup();
    await expect(commitCategoryDeletion(db, 'nope', UNCATEGORIZED)).rejects.toThrow('Unknown category nope');
    await commitCategoryDeletion(db, 'bakery', 'grocery');
    await expect(commitCategoryDeletion(db, 'bakery', UNCATEGORIZED)).rejects.toThrow('Unknown category bakery');
    const t4 = (await createRepository(db, 'transactions').changedSince('')).find((t) => t.id === 't4');
    expect(t4?.categoryId).toBe('bakery');
    db.close();
  });
});
