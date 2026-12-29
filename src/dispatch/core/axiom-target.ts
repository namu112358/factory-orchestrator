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

const text = (x: unknown): string | null =>
  typeof x === "string" && x.trim() !== "" ? x.trim() : null;

/** どれか 1 つでも欠ければ null（流さず、今の動きのまま） */
export function axiomConfigOf(vars: AxiomVars): AxiomConfig | null {
  const domain = text(vars.AXIOM_DOMAIN);
  const token = text(vars.AXIOM_TOKEN);
  const logs = text(vars.AXIOM_DATASET_LOGS);
  const traces = text(vars.AXIOM_DATASET_TRACES);
  const metrics = text(vars.AXIOM_DATASET_METRICS);
  if (!domain || !token || !logs || !traces || !metrics) return null;
  if (!DOMAIN.test(domain)) return null;
  return { domain, token, datasets: { logs, traces, metrics } };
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
const RECORDS: Record<AxiomKind, (nanos: string) => object> = {
  logs: (nanos) => ({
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
  }),
  traces: (nanos) => ({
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
  }),
  metrics: (nanos) => ({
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
  }),
};

export const axiomProbe = (kind: AxiomKind, now: number): object => RECORDS[kind](`${now}000000`);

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
