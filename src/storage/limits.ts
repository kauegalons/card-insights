/** Monthly limits per category (spec v1 §2 and §6, T11): at most one live limit per category. */
import type { Limit } from '../domain/limit';
import { abortWith, isLive, runInTransaction, systemClock, type Clock, type Db, type Stored } from './db';
import { nextStamp } from './stamp';

/**
 * Sets category `categoryId`'s monthly limit to `amountCents` as the user's (an `assistant` limit edited here becomes
 * `user`), or clears it with `null`, in one IndexedDB transaction with one stamp. Updates the live limit in place
 * (the first by id) and tombstones any other live limit of the category (duplicates from sync), so one stays.
 * Throws and writes nothing on an amount that isn't whole cents ≥ 0 or a category that isn't live; clearing a
 * category without a limit writes nothing. Returns the saved limit, or undefined when cleared.
 */
export async function commitLimit(
  db: Db,
  categoryId: string,
  amountCents: number | null,
  clock: Clock = systemClock,
  newId: () => string = () => crypto.randomUUID(),
): Promise<Stored<Limit> | undefined> {
  if (amountCents !== null && !(Number.isSafeInteger(amountCents) && amountCents >= 0)) {
    throw new Error(`Limit must be a non-negative integer number of cents (got ${amountCents})`);
  }
  const tx = db.transaction(['categories', 'limits', 'settings'], 'readwrite');
  const limits = tx.objectStore('limits');
  const [category, stored] = await Promise.all([tx.objectStore('categories').get(categoryId), limits.index('categoryId').getAll(categoryId)]);
  if (category === undefined || !isLive(category)) return abortWith(tx, new Error(`Category ${JSON.stringify(categoryId)} is not a live category`));
  const live = stored.filter(isLive).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const kept = amountCents === null ? undefined : live[0];
  const dropped = live.filter((l) => l !== kept);
  if (amountCents === null && dropped.length === 0) {
    await tx.done;
    return undefined;
  }
  const stamp = await nextStamp(tx.objectStore('settings'), clock);
  const saved = amountCents === null ? undefined : { id: kept?.id ?? newId(), categoryId, amountCents, source: 'user' as const, ...stamp };
  await runInTransaction(tx, [
    ...(saved === undefined ? [] : [() => limits.put(saved)]),
    ...dropped.map((l) => () => limits.put({ ...l, ...stamp, deletedAt: stamp.updatedAt })),
  ]);
  return saved;
}
