/** Axiom の送り先と、つながりを試す 1 件の記録（docs/runbooks/axiom.md） */

export type AxiomKind = "logs" | "traces" | "metrics";

export type AxiomConfig = {
  /** `https://` は付けない（例: 地域の edge のホスト名） */
  domain: string;
  token: string;
  datasets: Record<AxiomKind, string>;
};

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

/** 種類ごとの、Axiom の答えの HTTP の状態。届かなければ null */
export type AxiomProbeResult = Record<AxiomKind, number | null>;
