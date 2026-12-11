import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseSearchPlan } from './query.ts';

function planOf(obj: Record<string, unknown>, query = '') {
  return parseSearchPlan(JSON.stringify(obj), query);
}

test('表达意图的泛化词不会沦为检索词', () => {
  const plan = planOf({
    needSearch: true,
    standaloneQuery: '搜索谢剑醒未解决的jira单',
    keywords: ['搜索', '未解决', 'jira', '谢剑醒'],
    expansions: [],
    issueKeys: [],
  });
  assert.deepEqual(plan?.keywords, ['谢剑醒']);
});

test('改写结果被包在 ```json 里也能解析', () => {
  const plan = parseSearchPlan(
    '```json\n{"needSearch":true,"standaloneQuery":"x","keywords":["iperf3"],"expansions":[],"issueKeys":[]}\n```',
    'x',
  );
  assert.deepEqual(plan?.keywords, ['iperf3']);
});

test('解析出结构化过滤子句', () => {
  const plan = planOf({
    needSearch: true,
    standaloneQuery: '谢剑醒未解决的jira单',
    keywords: ['谢剑醒'],
    expansions: [],
    issueKeys: [],
    jiraJql: 'assignee = "谢剑醒" AND statusCategory != Done',
  });
  assert.equal(plan?.jiraJql, 'assignee = "谢剑醒" AND statusCategory != Done');
});

test('非法的结构化过滤子句被丢弃，关键词检索仍然可用', () => {
  const plan = planOf({
    needSearch: true,
    standaloneQuery: 'x',
    keywords: ['iperf3'],
    expansions: [],
    issueKeys: [],
    jiraJql: 'garbagefield = 1',
  });
  assert.equal(plan?.jiraJql, undefined);
  assert.deepEqual(plan?.keywords, ['iperf3']);
});

test('关键词自动补齐中英/近义扩展，且不和关键词重复', () => {
  const plan = planOf({
    needSearch: true,
    standaloneQuery: '以太网iperf3内存泄露',
    keywords: ['iperf3', '内存泄露', '以太网'],
    expansions: ['iperf'],
    issueKeys: [],
  });
  assert.ok(plan?.expansions.includes('oom'), '内存泄露应扩展到 oom');
  assert.ok(plan?.expansions.includes('ethernet'), '以太网应扩展到 ethernet');
  assert.ok(!plan?.expansions.includes('iperf3'), '扩展词不应和关键词重复');
});

test('问题里点名的 issue key 一定保留', () => {
  const plan = parseSearchPlan('{}', '看下 CV180X181X-3885 这个单');
  assert.deepEqual(plan?.issueKeys, ['CV180X181X-3885']);
});

test('只想到寒暄时不检索', () => {
  const plan = planOf({ needSearch: false, standaloneQuery: '谢谢', keywords: [], expansions: [], issueKeys: [] });
  assert.equal(plan?.needSearch, false);
});
