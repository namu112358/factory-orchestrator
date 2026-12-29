import * as v from "valibot";

import type {
  AxiomKind,
  AxiomProbeResult,
  AxiomProbeStatus,
} from "../../dispatch/core/axiom-target.ts";
import { record } from "../../flow/core/schema.ts";

/** 管理画面で登録する Axiom の送り先（docs/design/console.md の「連携」） */

/** Axiom の取り込み先（https://axiom.co/docs/reference/edge-deployments）。ほかのホストへトークンと記録を送らせない */
const DOMAINS = ["us-east-1.aws.edge.axiom.co", "eu-central-1.aws.edge.axiom.co"] as const;

const dataset = v.pipe(v.string(), v.trim(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u));

const schema = record({
  token: v.pipe(v.string(), v.trim(), v.regex(/^xaat-[A-Za-z0-9-]{10,200}$/u)),
  domain: v.picklist(DOMAINS),
  logs: dataset,
  traces: dataset,
  metrics: dataset,
});

type AxiomInput = v.InferOutput<typeof schema>;

export function parseAxiomInput(body: unknown): AxiomInput | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}

const status = v.nullable(v.union([v.number(), v.literal("rejected")]));
const resultSchema = v.object({ logs: status, traces: status, metrics: status });

export function parseProbeResult(text: string | undefined): AxiomProbeResult | null {
  try {
    const read = v.safeParse(resultSchema, JSON.parse(text ?? ""));
    return read.success ? read.output : null;
  } catch {
    return null;
  }
}

const WORDS: Record<AxiomKind, string> = {
  logs: "ログ",
  traces: "トレース",
  metrics: "メトリクス",
};

const passed = (code: AxiomProbeStatus): boolean =>
  typeof code === "number" && code >= 200 && code < 300;

/** 一時の失敗を、設定の誤りと言わない */
const isTrouble = (code: AxiomProbeStatus): boolean =>
  code === null || code === 429 || (code !== "rejected" && code >= 500);

/** メトリクスの JSON を受けない組織がある。記録のほかの 2 つは使えるので、登録は断らない（docs/runbooks/axiom.md） */
const NO_JSON = 415;

type Verdict = { metrics: boolean } | { status: 400 | 502; error: string };

/** metrics: メトリクスも届くか */
export function axiomVerdictOf(result: AxiomProbeResult): Verdict {
  const metrics = passed(result.metrics);
  const failed = (Object.keys(WORDS) as AxiomKind[]).filter(
    (kind) => !passed(result[kind]) && !(kind === "metrics" && result[kind] === NO_JSON),
  );
  const refused = failed.filter((kind) => !isTrouble(result[kind]));
  if (refused.length > 0) {
    const where = refused
      .map(
        (kind) =>
          `${WORDS[kind]} ${result[kind] === "rejected" ? "記録を断られました" : result[kind]}`,
      )
      .join("・");
    return {
      status: 400,
      error: `Axiom に書けませんでした（${where}）。取り込み先の地域と、データセットの名前と種類、トークンに 3 つとも Ingest の権限があるかを確かめてください`,
    };
  }
  return failed.length > 0
    ? { status: 502, error: "Axiom に届きませんでした。時間をおいてやり直してください" }
    : { metrics };
}
