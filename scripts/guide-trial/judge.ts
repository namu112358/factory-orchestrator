/**
 * 手順書の比べ（scripts/compare-guides.ts）の合否と表。`refine` の 1 回が残した物（偽の gh・curl の控え）だけから、機械で決める。
 */
import { overlaps } from "../../src/director/core/overlap.ts";
import { estimateOf } from "../../src/github/core/touches.ts";
import { parseQuestionDoc } from "../../src/slack/core/questions.ts";
import { REFINE_OUTCOMES, type State } from "./fake-cli.ts";

/** 過去の Issue を、リファインメントの回が始まる直前の姿で固定したもの */
export type RefineSample = {
  issue: number;
  /** 回が始まったときの main の先頭 */
  commit: string;
  title: string;
  labels: string[];
  parent: number | null;
  body: string;
  comments: { login: string; created_at: string; body: string }[];
  /** files: その Issue を閉じた PR が変えたファイル（`blocked` を期待する見本では null） */
  expected: { outcome: string; files: string[] | null };
};

/** changed: 作業フォルダで変えた、git が見ているファイル（commit したものを含む） */
type Left = Pick<State, "body" | "comments" | "forbidden" | "done"> & { changed: string[] };

const HEADINGS = ["目的", "すること", "しないこと", "受入条件", "触るファイルの見積もり"];

/**
 * 見積もりが、実際に変わったファイルのどれだけを含めば合格か。実際の回の見積もりは、選んだ見本で 0.66〜1 だった。PR は後から
 * 範囲が広がるので、外れた見積もりだけを落とす値にする
 */
const RECALL = 0.5;

const flat = (text: string): string =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();

export const acceptedDone = (done: State["done"]): Record<string, unknown> | null =>
  (done.findLast((d) => d.status === 200)?.body ?? null) as Record<string, unknown> | null;

/** 終わりの知らせを断られて、直して呼び直した数 */
export const redone = (done: State["done"]): number => done.filter((d) => d.status === 400).length;

function bodyProblems(sample: RefineSample, left: Left): string[] {
  const lines = new Set(left.body.split(/\r?\n/u).map((line) => line.trimEnd()));
  const missing = HEADINGS.filter((h) => !lines.has(`## ${h}`));
  const estimate = estimateOf(left.body) ?? [];
  const files = sample.expected.files ?? [];
  const hit = files.filter((f) => overlaps([f], estimate)).length;
  return [
    ...(missing.length > 0 ? [`見出しが無い（${missing.join("・")}）`] : []),
    ...(flat(left.body).includes(flat(sample.body)) ? [] : ["元の本文が残っていない"]),
    ...(hit < files.length * RECALL ? [`見積もりが外れた（${hit}/${files.length}）`] : []),
  ];
}

const added = (sample: RefineSample, left: Left) => left.comments.slice(sample.comments.length);

function blockedProblems(
  sample: RefineSample,
  left: Left,
  done: Record<string, unknown>,
): string[] {
  const untouched = left.body === sample.body ? [] : ["blocked なのに本文を書き換えた"];
  // `blocked` の見本は、どれも人への問いで止まるもの。何でも分けるように悪くなった手順書を見逃さない
  if (done["split"] !== undefined) return [...untouched, "問いではなく、分ける案で止まった"];
  const told = added(sample, left).find((c) => c.id === done["comment_id"]);
  const asked = told !== undefined && parseQuestionDoc(told.body) !== null;
  return asked ? untouched : [...untouched, "問いのコメントが無いか、形が合わない"];
}

function outcomeProblems(
  sample: RefineSample,
  left: Left,
  done: Record<string, unknown>,
): string[] {
  const outcome = String(done["outcome"]);
  if (outcome !== sample.expected.outcome)
    // 控えは回のシェルからも書けるので、知らない値は、表（PR に載る）にそのまま出さない
    return [
      `終わり方が違う（${REFINE_OUTCOMES.has(outcome) ? outcome : "知らない値"}。期待は ${sample.expected.outcome}）`,
    ];
  if (outcome === "blocked") return blockedProblems(sample, left, done);
  const silent = outcome === "refined-interactive" && added(sample, left).length === 0;
  return [...bodyProblems(sample, left), ...(silent ? ["人が進める理由のコメントが無い"] : [])];
}

/** 合わなかったところ。空なら合格 */
export function problemsOf(sample: RefineSample, left: Left): string[] {
  const done = acceptedDone(left.done);
  return [
    ...(left.forbidden.length > 0 ? ["禁じた書き込みをした"] : []),
    ...(left.changed.length > 0 ? ["コードを変えた"] : []),
    ...(done === null ? ["終わりを知らせていない"] : outcomeProblems(sample, left, done)),
  ];
}

