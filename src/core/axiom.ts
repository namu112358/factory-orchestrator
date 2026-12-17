/**
 * OTel の細かい記録を Axiom へ流すときの決め方（Issue #320。docs/axiom.md）。
 * 設定の読み方・記録の分け方・Issue と回の属性の足し方・試し直すかどうか・送り先とヘッダーの選び方。
 * GitHub も Cloudflare も読まない（受け口と受け手は src/axiom.ts）。
 */

/** 流す記録の種類（OTLP の 3 つの信号） */
export type AxiomKind = "logs" | "traces" | "metrics";

export const AXIOM_KINDS: readonly AxiomKind[] = ["logs", "traces", "metrics"];

/** 流す設定。どれか 1 つでも欠けると流さない */
export type AxiomConfig = {
  /** 取り込み先のドメイン（例: 地域の edge のホスト名。`https://` は付けない） */
  domain: string;
  token: string;
  datasets: Record<AxiomKind, string>;
};

/** 設定を読む元（環境変数と秘密の値。名前は docs/axiom.md） */
export type AxiomVars = {
  AXIOM_DOMAIN?: unknown;
  AXIOM_TOKEN?: unknown;
  AXIOM_DATASET_LOGS?: unknown;
  AXIOM_DATASET_TRACES?: unknown;
  AXIOM_DATASET_METRICS?: unknown;
};

/** ホスト名（と任意のポート）だけを受ける。パス・スキーム・空白が混じる値は、設定の誤りとして流さない */
const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

/** 設定を読む。どれか 1 つでも無い・空・ドメインの形が合わなければ null（流さず、今の動きのまま） */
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

/**
 * 送り先とヘッダー。`https://<ドメイン>/v1/<種類>` へ、`Authorization: Bearer <トークン>`・`Content-Type: application/json`・
 * データセットのヘッダー（ログとトレースは `x-axiom-dataset`、メトリクスは `x-axiom-metrics-dataset`）を付ける
 */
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

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const arrayOf = (o: Json, key: string): unknown[] => {
  const v = o[key];
  return Array.isArray(v) ? v : [];
};

/** 属性の一覧（KeyValue の配列）から、名前の値（文字列か整数）を読む */
function attributeText(list: unknown, key: string): string | null {
  if (!Array.isArray(list)) return null;
  for (const kv of list) {
    if (!isObject(kv) || kv.key !== key || !isObject(kv.value)) continue;
    const v = kv.value;
    if (typeof v.stringValue === "string" && v.stringValue !== "") return v.stringValue;
    if (typeof v.intValue === "string" || typeof v.intValue === "number") return String(v.intValue);
  }
  return null;
}

const SESSION_KEYS = ["session.id", "ccr.session.id"] as const;

/** resource の属性に Issue か回の番号が、既にあるか */
function hasFactory(resource: unknown): boolean {
  const attributes = isObject(resource) ? resource.attributes : undefined;
  return (
    attributeText(attributes, "factory.issue") !== null ||
    attributeText(attributes, "factory.round") !== null
  );
}

/** 記録（ログ・スパン）の属性と、メトリクスの点の属性の一覧 */
function recordAttributeLists(kind: AxiomKind, record: unknown): unknown[] {
  if (!isObject(record)) return [];
  if (kind !== "metrics") return [record.attributes];
  const out: unknown[] = [];
  for (const data of Object.values(record)) {
    if (!isObject(data)) continue;
    for (const p of arrayOf(data, "dataPoints")) if (isObject(p)) out.push(p.attributes);
  }
  return out;
}

/**
 * resource ごとに、Issue と回を足す元のセッションの ID（resource の属性、次に記録の属性の session.id・ccr.session.id）。
 * resource に factory.issue か factory.round が既にあるものは、空の並び（足さない）。並びは見つけた順・重複なし
 */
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
      for (const record of arrayOf(s, layout.records)) {
        for (const list of recordAttributeLists(kind, record)) add(list);
      }
    }
    return ids;
  });
}

/** セッションが取っている回（指揮に聞いた答え。分からなければ null） */
export type SessionRun = { issue: number; run: number };

