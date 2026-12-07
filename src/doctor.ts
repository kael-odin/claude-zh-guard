// doctor：只读体检。repair 场景由 patch/cli 组合完成
import fs from 'node:fs';
import path from 'node:path';
import { getFileNode, listFiles, parseAsar, readEmbeddedHeaderHash, readFileNode, sha256hex } from './asar.ts';
import { detectInstall, existingConfigLibraries, existingConfigPaths, toolDataDir, type ClaudeInstall } from './detect.ts';
import { findExeMarkers } from './exeinteg.ts';
import { getUpdatePolicyState } from './policy.ts';
import { backupDirFor, loadState } from './state.ts';
import { assessIonDist, catalogLooksChinese } from './patch.ts';
import { dirExists, fail, fileExists, fmtBytes, info, listClaudePids, ok, run, warn, YELLOW, GREEN, RED, DIM } from './util.ts';

export interface DoctorReport {
  install?: ClaudeInstall;
  lines: Array<{ level: 'ok' | 'warn' | 'fail' | 'info'; text: string }>;
  patched: boolean;
  healthy: boolean;
}

/** 读文件尾部若干字节（日志可能很大）。 */
function tailText(p: string, bytes: number): string {
  const fd = fs.openSync(p, 'r');
  try {
    const st = fs.fstatSync(fd);
    const len = Math.min(st.size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 从 Claude 主日志提取官方更新器状态：最近一次检查失败（403/超时）会让应用永远不更新，
 * 但补丁、哈希、备份全部正常，只体检本工具的 doctor 看不出问题。
 */
function readUpdaterStatus():
  | { at: string; error?: string; pendingRelease?: string; lastCheckAt?: string }
  | undefined {
  const cands = (process.env.LOCALAPPDATA ?? '')
    ? [
        path.join(process.env.LOCALAPPDATA!, 'Claude-3p', 'logs', 'main.log'),
        path.join(process.env.LOCALAPPDATA!, 'Claude', 'logs', 'main.log'),
      ]
    : [];
  const logPath = cands.find((p) => fileExists(p));
  if (!logPath) return undefined;
  let text: string;
  try {
    text = tailText(logPath, 512 * 1024);
  } catch {
    return undefined;
  }
  const lines = text.split(/\r?\n/).filter((l) => l.includes('[updater]'));
  if (lines.length === 0) return undefined;
  const stamp = (l: string): string => (/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(l) ?? []).slice(1).join(' ');
  let lastCheck: { at: string; idx: number } | undefined;
  const errors: Array<{ at: string; msg: string; idx: number }> = [];
  let pending: { at: string; name: string; idx: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.includes('[updater] Checking for updates')) lastCheck = { at: stamp(l), idx: i };
    const em = /\[updater\] Auto-update error: ([^\n]+)/.exec(l);
    if (em) errors.push({ at: stamp(l), msg: em[1]!.trim(), idx: i });
    const dm = /\[updater\] Update downloaded and ready to install \{ releaseName: '([^']+)' \}/.exec(l);
    if (dm) pending = { at: stamp(l), name: dm[1]!, idx: i };
  }
  // 只报告“最近一次检查之后”的错误/下载；更早的已被后续检查覆盖
  const afterCheck = (idx: number) => !lastCheck || idx > lastCheck.idx;
  const after = errors.filter((e) => afterCheck(e.idx));
  // 同一次失败会紧跟一条 "Invalid update or MSIX URL" 泛化错误，优先报根因（net::* / HTTP 状态码）
  const error = after.find((e) => /net::|Unexpected response status|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|CERT/.test(e.msg)) ?? after[0];
  const pendingRelease = pending && afterCheck(pending.idx) ? pending.name : undefined;
  return {
    at: error?.at ?? pending?.at ?? '',
    ...(error ? { error: error.msg.slice(0, 120) } : {}),
    ...(pendingRelease ? { pendingRelease } : {}),
    ...(lastCheck ? { lastCheckAt: lastCheck.at } : {}),
  };
}

export function doctor(lang = 'zh-CN'): DoctorReport {
  const lines: DoctorReport['lines'] = [];
  const add = (level: DoctorReport['lines'][number]['level'], text: string) => {
    lines.push({ level, text });
    const tag = level === 'ok' ? GREEN('✓') : level === 'warn' ? YELLOW('!') : level === 'fail' ? RED('✗') : DIM('·');
    console.log(tag, text);
  };

  const inst = detectInstall();
  if (!inst) {
    add('fail', '未检测到 Claude Desktop 安装');
    return { lines, patched: false, healthy: false };
  }
  add('ok', `安装: ${inst.kind} v${inst.version} — ${inst.resourcesDir}`);
  add('ok', `程序: ${inst.exePath}`);

  // 进程
  const pids = listClaudePids();
  add(pids.length ? 'info' : 'ok', pids.length ? `Claude 正在运行 (${pids.length} 个进程)` : 'Claude 未在运行');

  // ion-dist 状态
  const st = assessIonDist(inst, lang);
  if (!st.parseable) {
    add('fail', `ion-dist.asar: ${st.error} (${fmtBytes(st.size)})`);
  } else {
    add('ok', `ion-dist.asar: 可解析, ${fmtBytes(st.size)}, 头部哈希 ${st.headerHash!.slice(0, 12)}...`);
    // 结构校验
    const pa = parseAsar(inst.ionDistPath);
    const hasEn = !!getFileNode(pa, 'i18n/en-US.json');
    add(hasEn ? 'ok' : 'fail', `i18n/en-US.json ${hasEn ? '存在' : '缺失（结构异常）'}`);
    const files = listFiles(pa.tree);
    let total = 0;
    let maxEnd = 0;
    for (const f of files) {
      const n = getFileNode(pa, f)!;
      total += n.size;
      maxEnd = Math.max(maxEnd, Number(n.offset) + n.size);
    }
    const closed = pa.contentBase + maxEnd === pa.fileSize;
    add(closed ? 'ok' : 'fail', `偏移闭合校验 ${closed ? '通过' : `失败(contentBase=${pa.contentBase}, maxEnd=${maxEnd}, fileSize=${pa.fileSize})`}`);
    // 补丁状态
    const zhNode = getFileNode(pa, `i18n/${lang}.json`);
    const patchedState = st.anchorHasLang || (st.zhInHeader && st.enUsMerged);
    add(
      patchedState ? 'ok' : st.zhInHeader || st.anchorHasLang || st.enUsMerged ? 'warn' : 'info',
      `补丁状态: ${
        patchedState
          ? `已安装 (${lang} 白名单+词典+en-US 中文覆盖)`
          : st.zhInHeader || st.anchorHasLang || st.enUsMerged
            ? '部分（词库/白名单/en-US 覆盖不完整，建议重新 install）'
            : '未安装'
      }`,
    );
    if (zhNode) add('ok', `词典文件: i18n/${lang}.json (${fmtBytes(zhNode.size)})`);
    // 官方白名单锚点完整性
    if (st.anchorHits === 0 && !st.anchorHasLang) add('fail', '未找到官方语言白名单锚点（版本兼容性问题）');
  }

  // app.asar 主进程壳层词库（Claude 4.23118+）
  try {
    const appPa = parseAsar(inst.appAsarPath);
    const appEn = getFileNode(appPa, 'resources/i18n/en-US.json');
    if (appEn) {
      const merged = catalogLooksChinese(readFileNode(appPa, appEn));
      const zh = getFileNode(appPa, `resources/i18n/${lang}.json`);
      add(merged ? 'ok' : 'info', `主进程词库 en-US ${merged ? '已中文化' : '未中文化'}`);
      add(zh ? 'ok' : 'info', `主进程中文词库 resources/i18n/${lang}.json ${zh ? '存在' : '未安装'}`);
    } else {
      add('info', 'app.asar 无 resources/i18n（该版本可能不读取主进程壳层词库）');
    }
  } catch (e) {
    add('warn', `app.asar 读取失败: ${(e as Error).message}`);
  }

  // exe 内嵌哈希 vs 实际
  try {
    const markers = findExeMarkers(inst.exePath);
    const ionActual = st.parseable ? readEmbeddedHeaderHash(inst.ionDistPath) : undefined;
    const appActual = readEmbeddedHeaderHash(inst.appAsarPath);
    for (const m of markers) {
      const actual = m.asar === 'ion-dist.asar' ? ionActual : m.asar === 'app.asar' ? appActual : undefined;
      if (actual === undefined) {
        add('warn', `exe 内嵌 ${m.asar} 哈希无法比对`);
      } else if (actual === m.hash) {
        add('ok', `exe 内嵌 ${m.asar} 哈希与实际一致`);
      } else {
        const state = loadState();
        const expected = state?.ionDistPatchedHeaderHash;
        if (m.asar === 'ion-dist.asar' && expected === actual && expected === m.hash) {
          add('ok', `exe 内嵌 ion-dist 哈希 = 本工具补丁哈希 (一致)`);
        } else if (m.asar === 'ion-dist.asar' && !st.parseable) {
          add('fail', `exe 内嵌 ion-dist 哈希无法比对（asar 损坏）`);
        } else {
          add('warn', `exe 内嵌 ${m.asar} 哈希与实际不一致 (exe=${m.hash.slice(0, 10)}... 实际=${actual!.slice(0, 10)}...)`);
        }
      }
    }
    if (!markers.some((m) => m.asar === 'app.asar')) add('warn', 'exe 中未找到 app.asar 完整性条目');
  } catch (e) {
    add('fail', `exe 读取失败: ${(e as Error).message}`);
  }

  // state
  const state = loadState();
  if (state) {
    if (state.pending) add('warn', `存在未完成事务: ${state.pending}（建议运行 repair）`);
    add('info', `本工具安装记录: v${state.claudeVersion} ${state.lang} @ ${state.patchedAt || '(时间未知)'}`);
    add('info', `备份: ${state.backups.map((b) => `v${b.version}(${b.dir})`).join(', ') || '无'}`);
  } else {
    add('info', '本工具无安装记录（未打过补丁或由其他工具管理）');
  }

  // Autopilot 任务脚本路径：仓库移动后计划任务会静默失败，需要主动提醒
  const vbs = path.join(toolDataDir(), 'autopilot.vbs');
  if (fileExists(vbs)) {
    const m = /"([A-Za-z]:\\[^"]+?src\\cli\.ts)"/.exec(fs.readFileSync(vbs, 'utf8'));
    if (!m) add('warn', 'Autopilot 启动脚本格式异常，建议运行 cdzh autopilot install --elevate 重新注册');
    else if (!fileExists(m[1]!)) {
      add('warn', `Autopilot 指向已不存在的脚本: ${m[1]}（仓库移动过？运行 cdzh autopilot install --elevate 重新注册）`);
    } else add('ok', `Autopilot 启动脚本: ${m[1]}`);
  }

  // 备份有效性
  if (state) {
    for (const b of state.backups) {
      const p = path.join(b.dir, 'ion-dist.asar');
      if (!fileExists(p)) add('fail', `备份缺失: ${p}`);
      else {
        try {
          const h = sha256hex(fs.readFileSync(p));
          add(h === b.ionDistSha256 ? 'ok' : 'fail', `备份 v${b.version} ion-dist 校验${h === b.ionDistSha256 ? '通过' : '失败'}`);
        } catch (e) {
          add('fail', `备份读取失败: ${(e as Error).message}`);
        }
      }
      if (b.appAsarSha256) {
        const ap = path.join(b.dir, 'app.asar');
        try {
          const ah = fileExists(ap) ? sha256hex(fs.readFileSync(ap)) : '';
          add(ah === b.appAsarSha256 ? 'ok' : 'fail', `备份 v${b.version} app.asar 校验${ah === b.appAsarSha256 ? '通过' : '失败'}`);
        } catch {
          add('fail', `备份 v${b.version} app.asar 读取失败`);
        }
      }
    }
  } else if (dirExists(backupDirFor('x').replace(/[/\\]x$/, ''))) {
    info('存在孤立备份目录（无状态引用）');
  }

  // config locale
  const configs = existingConfigPaths(inst.packageFamily);
  for (const c of configs) {
    try {
      const cfg = JSON.parse(fs.readFileSync(c, 'utf8')) as Record<string, unknown>;
      add('info', `config: ${c} → locale=${String(cfg['locale'])}`);
    } catch {
      add('warn', `config 无法解析: ${c}`);
    }
  }

  // 更新策略
  const pol = getUpdatePolicyState();
  add('info', `更新策略: 注册表 disableAutoUpdates=${pol.registry ?? '(未设置)'}${pol.libraries.map((l) => `, configLibrary=${String(l.disableAutoUpdates)}`).join('')}`);

  // 官方更新器最近一次检查：更新源不可达（403/超时）时，doctor 以往仍全绿，这里显式报出来
  const updater = readUpdaterStatus();
  if (updater) {
    if (updater.error) {
      add('warn', `官方更新检查失败 (${updater.at}): ${updater.error} — 更新源可能不可达，Claude 无法自动更新`);
    } else if (updater.pendingRelease) {
      add('warn', `官方更新已下载待安装: ${updater.pendingRelease}（重启 Claude 后自动生效）`);
    } else if (updater.lastCheckAt) {
      add('ok', `官方更新检查正常 (最近一次 ${updater.lastCheckAt})`);
    }
  } else {
    add('info', '未找到 Claude 更新器日志（不影响使用）');
  }

  // 挂起的官方更新（近 48h AppX 部署事件）
  try {
    const out = run('wevtutil', ['qe', 'Microsoft-Windows-AppXDeploymentServer/Operational', '/q', '*[System[(EventID=603 or EventID=855)]]', '/c', '8', '/rd', 'true', '/f', 'text'], { quiet: true });
    const claudeEvents = out.split(/\r?\n\r?\n/).filter((blk) => /Claude_\d/.test(blk));
    if (claudeEvents.length > 0) {
      add('warn', `近期有 ${claudeEvents.length} 条 Claude MSIX 部署事件（若刚更新属正常）`);
    } else {
      add('ok', '近期无挂起的 Claude MSIX 部署事件');
    }
  } catch {
    add('info', '无法读取 AppX 部署事件日志（不影响使用）');
  }

  const patched = st.parseable && (st.anchorHasLang || st.zhInHeader || st.enUsMerged);
  const healthy = lines.filter((l) => l.level === 'fail').length === 0;
  return { install: inst, lines, patched, healthy };
}
