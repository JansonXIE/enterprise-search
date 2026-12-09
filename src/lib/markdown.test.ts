import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeMarkdown } from './markdown.ts';

// 只要输出里有 "| --- |" 分隔行，GFM 就会把它渲染成表格
const isTableLine = (s: string) => /^\|[\s:|-]+\|$/.test(s) && s.includes('---');

function tableRows(md: string): string[] {
  return md.split('\n').filter((l) => l.trim().startsWith('|'));
}

// 一行里所有单元格都只有 2 个以上短横线（可带对齐冒号），就是分隔行
function isDashOnlyRow(line: string): boolean {
  const cells = line.trim().split('|').slice(1, -1);
  return cells.length > 0 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c));
}

// 模型常见的坏输出：每一行数据后面都重复一条分隔行
const DASH_ROW = '---    ---    ---';

test('每行数据后面都重复分隔行时，只保留表头后的一条分隔行（用户实际遇到的输出）', () => {
  const input = [
    '1. Dhrystone（编译选项 -O2，C 库 glibc）',
    '指标    C906    A53',
    '主频    850 MHz    1650 MHz',
    DASH_ROW,
    '编译选项    -O2    -O2',
    DASH_ROW,
    'C 库    glibc    glibc',
    DASH_ROW,
    'DMIPS/MHz    2.465    2.87',
  ].join('\n');

  const out = normalizeMarkdown(input);
  const rows = tableRows(out);

  assert.equal(rows.length, 6, out);
  assert.equal(rows[0], '| 指标 | C906 | A53 |', out);
  assert.ok(isTableLine(rows[1]), out);
  // 表体里不能再出现 "---" 行，否则会原样显示成 ---
  assert.ok(rows.slice(2).every((l) => !isDashOnlyRow(l)), out);
  assert.ok(rows.includes('| DMIPS/MHz | 2.465 | 2.87 |'), out);
});

test('管道表格中间重复的分隔行会被删掉', () => {
  const input = [
    '| 指标 | C906 | A53 |',
    '| --- | --- | --- |',
    '| 主频 | 850 MHz | 1650 MHz |',
    '| --- | --- | --- |',
    '| C 库 | glibc | glibc |',
  ].join('\n');

  const out = normalizeMarkdown(input);
  assert.deepEqual(tableRows(out), [
    '| 指标 | C906 | A53 |',
    '| --- | --- | --- |',
    '| 主频 | 850 MHz | 1650 MHz |',
    '| C 库 | glibc | glibc |',
  ]);
});

test('表格紧跟在列表项后面时，补空行并去掉缩进，否则会被吞进列表段落', () => {
  const input = ['1. Dhrystone（编译选项 -O2）', '指标    C906    A53', '主频    850 MHz    1650 MHz', 'C 库    glibc    glibc'].join(
    '\n',
  );

  const out = normalizeMarkdown(input);
  const lines = out.split('\n');

  assert.deepEqual(
    lines.slice(0, 3),
    ['1. Dhrystone（编译选项 -O2）', '', '| 指标 | C906 | A53 |'],
    out,
  );
});

test('"- " 列表项后紧跟的管道表格同样补空行', () => {
  const input = ['- Dhrystone', '| 指标 | C906 | A53 |', '| --- | --- | --- |', '| 主频 | 850 MHz | 1650 MHz |'].join('\n');
  const lines = normalizeMarkdown(input).split('\n');
  assert.deepEqual(lines.slice(0, 2), ['- Dhrystone', ''], lines.join('\n'));
  assert.equal(lines[2], '| 指标 | C906 | A53 |');
});

test('单独一条 --- 是分割线，保持原样', () => {
  const input = '第一段\n\n---\n\n第二段';
  assert.equal(normalizeMarkdown(input), input);
});

test('空格对齐的列会转成 GFM 表格（用户实际遇到的输出）', () => {
  const input = [
    '统一编译选项 -O2，C 库 glibc：',
    '指标    C906    A53',
    '主频    850 MHz    1650 MHz',
    '编译选项    -O2    -O2',
    'C 库    glibc    glibc',
    'DMIPS/MHz    2.465    2.87',
  ].join('\n');

  const out = normalizeMarkdown(input);
  const lines = out.split('\n');

  assert.ok(lines.includes('| 指标 | C906 | A53 |'), out);
  assert.ok(isTableLine(lines[2]), out);
  assert.ok(lines.includes('| DMIPS/MHz | 2.465 | 2.87 |'), out);
  assert.equal(tableRows(out).length, 6, out);
  // 表前的引导句保留
  assert.equal(lines[0], '统一编译选项 -O2，C 库 glibc：');
});

