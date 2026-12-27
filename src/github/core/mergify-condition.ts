/**
 * Mergify の条件（https://docs.mergify.com/configuration/conditions/）を読み、PR の事実に当てる。
 * 読めない条件・持っていない属性は、真とも偽とも言わずに「判定できない」（unknown）にする。呼ぶ側は、それを通さない
 */

/** waiting は、今は満たしていないが、走っているチェックが終われば満たしうる */
export type Outcome = "met" | "waiting" | "unmet" | "unknown";

/**
 * 並びは「どれかが当たる」。count は `#` で数えた値（並びの長さと違うか、並びを持たないとき）。unclear は、並びに入れるべきかを
 * 決められない値で、これに左右される条件は判定できない
 */
export type Fact =
  | boolean
  | string
  | number
  | { values?: readonly string[]; count?: number; unclear?: readonly string[] };

/** 属性の名前 → 値。無い名前は unknown になる */
export type Facts = ReadonlyMap<string, Fact>;

export type Condition =
  | { kind: "test"; text: string }
  | { kind: "and" | "or" | "not"; of: readonly Condition[] };

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** 設定の並び（`true` は「条件なし」）を読む。形が違えば投げる */
export function conditionsOf(raw: unknown): Condition[] {
  if (raw === true) return [];
  if (!Array.isArray(raw)) throw new Error("条件が並びでない");
  return raw.map(conditionOf);
}

function conditionOf(raw: unknown): Condition {
  if (typeof raw === "string") return { kind: "test", text: raw };
  const [entry, ...rest] = isRecord(raw) ? Object.entries(raw) : [];
  if (entry === undefined || rest.length > 0) throw new Error("条件を読めない");
  return groupOf(...entry);
}

function groupOf(kind: string, inner: unknown): Condition {
  if (kind !== "and" && kind !== "or" && kind !== "not")
    throw new Error(`知らない組み合わせ ${kind}`);
  // not の中は、並びのほかに、and・or を 1 つだけ直に書ける
  const single = kind === "not" && !Array.isArray(inner);
  const of = single ? [conditionOf(inner)] : conditionsOf(inner);
  // 空の or は偽、空の and は真と読めてしまう。書き損じとして断る
  if (of.length === 0) throw new Error(`${kind} が空`);
  return { kind, of };
}

const allOf = (outcomes: readonly Outcome[]): Outcome =>
  (["unmet", "unknown", "waiting"] as const).find((o) => outcomes.includes(o)) ?? "met";

const anyOf = (outcomes: readonly Outcome[]): Outcome =>
  (["met", "unknown", "waiting"] as const).find((o) => outcomes.includes(o)) ?? "unmet";

/** waiting は「今は満たしていない」なので、否定すると満たす */
const inverted = (outcome: Outcome): Outcome => {
  if (outcome === "unknown") return outcome;
  return outcome === "met" ? "unmet" : "met";
};

export const allMet = (conditions: readonly Condition[], facts: Facts): Outcome =>
  allOf(conditions.map((c) => outcomeOf(c, facts)));

export function outcomeOf(condition: Condition, facts: Facts): Outcome {
  if (condition.kind === "test") return testOutcome(condition.text, facts);
  if (condition.kind === "or") return anyOf(condition.of.map((c) => outcomeOf(c, facts)));
  const all = allMet(condition.of, facts);
  return condition.kind === "not" ? inverted(all) : all;
}

