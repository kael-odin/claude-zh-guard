// 备份管理：查看体积 / 只保留最近 N 个版本
import fs from 'node:fs';
import path from 'node:path';
import { compareVersions, detectInstall } from './detect.ts';
import { loadState, saveState, type BackupInfo } from './state.ts';
import { fmtBytes, info, ok, warn } from './util.ts';

function dirSize(p: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(p, e.name);
    if (e.isDirectory()) total += dirSize(full);
    else {
      try {
        total += fs.statSync(full).size;
      } catch {
        /* 忽略单个文件失败 */
      }
    }
  }
  return total;
}

/** 保留最近 keep 个版本 + 当前安装版本，其余列入清理。 */
export function planBackupPrune(
  backups: BackupInfo[],
  installedVersion: string | undefined,
  keep: number,
): { kept: BackupInfo[]; pruned: BackupInfo[] } {
  const sorted = [...backups].sort((a, b) => compareVersions(b.version, a.version));
  const kept: BackupInfo[] = [];
  const pruned: BackupInfo[] = [];
  sorted.forEach((b, i) => {
    if (i < keep || b.version === installedVersion) kept.push(b);
    else pruned.push(b);
  });
  return { kept, pruned };
}

export function backupsStatus(): void {
  const state = loadState();
  if (!state) {
    warn('本工具无安装记录，没有备份');
    return;
  }
  const inst = detectInstall();
  let total = 0;
  const list = [...state.backups].sort((a, b) => compareVersions(b.version, a.version));
  for (const b of list) {
    const size = dirSize(b.dir);
    total += size;
    const cur = inst && inst.version === b.version ? '  ← 当前版本' : '';
    info(`v${b.version}  ${fmtBytes(size)}  ${b.dir}${cur}`);
  }
  ok(`共 ${list.length} 个版本备份，合计 ${fmtBytes(total)}`);
}

export function pruneBackups(opts: { keep?: number; dryRun?: boolean } = {}): void {
  const raw = Number(opts.keep ?? 3);
  const keep = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 3;
  const state = loadState();
  if (!state) {
    warn('本工具无安装记录，没有可清理的备份');
    return;
  }
  const inst = detectInstall();
  const { kept, pruned } = planBackupPrune(state.backups ?? [], inst?.version, keep);
  if (pruned.length === 0) {
    ok(`无需清理：${kept.length} 个版本备份都在保留范围内（保留最近 ${keep} 个 + 当前版本）`);
    return;
  }
  let freed = 0;
  let removed = 0;
  for (const b of pruned) {
    const size = dirSize(b.dir);
    if (opts.dryRun) {
      info(`将删除 v${b.version}（${fmtBytes(size)}）`);
      freed += size;
      removed++;
      continue;
    }
    try {
      fs.rmSync(b.dir, { recursive: true, force: true });
      freed += size;
      removed++;
      state.backups = (state.backups ?? []).filter((x) => x.version !== b.version);
      saveState(state);
      info(`已删除 v${b.version}（${fmtBytes(size)}）`);
    } catch (e) {
      warn(`删除 v${b.version} 失败: ${(e as Error).message}`);
    }
  }
  const verb = opts.dryRun ? '可清理' : '已清理';
  ok(
    `${verb} ${removed} 个旧版本，${opts.dryRun ? '可释放' : '释放'} ${fmtBytes(freed)}；保留 ${kept
      .map((b) => `v${b.version}`)
      .join(', ')}`,
  );
  if (opts.dryRun) info('未删除任何文件；去掉 --dry-run 执行清理');
}
