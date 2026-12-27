/**
 * マイグレーションを当てる前に、D1 に書く行数（索引の行を含む）を見積もる。
 *
 * 純な関数だけを置く。D1 も外のサービスも読まない。ファイルを読み、見積もりを出すのは
 * scripts/estimate-d1-writes.ts。
 *
 * 数え方（決まった値になるよう固定する。分からないところは多めに倒す）:
 *   - INSERT INTO <表> … SELECT … FROM <元>: 元の行数 × (1 + <表> の索引の数)。WHERE は見ない。
 *   - INSERT INTO <表> … VALUES (…): 組の数 × (1 + 索引の数)。
 *   - CREATE [UNIQUE] INDEX … ON <表>: <表> の行数。以後、索引を 1 つ増やす。
 *   - UPDATE <表>: <表> の行数 × (1 + 索引の数)。WHERE は見ない。
 *   - DELETE FROM <表>: <表> の行数 × (1 + 索引の数)。以後、行数を 0 にする。
 *   - ALTER TABLE … ADD COLUMN・RENAME TO・CREATE TABLE・DROP TABLE・DROP INDEX・CREATE/DROP VIEW・
 *     CREATE TRIGGER: 0 行（表と索引の覚えは更新する）。
 *   - ほかの文: 数えられない文として出す（合計に入れない）。
 */
import { byCodeUnit } from "../src/flow/core/order.ts";
import { readArgs } from "./args.ts";

/** D1 の無料枠の 1 日の書き込みの上限（行） */
export const DAILY_WRITE_LIMIT = 100_000;

// ---- 文に分ける ----

/** 1 つの文。text は注釈を除いた文、masked は文字列の中身を空にした文（キーワードを探す用） */
export type Statement = { text: string; masked: string };

const isTriggerStart = (masked: string): boolean =>
  /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/iu.test(masked);

/**
 * SQL を文に分ける。`--`・`/* *\/` の注釈は除き、文字列（'…'）・引用した名前（"…"・`…`・[…]）の中の `;` では
 * 区切らない。CREATE TRIGGER の本体の `;` は、END の後の `;` まで区切らない。
 */
export const splitStatements = (sql: string): Statement[] => {
  const out: Statement[] = [];
  let text = "";
  let masked = "";
  const flush = (): void => {
    if (text.trim() !== "") out.push({ text: text.trim(), masked: masked.trim() });
    text = "";
    masked = "";
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      text += " ";
      masked += " ";
      continue;
    }
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      text += " ";
      masked += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === close) {
          // '' と "" は中の引用符
          if ((close === "'" || close === '"') && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      const lit = sql.slice(i, Math.min(j + 1, sql.length));
      text += lit;
      // 文字列は中身を空に、引用した名前はそのまま（名前として読む）
      masked += c === "'" ? "''" : lit;
      i = j + 1;
      continue;
    }
    if (c === ";") {
      if (isTriggerStart(masked) && !/\bEND\s*$/iu.test(masked)) {
        text += c;
        masked += c;
        i++;
        continue;
      }
      flush();
      i++;
      continue;
    }
    text += c;
    masked += c;
    i++;
  }
  flush();
  return out;
};

// ---- 名前 ----

/** 名前（引用あり・なし）。`main.` などの頭は読み飛ばす */
const NAME = String.raw`(?:[A-Za-z_][\w$]*\.)?("(?:[^"]|"")+"|\x60[^\x60]+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;

const unquote = (raw: string): string => {
  const first = raw[0];
  if (first === '"') return raw.slice(1, -1).replaceAll('""', '"').toLowerCase();
  if (first === "`" || first === "[") return raw.slice(1, -1).toLowerCase();
  return raw.toLowerCase();
};

/** 列の定義の頭の名前と、その後ろ（頭の空白を除く） */
const COLUMN_NAME = new RegExp(`^${NAME}`, "iu");
const columnOf = (part: string): { name: string; rest: string } | null => {
  const m = COLUMN_NAME.exec(part);
  return m ? { name: unquote(m[1]!), rest: part.slice(m[0].length).trimStart() } : null;
};

const IF_EXISTS = String.raw`(?:IF\s+EXISTS\s+)?`;

// ---- 表と索引の覚え ----

