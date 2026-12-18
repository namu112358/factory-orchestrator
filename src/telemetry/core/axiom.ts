/** OTel の細かい記録を Axiom へ流すときの決め方（docs/runbooks/axiom.md）。受け口と受け手は src/telemetry/axiom.ts */

import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

export type AxiomKind = "logs" | "traces" | "metrics";

const AXIOM_KINDS: readonly AxiomKind[] = ["logs", "traces", "metrics"];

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

/** 種類ごとの OTLP の JSON の入れ子の名前（resource → scope → 記録） */
const LAYOUT: Record<AxiomKind, { resources: string; scopes: string; records: string }> = {
  logs: { resources: "resourceLogs", scopes: "scopeLogs", records: "logRecords" },
  traces: { resources: "resourceSpans", scopes: "scopeSpans", records: "spans" },
  metrics: { resources: "resourceMetrics", scopes: "scopeMetrics", records: "metrics" },
};

type Json = Record<string, unknown>;

const isObject = (x: unknown): x is Json =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const arrayOf = (o: Json, key: string): unknown[] => {
  const value = o[key];
  return Array.isArray(value) ? value : [];
};

function attributeText(list: unknown, key: string): string | null {
  if (!Array.isArray(list)) return null;
  for (const kv of list) {
    if (!isObject(kv) || kv.key !== key || !isObject(kv.value)) continue;
    const value = kv.value;
    if (typeof value.stringValue === "string" && value.stringValue !== "") return value.stringValue;
    if (typeof value.intValue === "string" || typeof value.intValue === "number")
      return String(value.intValue);
  }
  return null;
}

const SESSION_KEYS = ["session.id", "ccr.session.id"] as const;

function hasFactory(resource: unknown): boolean {
  const attributes = isObject(resource) ? resource.attributes : undefined;
  return (
    attributeText(attributes, "factory.issue") !== null ||
    attributeText(attributes, "factory.round") !== null
  );
}

function recordAttributeLists(kind: AxiomKind, entry: unknown): unknown[] {
  if (!isObject(entry)) return [];
  if (kind !== "metrics") return [entry.attributes];
  const out: unknown[] = [];
  for (const data of Object.values(entry)) {
    if (!isObject(data)) continue;
    for (const p of arrayOf(data, "dataPoints")) if (isObject(p)) out.push(p.attributes);
  }
  return out;
}

/** resource ごとに、Issue と回を足す元のセッションの ID。factory.* が既にある resource は空（足さない） */
export function sessionIdsByResource(kind: AxiomKind, input: unknown): string[][] {
  if (!isObject(input)) return [];
  const layout = LAYOUT[kind];
  return arrayOf(input, layout.resources).map((r) => {
    if (!isObject(r) || hasFactory(r.resource)) return [];
    const ids: string[] = [];
    const add = (list: unknown) => {
      for (const key of SESSION_KEYS) {
        const id = attributeText(list, key);
        if (id !== null && !ids.includes(id)) ids.push(id);
      }
    };
    add(isObject(r.resource) ? r.resource.attributes : undefined);
    for (const s of arrayOf(r, layout.scopes)) {
      if (!isObject(s)) continue;
      for (const entry of arrayOf(s, layout.records)) {
        for (const list of recordAttributeLists(kind, entry)) add(list);
      }
    }
    return ids;
  });
}

/** セッションが取っている回（指揮に聞いた答え） */
export type SessionRun = { issue: number; run: number };

/**
 * resource の属性に `factory.issue`・`factory.round` を足す（元は変えない）。セッションの ID から分かった回がちょうど 1 つの
 * ときだけ足す。値は文字列（OTEL_RESOURCE_ATTRIBUTES で届く形と同じ）
 */
