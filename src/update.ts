// 受控官方更新管线：恢复纯净 → 放行更新 → 等落位 → 重打补丁
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, detectAllMsixInstalls, detectInstall, toolDataDir } from './detect.ts';
import { getUpdatePolicyState, setUpdatesDisabled } from './policy.ts';
import { install, launch, makeBackup, restorePristine, uninstall as uninstallPatch, assessIonDist } from './patch.ts';
import { loadState, saveState } from './state.ts';
import { fail, fileExists, info, listClaudePids, LockFile, ok, run, startDetached, stopClaudeProcesses, warn, GREEN, DIM } from './util.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface UpdateOptions {
  lang: 'zh-CN' | 'zh-TW' | 'zh-HK';
  timeoutMin?: number;
  noRepPatch?: boolean;
  /** 绕过内置更新器：直接从官方更新源下载 MSIX 并原位安装 */
  direct?: boolean;
}

/**
 * 流程：
 *  1) 有补丁 → 恢复纯净（保证官方更新做差量部署时哈希全部对得上）
 *  2) 临时解除更新禁用策略
 *  3) 启动 Claude，等待其自动下载并部署新版本（轮询安装版本号）
 *  4) 新版本落位且 Claude 关闭后，验证纯净 → 重新打补丁 → 恢复禁用策略 → 重启
 */
export async function controlledUpdate(opts: UpdateOptions): Promise<void> {
  if (opts.direct) return directUpdate(opts);
  const timeoutMin = opts.timeoutMin ?? 20;
  const origPolicy = getUpdatePolicyState();
  const wasDisabled = origPolicy.registry === '0x1' || origPolicy.libraries.some((l) => l.disableAutoUpdates === true);

  const inst0 = detectInstall();
  if (!inst0) throw new Error('未检测到 Claude Desktop 安装');
  const state = loadState();

  // 1) 恢复纯净
  if (state && state.backups?.some((b) => b.version === inst0.version)) {
    info('步骤 1/5: 恢复纯净状态（为官方差量更新扫清哈希障碍）');
    if (listClaudePids().length > 0) await stopClaudeProcesses();
    const backup = state.backups.find((b) => b.version === inst0.version)!;
    restorePristine(inst0, backup);
    // 注意：不清 state，重打补丁还要用
  } else {
    info('步骤 1/5: 当前无补丁（或无备份），跳过恢复');
  }

  // 2) 解除策略
  info('步骤 2/5: 临时允许官方更新');
  try {
    setUpdatesDisabled(false);
  } catch (e) {
    warn(`策略解除失败（继续尝试）: ${(e as Error).message}`);
  }

  // 3) 启动并等待版本变化
  info('步骤 3/5: 启动 Claude，等待官方更新部署（最长 ' + timeoutMin + ' 分钟）...');
  const before = detectAllMsixInstalls().map((i) => i.version);
  launch(inst0);
  const deadline = Date.now() + timeoutMin * 60_000;
  let newVersion: string | undefined;
  while (Date.now() < deadline) {
    await sleep(10_000);
    const now = detectAllMsixInstalls().map((i) => i.version);
    const added = now.find((v) => !before.includes(v));
    if (added) {
      newVersion = added;
      info(`  检测到新版本 ${added} 已部署`);
      break;
    }
    if (listClaudePids().length === 0) {
      // 应用自己退出（可能更新已暂存待注册）
      const again = detectAllMsixInstalls().map((i) => i.version);
      const added2 = again.find((v) => !before.includes(v));
      if (added2) {
        newVersion = added2;
        info(`  检测到新版本 ${added2} 已部署（应用已退出）`);
        break;
      }
      // 也许没有可用更新 —— 提示后继续等一小会
      info('  Claude 已退出且未见新版本部署（可能当前已是最新版）');
      await sleep(30_000);
      const added3 = detectAllMsixInstalls().map((i) => i.version).find((v) => !before.includes(v));
      if (added3) {
        newVersion = added3;
        break;
      }
      break;
    }
  }

  if (!newVersion) {
    warn('未见官方更新部署。恢复禁用更新策略。');
    if (wasDisabled) setUpdatesDisabled(true);
    // 若之前有补丁，恢复补丁
    const st2 = loadState();
    const inst2 = detectInstall();
    if (st2 && inst2 && st2.backups?.some((b) => b.version === inst2.version)) {
      await install({ lang: opts.lang, yes: true });
    }
    return;
  }

  // 4) 等注册收尾 → 停 Claude → 验证
  info('步骤 4/5: 等待部署注册收尾 ...');
  await sleep(20_000);
  if (listClaudePids().length > 0) await stopClaudeProcesses();
  await sleep(5_000);
  const instNew = detectInstall();
  if (!instNew || instNew.version !== newVersion) throw new Error(`新版本 ${newVersion} 检测异常`);
  const st = assessIonDist(instNew, opts.lang);
  if (!st.parseable) {
    fail(`新版本 ion-dist.asar 仍异常: ${st.error}`);
    if (wasDisabled) setUpdatesDisabled(true);
    throw new Error('官方更新后文件异常，请重启一次 Claude 让其自检，或运行 cdzh repair');
  }
  // 新版本首次备份
  makeBackup(instNew);

  // 5) 重打补丁 + 恢复策略
  if (!opts.noRepPatch) {
    info('步骤 5/5: 为新版本重打补丁 ...');
    await install({ lang: opts.lang, yes: true });
  }
  if (wasDisabled) setUpdatesDisabled(true);
  ok(`受控更新完成: v${newVersion}${opts.noRepPatch ? '' : ' + 补丁'}`);
  if (listClaudePids().length === 0) {
    const instFinal = detectInstall();
    if (instFinal) launch(instFinal);
  }
}

