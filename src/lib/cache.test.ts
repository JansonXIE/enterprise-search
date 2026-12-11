import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TtlLruCache, stableKey, cacheKey } from './cache.ts';

// 可注入的假时钟，让 TTL 测试不依赖真实等待
function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

test('set 后 get 能取回同一个值', () => {
  const c = new TtlLruCache<string, number>();
  c.set('a', 1);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('missing'), undefined);
});

test('超过 TTL 后条目失效并返回 undefined', () => {
  const { now, advance } = clock();
  const c = new TtlLruCache<string, string>({ ttlMs: 100, now });

  c.set('a', 'v');
  advance(99);
  assert.equal(c.get('a'), 'v');

  advance(1);
  assert.equal(c.get('a'), undefined);
});

test('失效的条目不会残留在 size 里', () => {
  const { now, advance } = clock();
  const c = new TtlLruCache<string, string>({ ttlMs: 100, now });

  c.set('a', 'v');
  advance(150);
  assert.equal(c.size, 1, '过期条目在被访问前仍占位');

  c.get('a');
  assert.equal(c.size, 0, '被访问后应被清除');
});

test('超过 max 时淘汰最久未使用的条目', () => {
  const c = new TtlLruCache<string, number>({ max: 2 });

  c.set('a', 1);
  c.set('b', 2);
  c.set('c', 3);

  assert.equal(c.get('a'), undefined, 'a 是最久未使用的，应被淘汰');
  assert.equal(c.get('b'), 2);
  assert.equal(c.get('c'), 3);
});

test('get 会刷新使用顺序，避免被优先淘汰', () => {
  const c = new TtlLruCache<string, number>({ max: 2 });

  c.set('a', 1);
  c.set('b', 2);
  c.get('a'); // a 变成最近使用
  c.set('c', 3);

  assert.equal(c.get('a'), 1, 'a 刚被访问过，应保留');
  assert.equal(c.get('b'), undefined, 'b 变成最久未使用，应被淘汰');
});

test('重复 set 同一个 key 会覆盖值并刷新 TTL', () => {
  const { now, advance } = clock();
  const c = new TtlLruCache<string, string>({ ttlMs: 100, now });

  c.set('a', 'old');
  advance(80);
  c.set('a', 'new');
  advance(80);

  assert.equal(c.get('a'), 'new', '刷新 TTL 后不应在 160ms 时过期');
});

test('set 时顺带清理过期条目，避免无限堆积', () => {
  const { now, advance } = clock();
  const c = new TtlLruCache<string, string>({ ttlMs: 100, max: 10, now });

  c.set('a', '1');
  c.set('b', '2');
  advance(200);
  c.set('c', '3');

  assert.equal(c.size, 1, '过期的 a、b 应在写入 c 时被清理');
});

test('max 小于 1 时构造直接报错', () => {
  assert.throws(() => new TtlLruCache({ max: 0 }), /max/);
});

test('getOrLoad 未命中时调用 loader 并写入缓存', async () => {
  const c = new TtlLruCache<string, string>();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return 'value';
  };

  assert.equal(await c.getOrLoad('k', loader), 'value');
  assert.equal(await c.getOrLoad('k', loader), 'value');
  assert.equal(calls, 1, '第二次应命中缓存，不再调用 loader');
});

test('同一个 key 的并发请求只触发一次 loader（缓存击穿保护）', async () => {
  const c = new TtlLruCache<string, string>();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return 'value';
  };

  const results = await Promise.all([
    c.getOrLoad('k', loader),
    c.getOrLoad('k', loader),
    c.getOrLoad('k', loader),
  ]);

  assert.deepEqual(results, ['value', 'value', 'value']);
  assert.equal(calls, 1, '三个并发请求应合并成一次加载');
});

test('loader 失败时错误向上抛出，且不写入缓存', async () => {
  const c = new TtlLruCache<string, string>();
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new Error('upstream down');
  };

  await assert.rejects(() => c.getOrLoad('k', failing), /upstream down/);
  assert.equal(c.size, 0, '失败的结果不能被缓存');

  // 失败后必须允许重试，而不是永远返回同一个失败的 promise
  assert.equal(await c.getOrLoad('k', async () => 'recovered'), 'recovered');
  assert.equal(calls, 1);
});