export function withFactory(
  kind: AxiomKind,
  input: unknown,
  runOf: (sessionId: string) => SessionRun | null,
): { body: unknown; added: number } {
  if (!isObject(input)) return { body: input, added: 0 };
  const layout = LAYOUT[kind];
  const ids = sessionIdsByResource(kind, input);
  let added = 0;
  const resources = arrayOf(input, layout.resources).map((r, i) => {
    const sessionIds = ids[i] ?? [];
    if (!isObject(r) || sessionIds.length === 0) return r;
    const runs = new Map<string, SessionRun>();
    for (const id of sessionIds) {
      const found = runOf(id);
      if (found) runs.set(`${found.issue}/${found.run}`, found);
    }
    const [found] = runs.values();
    if (runs.size !== 1 || found === undefined) return r;
    const resource = isObject(r.resource) ? r.resource : {};
    const attributes = Array.isArray(resource.attributes) ? resource.attributes : [];
    added++;
    return {
      ...r,
      resource: {
        ...resource,
        attributes: [
          ...attributes,
          { key: "factory.issue", value: { stringValue: String(found.issue) } },
          { key: "factory.round", value: { stringValue: String(found.run) } },
        ],
      },
    };
  });
  return { body: { ...input, [layout.resources]: resources }, added };
}

/**
 * キューの 1 件に入れる本文の上限（UTF-8 のバイト）。キューの 1 件の上限（128KB）から、種類の名前などの余白を引いた値
 */
const AXIOM_CHUNK_BYTES = 120_000;

const encoder = new TextEncoder();
const bytesOf = (x: unknown): number => encoder.encode(JSON.stringify(x)).byteLength;

/**
 * OTLP の JSON を、上限のバイトに収まる複数の本文に、記録の単位で分ける（resource・scope の形は保つ）。1 件の記録だけで
 * 上限を超えるものは入れず、tooLarge に数える。メトリクスは、1 つのメトリクス（点をすべて含む）を 1 件の記録として数える
 */
export function splitOtlp(
  kind: AxiomKind,
  input: unknown,
  maxBytes = AXIOM_CHUNK_BYTES,
): { chunks: Json[]; tooLarge: number } {
  if (!isObject(input)) return { chunks: [], tooLarge: 0 };
  if (bytesOf(input) <= maxBytes) return { chunks: [input], tooLarge: 0 };
  const layout = LAYOUT[kind];
  // 大きさは、中身の無い外側（空の配列）の大きさに、中身の大きさと区切りの 1 バイトを足して数える（区切りの分だけ多めになる）
  const top: Json = { ...input, [layout.resources]: [] };
  const topBytes = bytesOf(top);
  const chunks: Json[] = [];
  let tooLarge = 0;

  type Open = { resource: Json; scopes: { scope: Json; records: unknown[] }[] };
  let current: Open[] = [];
  let size = topBytes;
  let openResource: Open | null = null;
  let openScope: { scope: Json; records: unknown[] } | null = null;

  const flush = () => {
    if (current.length > 0) {
      chunks.push({
        ...top,
        [layout.resources]: current.map((r) => ({
          ...r.resource,
          [layout.scopes]: r.scopes.map((s) => ({ ...s.scope, [layout.records]: s.records })),
        })),
      });
    }
    current = [];
    size = topBytes;
    openResource = null;
    openScope = null;
  };

  for (const r of arrayOf(input, layout.resources)) {
    if (!isObject(r)) continue;
    const resourceShell: Json = { ...r, [layout.scopes]: [] };
    const resourceBytes = bytesOf(resourceShell) + 1;
    openResource = null;
    openScope = null;
    for (const s of arrayOf(r, layout.scopes)) {
      if (!isObject(s)) continue;
      const scopeShell: Json = { ...s, [layout.records]: [] };
      const scopeBytes = bytesOf(scopeShell) + 1;
      openScope = null;
      for (const entry of arrayOf(s, layout.records)) {
        const recordBytes = bytesOf(entry) + 1;
        if (topBytes + resourceBytes + scopeBytes + recordBytes > maxBytes) {
          tooLarge++;
          continue;
        }
        const need = (o: Open | null, sc: typeof openScope) =>
          recordBytes + (o ? 0 : resourceBytes) + (sc ? 0 : scopeBytes);
        if (size + need(openResource, openScope) > maxBytes) flush();
        size += need(openResource, openScope);
        if (!openResource) {
          openResource = { resource: resourceShell, scopes: [] };
          current.push(openResource);
        }
        if (!openScope) {
          openScope = { scope: scopeShell, records: [] };
          openResource.scopes.push(openScope);
        }
        openScope.records.push(entry);
      }
    }
  }
  flush();
  return { chunks, tooLarge };
}