const TEST = /^(-?)(#?)([a-z][a-z-]*)(?:\s*(~=|\*=|!=|≠|>=|≥|<=|≤|[=:<>])(.*))?$/su;

const ALIAS: Readonly<Record<string, string>> = { ":": "=", "≠": "!=", "≥": ">=", "≤": "<=" };

/** 条件の 1 行を分けたもの。operator が無いのは、真偽の属性をそのまま書いたとき */
type Test = {
  negated: boolean;
  counted: boolean;
  name: string;
  operator: string | undefined;
  expected: string;
};

function testOf(text: string): Test | undefined {
  const found = TEST.exec(text.trim());
  if (found === null) return undefined;
  const [, minus, hash, name = "", operator, value = ""] = found;
  return {
    negated: minus === "-",
    counted: hash === "#",
    name,
    operator: operator && (ALIAS[operator] ?? operator),
    expected: value.trim(),
  };
}

function testOutcome(text: string, facts: Facts): Outcome {
  const test = testOf(text);
  const fact = test && facts.get(test.name);
  if (test === undefined || fact === undefined) return "unknown";
  const holds = holdsNow(test, fact);
  if (holds === undefined) return "unknown";
  if (holds !== test.negated) return "met";
  return waits(test, facts) ? "waiting" : "unmet";
}

/** 1 つの値を `=` で指す条件は、その値が決められないときだけ左右される */
const unclearFor = ({ counted, operator, expected }: Test, fact: Fact): boolean => {
  const unclear = typeof fact === "object" ? (fact.unclear ?? []) : [];
  return counted || operator !== "=" ? unclear.length > 0 : unclear.includes(expected);
};

function holdsNow(test: Test, fact: Fact): boolean | undefined {
  if (unclearFor(test, fact)) return undefined;
  const { counted, name, operator, expected } = test;
  if (operator !== undefined)
    return compared(counted ? countOf(fact) : fact, operator, expected, name);
  return typeof fact === "boolean" && !counted ? fact : undefined;
}

function countOf(fact: Fact): number | undefined {
  return typeof fact === "object" ? (fact.count ?? fact.values?.length) : undefined;
}

/** 満たしていない条件を、人が動かなくても、走っているチェックが終われば満たしうるか */
function waits({ negated, counted, name, operator, expected }: Test, facts: Facts): boolean {
  if (!name.startsWith("check-")) return false;
  const running = valuesOf(facts.get("check-pending")) ?? [];
  // 1 つのチェックを名前で指していなければ、どれかが走っている間は待つ
  if (counted || operator !== "=") return running.length > 0;
  // 否定が満たせないのは、そのチェックが今その結果だから。走っている結果だけが、ひとりでに変わる
  if (negated) return name === "check-pending";
  return running.includes(expected) || valuesOf(facts.get("check"))?.includes(expected) !== true;
}

/** undefined は判定できない */
function compared(
  fact: Fact | undefined,
  operator: string,
  expected: string,
  name: string,
): boolean | undefined {
  if (typeof fact === "number") return numbers(fact, operator, expected);
  const values = valuesOf(fact);
  return values && literal(expected, name) ? texts(values, operator, expected) : undefined;
}

function valuesOf(fact: Fact | undefined): readonly string[] | undefined {
  if (typeof fact === "string") return [fact];
  return typeof fact === "object" ? fact.values : undefined;
}

function texts(values: readonly string[], operator: string, expected: string): boolean | undefined {
  if (operator === "=") return values.includes(expected);
  if (operator === "!=") return !values.includes(expected);
  const pattern = operator === "~=" ? regexOf(expected) : undefined;
  if (pattern === undefined || values.some((v) => readsApart(expected, v))) return undefined;
  return values.some((v) => pattern.test(v));
}

/** 引用符・`{{ author }}` の置き換え・チームの名前（`@org/team`）は読まない。チェックの `@` は `@<App>/<名前>` の形だけ */
function literal(expected: string, name: string): boolean {
  if (expected === "" || /^["']|\{\{/u.test(expected)) return false;
  if (!expected.startsWith("@")) return true;
  return name.startsWith("check") && /^@[^/]+\/./u.test(expected);
}

function numbers(actual: number, operator: string, raw: string): boolean | undefined {
  if (!/^-?\d+$/u.test(raw)) return undefined;
  const expected = Number(raw);
  const answers: Readonly<Record<string, boolean>> = {
    "=": actual === expected,
    "!=": actual !== expected,
    ">=": actual >= expected,
    ">": actual > expected,
    "<=": actual <= expected,
    "<": actual < expected,
  };
  return answers[operator];
}

const NO_CASE = "(?i)";

/**
 * Mergify の正規表現は Python のもの（https://docs.mergify.com/configuration/data-types/）。JavaScript と同じ意味になる書き方だけを
 * 読む: 文字そのもの・`^`・`$`・`.`・`|`・`( )`・`(?: )`・`[ ]`・繰り返し・記号のエスケープ・先頭の `(?i)`。ほか（`\w`・`\1`・先読みなど）は
 * 違う答えを出しうるので判定できない
 */
function regexOf(source: string): RegExp | undefined {
  const ignoreCase = source.startsWith(NO_CASE);
  const body = ignoreCase ? source.slice(NO_CASE.length) : source;
  const bare = body.replaceAll(/\\[^\p{L}\p{N}]/gu, "x").replaceAll("(?:", "(");
  // `[]` と `[^]` は、Python では `]` を含む集合の始まり、JavaScript では空の集合
  if (/\\|\(\?|\[\^?\]/u.test(bare)) return undefined;
  try {
    return new RegExp(body, ignoreCase ? "iu" : "u");
  } catch {
    return undefined;
  }
}

/** 大文字と小文字のある、ASCII の外の文字（日本語は入らない） */
const FOREIGN_CASE = /(?!\p{ASCII})\p{Changes_When_Casemapped}/u;

/** 値によって Python と答えの違いうる組み合わせ: 終わりの改行と `$`、改行に似た文字と `.`、ASCII の外の大文字と小文字 */
function readsApart(source: string, value: string): boolean {
  if (source.includes("$") && value.endsWith("\n")) return true;
  if (source.includes(".") && /[\r\u2028\u2029]/u.test(value)) return true;
  return source.startsWith(NO_CASE) && FOREIGN_CASE.test(source + value);
}