type Table = {
  /** 索引の名前（自動の索引は sqlite_autoindex_<表>_<n>） */
  indexes: Set<string>;
  /**
   * 行数。この見積もりのファイルで作った表・行を消した表は数。前からある表は undefined で、渡された行数（origin の名前で
   * 引く）に added を足す。
   */
  rows: number | undefined;
  /** 前からある表に、このファイルで入れた行数 */
  added: number;
  /** 渡された行数を引く名前（見積もるファイルの頭での表の名前。名前を変えても付いて回る） */
  origin: string;
};

export type Schema = {
  tables: Map<string, Table>;
  /** 索引の名前 → 表の名前 */
  indexes: Map<string, string>;
};

export const emptySchema = (): Schema => ({ tables: new Map(), indexes: new Map() });

/** 開きの括弧の位置から、対になる閉じの位置を返す（masked の上で数える） */
const matchParen = (s: string, open: number): number => {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return s.length;
};

/** 括弧の外の `,` で分ける */
const splitTop = (s: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
};

/** 表の制約（列の定義でないもの）の頭 */
const TABLE_CONSTRAINT = /^(?:CONSTRAINT\s+\S+\s+)?(PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/iu;

/** 列の名前 → 型（大文字に揃える。型が無ければ空） */
type ColumnTypes = ReadonlyMap<string, string>;

const columnTypesOf = (parts: string[]): ColumnTypes => {
  const columns = parts.filter((p) => !TABLE_CONSTRAINT.test(p)).map((p) => columnOf(p));
  const typeOf = (rest: string): string => /^[A-Za-z]+/u.exec(rest)?.[0].toUpperCase() ?? "";
  return new Map(columns.flatMap((c) => (c ? [[c.name, typeOf(c.rest)] as const] : [])));
};

/** 表の制約の PRIMARY KEY (…) が、INTEGER の 1 列だけ（rowid の別名）か */
const isRowidPrimaryKey = (constraint: string, types: ColumnTypes): boolean => {
  const open = constraint.indexOf("(");
  if (open === -1) return false;
  const cols = splitTop(constraint.slice(open + 1, matchParen(constraint, open)));
  const only = cols.length === 1 ? /^\S+/u.exec(cols[0]!)?.[0] : undefined;
  return only !== undefined && types.get(unquote(only)) === "INTEGER";
};

/** 表の制約が作る索引の数。kind は TABLE_CONSTRAINT が読んだ種類 */
const constraintIndexCount = (kind: string, constraint: string, types: ColumnTypes): number => {
  if (/^UNIQUE$/iu.test(kind)) return 1;
  if (/^PRIMARY/iu.test(kind)) return isRowidPrimaryKey(constraint, types) ? 0 : 1;
  return 0;
};

/** 列の定義が作る索引の数 */
const columnIndexCount = (part: string, types: ColumnTypes): number => {
  const column = columnOf(part);
  if (!column) return 0;
  const uniques = column.rest.match(/\bUNIQUE\b/giu)?.length ?? 0;
  const keyed = /\bPRIMARY\s+KEY\b/iu.test(column.rest) && types.get(column.name) !== "INTEGER";
  return keyed ? uniques + 1 : uniques;
};

/**
 * CREATE TABLE の本体から、自動で作られる索引の数を数える。UNIQUE は 1 つずつ、PRIMARY KEY は 1 つ
 * （INTEGER PRIMARY KEY の 1 列だけのものは rowid なので数えない）。
 */
export const autoIndexCount = (body: string): number => {
  const parts = splitTop(body);
  const types = columnTypesOf(parts);
  let n = 0;
  for (const part of parts) {
    const kind = TABLE_CONSTRAINT.exec(part)?.[1];
    n += kind ? constraintIndexCount(kind, part, types) : columnIndexCount(part, types);
  }
  return n;
};

// ---- 見積もり ----

export type Kind =
  | "insert-select"
  | "insert-values"
  | "create-index"
  | "update"
  | "delete"
  | "add-column"
  | "rename"
  | "schema"
  | "unknown";

export type StatementEstimate = {
  /** 1 から始まる文の番号 */
  index: number;
  kind: Kind;
  /** 書く行数（数えられない文は 0。合計に入れない） */
  rows: number;
  /** 数え方の説明（例: `runs 100 行 × (1 + 索引 2)`） */
  detail: string;
  /** 文の頭（1 行にまとめ、長ければ切る） */
  head: string;
};

export type Estimate =
  | { ok: true; total: number; statements: StatementEstimate[]; unknown: number }
  | { ok: false; missing: string[] };

/** 渡された行数（表の名前は小文字に揃える） */
export type RowCounts = ReadonlyMap<string, number>;

const headOf = (text: string): string => {
  const one = text.replaceAll(/\s+/gu, " ").trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
};

type Ctx = {
  schema: Schema;
  given: RowCounts;
  missing: Set<string>;
  /** false なら前のマイグレーションを読むだけ（数えない・行数を求めない） */
  counting: boolean;
};

const tableOf = (ctx: Ctx, name: string): Table => {
  let t = ctx.schema.tables.get(name);
  if (!t) {
    // 前のマイグレーションに無い表（作られ方が分からない）。索引 0 で、行数は渡された値を読む
    t = { indexes: new Set(), rows: undefined, added: 0, origin: name };
    ctx.schema.tables.set(name, t);
  }
  return t;
};

const rowsOf = (ctx: Ctx, name: string): number => {
  const t = tableOf(ctx, name);
  if (t.rows !== undefined) return t.rows;
  const n = ctx.given.get(t.origin);
  if (n === undefined) {
    ctx.missing.add(t.origin);
    return 0;
  }
  return n + t.added;
};

const addRows = (ctx: Ctx, name: string, n: number): void => {
  const t = tableOf(ctx, name);
  if (t.rows !== undefined) t.rows += n;
  else t.added += n;
};

const dropTable = (ctx: Ctx, name: string): void => {
  const t = ctx.schema.tables.get(name);
  if (!t) return;
  for (const ix of t.indexes) ctx.schema.indexes.delete(ix);
  ctx.schema.tables.delete(name);
};

const addIndex = (ctx: Ctx, table: string, index: string): void => {
  tableOf(ctx, table).indexes.add(index);
  ctx.schema.indexes.set(index, table);
};

/** CTE の名前（WITH name [(cols)] AS (…)） */
const cteNames = (masked: string): Set<string> => {
  const names = new Set<string>();
  if (!/\bWITH\b/iu.test(masked)) return names;
  // 名前の途中（名前に使う字・引用の記号の直後）からは読み始めない。続く字の数だけ試し直して遅くなるため
  const re = new RegExp(
    String.raw`(?<![\w$"\x60[])${NAME}\s*(?:\([^()]*\)\s*)?AS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(`,
    "giu",
  );
  for (const m of masked.matchAll(re)) names.add(unquote(m[1]!));
  return names;
};

/** VALUES の後の組の数（括弧の外の組を数える） */
const countTuples = (s: string): number => {
  let n = 0;
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") {
      if (depth === 0) n++;
      depth++;
    } else if (ch === ")") depth--;
    else if (depth === 0 && /[A-Za-z]/u.test(ch)) break; // ON CONFLICT・RETURNING などで終わり
  }
  return n;
};