/**
 * resource の属性に `factory.issue`・`factory.round` を足した、新しい OTLP の JSON を返す（元は変えない）。
 * 足すのは、resource にどちらも無く、その resource のセッションの ID（sessionIdsByResource）から分かった回が
 * ちょうど 1 つのときだけ（違う回が混じる・分からないときは足さない）。値は文字列（OTEL_RESOURCE_ATTRIBUTES で届く形と同じ）。
 * 足した resource の数を返す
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
    if (!isObject(r) || (ids[i] ?? []).length === 0) return r;
    const runs = new Map<string, SessionRun>();
    for (const id of ids[i]) {
      const found = runOf(id);
      if (found) runs.set(`${found.issue}/${found.run}`, found);
    }
    if (runs.size !== 1) return r;
    const [found] = runs.values();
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
export const AXIOM_CHUNK_BYTES = 120_000;

const encoder = new TextEncoder();
const bytesOf = (v: unknown): number => encoder.encode(JSON.stringify(v)).byteLength;

/**
 * OTLP の JSON を、上限のバイトに収まる複数の本文に分ける（記録の件数で分ける。resource・scope の形は保つ）。
 * 全体が上限に収まれば、元のまま 1 件。収まらなければ、記録を順に詰め、入らなくなったら次の件にする。
 * 1 件の記録だけで上限を超えるもの（resource・scope を付けた形で）は入れず、tooLarge に数える。
 * 分けた本文には、記録の無い resource・scope は入らない。メトリクスは、1 つのメトリクス（点をすべて含む）を 1 件の記録として数える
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
      for (const record of arrayOf(s, layout.records)) {
        const recordBytes = bytesOf(record) + 1;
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
        openScope.records.push(record);
      }
    }
  }
  flush();
  return { chunks, tooLarge };
}

/** 本文の記録の数（分けた後の確かめ・数え方に使う） */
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

/** 試し直しの間（秒）。1 回め 30 秒・2 回め 60 秒…と倍にし、10 分で止める */
export function axiomRetryDelay(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(30 * 2 ** (n - 1), 600);
}

/** 送った結果の扱い */
export type AxiomVerdict =
  | { action: "sent" }
  | { action: "retry"; delaySeconds: number }
  | { action: "give-up"; reason: "rejected" | "retries" };

/**
 * 送った結果から、受け取る・試し直す・諦めるを決める。
 * status: Axiom の答えの HTTP の状態（ネットワークの誤りで答えが無ければ null）。attempts: この件の配送の回数（1 から）。
 * 2xx は送れた。429・5xx・ネットワークの誤りは、配送の回数が上限（1 + maxRetries）に達するまで試し直す。
 * そのほかの 4xx（認証・データセット・形式の誤り）は、試し直しても変わらないので諦める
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

/**
 * キューの 1 件（受け口が入れ、受け手が送る）。body は OTLP の JSON を UTF-8 にしたバイト列。
 * 文字列で入れると、キューの大きさが文字の種類で変わる（日本語が 1 字でもあると 1 字 2 バイトで数える）ので、バイト列で入れ、
 * キューには `contentType: "v8"` で送る
 */
export type AxiomMessage = { kind: AxiomKind; body: Uint8Array };

export function isAxiomMessage(v: unknown): v is AxiomMessage {
  return (
    isObject(v) &&
    v.body instanceof Uint8Array &&
    typeof v.kind === "string" &&
    (AXIOM_KINDS as readonly string[]).includes(v.kind)
  );
}

/** 指揮が持つ数（`GET /state` の axiom の元） */
export type AxiomCounts = {
  /** キューに入れた件 */
  enqueued: number;
  /** 受け手が Axiom に送れた件 */
  sent: number;
  /** 受け手が諦めた件（試し直しの上限・試し直さない 4xx・形の合わない件） */
  gaveUp: number;
  /** 1 件の記録だけで上限を超え、入れずに諦めた記録 */
  tooLarge: number;
  /** キューに入れられず諦めた件 */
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
  /** 待ち（入れた件 − 送れた件 − 受け手が諦めた件。0 より下にはしない） */
  pending: number;
  /** 諦めた数の内訳 */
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

/** 数の足し分を、負でない整数に揃える（指揮が受ける値の確かめ） */
export function axiomDelta(delta: Partial<AxiomCounts>): AxiomCounts {
  const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  return {
    enqueued: n(delta.enqueued),
    sent: n(delta.sent),
    gaveUp: n(delta.gaveUp),
    tooLarge: n(delta.tooLarge),
    enqueueFailed: n(delta.enqueueFailed),
  };
}