// ---- 直装更新：内置更新器被网络/策略挡住时，直接从官方更新源下载 MSIX 安装 ----

export interface FeedRelease {
  version: string;
  url: string;
  sha256: string;
  size?: number;
}

/** 从更新源响应里挑出比 current 更高的版本（只认 https + .msix + 带 sha256 的条目）。 */
export function pickNewerRelease(
  releases: Array<{
    version?: string;
    updateTo?: { version?: string; url?: string; sha256?: string; size?: number };
  }>,
  current: string,
): FeedRelease | undefined {
  const cands: FeedRelease[] = [];
  for (const r of releases) {
    const u = r.updateTo;
    const version = u?.version ?? r.version;
    if (!version || !u?.url || !u.sha256) continue;
    if (!/^https:\/\//i.test(u.url) || !/\.msix(\?|$)/i.test(u.url)) continue;
    if (compareVersions(version, current) <= 0) continue;
    cands.push({
      version,
      url: u.url,
      sha256: u.sha256.toLowerCase(),
      ...(typeof u.size === 'number' ? { size: u.size } : {}),
    });
  }
  cands.sort((a, b) => compareVersions(b.version, a.version));
  return cands[0];
}

/** 与官方更新器一致的稳定 device_id（用于灰度分桶），存在工具数据目录。 */
function stableDeviceId(): string {
  const p = path.join(toolDataDir(), 'device-id.txt');
  try {
    const v = fs.readFileSync(p, 'utf8').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v;
  } catch {
    /* 首次运行 */
  }
  const v = crypto.randomUUID();
  fs.mkdirSync(toolDataDir(), { recursive: true });
  fs.writeFileSync(p, `${v}\n`, 'utf8');
  return v;
}

async function fetchLatestRelease(current: string): Promise<FeedRelease | undefined> {
  const q = new URLSearchParams({ device_id: stableDeviceId(), version: current, os_version: os.release() });
  const url = `https://api.anthropic.com/api/desktop/win32/x64/msix/update?${q.toString()}`;
  info('查询官方更新源 ...');
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'claude-zh-guard' }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(`更新源不可达: ${(e as Error).message}（检查代理/网络后重试）`);
  }
  if (!res.ok) {
    throw new Error(`更新源返回 HTTP ${res.status}${res.status === 403 ? '（代理出口 IP 可能在受限地区，换节点重试）' : ''}`);
  }
  const body = (await res.json()) as {
    releases?: Array<{ version?: string; updateTo?: { version?: string; url?: string; sha256?: string; size?: number } }>;
  };
  return pickNewerRelease(body.releases ?? [], current);
}

