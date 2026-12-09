// Markdown 规整：把模型常见的"伪表格"输出转成 GFM 表格，并处理 [Document X] 引用
// 模型有时不用 | 语法，而是用空格 / tab / 全角空格对齐列，这点 GFM 无法识别，
// 会被整段渲染成一坨文本，所以统一在这里修正。

const FENCE = /^\s*(?:```|~~~)/;

// 这些行是块级结构（标题、引用、列表、已有表格），不参与伪表格识别
const BLOCK_START = /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/;

// 以句末标点结尾的"单元格"更像一整句正文，不做表格化，避免误伤段落
const SENTENCE_END = /[。．.！!？?；;：:]\s*$/;

// tab 只要一个就是分隔符；空格 / 全角空格需要连续 2 个以上才算列分隔
const COLUMN_SEP = /[ 　]*\t[ 　]*|[ 　]{2,}/;

// 列表项 / 引用行。表格紧跟在这些行后面时会被解析器吞进段落，需要先空一行
const LIST_ITEM = /^\s*(?:[-*+]\s|\d+[.)]\s)/;

const PIPE_ROW = (s: string) => s.length > 2 && s.startsWith('|') && s.endsWith('|');
const PIPE_DELIMITER = (s: string) => /^\|[\s:|-]+\|$/.test(s) && s.includes('-');
const pipeColumns = (s: string) => s.split('|').length - 2;

// 只有短横线（可带对齐冒号）的单元格，即分隔行的一格
const DELIM_CELL = /^:?-{2,}:?$/;
const isDelimiterCells = (cells: string[]) => cells.length > 0 && cells.every((cell) => DELIM_CELL.test(cell));

const escapeCell = (cell: string) => cell.replace(/\|/g, '\\|');
const toRow = (cells: string[]) => `| ${cells.map(escapeCell).join(' | ')} |`;
const toDelimiter = (width: number) => `| ${Array(width).fill('---').join(' | ')} |`;

function splitColumns(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  const cells = trimmed.split(COLUMN_SEP);
  while (cells.length > 0 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map((cell) => cell.trim());
}

function isAlignedRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || BLOCK_START.test(trimmed)) return false;
  return splitColumns(trimmed).length >= 2;
}

// 连续多行同宽的对齐文本才算表格；单行、宽度不一致都按原文保留
function isAlignedTable(rows: string[][]): boolean {
  if (rows.length < 2) return false;
  const width = rows[0].length;
  if (width < 2 || rows.some((cells) => cells.length !== width)) return false;
  // 两行两列太像普通正文，要求至少三列或至少三行
  if (width < 3 && rows.length < 3) return false;
  const lastCells = rows.map((cells) => cells[cells.length - 1]);
  return !lastCells.some((cell) => SENTENCE_END.test(cell));
}

// 表格是块级结构：紧跟列表项 / 引用 / 缩进续行时补空行，否则会被吞进段落而不渲染
function pushTable(out: string[], firstRaw: string, rows: string[]): void {
  const indent = firstRaw.match(/^[ \t]*/)?.[0] ?? '';
  const prev = out.length > 0 ? out[out.length - 1] : '';
  const prevIsBlock = LIST_ITEM.test(prev) || prev.trim().startsWith('>') || /^[ \t]{2,}\S/.test(prev);
  if (prev.trim() !== '' && !PIPE_ROW(prev.trim()) && prevIsBlock) out.push('');
  // 列表项里的缩进表格 GFM 不认，去掉缩进让它成为顶层表格
  const prefix = prevIsBlock ? '' : indent;
  for (const row of rows) out.push(prefix + row);
}

// 从一个 | 行开始的连续管道块里重建合法表格：
// 表头 + 唯一的一条分隔行（优先沿用原分隔行的对齐方式）+ 去掉重复分隔行后的表体
function buildPipeTable(block: string[]): string[] | null {
  const header = block[0].trim();
  const width = pipeColumns(header);
  const rest = block.slice(1).map((l) => l.trim());
  // 只有一行管道文本，不成表，保持原样
  if (width < 1 || rest.length === 0) return null;

  const body = rest.filter((l) => !PIPE_DELIMITER(l));
  const source = rest.find((l) => PIPE_DELIMITER(l) && pipeColumns(l) === width);
  return [header, source ?? toDelimiter(width), ...body];
}

function normalizeTables(text: string): string[] {
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (FENCE.test(line)) {
      inFence = !inFence;
      out.push(line);
      i++;
      continue;
    }
    if (inFence) {
      out.push(line);
      i++;
      continue;
    }

    const trimmed = line.trim();

    // 1) 已有 | 语法的表格：补 / 修分隔行，删掉表体里重复的分隔行
    if (PIPE_ROW(trimmed)) {
      const block: string[] = [];
      while (i < lines.length && !FENCE.test(lines[i]) && PIPE_ROW(lines[i].trim())) {
        block.push(lines[i]);
        i++;
      }

      const table = buildPipeTable(block);
      if (table) {
        pushTable(out, block[0], table);
      } else {
        for (const raw of block) out.push(raw);
      }
      continue;
    }

    // 2) 空格 / tab / 全角空格对齐的伪表格
    if (isAlignedRow(trimmed)) {
      const block: { raw: string; cells: string[]; delimiter: boolean }[] = [];
      while (i < lines.length) {
        const raw = lines[i];
        const t = raw.trim();
        if (FENCE.test(raw) || !isAlignedRow(t)) break;
        const cells = splitColumns(t);
        // "---    ---    ---" 这类重复分隔行保留在 block 里以便原文回退，但不当作数据行
        block.push({ raw, cells, delimiter: isDelimiterCells(cells) });
        i++;
      }

      const data = block.filter((b) => !b.delimiter);
      const rows = data.map((b) => b.cells);
      if (isAlignedTable(rows)) {
        const width = rows[0].length;
        pushTable(out, data[0].raw, [toRow(rows[0]), toDelimiter(width), ...rows.slice(1).map(toRow)]);
        // 表格是块级结构，与后文空一行更稳妥
        if (i < lines.length && lines[i].trim() !== '') out.push('');
      } else {
        for (const b of block) out.push(b.raw);
      }
      continue;
    }

    out.push(line);
    i++;
  }

  return out;
}

// [Document X] / [Document X, Y] -> 上标 <sup>[X]</sup>
function formatDocRefs(text: string): string {
  return text.replace(
    /\[Document\s+([\d,\s]+)\]/g,
    (_match, nums: string) => `<sup class="doc-ref">[${nums.replace(/\s+/g, ' ').trim()}]</sup>`,
  );
}

export function normalizeMarkdown(text: string): string {
  return formatDocRefs(normalizeTables(text).join('\n'));
}
