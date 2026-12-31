/**
 * `.mergify.yml` の merge_protections を読み、PR が決まりを満たすかを決める（https://docs.mergify.com/merge-protections/）。
 * 自分で列に入れる条件（auto_merge_conditions）も読む。列そのもの（queue_rules）は読まない。
 */
import { parse } from "yaml";

import {
  allMet,
  type Condition,
  conditionsOf,
  type Fact,
  type Facts,
  type Outcome,
  outcomeOf,
} from "./mergify-condition.ts";

/** Mergify が既定のブランチから読む順（https://docs.mergify.com/configuration/file-format/） */
export const CONFIG_PATHS = [
  ".mergify.yml",
  ".mergify.yaml",
  ".mergify/config.yml",
  ".mergify/config.yaml",
  ".github/mergify.yml",
  ".github/mergify.yaml",
] as const;

/** Factory の答えの名前（スクリプトの commit status と、App のチェック）。自分の答えを条件に数えないように、事実から外す */
export const CHECK_NAME = "Trunk Merge Protection";

type Protection = {
  name: string;
  when: readonly Condition[];
  success: readonly Condition[];
};

export type Verdict = {
  /** none は、当たる規則が無い（Mergify は neutral にし、GitHub は通す） */
  outcome: Outcome | "none";
  rules: readonly { name: string; outcome: Outcome; left: readonly string[] }[];
  /** 自分で列に入れる条件（auto_merge_conditions）を、PR ごとに当てた答え。設定に無ければ、無いか空 */
  autoMerge?: readonly AutoMerge[];
};

/** own は、その PR だけの決まりの合否（Verdict の合否は、同じ commit の PR をまとめたもの） */
type AutoMerge = {
  pr: number;
  own: Verdict["outcome"];
  outcome: Outcome;
  left: readonly string[];
};

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** 一番上に書ける鍵（https://docs.mergify.com/mergify-configuration-schema.json） */
const KNOWN_KEYS = new Set([
  "commands_restrictions",
  "conflict_resolvers",
  "defaults",
  "merge_protections",
  "merge_protections_settings",
  "merge_queue",
  "priority_rules",
  "pull_request_rules",
  "queue_rules",
  "scopes",
  "shared",
]);

const SETTING_KEYS = new Set(["auto_merge_conditions", "post_comment", "reporting_method"]);

const RULE_KEYS = new Set(["name", "description", "if", "success_conditions"]);

function refuseUnknown(record: Record<string, unknown>, known: ReadonlySet<string>): void {
  const strange = Object.keys(record).filter((key) => !known.has(key));
  if (strange.length > 0) throw new Error(`知らない鍵 ${strange.join("・")}`);
}

export type Config = {
  protections: readonly Protection[];
  /** 自分で列に入れる条件（https://docs.mergify.com/merge-protections/auto-merge/）。null なら、自分では入れない */
  autoMerge: readonly Condition[] | null;
};

/** 形が違う・ほかの設定を取り込む（extends）・知らない鍵があるなら投げる。決まりの一部だけを読んで通さないため */
export function configFrom(source: string): Config {
  const root: unknown = parse(source);
  if (!isRecord(root)) throw new Error("設定の一番上が対応でない");
  // 書き損じた鍵を読み飛ばすと、決まりが無いとみなして通してしまう
  refuseUnknown(root, KNOWN_KEYS);
  return {
    protections: protectionsOf("merge_protections" in root ? root.merge_protections : []),
    autoMerge: autoMergeOf(root.merge_protections_settings ?? {}),
  };
}

function protectionsOf(rules: unknown): Protection[] {
  if (!Array.isArray(rules)) throw new Error("merge_protections が並びでない");
  return rules.map((rule: unknown) => {
    if (!isRecord(rule) || typeof rule.name !== "string") throw new Error("規則に name が無い");
    refuseUnknown(rule, RULE_KEYS);
    return {
      name: rule.name,
      when: conditionsOf(rule.if),
      success: conditionsOf(rule.success_conditions),
    };
  });
}

function autoMergeOf(settings: unknown): Config["autoMerge"] {
  if (!isRecord(settings)) throw new Error("merge_protections_settings が対応でない");
  refuseUnknown(settings, SETTING_KEYS);
  const conditions = settings.auto_merge_conditions ?? null;
  return conditions === null ? null : conditionsOf(conditions);
}

/** 人が読む 1 行 */
const show = (condition: Condition): string =>
  condition.kind === "test"
    ? condition.text
    : `${condition.kind}(${condition.of.map(show).join(", ")})`;

const leftOf = (conditions: readonly Condition[], facts: Facts): string[] =>
  conditions.filter((c) => outcomeOf(c, facts) !== "met").map(show);

/** draft は、設定に書いていなくても入れない（Mergify の列と同じ） */
export function judgeAutoMerge(
  conditions: readonly Condition[],
  facts: Facts,
  pull: Pick<AutoMerge, "pr" | "own">,
): AutoMerge {
  const all: Condition[] = [...conditions, { kind: "test", text: "-draft" }];
  return { ...pull, outcome: allMet(all, facts), left: [...new Set(leftOf(all, facts))] };
}

