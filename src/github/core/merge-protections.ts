/**
 * `.mergify.yml` の merge_protections を読み、PR が決まりを満たすかを決める（https://docs.mergify.com/merge-protections/）。
 * 列（queue_rules・auto_merge_conditions）は読まない。
 */
import { parse } from "yaml";

import {
  allMet,
  type Condition,
  conditionsOf,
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

type Protection = {
  name: string;
  when: readonly Condition[];
  success: readonly Condition[];
};

export type Verdict = {
  /** none は、当たる規則が無い（Mergify は neutral にし、GitHub は通す） */
  outcome: Outcome | "none";
  rules: readonly { name: string; outcome: Outcome; left: readonly string[] }[];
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

const RULE_KEYS = new Set(["name", "description", "if", "success_conditions"]);

function refuseUnknown(record: Record<string, unknown>, known: ReadonlySet<string>): void {
  const strange = Object.keys(record).filter((key) => !known.has(key));
  if (strange.length > 0) throw new Error(`知らない鍵 ${strange.join("・")}`);
}

/** 形が違う・ほかの設定を取り込む（extends）・知らない鍵があるなら投げる。決まりの一部だけを読んで通さないため */
export function protectionsOf(source: string): Protection[] {
  const root: unknown = parse(source);
  if (!isRecord(root)) throw new Error("設定の一番上が対応でない");
  // 書き損じた鍵を読み飛ばすと、決まりが無いとみなして通してしまう
  refuseUnknown(root, KNOWN_KEYS);
  const rules = "merge_protections" in root ? root.merge_protections : [];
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

/** 人が読む 1 行 */
const show = (condition: Condition): string =>
  condition.kind === "test"
    ? condition.text
    : `${condition.kind}(${condition.of.map(show).join(", ")})`;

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
      left: success.filter((c) => outcomeOf(c, facts) !== "met").map(show),
    }));
  const rules = [...rows, ...builtInRows(builtIn)];
  return { outcome: SEVEREST.find((o) => rules.some((r) => r.outcome === o)) ?? "none", rules };
}
