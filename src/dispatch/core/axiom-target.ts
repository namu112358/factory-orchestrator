/** Axiom の送り先と、つながりを試す 1 件の記録（docs/runbooks/axiom.md） */

import * as v from "valibot";

export type AxiomKind = "logs" | "traces" | "metrics";

export type AxiomConfig = {
  /** `https://` は付けない（例: 地域の edge のホスト名） */
  domain: string;
  token: string;
  datasets: Record<AxiomKind, string>;
};

export type AxiomVars = {
  AXIOM_DOMAIN?: unknown;
  AXIOM_TOKEN?: unknown;
  AXIOM_DATASET_LOGS?: unknown;
  AXIOM_DATASET_TRACES?: unknown;
  AXIOM_DATASET_METRICS?: unknown;
};

/** ホスト名（と任意のポート）だけを受ける。パス・スキーム・空白が混じる値は、設定の誤りとして流さない */
const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/u;

const given = v.pipe(v.string(), v.trim(), v.nonEmpty());
const varsSchema = v.object({
  AXIOM_DOMAIN: v.pipe(given, v.regex(DOMAIN)),
  AXIOM_TOKEN: given,
  AXIOM_DATASET_LOGS: given,
  AXIOM_DATASET_TRACES: given,
  AXIOM_DATASET_METRICS: given,
});

/** どれか 1 つでも欠ければ null（流さず、今の動きのまま） */
export function axiomConfigOf(vars: AxiomVars): AxiomConfig | null {
  const read = v.safeParse(varsSchema, vars);
  if (!read.success) return null;
  const set = read.output;
  return {
    domain: set.AXIOM_DOMAIN,
    token: set.AXIOM_TOKEN,
    datasets: {
      logs: set.AXIOM_DATASET_LOGS,
      traces: set.AXIOM_DATASET_TRACES,
      metrics: set.AXIOM_DATASET_METRICS,
    },
  };
}

export function axiomTarget(
  config: AxiomConfig,
  kind: AxiomKind,
): { url: string; headers: Record<string, string> } {
  const datasetHeader = kind === "metrics" ? "x-axiom-metrics-dataset" : "x-axiom-dataset";
  return {
    url: `https://${config.domain}/v1/${kind}`,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      [datasetHeader]: config.datasets[kind],
    },
  };
}

export const AXIOM_KINDS = ["logs", "traces", "metrics"] as const satisfies readonly AxiomKind[];

const PROBE = "factory-connection-test";
const TEXT = "管理画面からの、つながりの確かめです";

const RESOURCE = { attributes: [{ key: "service.name", value: { stringValue: PROBE } }] };

/** 種類ごとの、試しに送る OTLP の 1 件（nanos は、時刻のナノ秒の文字列） */
const recordsAt = (nanos: string): Record<AxiomKind, object> => ({
  logs: {
    resourceLogs: [
      {
        resource: RESOURCE,
        scopeLogs: [
          {
            scope: { name: PROBE },
            logRecords: [
              { timeUnixNano: nanos, severityText: "INFO", body: { stringValue: TEXT } },
            ],
          },
        ],
      },
    ],
  },
  traces: {
    resourceSpans: [
      {
        resource: RESOURCE,
        scopeSpans: [
          {
            scope: { name: PROBE },
            spans: [
              {
                traceId: nanos.padStart(32, "0"),
                spanId: nanos.slice(-16).padStart(16, "0"),
                name: PROBE,
                kind: 1,
                startTimeUnixNano: nanos,
                endTimeUnixNano: nanos,
              },
            ],
          },
        ],
      },
    ],
  },
  metrics: {
    resourceMetrics: [
      {
        resource: RESOURCE,
        scopeMetrics: [
          {
            scope: { name: PROBE },
            metrics: [
              { name: PROBE, gauge: { dataPoints: [{ timeUnixNano: nanos, asInt: "1" }] } },
            ],
          },
        ],
      },
    ],
  },
});

export const axiomProbe = (kind: AxiomKind, now: number): object => recordsAt(`${now}000000`)[kind];

/** Axiom の答えの HTTP の状態。2xx でも記録を断ったなら rejected、届かなければ null */
export type AxiomProbeStatus = number | "rejected" | null;

export type AxiomProbeResult = Record<AxiomKind, AxiomProbeStatus>;

const count = v.optional(v.union([v.number(), v.string()]), 0);
const answerSchema = v.object({
  partialSuccess: v.object({
    rejectedLogRecords: count,
    rejectedSpans: count,
    rejectedDataPoints: count,
  }),
});

/** OTLP の答えが、記録を断ったと言っているか（件数は、JSON では文字列のこともある） */
export function rejectedSome(body: unknown): boolean {
  const read = v.safeParse(answerSchema, body);
  return read.success && Object.values(read.output.partialSuccess).some((n) => Number(n) > 0);
}