type Result = { kind: Kind; rows: number; detail: string };

const writes = (
  ctx: Ctx,
  table: string,
  n: number,
  what: string,
): { rows: number; detail: string } => {
  const k = tableOf(ctx, table).indexes.size;
  return { rows: n * (1 + k), detail: `${what} ${n} 行 × (1 + 索引 ${k})` };
};

const apply = (ctx: Ctx, st: Statement): Result => {
  const s = st.masked;
  let m: RegExpExecArray | null;

  m = new RegExp(
    String.raw`^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s*`,
    "iu",
  ).exec(s);
  if (m) {
    const name = unquote(m[2]!);
    const rest = s.slice(m[0].length);
    if (/^AS\b/iu.test(rest)) return { kind: "unknown", rows: 0, detail: "CREATE TABLE … AS" };
    if (m[1] && ctx.schema.tables.has(name)) return { kind: "schema", rows: 0, detail: "" };
    dropTable(ctx, name);
    const t: Table = {
      indexes: new Set(),
      rows: ctx.counting ? 0 : undefined,
      added: 0,
      origin: name,
    };
    ctx.schema.tables.set(name, t);
    const open = s.indexOf("(", m[0].length - 1);
    if (open !== -1) {
      const auto = autoIndexCount(s.slice(open + 1, matchParen(s, open)));
      for (let i = 1; i <= auto; i++) addIndex(ctx, name, `sqlite_autoindex_${name}_${i}`);
    }
    return { kind: "schema", rows: 0, detail: "" };
  }

  m = new RegExp(
    String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}`,
    "iu",
  ).exec(s);
  if (m) {
    const index = unquote(m[2]!);
    const table = unquote(m[3]!);
    if (m[1] && ctx.schema.indexes.has(index))
      return { kind: "create-index", rows: 0, detail: "同じ名前の索引がある（作らない）" };
    const n = ctx.counting ? rowsOf(ctx, table) : 0;
    addIndex(ctx, table, index);
    return { kind: "create-index", rows: n, detail: `${table} ${n} 行` };
  }

  m = new RegExp(String.raw`^DROP\s+INDEX\s+${IF_EXISTS}${NAME}`, "iu").exec(s);
  if (m) {
    const index = unquote(m[1]!);
    const table = ctx.schema.indexes.get(index);
    if (table !== undefined) ctx.schema.tables.get(table)?.indexes.delete(index);
    ctx.schema.indexes.delete(index);
    return { kind: "schema", rows: 0, detail: "" };
  }

  m = new RegExp(String.raw`^DROP\s+TABLE\s+${IF_EXISTS}${NAME}`, "iu").exec(s);
  if (m) {
    dropTable(ctx, unquote(m[1]!));
    return { kind: "schema", rows: 0, detail: "" };
  }

  if (/^(?:CREATE(?:\s+TEMP(?:ORARY)?)?|DROP)\s+(?:VIEW|TRIGGER)\b/iu.test(s))
    return { kind: "schema", rows: 0, detail: "" };

  m = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+`, "iu").exec(s);
  if (m) {
    const from = unquote(m[1]!);
    const rest = s.slice(m[0].length);
    const rename = new RegExp(String.raw`^RENAME\s+TO\s+${NAME}`, "iu").exec(rest);
    if (rename) {
      const to = unquote(rename[1]!);
      const t = tableOf(ctx, from);
      ctx.schema.tables.delete(from);
      dropTable(ctx, to);
      ctx.schema.tables.set(to, t);
      for (const ix of t.indexes) ctx.schema.indexes.set(ix, to);
      return { kind: "rename", rows: 0, detail: `${from} → ${to}` };
    }
    if (/^ADD\b/iu.test(rest)) return { kind: "add-column", rows: 0, detail: "" };
    if (/^(?:RENAME|DROP)\b/iu.test(rest)) return { kind: "schema", rows: 0, detail: "" };
    return { kind: "unknown", rows: 0, detail: "" };
  }

  // 数える文（前のマイグレーションを読むときは数えない）
  if (!ctx.counting) return { kind: "schema", rows: 0, detail: "" };

  // WITH … INSERT は数えられない文にする
  m = new RegExp(String.raw`^(?:INSERT\s+(?:OR\s+\w+\s+)?|REPLACE\s+)INTO\s+${NAME}`, "iu").exec(s);
  if (m) {
    const table = unquote(m[1]!);
    let rest = s.slice(m[0].length).trimStart();
    if (/^AS\s/iu.test(rest)) rest = rest.replace(/^AS\s+\S+\s*/iu, "");
    if (rest.startsWith("(")) rest = rest.slice(matchParen(rest, 0) + 1).trimStart();
    if (/^DEFAULT\s+VALUES\b/iu.test(rest)) {
      const w = writes(ctx, table, 1, "DEFAULT VALUES");
      addRows(ctx, table, 1);
      return { kind: "insert-values", rows: w.rows, detail: w.detail };
    }
    const values = /^VALUES\b/iu.exec(rest);
    if (values) {
      const n = countTuples(rest.slice(values[0].length));
      const w = writes(ctx, table, n, "VALUES");
      addRows(ctx, table, n);
      return { kind: "insert-values", rows: w.rows, detail: w.detail };
    }
    const ctes = cteNames(rest);
    let source: string | undefined;
    for (const f of rest.matchAll(new RegExp(String.raw`\bFROM\s+${NAME}`, "giu"))) {
      const name = unquote(f[1]!);
      if (!ctes.has(name)) {
        source = name;
        break;
      }
    }
    if (source === undefined) return { kind: "unknown", rows: 0, detail: "元の表が分からない" };
    const n = rowsOf(ctx, source);
    const w = writes(ctx, table, n, source);
    addRows(ctx, table, n);
    return { kind: "insert-select", rows: w.rows, detail: `${w.detail} → ${table}` };
  }

  m = new RegExp(String.raw`^UPDATE\s+(?:OR\s+\w+\s+)?${NAME}`, "iu").exec(s);
  if (m) {
    const table = unquote(m[1]!);
    const w = writes(ctx, table, rowsOf(ctx, table), table);
    return { kind: "update", rows: w.rows, detail: w.detail };
  }

  m = new RegExp(String.raw`^DELETE\s+FROM\s+${NAME}`, "iu").exec(s);
  if (m) {
    const table = unquote(m[1]!);
    const w = writes(ctx, table, rowsOf(ctx, table), table);
    const t = tableOf(ctx, table);
    t.rows = 0;
    t.added = 0;
    return { kind: "delete", rows: w.rows, detail: w.detail };
  }

  return { kind: "unknown", rows: 0, detail: "" };
};

