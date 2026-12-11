import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildJiraRoutes, fuseJiraLists, sanitizeJqlFilter, withStatusSemantics } from './jira.ts';
import type { SearchPlan } from './types.ts';

const basePlan: SearchPlan = {
  needSearch: true,
  standaloneQuery: '',
  keywords: [],
  expansions: [],
  issueKeys: [],
};

function plan(over: Partial<SearchPlan>): SearchPlan {
  return { ...basePlan, ...over };
}

test('结构化过滤子句原样保留', () => {
  const jql = 'assignee = "谢剑醒" AND statusCategory != Done';
  assert.equal(sanitizeJqlFilter(jql), jql);
});

test('结构化过滤子句里夹带的 ORDER BY 被剥离', () => {
  assert.equal(
    sanitizeJqlFilter('assignee = "谢剑醒" ORDER BY created DESC'),
    'assignee = "谢剑醒"',
  );
});

test('全文条件必须走 keywords，不允许混进过滤子句', () => {
  assert.equal(sanitizeJqlFilter('project = CV180X181X AND text ~ "iperf3"'), undefined);
});

test('未在白名单里的字段名被拒绝', () => {
  assert.equal(sanitizeJqlFilter('evilfield = 1'), undefined);
});

test('空串、分号、无比较符都算非法', () => {
  assert.equal(sanitizeJqlFilter(''), undefined);
  assert.equal(sanitizeJqlFilter('assignee = "x"; drop'), undefined);
  assert.equal(sanitizeJqlFilter('assignee'), undefined);
});

test('提问里有「未解决的jira单」时生成按指派人过滤的结构化路线', () => {
  const routes = buildJiraRoutes(
    plan({ keywords: ['谢剑醒'], jiraJql: 'assignee = "谢剑醒" AND statusCategory != Done' }),
  );
  const jql = routes.find((r) => r.label === 'jql');
  assert.ok(jql, '应有一条结构化过滤路线');
  assert.match(jql.jql, /assignee = "谢剑醒" AND statusCategory != Done/);
  assert.ok(jql.pin > 0, '结构化路线的结果需要置顶');
});

test('每个关键词各有一条单独召回路线，稀有词不会被淹没', () => {
  const routes = buildJiraRoutes(plan({ keywords: ['iperf3', '内存泄露', '以太网'] }));
  for (const term of ['iperf3', '内存泄露', '以太网']) {
    const route = routes.find((r) => r.label === `term:${term}`);
    assert.ok(route, `缺少 term:${term} 路线`);
    assert.match(route.jql, new RegExp(`text ~ "${term}"`));
    assert.ok(route.limit >= 20, '单路召回要足够深，才能捞回按时间排序时靠后的老单');
  }
});

test('扩展词也参与单路召回', () => {
  const routes = buildJiraRoutes(plan({ keywords: ['iperf3'], expansions: ['oom'] }));
  assert.ok(routes.some((r) => r.label === 'term:oom'));
});

test('没有检索词时不会凭空造出查询', () => {
  assert.deepEqual(buildJiraRoutes(plan({})), []);
});

test('「未解决」条件会补上按状态名排除终态的条件', () => {
  // 这个实例把「完成」归到「处理中」分类，只看 statusCategory 会漏掉一半已完成的单
  const out = withStatusSemantics('assignee = "谢剑醒" AND statusCategory != Done');
  assert.match(out, /status not in \(Closed, Resolved, Done, REJECTED\)/);
});

test('「已解决」条件会放宽到按状态名命中终态', () => {
  const out = withStatusSemantics('assignee = "谢剑醒" AND statusCategory = Done');
  assert.match(out, /status in \(Closed, Resolved, Done, REJECTED\)/);
});

test('不含完成状态的条件原样保留', () => {
  assert.equal(withStatusSemantics('project = CV184XSDK'), 'project = CV184XSDK');
});

test('结构化路线用的是补全了状态语义的条件', () => {
  const routes = buildJiraRoutes(
    plan({ keywords: ['谢剑醒'], jiraJql: 'assignee = "谢剑醒" AND statusCategory != Done' }),
  );
  const jql = routes.find((r) => r.label === 'jql');
  assert.match(jql!.jql, /status not in \(Closed, Resolved, Done, REJECTED\)/);
});

test('按词的稀有度融合：命中稀有词的老单排在命中大词的新单之前', () => {
  const mk = (key: string) => ({ key, fields: { summary: key } });
  const iperf = Array.from({ length: 17 }, (_, i) => mk(`I-${i}`));
  const leak = Array.from({ length: 30 }, (_, i) => mk(`L-${i}`));
  const fused = fuseJiraLists([
    { route: { label: 'term:iperf3', jql: '', limit: 40, weight: 2, pin: 0 }, total: 44, issues: iperf },
    { route: { label: 'term:内存泄露', jql: '', limit: 40, weight: 2, pin: 0 }, total: 141, issues: leak },
  ]);
  const pos = fused.findIndex((f) => f.issue.key === 'I-16');
  assert.ok(pos >= 0 && pos < 24, `稀有词命中的单应进入深召回窗口，实际排第 ${pos}`);
});

test('结构化路线命中的单带置顶标记', () => {
  const fused = fuseJiraLists([
    {
      route: { label: 'jql', jql: '', limit: 25, weight: 1.5, pin: 0.6 },
      total: 84,
      issues: [{ key: 'A-1', fields: {} }],
    },
  ]);
  assert.equal(fused[0].pin, 0.6);
});
