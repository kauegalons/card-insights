import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/db';
import { DEFAULT_THRESHOLDS } from '../../src/analysis/budget';
import { ensureDeviceId, getSetting, setSetting } from '../../src/storage/settings';
import './helpers';

describe('settings', () => {
  it('saves a budget split and thresholds, and rejects invalid ones with a clear error, writing nothing', async () => {
    const db = await openDatabase();
    await setSetting(db, 'budgetSplit', { needs: 60, wants: 25, savings: 15 });
    await setSetting(db, 'thresholds', { ...DEFAULT_THRESHOLDS, warnPercent: 70 });

    await expect(setSetting(db, 'budgetSplit', { needs: 50, wants: 30, savings: 30 })).rejects.toThrow('Budget split must sum to 100 (got 50 + 30 + 30 = 110)');
    await expect(setSetting(db, 'thresholds', { ...DEFAULT_THRESHOLDS, warnPercent: 120 })).rejects.toThrow('0 < warnPercent ≤ overPercent');
    await expect(setSetting(db, 'monthlyIncomeCents', 10.5)).rejects.toThrow('monthlyIncomeCents');

    expect(await getSetting(db, 'budgetSplit')).toEqual({ needs: 60, wants: 25, savings: 15 });
    expect(await getSetting(db, 'thresholds')).toEqual({ ...DEFAULT_THRESHOLDS, warnPercent: 70 });
    expect(await getSetting(db, 'monthlyIncomeCents')).toBeUndefined();
    db.close();
  });

  it('returns undefined for a setting never written, then the value written', async () => {
    const db = await openDatabase();
    expect(await getSetting(db, 'monthlyIncomeCents')).toBeUndefined();

    await setSetting(db, 'monthlyIncomeCents', 850000);

    expect(await getSetting(db, 'monthlyIncomeCents')).toBe(850000);
    db.close();
  });

  it('creates the deviceId once and keeps it on later calls', async () => {
    const db = await openDatabase();
    const ids = ['device-1', 'device-2'];
    const newId = () => ids.shift() ?? 'unexpected';

    expect(await ensureDeviceId(db, newId)).toBe('device-1');
    expect(await ensureDeviceId(db, newId)).toBe('device-1');
    expect(await getSetting(db, 'deviceId')).toBe('device-1');
    db.close();
  });

  it('creates a random UUID deviceId by default', async () => {
    const db = await openDatabase();
    expect(await ensureDeviceId(db)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    db.close();
  });
});
