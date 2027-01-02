/**
 * 上限の定義（limits.json）を読む。コードは種類の一覧だけを持ち、値・理由・当たると起きることは JSON から引く。
 * 両者の一致と形は limitErrors で確かめる（test/core/limits.test.ts）。載せる線は docs/design/limits.md
 */
import * as v from "valibot";

import data from "./limits.json" with { type: "json" };

const LIMIT_IDS = [
  "start-deadline",
  "ai-deadline",
  "outside-deadline",
  "max-fixes",
  "conflict-fix-gap",
  "max-reassess",
  "wip-per-owner",
  "max-expired",
  "max-blocked",
  "fire-wait",
  "requeue-hold",
  "fire-per-port",
  "fire-window",
  "fire-hold-refine",
  "fire-hold-implement",
  "fire-per-account",
  "read-floor-calm",
  "read-floor-urgent",
  "net-per-sweep",
  "console-wip-choice",
  "fire-failures",
  "fire-queue-retries",
  "github-sync-attempts",
  "judge-attempts",
  "reclaims",
  "label-setup-attempts",
  "account-rest-strikes",
  "account-rest",
  "run-ports-keep",
  "ports-per-owner",
  "refine-priority-per-owner",
  "refine-scope-per-owner",
  "handoff-wait",
  "claude-key-rest",
  "claude-key-short-rest",
  "ask-deadline",
  "ask-fires",
  "remaining-length",
  "conflict-rechecks",
  "read-attempts",
  "reviews-per-alarm",
  "reads-per-alarm",
  "flush-batches",
  "max-continues",
  "attended-head",
  "attended-pull",
  "attended-quiet",
  "check-ask",
  "reads-per-hour",
  "auto-pick-per-day",
  "auto-start-per-day",
  "read-page",
  "thread-comments",
  "installation-pages",
  "stale-session",
  "split-children",
  "auto-split-wait",
  "d1-rows-per-hour",
  "director-rows-per-day",
  "throttle-ratio",
  "outbox-ratio",
  "forward-attempts",
  "forward-per-run",
  "d1-dead-after",
  "missing-method-retries",
  "uninstalls-per-run",
  "permission-wait",
  "net-window",
  "delivery-pages",
  "blocker-reads",
  "approval-recheck-pages",
  "pull-facts-keep",
  "pull-facts-per-run",
  "pull-facts-pages",
  "finding-keep",
  "finding-reads",
  "judgment-keep",
] as const;
type LimitId = (typeof LIMIT_IDS)[number];

const VALUES: ReadonlyMap<string, number | null> = new Map(data.limits.map((l) => [l.id, l.value]));

/** 定義の単位のままの値。既定が上限なしなら null */
export function capOf(id: LimitId): number | null {
  const value = VALUES.get(id);
  if (value === undefined) throw new Error(`limits.json に ${id} が無い`);
  return value;
}

/** 値のある上限の、定義の単位のままの値 */
export function limitOf(id: LimitId): number {
  const value = capOf(id);
  if (value === null) throw new Error(`${id} は既定が上限なし（capOf で読む）`);
  return value;
}

const UNITS: ReadonlyMap<string, string> = new Map(data.limits.map((l) => [l.id, l.unit]));
const UNIT_MS: ReadonlyMap<string, number> = new Map([
  ["秒", 1000],
  ["分", 60_000],
  ["日", 86_400_000],
]);

/** 時間で持つ上限をミリ秒で */
export function limitMs(id: LimitId): number {
  const unitMs = UNIT_MS.get(UNITS.get(id) ?? "");
  if (unitMs === undefined) throw new Error(`${id} は時間の上限でない`);
  return limitOf(id) * unitMs;
}

/** 束では使わないので、スキーマは呼ばれたときに作る（flow.ts の flowSchema と同じ） */
function limitsSchema() {
  const TEXT = v.pipe(
    v.string("が文字列でない"),
    v.check((s) => s.trim() !== "", "が空"),
  );
  const row = v.strictObject({
    id: TEXT,
    /** null は、既定が上限なし（env で置いたときだけ効く） */
    value: v.nullable(
      v.pipe(v.number("が数でない"), v.integer("が整数でない"), v.minValue(1, "が 1 より小さい")),
    ),
    unit: v.picklist(["回", "件", "分", "%", "文字", "秒", "日", "行", "ページ"], "が知らない単位"),
    /** PR・Issue ごとに数えるものは repository とし、何ごとに数えるかは effect に書く */
    scope: v.picklist(["global", "account", "repository", "owner", "port"], "が知らない範囲"),
    /** 上書きする環境の値 */
    env: v.nullable(TEXT),
    decidedBy: v.picklist(["owner", "external", "ai", "unknown"], "が知らない決めた人"),
    reason: TEXT,
    effect: TEXT,
    /** 当たった回数を数えているか */
    counted: v.boolean("が真偽でない"),
    /** 当たったことが出る、ほかの画面か Issue */
    seenIn: v.nullable(TEXT),
  });
  return v.strictObject({ limits: v.array(row, "が配列でない") });
}

/** envNames: 本体の Worker が読む環境の値の名前 */
export function limitErrors(raw: unknown, envNames: readonly string[]): string[] {
  const shape = v.safeParse(limitsSchema(), raw);
  if (!shape.success) return shape.issues.map((i) => `${v.getDotPath(i) ?? ""} ${i.message}`);
  const { limits } = shape.output;
  const ids = limits.map((l) => l.id);
  return [
    ...LIMIT_IDS.filter((id) => !ids.includes(id)).map((id) => `${id} が無い`),
    ...ids
      .filter((id) => !(LIMIT_IDS as readonly string[]).includes(id))
      .map((id) => `${id} はコードに無い`),
    ...ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `${id} が重なっている`),
    ...limits
      .filter((l) => l.value === null && l.env === null)
      .map((l) => `${l.id} は env が無いので、value を null にできない`),
    ...limits
      .filter((l) => l.env !== null && !envNames.includes(l.env))
      .map((l) => `${l.id} の env の ${l.env} は env-names.ts に無い`),
  ];
}
