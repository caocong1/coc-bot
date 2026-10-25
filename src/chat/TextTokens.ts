/**
 * 中文全文检索分词
 *
 * SQLite FTS5 自带分词器都不适合中文：unicode61 把整句当一个词，trigram 搜不到两个字的词（"火锅""原神"）。
 * 这里在应用层把 CJK 文本切成重叠二元组（"今天吃火锅" → 今天 天吃 吃火 火锅），拉丁字母/数字按词切，
 * 存进 unicode61 的 FTS 列；查询用同样的切法，OR 起来交给 bm25 排序。单字查询走 LIKE 兜底。
 */

const TOKEN_RE = /[぀-ヿ㐀-鿿豈-﫿가-힯]+|[a-z0-9_]+/g;
const CJK_RE = /^[぀-ヿ㐀-鿿豈-﫿가-힯]/;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const run = match[0];
    if (CJK_RE.test(run)) {
      const chars = [...run];
      if (chars.length === 1) out.push(run);
      else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
    } else {
      out.push(run);
    }
  }
  return out;
}

/** 写入 FTS 列的文本 */
export function ftsDocument(text: string): string {
  return tokenize(text).join(' ');
}

/** 构造 MATCH 查询（OR 语义，bm25 排序）；返回 null 表示没有可检索的词 */
export function ftsQuery(text: string, maxTokens = 40): string | null {
  const tokens = [...new Set(tokenize(text))].slice(0, maxTokens);
  return tokens.length > 0 ? tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ') : null;
}

/** 单个汉字之类 FTS 搜不到的查询，用 LIKE 兜底 */
export function likeFallbackTerms(text: string): string[] {
  return text
    .split(/[\s,，。.!！?？、;；:："'“”‘’()（）\[\]【】<>《》/\\|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && [...t].length === 1 && CJK_RE.test(t))
    .slice(0, 6);
}
