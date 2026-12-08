import {afterEach, describe, expect, it} from 'vitest';

import {
  lifecycleScheduleId,
  readLifecycleDays,
  retentionPurgeAuthorized,
} from './lifecycle.js';

const DEFAULTS = {content: 90, activity: 365, logs: 30, metrics: 90, backups: 35, support: 7};

afterEach(() => {
  for (const name of [
    'TREE_CONTENT_RETENTION_DAYS', 'TREE_ACTIVITY_RETENTION_DAYS',
    'TREE_LOG_RETENTION_DAYS', 'TREE_METRICS_RETENTION_DAYS',
    'TREE_BACKUP_RETENTION_DAYS', 'TREE_SUPPORT_RETENTION_DAYS',
    'TREE_RETENTION_PURGE_ENABLED', 'TREE_RETENTION_SIGNOFF',
  ]) delete process.env[name];
});

describe('finite lifecycle schedules', () => {
  it('uses every finite default and computes the written approval identifier', () => {
    expect(readLifecycleDays({})).toEqual(DEFAULTS);
    expect(lifecycleScheduleId(DEFAULTS)).toBe('tree-v1:90:365:30:90:35:7');
  });

  it('reads independent bounded overrides', () => {
    expect(readLifecycleDays({
      TREE_CONTENT_RETENTION_DAYS: '1', TREE_ACTIVITY_RETENTION_DAYS: '3650',
      TREE_LOG_RETENTION_DAYS: '90', TREE_METRICS_RETENTION_DAYS: '365',
      TREE_BACKUP_RETENTION_DAYS: '90', TREE_SUPPORT_RETENTION_DAYS: '30',
    })).toEqual({content: 1, activity: 3650, logs: 90, metrics: 365, backups: 90, support: 30});
  });

  it.each([
    ['TREE_CONTENT_RETENTION_DAYS', '0'], ['TREE_CONTENT_RETENTION_DAYS', '366'],
    ['TREE_ACTIVITY_RETENTION_DAYS', '3651'], ['TREE_LOG_RETENTION_DAYS', '91'],
    ['TREE_METRICS_RETENTION_DAYS', '366'], ['TREE_BACKUP_RETENTION_DAYS', '91'],
    ['TREE_SUPPORT_RETENTION_DAYS', '31'], ['TREE_SUPPORT_RETENTION_DAYS', '1.5'],
    ['TREE_SUPPORT_RETENTION_DAYS', 'seven'],
  ])('rejects %s=%s outside the schedule', (name, value) => {
    expect(() => readLifecycleDays({[name]: value})).toThrow(/positive integer|must not exceed/);
  });

  it('requires both the purge flag and the exact written schedule sign-off', () => {
    expect(retentionPurgeAuthorized({}, DEFAULTS)).toBe(false);
    expect(retentionPurgeAuthorized({TREE_RETENTION_PURGE_ENABLED: 'true'}, DEFAULTS)).toBe(false);
    expect(retentionPurgeAuthorized({TREE_RETENTION_SIGNOFF: 'tree-v1:90:365:30:90:35:7'}, DEFAULTS)).toBe(false);
    expect(retentionPurgeAuthorized({
      TREE_RETENTION_PURGE_ENABLED: 'true', TREE_RETENTION_SIGNOFF: 'wrong-approval',
    }, DEFAULTS)).toBe(false);
    expect(retentionPurgeAuthorized({
      TREE_RETENTION_PURGE_ENABLED: 'true', TREE_RETENTION_SIGNOFF: 'tree-v1:90:365:30:90:35:7',
    }, DEFAULTS)).toBe(true);
  });
});