test('tab 对齐的列会转成 GFM 表格', () => {
  const out = normalizeMarkdown('指标\tC906\tA53\n主频\t850 MHz\t1650 MHz\nC 库\tglibc\tglibc');
  assert.equal(tableRows(out).length, 4, out);
  assert.ok(out.includes('| 主频 | 850 MHz | 1650 MHz |'), out);
});

test('全角空格对齐的列会转成 GFM 表格', () => {
  const out = normalizeMarkdown('指标　　C906　　A53\n主频　　850 MHz　　1650 MHz\nDMIPS/MHz　　2.465　　2.87');
  assert.equal(tableRows(out).length, 4, out);
  assert.ok(out.includes('| 主频 | 850 MHz | 1650 MHz |'), out);
});

test('已经是合法 GFM 表格时保持原样', () => {
  const input = '| 指标 | C906 | A53 |\n| --- | --- | --- |\n| 主频 | 850 MHz | 1650 MHz |';
  assert.equal(normalizeMarkdown(input), input);
});

test('缺少分隔行的管道表格会被补上分隔行', () => {
  const out = normalizeMarkdown('| 指标 | C906 | A53 |\n| 主频 | 850 MHz | 1650 MHz |');
  assert.deepEqual(tableRows(out.slice(out.indexOf('|'))), [
    '| 指标 | C906 | A53 |',
    '| --- | --- | --- |',
    '| 主频 | 850 MHz | 1650 MHz |',
  ]);
});

test('分隔行列数与表头不一致时按表头修正', () => {
  const out = normalizeMarkdown('| 指标 | C906 | A53 |\n| --- | --- |\n| 主频 | 850 MHz | 1650 MHz |');
  assert.deepEqual(tableRows(out), [
    '| 指标 | C906 | A53 |',
    '| --- | --- | --- |',
    '| 主频 | 850 MHz | 1650 MHz |',
  ]);
});

test('代码块内的对齐文本不被转换', () => {
  const input = '```\n指标    C906    A53\n主频    850 MHz    1650 MHz\n```';
  assert.equal(normalizeMarkdown(input), input);
});

test('普通正文（单个空格分隔）不被误判为表格', () => {
  const input = 'C906 和 A53 都是 ARM 核心，主频分别是 850 MHz 和 1650 MHz。\n这个结论来自 Confluence 文档 [Document 1]。';
  const out = normalizeMarkdown(input);
  assert.equal(tableRows(out).length, 0, out);
});

test('两行带句号的英文正文不被误判为表格', () => {
  const input = 'This is one sentence.  And here is another one.\nAnd this is a second line.  Ending with more text.';
  const out = normalizeMarkdown(input);
  assert.equal(tableRows(out).length, 0, out);
});

test('列表项内的对齐文本不被转成表格', () => {
  const input = '- 指标    C906    A53\n- 主频    850 MHz    1650 MHz\n- C 库    glibc    glibc';
  assert.equal(tableRows(normalizeMarkdown(input)).length, 0);
});

test('单独一行对齐文本不成表', () => {
  const input = '指标    C906    A53';
  assert.equal(tableRows(normalizeMarkdown(input)).length, 0);
});

test('引用块内的对齐文本不被转成表格', () => {
  const input = '> 指标    C906    A53\n> 主频    850 MHz    1650 MHz';
  assert.equal(tableRows(normalizeMarkdown(input)).length, 0);
});

test('单元格里的 | 会被转义，不破坏表格结构', () => {
  const out = normalizeMarkdown('指标    C906 | A53    备注\n主频    850 MHz    两核 | 四核\nC 库    glibc    ok');
  assert.ok(out.includes('C906 \\| A53'), out);
  // 转义后每行仍然是 3 列（5 个未转义的 |）
  const pipes = (l: string) => l.replaceAll('\\|', '').split('|').length;
  out.split('\n').filter(Boolean).forEach((l) => assert.equal(pipes(l), 5, l));
});

test('引用标记仍然转成上标', () => {
  const out = normalizeMarkdown('主频分别为 850 MHz [Document 1] 和 1650 MHz [Document 2, 3]。');
  assert.ok(out.includes('<sup class="doc-ref">[1]</sup>'), out);
  assert.ok(out.includes('<sup class="doc-ref">[2, 3]</sup>'), out);
});

test('引用标记出现在表格单元格里时，表格结构保持完整', () => {
  const out = normalizeMarkdown('指标    C906    A53\n主频    850 MHz [Document 1]    1650 MHz\nC 库    glibc    glibc');
  assert.ok(isTableLine(out.split('\n')[1]), out);
  assert.ok(out.includes('<sup class="doc-ref">[1]</sup>'), out);
});
