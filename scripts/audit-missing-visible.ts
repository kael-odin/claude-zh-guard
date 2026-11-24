// 列出指定 asar 中“看起来像用户文案”的未翻译键
// 默认优先用当前版本的纯净备份（已打补丁的 asar 里 defaultMessage 已是中文，审计会失真）；
// 可用 CDZH_SOURCE_ION 指定源 asar。
import fs from 'node:fs';
import path from 'node:path';
import { detectInstall } from '../src/detect.ts';
import { getFileNode, listFiles, parseAsar, readFile, readFileNode } from '../src/asar.ts';
import { buildGatedContext } from '../src/patch.ts';
import { loadState } from '../src/state.ts';

const inst = detectInstall()!;
const state = loadState();
const backup = state?.backups?.find((b) => b.version === inst.version);
const pristine = backup ? path.join(backup.dir, 'ion-dist.asar') : undefined;
const source =
  process.env.CDZH_SOURCE_ION ?? (pristine && fs.existsSync(pristine) ? pristine : inst.ionDistPath);
const pa = parseAsar(source);
const enData = readFile(pa, 'i18n/en-US.json');
const en = JSON.parse(enData.toString('utf8')) as Record<string, string>;
const dictRaw = fs.readFileSync('assets/dict/frontend-zh-CN.json');
const dict = JSON.parse(dictRaw.toString('utf8')) as Record<string, string>;
// 人工补充的前端词条（按 id 覆盖，与上游词典分开存放）
const extraPath = 'assets/dict/frontend-extra-zh-CN.json';
if (fs.existsSync(extraPath)) {
  Object.assign(dict, JSON.parse(fs.readFileSync(extraPath, 'utf8')) as Record<string, string>);
}
const dynNode = getFileNode(pa, 'i18n/dynamic/en-US.json');
const ctx = buildGatedContext(enData, dynNode ? readFileNode(pa, dynNode) : undefined, dictRaw, 'zh-CN');

const idToMsg = new Map<string, { msg: string; file: string }>();
const put = (id: string, raw: string, file: string) => {
  if (idToMsg.has(id)) return;
  let msg = raw;
  try {
    msg = JSON.parse(`"${raw}"`) as string;
  } catch {
    /* keep */
  }
  idToMsg.set(id, { msg, file });
};
for (const f of listFiles(pa.tree).filter((x) => x.startsWith('assets/') && x.endsWith('.js'))) {
  const n = getFileNode(pa, f);
  if (!n || n.size > 25 * 1024 * 1024) continue;
  const t = readFileNode(pa, n).toString('utf8');
  // 只认同一对象内相邻的 id 与 defaultMessage（两种书写顺序都覆盖），
  // 避免把相邻对象的 id 错配到当前文案。
  for (const mm of t.matchAll(/defaultMessage:"((?:[^"\\]|\\.)*)",id:"([^"]+)"/g)) put(mm[2]!, mm[1]!, f);
  for (const mm of t.matchAll(/id:"([^"]+)",defaultMessage:"((?:[^"\\]|\\.)*)"/g)) put(mm[1]!, mm[2]!, f);
}

const missing = Object.keys(en).filter((k) => dict[k] === undefined);
const rows = missing.map((k) => ({
  k,
  msg: idToMsg.get(k)?.msg ?? en[k]!,
  has: !!idToMsg.get(k),
  file: idToMsg.get(k)?.file ?? '',
}));
const visible = rows.filter(
  (r) =>
    r.has &&
    typeof r.msg === 'string' &&
    r.msg.length >= 4 &&
    r.msg.length <= 90 &&
    /[A-Za-z]/.test(r.msg) &&
    !/^[A-Z0-9 _\-/.:+]+$/.test(r.msg) &&
    !/https?:|\/\/|\b[a-z_]+\.[a-z]{2,4}\b/i.test(r.msg),
);
console.log('source', source);
console.log('missing', missing.length, 'with JS literal', rows.filter((r) => r.has).length, 'visible-ish', visible.length);
const covered = visible.filter((r) => ctx.englishToZh.has(r.msg));
const uncovered = visible.filter((r) => !ctx.englishToZh.has(r.msg));
console.log('visible covered by defaultMessage map', covered.length, 'uncovered', uncovered.length);
console.log('--- uncovered visible ---');
uncovered.sort((a, b) => a.msg.length - b.msg.length);
for (const r of uncovered.slice(0, 120)) console.log(`${r.k}\t${JSON.stringify(r.msg)}\t${r.file}`);
