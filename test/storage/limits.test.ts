import { describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/storage/db';
import { commitLimit } from '../../src/storage/limits';
import { createRepository } from '../../src/storage/repository';
import { ensureDeviceId } from '../../src/storage/settings';
import { category, fakeClock, limit, stamped } from './helpers';

async function setup(): Promise<Db> {
  const db = await openDatabase();
  await ensureDeviceId(db, () => 'device-1');
  const categories = createRepository(db, 'categories', fakeClock('2026-11-24T09:00:00.000Z').clock);
  for (const c of [category('food'), category('bakery', 'food'), category('gone')]) await categories.put(c);
  await categories.remove('gone');
  return db;
}

const at = (iso: string) => fakeClock(iso).clock;

describe('commitLimit', () => {
  it('creates a user limit for a live category, stamped', async () => {
    const db = await setup();

    const saved = await commitLimit(db, 'bakery', 25000, at('2026-11-24T10:00:00.000Z'), () => 'l1');

    expect(saved).toEqual({ id: 'l1', categoryId: 'bakery', amountCents: 25000, source: 'user', ...stamped('2026-11-24T10:00:00.000Z') });
    expect(await db.getAll('limits')).toEqual([saved]);
    db.close();
  });

  it('updates the category limit in place, and an assistant limit edited in the app becomes user', async () => {
    const db = await setup();
    await createRepository(db, 'limits', at('2026-11-24T10:00:00.000Z')).put(limit('l1', 'food', { source: 'assistant' }));

    const saved = await commitLimit(db, 'food', 40000, at('2026-11-24T11:00:00.000Z'), () => 'new');

    expect(saved).toEqual({ id: 'l1', categoryId: 'food', amountCents: 40000, source: 'user', ...stamped('2026-11-24T11:00:00.000Z') });
    expect(await db.count('limits')).toBe(1);
    db.close();
  });

  it('keeps one live limit per category: duplicates from sync become tombstones in the same stamp', async () => {
    const db = await setup();
    const limits = createRepository(db, 'limits', at('2026-11-24T10:00:00.000Z'));
    await limits.put(limit('l2', 'food'));
    await limits.put(limit('l1', 'food', { amountCents: 1 }));

    await commitLimit(db, 'food', 50000, at('2026-11-24T11:00:00.000Z'));

    expect(await limits.list()).toEqual([{ ...limit('l1', 'food', { amountCents: 50000 }), ...stamped('2026-11-24T11:00:00.000Z') }]);
    expect(await db.get('limits', 'l2')).toMatchObject({ deletedAt: '2026-11-24T11:00:00.000Z' });
    db.close();
  });

  it('clears the limit with null: the category has no limit, so no status', async () => {
    const db = await setup();
    await commitLimit(db, 'food', 40000, at('2026-11-24T10:00:00.000Z'), () => 'l1');

    expect(await commitLimit(db, 'food', null, at('2026-11-24T11:00:00.000Z'))).toBeUndefined();

    expect(await createRepository(db, 'limits').list()).toEqual([]);
    expect(await db.get('limits', 'l1')).toMatchObject({ deletedAt: '2026-11-24T11:00:00.000Z' });
    db.close();
  });

  it('clearing a category without a limit writes nothing, not even a stamp', async () => {
    const db = await setup();
    const before = await db.get('settings', 'lastStampAt');

    expect(await commitLimit(db, 'bakery', null, at('2026-11-24T11:00:00.000Z'))).toBeUndefined();

    expect(await db.count('limits')).toBe(0);
    expect(await db.get('settings', 'lastStampAt')).toEqual(before);
    db.close();
  });

  it.each([
    ['fractional cents', 'food', 100.5, 'Limit must be a non-negative integer number of cents (got 100.5)'],
    ['a negative amount', 'food', -1, 'Limit must be a non-negative integer number of cents (got -1)'],
    ['a deleted category', 'gone', 100, 'Category "gone" is not a live category'],
    ['an unknown category', 'nope', 100, 'Category "nope" is not a live category'],
  ])('rejects %s and writes nothing', async (_name, categoryId, amount, message) => {
    const db = await setup();
    const before = await db.get('settings', 'lastStampAt');

    await expect(commitLimit(db, categoryId, amount)).rejects.toThrow(message);

    expect(await db.count('limits')).toBe(0);
    expect(await db.get('settings', 'lastStampAt')).toEqual(before);
    db.close();
  });
});