/** 今、列に入れる PR。1 つ以上の決まりが当たってすべて満たし、列に入れる条件にも合うもの。当たる決まりが無ければ、確かめた物が無いので入れない */
export const entering = ({ outcome, autoMerge = [] }: Verdict): number[] =>
  outcome === "met"
    ? autoMerge.filter((a) => a.own === "met" && a.outcome === "met").map((a) => a.pr)
    : [];

type Row = Verdict["rules"][number];

/** 設定に書かなくても当たる決まり（https://docs.mergify.com/merge-protections/builtin/）。本文の Depends-On・Merge-After は判定しない */
type BuiltIn = {
  body: string;
  /** Stacked PR の下の層が、まだマージされていない */
  stacked: boolean;
  /** この PR が入れようとする設定を読めない理由 */
  brokenConfig?: string | undefined;
};

const HEADERS = /^[ \t]*(?:Depends-On|Merge-After):/imu;

const builtInRows = ({ body, stacked, brokenConfig }: BuiltIn): Row[] => [
  ...(HEADERS.test(body)
    ? [{ name: "本文の Depends-On・Merge-After", outcome: "unknown" as const, left: [] }]
    : []),
  ...(stacked ? [{ name: "下の層の PR を先に入れる", outcome: "unmet" as const, left: [] }] : []),
  ...(brokenConfig === undefined
    ? []
    : [{ name: "変えた後の設定を読める", outcome: "unmet" as const, left: [brokenConfig] }]),
];

const SEVEREST = ["unmet", "unknown", "waiting", "met"] as const;

export function judge(protections: readonly Protection[], facts: Facts, builtIn: BuiltIn): Verdict {
  const rows = protections
    // 判定できない if は、当たるとみなす（Mergify と同じ）
    .filter(({ when }) => ["met", "unknown"].includes(allMet(when, facts)))
    .map(({ name, success }): Row => ({
      name,
      outcome: allMet(success, facts),
      left: leftOf(success, facts),
    }));
  const rules = [...rows, ...builtInRows(builtIn)];
  return { outcome: SEVEREST.find((o) => rules.some((r) => r.outcome === o)) ?? "none", rules };
}

/** PR が開いている間に変わらない事実（ラベル・チェック・レビューは入れない） */
type Fixed = {
  number: number;
  author: string;
  head: string;
  headRepository: string;
  base: string;
  repository: string;
};

const fixedFacts = (pull: Fixed): Facts =>
  new Map<string, Fact>([
    ["number", pull.number],
    ["author", pull.author],
    ["head", pull.head],
    ["head-repo-full-name", pull.headRepository],
    ["from-fork", pull.headRepository !== pull.repository],
    ["base", pull.base],
    ["repository-full-name", pull.repository],
    // Ready になり、列にいないときに当たる決まりも見る
    ["draft", false],
    ["queue-position", -1],
  ]);

/** 当たるのが確かで、満たせないのも確かな決まりがあるか。事実に無い属性は「判定できない」になり、数えない */
const neverMet = (protections: readonly Protection[], facts: Facts): boolean =>
  protections.some(
    ({ when, success }) => allMet(when, facts) === "met" && allMet(success, facts) === "unmet",
  );

/** 今の作者では入らず、作者だけを prAuthor に替えれば止まらない PR か（作り直せば進む PR だけを選ぶ） */
export const blockedOnlyByAuthor = (
  protections: readonly Protection[],
  pull: Fixed,
  prAuthor: string,
): boolean =>
  neverMet(protections, fixedFacts(pull)) &&
  !neverMet(protections, fixedFacts({ ...pull, author: prAuthor }));

const readsAuthor = (condition: Condition): boolean =>
  condition.kind === "test"
    ? /^-?author(?![a-z-])/u.test(condition.text.trim())
    : condition.of.some(readsAuthor);

/** 作者を満たす条件にした決まりがあるか。無ければ、blockedOnlyByAuthor に当たる PR は無い */
export const limitsAuthor = (protections: readonly Protection[]): boolean =>
  protections.some(({ when, success }) => [...when, ...success].some(readsAuthor));

const MARK: Readonly<Record<Outcome, string>> = {
  met: "満たした",
  waiting: "チェックを待っている",
  unmet: "満たしていない",
  unknown: "判定できない",
};

const section = (title: string, left: readonly string[]): string =>
  [`### ${title}`, ...left.map((c) => `- \`${c}\``)].join("\n");

export function summaryOf(verdict: Verdict): string {
  const enters = entering(verdict);
  return [
    ...verdict.rules.map(({ name, outcome, left }) => section(`${MARK[outcome]}: ${name}`, left)),
    ...(verdict.autoMerge ?? []).map(({ pr, own, outcome, left }) => {
      const answer = enters.includes(pr) ? "列に入れる" : "まだ入れない";
      const why = own === "none" ? "・当たる決まりが無い" : "";
      return section(`Trunk Auto Merge #${pr}: ${answer}（条件は${MARK[outcome]}${why}）`, left);
    }),
  ].join("\n\n");
}

export const TITLE: Readonly<Record<Verdict["outcome"], string>> = {
  ...MARK,
  met: "マージの決まりをすべて満たした",
  none: "当たる決まりが無い",
};

/** 読めなかったときの答え。前の success を残さないために書く */
export const UNREADABLE: Verdict = {
  outcome: "unknown",
  rules: [{ name: "設定か PR を読めなかった", outcome: "unknown", left: [] }],
};