/** 前のマイグレーション（古い順）を読み、表と索引の覚えを作る */
export const loadSchema = (priorSql: readonly string[]): Schema => {
  const ctx: Ctx = {
    schema: emptySchema(),
    given: new Map(),
    missing: new Set(),
    counting: false,
  };
  for (const sql of priorSql) for (const st of splitStatements(sql)) apply(ctx, st);
  return ctx.schema;
};

/**
 * 見積もるファイルの文を上から順に数える。行数が要るのに渡されていない表があれば、ok: false と表の名前を返す。
 */
export const estimate = (sql: string, priorSql: readonly string[], given: RowCounts): Estimate => {
  const schema = loadSchema(priorSql);
  // 前からある表は、見積もるファイルの頭での名前で、渡された行数を引く
  for (const [name, t] of schema.tables) {
    t.rows = undefined;
    t.added = 0;
    t.origin = name;
  }
  const ctx: Ctx = { schema, given, missing: new Set(), counting: true };
  const statements: StatementEstimate[] = [];
  splitStatements(sql).forEach((st, i) => {
    const r = apply(ctx, st);
    statements.push({
      index: i + 1,
      kind: r.kind,
      rows: r.rows,
      detail: r.detail,
      head: headOf(st.text),
    });
  });
  if (ctx.missing.size > 0) return { ok: false, missing: [...ctx.missing].sort(byCodeUnit) };
  const counted = statements.filter((s) => s.kind !== "unknown");
  return {
    ok: true,
    total: counted.reduce((a, s) => a + s.rows, 0),
    statements,
    unknown: statements.length - counted.length,
  };
};

