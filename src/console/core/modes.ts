import * as v from "valibot";

import { FIRE_PORT_ORDER_NAMES } from "../../dispatch/core/fire-budget.ts";
import { record } from "../../flow/core/schema.ts";

/**
 * 管理画面から、見るリポジトリの動かし方（mode）を切り替えるときの確かめ（docs/design/console.md）
 */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** URL に入れるので、形の合うものだけを通す */
const APP_SLUG = /^[a-z0-9-]+$/u;

const changeSchema = record({
  repository: v.pipe(v.string(), v.regex(REPOSITORY)),
  mode: v.picklist(["shadow", "live", "paused"]),
  /** live にするときの気がかりを、読んだうえで進める */
  confirmed: v.optional(v.boolean(), false),
});

export type ModeChange = v.InferOutput<typeof changeSchema>;

export function parseModeChange(body: unknown): ModeChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

/**
 * 本体の Worker が毎時置く様子（src/dispatch/stored-ports.ts の workerFacts）。読めない値は false。
 * app_missing: App のインストールに足りない権限（`名前:段`）。読めなかったときは null
 */
const factsSchema = v.object({
  app_missing: v.optional(v.nullable(v.array(v.string())), null),
  /** App（環境の値か、画面から作ったもの）を持って動いているか */
  app: v.optional(v.boolean(), false),
  /** その App の URL の名前。null は、読めなかったか、まだ伝えていない（前の版の本体の Worker） */
  app_slug: v.optional(v.fallback(v.nullable(v.pipe(v.string(), v.regex(APP_SLUG))), null), null),
  claim_key: v.optional(v.boolean(), false),
  otlp_key: v.optional(v.boolean(), false),
  /** null は、まだ伝えていない（前の版の本体の Worker） */
  slack_env: v.optional(v.nullable(v.boolean()), null),
  /** 同じ（Axiom の 5 つの値がそろっているか） */
  axiom_env: v.optional(v.nullable(v.boolean()), null),
  /** 環境の値に置いた、ログイン名（小文字）→ Slack の ID。null は、まだ伝えていない */
  slack_users: v.optional(v.fallback(v.nullable(v.record(v.string(), v.string())), null), null),
  slack_users_broken: v.optional(v.boolean(), false),
  port_key: v.optional(v.boolean(), false),
  default_port: v.optional(v.boolean(), false),
  default_ports: v.optional(v.boolean(), false),
  env_ports: v.optional(v.boolean(), false),
  url: v.optional(v.string(), ""),
  /** ツールの名前の設定（TOOL_SETTINGS）のうち、環境の値に置いたもの */
  tools: v.optional(v.fallback(v.record(v.string(), v.string()), {}), {}),
  /** 同時に進める数（LIMIT_VARS）のうち、環境の値に置いたもの。null は、まだ伝えていない（前の版の本体の Worker） */
  limits: v.optional(v.fallback(v.nullable(v.record(v.string(), v.string())), null), null),
  /** 環境の値で決まる、起動用 API の使い方。null は、まだ伝えていない（同じ） */
  fire_port_order: v.optional(
    v.fallback(v.nullable(v.picklist(FIRE_PORT_ORDER_NAMES)), null),
    null,
  ),
});

type WorkerFacts = v.InferOutput<typeof factsSchema>;

export function parseFacts(text: string | undefined): WorkerFacts | null {
  try {
    const read = v.safeParse(factsSchema, JSON.parse(text ?? ""));
    return read.success ? read.output : null;
  } catch {
    return null;
  }
}

/** 様子は毎時置く。2 回続けて置けていなければ、古いとする */
const STALE_MS = 2 * 60 * 60 * 1000 + 10 * 60 * 1000;

export type Readiness = {
  facts: WorkerFacts | null;
  checkedAt: number | null;
  /** そのリポジトリに登録した口（本体の Worker が置いた今の公開鍵で暗号にしたもの）の数 */
  ports: number;
};

type Warning = [boolean, string];

function appWarnings({ app_missing: missing }: WorkerFacts): Warning[] {
  return [
    [
      missing === null,
      "GitHub App の権限を読めませんでした（App がこのアカウントに入っていないか、GitHub が答えませんでした）",
    ],
    [
      missing !== null && missing.length > 0,
      `GitHub App の権限が足りません: ${(missing ?? []).join("、")}（足した後、App を入れたアカウントで承認します）`,
    ],
  ];
}

/**
 * 環境の値の口は、中身（どのリポジトリの口か）を様子に入れないので、あるかどうかまでしか言えない。
 * 台帳のリポジトリは、自分の名前を書いた口だけを使う（src/dispatch/core/ports.ts の usedHere・fallbackSet）
 */
function portWarnings(facts: WorkerFacts, ports: number): Warning[] {
  const inEnv = facts.env_ports || facts.default_ports || facts.default_port;
  return [
    [
      ports > 0 && !facts.port_key,
      "本体の Worker に、登録した起動用 API を開ける鍵（FIRE_PORTS_PRIVATE_KEY）がありません（登録した起動用 API では起動できません）",
    ],
    [
      ports === 0 && !inEnv,
      "このリポジトリに登録した起動用 API がありません（本体の Worker の環境の値にも起動用 API が無いので、起動できません）",
    ],
    [
      ports === 0 && inEnv,
      "このリポジトリに登録した起動用 API がありません。本体の Worker の環境の値に起動用 API はありますが、このリポジトリで使えるかは、画面からは分かりません（台帳のリポジトリは、自分の名前を書いた起動用 API だけを使い、ROUTINE_FIRE_URL は使いません）",
    ],
  ];
}

/**
 * live にする前の気がかり（空なら無い）。live は、GitHub に書き、Routine を起動する決定なので、
 * 動かしてから見つけていた抜け（鍵・権限・口）を、先に出す
 */
export function liveWarnings(ready: Readiness, now: number): string[] {
  const { facts, checkedAt, ports } = ready;
  if (facts === null || checkedAt === null) {
    return [
      "本体の Worker の様子がありません。本体の Worker は、自分のアカウント（GitHub App の持ち主。App を置いていなければ GITHUB_ACCOUNT）が分かるときだけ、毎時、様子を置きます（App の鍵が違う・App も GITHUB_ACCOUNT も置いていない・配ってから 1 時間たっていない・マイグレーションを当てていない、のどれかです）",
    ];
  }
  const warnings: Warning[] = [
    [
      now - checkedAt > STALE_MS,
      "本体の Worker の様子が古い（毎時の仕事が動いていないか、GitHub App の持ち主を読めなくなっています。下の気がかりは、古い様子からのものです）",
    ],
    ...appWarnings(facts),
    [!facts.claim_key, "/claim の鍵が置かれていません"],
    [!facts.otlp_key, "OTLP の鍵が置かれていません（生存の印と費用を受けられません）"],
    ...portWarnings(facts, ports),
  ];
  return warnings.filter(([bad]) => bad).map(([, text]) => text);
}