export function recordCount(kind: AxiomKind, input: unknown): number {
  if (!isObject(input)) return 0;
  const layout = LAYOUT[kind];
  let n = 0;
  for (const r of arrayOf(input, layout.resources)) {
    if (!isObject(r)) continue;
    for (const s of arrayOf(r, layout.scopes)) {
      if (isObject(s)) n += arrayOf(s, layout.records).length;
    }
  }
  return n;
}

/**
 * 受け手が試す回数の上限（キューの `max_retries` と合わせる。wrangler.jsonc の routines-metrics-axiom）。
 * 1 回めの配送の後、この回数まで受け直す
 */
export const AXIOM_MAX_RETRIES = 5;

/** 試し直しの間（秒） */
export function axiomRetryDelay(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(30 * 2 ** (n - 1), 600);
}

export type AxiomVerdict =
  | { action: "sent" }
  | { action: "retry"; delaySeconds: number }
  | { action: "give-up"; reason: "rejected" | "retries" };

/**
 * status は、ネットワークの誤りで答えが無ければ null。attempts は、この件の配送の回数（1 から）。429・5xx 以外の 4xx（認証・
 * データセット・形式の誤り）は、試し直しても変わらないので諦める
 */
export function axiomVerdict(
  status: number | null,
  attempts: number,
  maxRetries = AXIOM_MAX_RETRIES,
): AxiomVerdict {
  if (status !== null && status >= 200 && status < 300) return { action: "sent" };
  const transient = status === null || status === 429 || status >= 500;
  if (!transient) return { action: "give-up", reason: "rejected" };
  if (attempts > maxRetries) return { action: "give-up", reason: "retries" };
  return { action: "retry", delaySeconds: axiomRetryDelay(attempts) };
}

const AxiomMessageSchema = record({
  kind: v.picklist(AXIOM_KINDS),
  body: v.instance(Uint8Array),
});

/**
 * body は OTLP の JSON を UTF-8 にしたバイト列。文字列で入れると、キューの大きさが文字の種類で変わる（日本語が 1 字でもあると
 * 1 字 2 バイトで数える）ので、バイト列で入れ、キューには `contentType: "v8"` で送る
 */
export type AxiomMessage = v.InferOutput<typeof AxiomMessageSchema>;

export function isAxiomMessage(x: unknown): x is AxiomMessage {
  return v.is(AxiomMessageSchema, x);
}

/** 指揮が持つ数（`GET /state` の axiom の元） */
export type AxiomCounts = {
  enqueued: number;
  sent: number;
  /** 受け手が諦めた件（試し直しの上限・試し直さない 4xx・形の合わない件） */
  gaveUp: number;
  /** 1 件の記録だけで上限を超え、入れずに諦めた記録（件でなく記録の数） */
  tooLarge: number;
  enqueueFailed: number;
};

export const ZERO_AXIOM_COUNTS: AxiomCounts = {
  enqueued: 0,
  sent: 0,
  gaveUp: 0,
  tooLarge: 0,
  enqueueFailed: 0,
};

/** `GET /state` の axiom */
export type AxiomView = {
  enabled: boolean;
  enqueued: number;
  sent: number;
  /** 諦めた数の合計（受け手の諦め・大きすぎる記録・入れられなかった件） */
  gaveUp: number;
  pending: number;
  gaveUpBy: { consumer: number; tooLarge: number; enqueueFailed: number };
};

export function axiomView(enabled: boolean, c: AxiomCounts): AxiomView {
  return {
    enabled,
    enqueued: c.enqueued,
    sent: c.sent,
    gaveUp: c.gaveUp + c.tooLarge + c.enqueueFailed,
    pending: Math.max(0, c.enqueued - c.sent - c.gaveUp),
    gaveUpBy: { consumer: c.gaveUp, tooLarge: c.tooLarge, enqueueFailed: c.enqueueFailed },
  };
}

/** 指揮が受ける足し分の確かめ（負でない整数に揃える） */
export function axiomDelta(delta: Partial<AxiomCounts>): AxiomCounts {
  const n = (x: unknown) => (typeof x === "number" && Number.isSafeInteger(x) && x > 0 ? x : 0);
  return {
    enqueued: n(delta.enqueued),
    sent: n(delta.sent),
    gaveUp: n(delta.gaveUp),
    tooLarge: n(delta.tooLarge),
    enqueueFailed: n(delta.enqueueFailed),
  };
}