/**
 * 空の D1（まだ 1 つも当てていない）に当てるときの見積もり。行数が渡されていない表を 0 行として数える。
 * 前のマイグレーションが INSERT で置いた行は数えない（初めの数行なので、上限との比べには効かない）
 */
export const estimateEmpty = (
  sql: string,
  priorSql: readonly string[],
  given: RowCounts,
): Estimate => {
  const e = estimate(sql, priorSql, given);
  if (e.ok) return e;
  return estimate(sql, priorSql, new Map([...given, ...e.missing.map((t) => [t, 0] as const)]));
};

// ---- 前のマイグレーション ----

const numberOf = (file: string): number | undefined => {
  const m = /^(\d+)_.*\.sql$/iu.exec(file);
  return m ? Number(m[1]) : undefined;
};

export const priorMigrations = (files: readonly string[], target: string): string[] => {
  const base = target.split(/[\\/]/u).pop()!;
  const n = numberOf(base);
  if (n === undefined) throw new Error(`マイグレーションの名前（NNNN_名前.sql）でない: ${base}`);
  return files
    .filter((f) => {
      const k = numberOf(f);
      return k !== undefined && k < n;
    })
    .sort((a, b) => numberOf(a)! - numberOf(b)! || a.localeCompare(b));
};

// ---- 行数の入力 ----

const TABLE_NAME = /^[A-Za-z_][\w$]*$/u;

const count = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw new Error(`${what} の行数が 0 以上の整数でない`);
  return v;
};

/** `name=N` を読む（--rows） */
export const parseRowsArg = (arg: string): [string, number] => {
  const m = /^([^=]+)=(\d+)$/u.exec(arg);
  if (!m || !TABLE_NAME.test(m[1]!)) throw new Error(`--rows は 表=行数 の形: ${arg}`);
  return [m[1]!.toLowerCase(), count(Number(m[2]), m[1]!)];
};

/** `wrangler d1 execute --json` の出力から行を取り出す（文ごとの結果をつなぐ） */
const rowsOfWranglerJson = (stdout: string): Record<string, unknown>[] => {
  const start = stdout.indexOf("[");
  if (start === -1) throw new Error("wrangler の出力に JSON が無い");
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(parsed)) throw new Error("wrangler の出力が配列でない");
  const rows: Record<string, unknown>[] = [];
  for (const result of parsed) {
    const r = (result as { results?: unknown } | null)?.results;
    if (!Array.isArray(r)) throw new Error("wrangler の出力に results が無い");
    rows.push(...(r as Record<string, unknown>[]));
  }
  return rows;
};