test('并发 loader 失败时所有等待者都收到错误', async () => {
  const c = new TtlLruCache<string, string>();
  const failing = async () => {
    await new Promise((r) => setTimeout(r, 10));
    throw new Error('boom');
  };

  const results = await Promise.allSettled([c.getOrLoad('k', failing), c.getOrLoad('k', failing)]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
});

test('clear 清空所有条目和进行中的加载', () => {
  const c = new TtlLruCache<string, number>();
  c.set('a', 1);
  c.set('b', 2);
  c.clear();
  assert.equal(c.size, 0);
  assert.equal(c.get('a'), undefined);
});

test('stableKey 与顺序、大小写、重复项无关', () => {
  const a = stableKey(['CV184X', '编译', '工具链']);
  const b = stableKey(['工具链', '编译', 'CV184X']);
  const c = stableKey(['工具链', ' 编译 ', 'cv184x', 'CV184X']);

  assert.equal(a, b, '顺序不同应得到相同 key');
  assert.equal(a, c, '大小写、首尾空格、重复项应被归一化');
});

test('stableKey 去掉空串，空数组得到空 key', () => {
  assert.equal(stableKey(['', '  ']), '');
  assert.equal(stableKey([]), '');
  assert.notEqual(stableKey(['a']), stableKey(['b']));
});

test('stableKey 不会把不同词拼接冲突成同一个 key', () => {
  // 用固定分隔符，避免 ['ab','c'] 与 ['a','bc'] 拼成相同的 "abc"
  assert.notEqual(stableKey(['ab', 'c']), stableKey(['a', 'bc']));
});

// === 检索缓存 key ===

const terms = (over: Partial<{ keywords: string[]; issueKeys: string[]; jiraJql: string; prefer: string }> = {}) => ({
  keywords: [] as string[],
  issueKeys: [] as string[],
  ...over,
});

test('cacheKey 忽略 LLM 改写抖动（实测遇到的真实情况）', () => {
  // 同一条问题两次改写，expansions 和 standaloneQuery 都会抖动，
  // 而这两个字段本来就不参与 cacheKey 的计算
  const first = { ...terms({ keywords: ['CV184X', '内核编译'] }), expansions: ['kernel build', 'firmware flashing'] };
  const second = { ...terms({ keywords: ['CV184X', '内核编译'] }), expansions: ['kernel build', 'firmware flash', 'SDK 编译'] };

  assert.equal(cacheKey(first), cacheKey(second), 'expansions 抖动不能让缓存失效');
});

test('cacheKey 区分不同的核心关键词', () => {
  assert.notEqual(
    cacheKey(terms({ keywords: ['CV184X', '内核编译'] })),
    cacheKey(terms({ keywords: ['CV184X', '固件烧录'] })),
  );
});

test('cacheKey 与关键词顺序、大小写无关', () => {
  assert.equal(
    cacheKey(terms({ keywords: ['CV184X', '内核编译'] })),
    cacheKey(terms({ keywords: ['内核编译', 'cv184x'] })),
  );
});

test('cacheKey 包含 issue key', () => {
  assert.notEqual(
    cacheKey(terms({ keywords: ['编译'], issueKeys: ['SDK-220'] })),
    cacheKey(terms({ keywords: ['编译'], issueKeys: ['SDK-221'] })),
  );
});

test('cacheKey 在无关键词无 issue key 时为空，调用方据此跳过缓存', () => {
  assert.equal(cacheKey(terms({ keywords: [], issueKeys: [] })), '');
});

test('cacheKey 区分不同的结构化过滤条件（同一批关键词、不同状态）', () => {
  // 「谢剑醒未解决的」和「谢剑醒已解决的」关键词完全一样，过滤条件不同就是不同的问题
  const unresolved = terms({
    keywords: ['谢剑醒'],
    jiraJql: 'assignee = "谢剑醒" AND statusCategory != Done',
  });
  const resolved = terms({
    keywords: ['谢剑醒'],
    jiraJql: 'assignee = "谢剑醒" AND statusCategory = Done',
  });
  assert.notEqual(cacheKey(unresolved), cacheKey(resolved));
});

test('cacheKey 忽略过滤条件的空白差异', () => {
  const a = terms({ keywords: ['谢剑醒'], jiraJql: 'assignee = "谢剑醒"   AND  statusCategory != Done' });
  const b = terms({ keywords: ['谢剑醒'], jiraJql: ' assignee = "谢剑醒" AND statusCategory != Done ' });
  assert.equal(cacheKey(a), cacheKey(b));
});

test('cacheKey 区分来源偏好', () => {
  assert.notEqual(
    cacheKey(terms({ keywords: ['iperf3'], prefer: 'jira' })),
    cacheKey(terms({ keywords: ['iperf3'], prefer: 'confluence' })),
  );
});

test('cacheKey 只取前两个关键词，多出来的词抖动不影响命中（实测遇到的真实情况）', () => {
  // 同一个问题 5 次改写出 3 种集合，前两位稳定
  const a = terms({ keywords: ['CV1810C', '音频通路'] });
  const b = terms({ keywords: ['CV1810C', '音频通路', '配置'] });
  const c = terms({ keywords: ['CV1810C', '音频通路', '音频'] });

  assert.equal(cacheKey(a), cacheKey(b));
  assert.equal(cacheKey(a), cacheKey(c));
});

test('前两个关键词不同时仍然区分开，不会过度合并', () => {
  assert.notEqual(
    cacheKey(terms({ keywords: ['CV184X', '内核编译', '固件烧录'] })),
    cacheKey(terms({ keywords: ['CV184X', '固件烧录'] })),
  );
});
