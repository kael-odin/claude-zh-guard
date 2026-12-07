// backups prune：保留策略（纯函数）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBackupPrune } from '../src/backups.ts';
import type { BackupInfo } from '../src/state.ts';

const mk = (version: string): BackupInfo =>
  ({ version, dir: `/tmp/backups/${version}`, ionDistSha256: '', ionDistHeaderHash: '', exeSha256: '', exeMarkers: [], createdAt: '' }) as BackupInfo;

test('planBackupPrune: 保留最近 N 个 + 当前版本，其余清理', () => {
  const backups = ['4.29.0.0', '5.1.0.0', '6.0.0.0', '6.1.0.0', '18.0.0.0'].map(mk);
  const { kept, pruned } = planBackupPrune(backups, '5.1.0.0', 2);
  assert.deepEqual(kept.map((b) => b.version).sort(), ['18.0.0.0', '5.1.0.0', '6.1.0.0'].sort());
  assert.deepEqual(pruned.map((b) => b.version).sort(), ['4.29.0.0', '6.0.0.0'].sort());
});

test('planBackupPrune: keep 大于总数时全部保留', () => {
  const backups = ['6.0.0.0', '18.0.0.0'].map(mk);
  const { kept, pruned } = planBackupPrune(backups, '18.0.0.0', 10);
  assert.equal(kept.length, 2);
  assert.equal(pruned.length, 0);
});

test('planBackupPrune: 当前版本不在备份列表时只按 keep 保留', () => {
  const backups = ['6.0.0.0', '18.0.0.0'].map(mk);
  const { kept, pruned } = planBackupPrune(backups, '19.0.0.0', 1);
  assert.deepEqual(kept.map((b) => b.version), ['18.0.0.0']);
  assert.deepEqual(pruned.map((b) => b.version), ['6.0.0.0']);
});