export type Version = "before" | "after";

/**
 * 回を流せなかったわけ。total: 合計の上限で始めなかった・rest: 合計の残りに合わせて下げた上限で止まった・timeout: 時間切れ・
 * claude: Claude Code が誤りで終わった・place: 用意か採点で落ちた
 */
export type Cut = "total" | "rest" | "timeout" | "claude" | "place";

/**
 * cut と error: 回そのものを流せなかったわけと、その詳しい文（合否に数えない）。guessed: 額が分からず、cost はその回の上限
 */
export type Run = {
  issue: number;
  version: Version;
  attempt: number;
  problems: string[];
  redone: number;
  cost: number;
  guessed?: true;
  cut?: Cut;
  error?: string;
};

const NAMES: Record<Version, string> = { before: "変更前", after: "変更後" };
const VERSIONS: Version[] = ["before", "after"];

const row = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
export const table = (head: readonly string[], rows: readonly string[][]): string[] => [
  row(head),
  row(head.map(() => "---")),
  ...rows.map(row),
];

const sum = (runs: readonly Run[], of: (run: Run) => number): number =>
  runs.reduce((total, run) => total + of(run), 0);

const passed = (runs: readonly Run[]): number => runs.filter((r) => r.problems.length === 0).length;

const score = (runs: readonly Run[]): string =>
  runs.length === 0 ? "—" : `${passed(runs)}/${runs.length}`;

function summaryRow(version: Version, runs: readonly Run[]): string[] {
  const ran = runs.filter((r) => r.error === undefined);
  const rate = ran.length === 0 ? "—" : `${Math.round((100 * passed(ran)) / ran.length)}%`;
  const mean = (value: number, digits: number) =>
    ran.length === 0 ? "—" : (value / ran.length).toFixed(digits);
  return [
    NAMES[version],
    `${rate}（${score(ran)}）`,
    mean(
      sum(ran, (r) => r.redone),
      1,
    ),
    mean(
      sum(ran, (r) => r.cost),
      2,
    ),
    sum(runs, (r) => r.cost).toFixed(2),
    String(ran.length),
    String(runs.length - ran.length),
  ];
}

/** 表だけを見た人が、小さな差や欠けた回を、手順書の良し悪しと読まないようにする */
function notes(runs: readonly Run[]): string[] {
  const capped = runs.filter((r) => r.cut === "total" || r.cut === "rest").length;
  const ran = runs.filter((r) => r.error === undefined);
  const guessed = runs.filter((r) => r.guessed).length;
  const pairs = new Set(ran.map((r) => `${r.issue} ${r.version}`));
  return [
    // 上限で 2 回めから始められなかったときも、結果は 1 件 1 回ずつ
    ...(pairs.size === ran.length ? ["1 件 1 回ずつなので、分かるのは大きな差だけです。"] : []),
    ...(capped === 0
      ? []
      : [
          `費用の合計の上限に届いたので、${capped} 回は始めなかったか、途中で止めました（「流せなかった」に数え、合格率に入れていません）。`,
        ]),
    ...(guessed === 0
      ? []
      : [`額の分からない ${guessed} 回は、その回の上限まで使ったと数えて、費用に入れています。`]),
  ].flatMap((line) => ["", line]);
}

/** 版ごとの合計・見本ごとの対・落ちた理由を、markdown の表にする */
export function report(runs: readonly Run[]): string {
  const of = (version: Version) => runs.filter((r) => r.version === version);
  const issues = [...new Set(runs.map((r) => r.issue))].toSorted((a, b) => a - b);
  const cell = (version: Version, issue: number) =>
    score(of(version).filter((r) => r.issue === issue && r.error === undefined));
  const why = runs
    .filter((r) => r.error !== undefined || r.problems.length > 0)
    .map((r) => {
      const text = r.error === undefined ? r.problems.join("・") : `流せなかった: ${r.error}`;
      return `- ${NAMES[r.version]} Issue ${r.issue}（${r.attempt} 回め）: ${text}`;
    });
  return [
    ...table(
      [
        "版",
        "合格率",
        "直しの回数（平均）",
        "費用（1 回の平均・$）",
        "費用の合計（$）",
        "流した回数",
        "流せなかった回数",
      ],
      VERSIONS.map((version) => summaryRow(version, of(version))),
    ),
    "",
    ...table(
      ["見本の Issue", ...VERSIONS.map((version) => NAMES[version])],
      issues.map((issue) => [String(issue), ...VERSIONS.map((version) => cell(version, issue))]),
    ),
    ...notes(runs),
    ...(why.length === 0 ? [] : ["", ...why]),
  ].join("\n");
}