function sha256File(p: string): string {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(8 * 1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** 下载 MSIX，支持断点续传，完成后校验 sha256。 */
async function downloadRelease(rel: FeedRelease, dest: string): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let have = 0;
  try {
    have = fs.statSync(dest).size;
  } catch {
    /* 新文件 */
  }
  if (have > 0 && rel.size && have === rel.size) {
    if (sha256File(dest) === rel.sha256) {
      ok('复用已下载的安装包（sha256 校验通过）');
      return;
    }
    warn('已下载文件校验失败，重新下载');
    have = 0;
  } else if (rel.size && have > rel.size) {
    have = 0;
  }
  const headers: Record<string, string> = { 'user-agent': 'claude-zh-guard' };
  if (have > 0) headers.range = `bytes=${have}-`;
  const res = await fetch(rel.url, { headers });
  if (!res.ok && res.status !== 206) throw new Error(`下载失败: HTTP ${res.status}`);
  if (have > 0 && res.status === 200) have = 0; // 服务器不支持续传，从头下载
  if (!res.body) throw new Error('下载响应没有内容');
  const total = rel.size ?? (Number(res.headers.get('content-length') ?? 0) + have || 0);
  info(
    `下载 ${rel.url.split('/').pop()}（${total ? `${(total / 1048576).toFixed(0)} MB` : '大小未知'}${have ? `，从 ${(have / 1048576).toFixed(0)} MB 续传` : ''}）...`,
  );
  const out = fs.createWriteStream(dest, { flags: have > 0 ? 'a' : 'w' });
  const reader = res.body.getReader();
  let got = have;
  let lastPct = -1;
  const startedAt = Date.now();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && !out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
      got += value?.length ?? 0;
      if (total > 0) {
        const pct = Math.floor((got / total) * 100);
        if (pct >= lastPct + 5) {
          lastPct = pct;
          const sec = Math.max((Date.now() - startedAt) / 1000, 1);
          info(`  ${pct}%  ${(got / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB  ${(got / 1048576 / sec).toFixed(1)} MB/s`);
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve());
      out.on('error', reject);
    });
  } catch (e) {
    out.destroy();
    try {
      await reader.cancel();
    } catch {
      /* 忽略取消失败 */
    }
    throw e;
  }
  const size = fs.statSync(dest).size;
  if (rel.size && size !== rel.size) throw new Error(`下载不完整: ${size}/${rel.size} 字节（可重试续传）`);
  const hash = sha256File(dest);
  if (hash !== rel.sha256) {
    fs.rmSync(dest, { force: true });
    throw new Error(`sha256 校验失败（期望 ${rel.sha256.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…），已删除损坏文件`);
  }
  ok('sha256 校验通过');
}

/** 校验 MSIX 的 Authenticode 签名：必须有效且发布者为 Anthropic。 */
function verifyAuthenticode(msixPath: string): void {
  const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const ps = `$s = Get-AuthenticodeSignature -FilePath ${psq(msixPath)}; Write-Output ('STATUS=' + $s.Status); Write-Output ('SUBJECT=' + $s.SignerCertificate.Subject)`;
  let out: string;
  try {
    out = run('powershell', ['-NoProfile', '-Command', ps], { timeoutMs: 120_000, quiet: true });
  } catch (e) {
    throw new Error(`无法校验安装包签名: ${(e as Error).message}`);
  }
  const status = (/STATUS=(.+)/.exec(out)?.[1] ?? '').trim();
  const subject = (/SUBJECT=(.+)/.exec(out)?.[1] ?? '').trim();
  if (status !== 'Valid') throw new Error(`安装包签名无效（${status || '未知'}）`);
  if (!/Anthropic/i.test(subject)) throw new Error(`安装包发布者不是 Anthropic（${subject || '未知'}）`);
  ok('签名校验通过（Anthropic, PBC）');
}

/** 原位安装 MSIX（同发布者升级不需要管理员），顺带停/启 CoworkVMService。 */
function addAppxPackage(msixPath: string): void {
  const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `Stop-Service CoworkVMService -Force -ErrorAction SilentlyContinue`,
    `try { Add-AppxPackage -Path ${psq(msixPath)} -ErrorAction Stop } finally { Start-Service CoworkVMService -ErrorAction SilentlyContinue }`,
  ].join('; ');
  try {
    run('powershell', ['-NoProfile', '-Command', ps], { timeoutMs: 15 * 60_000 });
  } catch (e) {
    const msg = (e as Error).message;
    throw new Error(`安装 MSIX 失败: ${msg}${/0x80073D02|in use|占用/.test(msg) ? '（文件仍被占用，请退出 Claude 后重试）' : ''}`);
  }
}

