import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bm25Scores, expandSynonyms, sanitizeTerm, tokenize } from './text.ts';

test('分词把中英文混排拆成可检索的词', () => {
  assert.deepEqual(tokenize('以太网iperf3内存泄露'), ['以太', '网', 'iperf3', '内存', '泄露']);
});

test('JQL/CQL 字面量里的语法字符被清掉', () => {
  assert.equal(sanitizeTerm('assignee = "x" OR 1=1'), 'assignee x 1 1');
  assert.equal(sanitizeTerm('  VC0706  '), 'VC0706');
});

test('内存泄露会扩展到 oom / memory leak 等实际写法', () => {
  const out = expandSynonyms(['内存泄露']);
  assert.ok(out.includes('oom'), `expected oom in ${JSON.stringify(out)}`);
  assert.ok(out.includes('memory leak'));
  assert.ok(!out.includes('内存泄露'), '不应把原词再当扩展词返回');
});

test('以太网会扩展到英文写法', () => {
  const out = expandSynonyms(['以太网']);
  assert.ok(out.includes('ethernet'));
});

test('没有同义词的词不产生扩展', () => {
  assert.deepEqual(expandSynonyms(['随便一个词']), []);
});

test('BM25 支持英文前缀匹配：iperf3 能命中 iperf', () => {
  const weights = new Map([['iperf3', 2]]);
  const docs = [tokenize('_iperf 多路数据发送稳定性测试'), tokenize('完全不相关的文档内容')];
  const [hit, miss] = bm25Scores(weights, docs);
  assert.ok(hit > 0, '前缀匹配应当有分数');
  assert.equal(miss, 0);
});

test('过短的英文词不做前缀匹配，避免误命中', () => {
  const weights = new Map([['oom', 2]]);
  const [score] = bm25Scores(weights, [tokenize('room board moon')]);
  assert.equal(score, 0);
});
