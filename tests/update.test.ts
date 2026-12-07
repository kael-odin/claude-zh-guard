// update --direct：更新源响应解析与版本挑选（纯函数）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickNewerRelease } from '../src/update.ts';

const sha = (c: string) => c.repeat(64);

test('pickNewerRelease: 只挑比当前版本高的 .msix 条目，并取最高版本', () => {
  const rel = pickNewerRelease(
    [
      { version: '6.28899.6.0', updateTo: { version: '6.28899.6.0', url: 'https://x/6.msix', sha256: sha('a') } },
      {
        version: '18.35363.2',
        updateTo: { version: '18.35363.2', url: 'https://x/18.msix', sha256: sha('B'), size: 123 },
      },
      { version: '19.1.0', updateTo: { version: '19.1.0', url: 'https://x/19.msix', sha256: sha('c') } },
    ],
    '6.28899.6.0',
  );
  assert.ok(rel);
  assert.equal(rel!.version, '19.1.0');
  assert.equal(rel!.sha256, sha('c'));
});

test('pickNewerRelease: 忽略非 https、非 .msix 与缺 sha256 的条目', () => {
  const rel = pickNewerRelease(
    [
      { updateTo: { version: '20.0.0', url: 'http://insecure/20.msix', sha256: sha('a') } },
      { updateTo: { version: '20.0.1', url: 'https://x/20.zip', sha256: sha('b') } },
      { updateTo: { version: '20.0.2', url: 'https://x/20.msix' } },
      { updateTo: { version: '20.0.3', url: 'https://x/20.msix?token=1', sha256: sha('d'), size: 7 } },
    ],
    '6.28899.6.0',
  );
  assert.ok(rel);
  assert.equal(rel!.version, '20.0.3');
  assert.equal(rel!.size, 7);
});

test('pickNewerRelease: 没有更高版本时返回 undefined', () => {
  const rel = pickNewerRelease(
    [
      { version: '6.28899.6.0', updateTo: { version: '6.28899.6.0', url: 'https://x/6.msix', sha256: sha('a') } },
      { version: '6.28899.5', updateTo: { version: '6.28899.5', url: 'https://x/5.msix', sha256: sha('b') } },
    ],
    '6.28899.6.0',
  );
  assert.equal(rel, undefined);
});