/** `update --direct`：查更新源 → 下载校验 → 退出 Claude → 原位安装 → 备份 → 重打补丁。 */
export async function directUpdate(opts: UpdateOptions): Promise<void> {
  const inst0 = detectInstall();
  if (!inst0) throw new Error('未检测到 Claude Desktop 安装');
  const rel = await fetchLatestRelease(inst0.version);
  if (!rel) {
    ok(`当前 v${inst0.version} 已是官方最新版`);
    return;
  }
  info(`发现新版本 v${rel.version}（当前 v${inst0.version}），开始直装`);

  // 与 Autopilot 互斥：安装后到打补丁之间，巡检任务可能抢跑
  const lock = new LockFile(path.join(toolDataDir(), 'autopilot.lock'));
  if (!lock.acquire()) throw new Error('Autopilot 正在巡检，请 1 分钟后再试');
  try {
    const dest = path.join(toolDataDir(), 'downloads', rel.version, `Claude-${rel.version}.msix`);
    await downloadRelease(rel, dest);
    verifyAuthenticode(dest);

    const state = loadState();
    if (listClaudePids().length > 0) {
      info('关闭 Claude ...');
      await stopClaudeProcesses();
    }
    // 已打补丁 → 先恢复纯净，避免原位升级时文件被占用/哈希对不上
    const backup = state?.backups?.find((b) => b.version === inst0.version);
    if (backup) {
      info(`恢复 v${inst0.version} 纯净状态 ...`);
      try {
        restorePristine(inst0, backup);
      } catch (e) {
        warn(`恢复纯净失败（继续升级）: ${(e as Error).message}`);
      }
    }
    info('安装官方 MSIX ...');
    addAppxPackage(dest);
    let instNew = detectInstall();
    for (let i = 0; i < 60 && (!instNew || compareVersions(instNew.version, rel.version) < 0); i++) {
      await sleep(2000);
      instNew = detectInstall();
    }
    if (!instNew || compareVersions(instNew.version, rel.version) < 0) {
      throw new Error(`安装后检测不到 v${rel.version}（当前 ${instNew?.version ?? '无'}）`);
    }
    ok(`已升级到 v${instNew.version}`);
    makeBackup(instNew);
    try {
      await install({ lang: opts.lang, yes: true });
      ok(`汉化补丁已重打（v${instNew.version}）`);
    } catch (e) {
      warn(`汉化失败: ${(e as Error).message}`);
      info('已升级为官方纯净版；可运行 cdzh --elevate install 重试，或等 Autopilot 自动补丁');
    }
    if (listClaudePids().length === 0) launch(instNew);
  } catch (e) {
    // 升级/打补丁中途失败：把当前注册的版本重新拉起来，别让用户面对一个关着的应用
    const cur = detectInstall();
    if (cur && listClaudePids().length === 0) {
      try {
        launch(cur);
      } catch {
        /* 忽略启动失败 */
      }
    }
    throw e;
  } finally {
    lock.release();
  }
}

/** repair：损坏自愈入口。 */
export async function repair(lang: 'zh-CN' | 'zh-TW' | 'zh-HK'): Promise<void> {
  const inst = detectInstall();
  if (!inst) throw new Error('未检测到 Claude Desktop 安装');
  const state = loadState();
  const st = assessIonDist(inst, lang);

  if (st.parseable) {
    if (st.zhInHeader || st.anchorHasLang) {
      ok('asar 正常且补丁完好，无需修复');
      return;
    }
    // 未打补丁但正常 → 视为官方更新后的新版本，直接重打
    if (state) {
      info(`检测到版本已变为 v${inst.version}（记录为 v${state.claudeVersion}），重打补丁 ...`);
      await install({ lang, yes: true });
      return;
    }
    info('asar 正常且无补丁，无需修复（如需安装请运行 install）');
    return;
  }

  // 损坏路径
  fail(`ion-dist.asar 损坏: ${st.error}`);
  const backup = state?.backups?.find((b) => b.version === inst.version);
  if (backup) {
    info(`使用 v${inst.version} 备份修复并重打补丁 ...`);
    if (listClaudePids().length > 0) await stopClaudeProcesses();
    restorePristine(inst, backup);
    await install({ lang, yes: true });
    return;
  }
  throw new Error(`无 v${inst.version} 备份。请运行 cdzh update（恢复旧版→官方更新→重打补丁），或手动重装 Claude。`);
}

void fileExists;
void run;
void saveState;
void DIM;