/** `npx wrangler d1 execute … --json` の出力（name と n の行）を読む */
export const rowsOfWranglerCounts = (json: string): Map<string, number> => {
  const out = new Map<string, number>();
  for (const row of rowsOfWranglerJson(json)) {
    const name = row["name"];
    if (typeof name !== "string" || !TABLE_NAME.test(name))
      throw new Error("行数のファイルの name が表の名前でない");
    out.set(name.toLowerCase(), count(row["n"], name));
  }
  return out;
};

// ---- 引数 ----

export type Options = {
  file: string;
  /** --schema-dir（無ければ見積もるファイルと同じディレクトリ） */
  schemaDir: string | undefined;
  rows: [string, number][];
  rowsFiles: string[];
  remaining: number | undefined;
  /** --empty（空の D1。行数が渡されていない表を 0 行にする） */
  empty: boolean;
};

export const USAGE =
  "使い方: node --experimental-strip-types scripts/estimate-d1-writes.ts <マイグレーション.sql> " +
  "[--rows 表=行数]... [--rows-file 行数.json] [--remaining 1 日の残り] [--schema-dir 前のマイグレーションの置き場] [--empty]";

export const parseArgs = (argv: readonly string[]): Options => {
  const { values, positionals } = readArgs(
    {
      args: [...argv],
      allowPositionals: true,
      options: {
        rows: { type: "string", multiple: true, default: [] },
        "rows-file": { type: "string", multiple: true, default: [] },
        remaining: { type: "string" },
        "schema-dir": { type: "string" },
        empty: { type: "boolean", default: false },
      },
    },
    USAGE,
  );
  if (positionals.length > 1) throw new Error(`マイグレーションは 1 つだけ: ${positionals[1]}`);
  const [file] = positionals;
  if (file === undefined) throw new Error(USAGE);
  const { remaining } = values;
  if (remaining !== undefined && !/^\d+$/u.test(remaining))
    throw new Error(`--remaining は 0 以上の整数: ${remaining}`);
  return {
    file,
    schemaDir: values["schema-dir"],
    rows: values.rows.map(parseRowsArg),
    rowsFiles: values["rows-file"],
    remaining: remaining === undefined ? undefined : Number(remaining),
    empty: values.empty,
  };
};

// ---- 出力 ----

export type Report = { text: string; exitCode: number };

/** --remaining を超えたら終わりの値を 2 にする */
export const renderReport = (file: string, e: Estimate, remaining: number | undefined): Report => {
  if (!e.ok) {
    return {
      text: `行数が渡されていない表がある（--rows か --rows-file で渡す）: ${e.missing.join(", ")}`,
      exitCode: 1,
    };
  }
  const width = Math.max(4, ...e.statements.map((s) => String(s.rows).length));
  const lines = [`見積もり（上限寄り。WHERE は見ず、表のすべての行を数える）: ${file}`];
  for (const s of e.statements) {
    const rows = s.kind === "unknown" ? "?".padStart(width) : String(s.rows).padStart(width);
    const note = s.kind === "unknown" ? "数えられない文" : s.detail;
    const suffix = note ? `  （${note}）` : "";
    lines.push(`${String(s.index).padStart(3)}  ${rows}  ${s.head}${suffix}`);
  }
  lines.push(`合計: ${e.total} 行（索引の行を含む）`);
  if (e.unknown > 0) lines.push(`数えられない文: ${e.unknown}（合計に入れていない。手で確かめる）`);
  let exitCode = 0;
  if (remaining !== undefined) {
    if (e.total > remaining) {
      lines.push(
        `1 日の残り ${remaining} 行を超える。ファイルを分けて、日をまたいで（0 時 UTC の後に）当てる。`,
      );
      exitCode = 2;
    } else {
      lines.push(`1 日の残り ${remaining} 行に収まる（残り ${remaining - e.total} 行）。`);
    }
  } else {
    lines.push(
      `--remaining で 1 日の残り（無料枠は 1 日 ${DAILY_WRITE_LIMIT} 行から今日の書き込みを引いた値）を渡すと比べる。`,
    );
  }
  return { text: lines.join("\n"), exitCode };
};
