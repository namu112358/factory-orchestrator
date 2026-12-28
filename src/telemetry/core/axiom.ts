/** OTel の細かい記録を Axiom へ流すときの決め方（docs/runbooks/axiom.md）。送るのは src/telemetry/axiom.ts */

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

type Layout = { resources: string; scopes: string; records: string };

/** 種類ごとの OTLP の JSON の入れ子の名前（resource → scope → 記録） */
const LAYOUT: Record<AxiomKind, Layout> = {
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

/** 属性の値 1 つを文字列で読む。空の文字列とほかの型は、無いもの（null）とする */
function textOfValue(value: Json): string | null {
  if (typeof value.stringValue === "string" && value.stringValue !== "") return value.stringValue;
  if (typeof value.intValue === "string" || typeof value.intValue === "number")
    return String(value.intValue);
  return null;
}

function attributeText(list: unknown, key: string): string | null {
  if (!Array.isArray(list)) return null;
  for (const kv of list) {
    if (!isObject(kv) || kv.key !== key || !isObject(kv.value)) continue;
    const found = textOfValue(kv.value);
    if (found !== null) return found;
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

/** ID を探す属性の並びを、resource → 各記録（メトリクスは点）の順で。先に見つかった ID が前に並ぶ */
function attributeListsOf(kind: AxiomKind, r: Json): unknown[] {
  const layout = LAYOUT[kind];
  const entries = arrayOf(r, layout.scopes)
    .filter(isObject)
    .flatMap((s) => arrayOf(s, layout.records));
  return [
    isObject(r.resource) ? r.resource.attributes : undefined,
    ...entries.flatMap((entry) => recordAttributeLists(kind, entry)),
  ];
}

/** resource ごとに、Issue と回を足す元のセッションの ID。factory.* が既にある resource は空（足さない） */
export function sessionIdsByResource(kind: AxiomKind, input: unknown): string[][] {
  if (!isObject(input)) return [];
  return arrayOf(input, LAYOUT[kind].resources).map((r) => {
    if (!isObject(r) || hasFactory(r.resource)) return [];
    const ids = new Set<string>();
    for (const list of attributeListsOf(kind, r)) {
      for (const key of SESSION_KEYS) {
        const id = attributeText(list, key);
        if (id !== null) ids.add(id);
      }
    }
    return [...ids];
  });
}

/** セッションが取っている回（オーケストレーターに聞いた答え） */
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
 * どの resource にも `factory.repository`（owner/name）を足す（元は変えない）。Axiom のデータセットはリポジトリをまたいで
 * 共有でき、Issue の番号はリポジトリの間で重なるので、これが無いとリポジトリごとに分けられない。
 * 空の値と、既に付いている resource には足さない
 */
export function withRepository(kind: AxiomKind, input: unknown, repository: string): unknown {
  if (!isObject(input) || repository === "") return input;
  const layout = LAYOUT[kind];
  const resources = arrayOf(input, layout.resources).map((r) => {
    if (!isObject(r)) return r;
    const resource = isObject(r.resource) ? r.resource : {};
    const attributes = Array.isArray(resource.attributes) ? resource.attributes : [];
    if (attributeText(attributes, "factory.repository") !== null) return r;
    return {
      ...r,
      resource: {
        ...resource,
        attributes: [
          ...attributes,
          { key: "factory.repository", value: { stringValue: repository } },
        ],
      },
    };
  });
  return { ...input, [layout.resources]: resources };
}

/**
 * 1 回の POST で送る本文の上限（UTF-8 のバイト）。キューを通していた頃の上限のまま（Axiom が受けるのを確かめた大きさ）。
 * 受け口の本文の上限（1MB）を分けても 10 件ほどで、外への呼び出しの上限（Free では 1 回の受け取りで 50）に収まる
 */
export const AXIOM_CHUNK_BYTES = 120_000;

const encoder = new TextEncoder();
const bytesOf = (x: unknown): number => encoder.encode(JSON.stringify(x)).byteLength;

/** 記録を入れる外側（中身の配列は空）と、その大きさ（区切りの 1 バイトを含む） */
type Shell = { json: Json; bytes: number };

type ShelledRecord = { resource: Shell; scope: Shell; entry: unknown; bytes: number };

const shellOf = (value: Json, contents: string): Shell => {
  const json = { ...value, [contents]: [] };
  return { json, bytes: bytesOf(json) + 1 };
};

/**
 * 記録を、入っている resource・scope の外側と一緒に、順に取り出す。外側は入力の resource・scope ごとに 1 つだけ作る
 * （詰める側が、入れ物の替わり目を参照の違いで見分けるため）
 */
function* recordsWithShells(layout: Layout, input: Json): Generator<ShelledRecord> {
  for (const r of arrayOf(input, layout.resources).filter(isObject)) {
    const resource = shellOf(r, layout.scopes);
    for (const s of arrayOf(r, layout.scopes).filter(isObject)) {
      const scope = shellOf(s, layout.records);
      for (const entry of arrayOf(s, layout.records)) {
        yield { resource, scope, entry, bytes: bytesOf(entry) + 1 };
      }
    }
  }
}

type OpenScope = { shell: Shell; records: unknown[] };
type OpenResource = { shell: Shell; scopes: OpenScope[] };

/** 記録を、上限に収まるように本文へ順に詰める。1 件だけで上限を超える記録は、渡す側が除く */
class ChunkPacker {
  private readonly layout: Layout;
  private readonly top: Json;
  private readonly topBytes: number;
  private readonly maxBytes: number;
  private readonly chunks: Json[] = [];
  private current: OpenResource[] = [];
  private size: number;

  constructor(layout: Layout, top: Json, topBytes: number, maxBytes: number) {
    this.layout = layout;
    this.top = top;
    this.topBytes = topBytes;
    this.maxBytes = maxBytes;
    this.size = topBytes;
  }

  add(record: ShelledRecord): void {
    if (this.size + this.bytesToAdd(record) > this.maxBytes) this.closeChunk();
    // 区切った後は開いている入れ物が無く、外側の分がまた要るので、計算し直す
    this.size += this.bytesToAdd(record);
    this.scopeFor(record).records.push(record.entry);
  }

  finish(): Json[] {
    this.closeChunk();
    return this.chunks;
  }

  private openResource(record: ShelledRecord): OpenResource | undefined {
    const last = this.current.at(-1);
    return last?.shell === record.resource ? last : undefined;
  }

  private openScope(record: ShelledRecord): OpenScope | undefined {
    const last = this.openResource(record)?.scopes.at(-1);
    return last?.shell === record.scope ? last : undefined;
  }

  private bytesToAdd(record: ShelledRecord): number {
    const resourceBytes = this.openResource(record) ? 0 : record.resource.bytes;
    const scopeBytes = this.openScope(record) ? 0 : record.scope.bytes;
    return resourceBytes + scopeBytes + record.bytes;
  }

  private scopeFor(record: ShelledRecord): OpenScope {
    let resource = this.openResource(record);
    if (!resource) {
      resource = { shell: record.resource, scopes: [] };
      this.current.push(resource);
    }
    let scope = this.openScope(record);
    if (!scope) {
      scope = { shell: record.scope, records: [] };
      resource.scopes.push(scope);
    }
    return scope;
  }

  private closeChunk(): void {
    if (this.current.length > 0) {
      const { resources, scopes, records } = this.layout;
      this.chunks.push({
        ...this.top,
        [resources]: this.current.map((r) => ({
          ...r.shell.json,
          [scopes]: r.scopes.map((s) => ({ ...s.shell.json, [records]: s.records })),
        })),
      });
    }
    this.current = [];
    this.size = this.topBytes;
  }
}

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
  const packer = new ChunkPacker(layout, top, topBytes, maxBytes);
  let tooLarge = 0;
  for (const record of recordsWithShells(layout, input)) {
    if (topBytes + record.resource.bytes + record.scope.bytes + record.bytes > maxBytes) tooLarge++;
    else packer.add(record);
  }
  return { chunks: packer.finish(), tooLarge };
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

/** 1 つの本文を送る回数の上限（1 回め＋試し直し） */
export const AXIOM_ATTEMPTS = 3;

/** 1 回の POST を待つ上限（ミリ秒） */
export const AXIOM_TIMEOUT_MS = 5_000;

/**
 * 送り始めてから送り終える期限（ミリ秒）。答えを返した後に waitUntil で続けられるのは 30 秒までなので、数をオーケストレーターに足す分を残す。
 * 期限に間に合わない試し直しはしない（打ち切られると、送れた数もオーケストレーターに足せないため）
 */
export const AXIOM_DEADLINE_MS = 25_000;

/** 試し直しの間（ミリ秒）。attempts は、済んだ回数（1 から） */
export function axiomRetryDelayMs(attempts: number): number {
  return 1_000 * Math.max(1, Math.floor(attempts));
}

export type AxiomVerdict =
  | { action: "sent" }
  | { action: "retry"; delayMs: number }
  | { action: "give-up"; reason: "rejected" | "attempts" | "deadline" };

/**
 * status は、ネットワークの誤り・待ちの上限で答えが無ければ null。attempts は、済んだ回数（1 から）。msLeft は、期限までの
 * 残り。429・5xx 以外の 4xx（認証・データセット・形式の誤り）は、試し直しても変わらないので諦める
 */
export function axiomVerdict(
  status: number | null,
  attempts: number,
  msLeft: number,
  maxAttempts = AXIOM_ATTEMPTS,
): AxiomVerdict {
  if (status !== null && status >= 200 && status < 300) return { action: "sent" };
  const transient = status === null || status === 429 || status >= 500;
  if (!transient) return { action: "give-up", reason: "rejected" };
  if (attempts >= maxAttempts) return { action: "give-up", reason: "attempts" };
  const delayMs = axiomRetryDelayMs(attempts);
  if (msLeft < delayMs + AXIOM_TIMEOUT_MS) return { action: "give-up", reason: "deadline" };
  return { action: "retry", delayMs };
}

/**
 * オーケストレーターが持つ数（`GET /state` の axiom の元）。列の名前は、キューを通していた頃のまま（オーケストレーターの表 axiom_counts の列と合わせる）
 */
export type AxiomCounts = {
  /** 送ろうとした本文の数 */
  enqueued: number;
  sent: number;
  /** Axiom の答え・届かないことで諦めた本文の数 */
  gaveUp: number;
  /** 1 件の記録だけで上限を超え、送らずに諦めた記録（本文でなく記録の数） */
  tooLarge: number;
  /** キューに入れられなかった本文の数（キューを通していた頃の数。もう増えない） */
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
  attempted: number;
  sent: number;
  /** 諦めた数の合計（`gaveUpBy` を足したもの） */
  gaveUp: number;
  gaveUpBy: { response: number; tooLarge: number };
};

export function axiomView(enabled: boolean, c: AxiomCounts): AxiomView {
  return {
    enabled,
    attempted: c.enqueued,
    sent: c.sent,
    gaveUp: c.gaveUp + c.tooLarge,
    gaveUpBy: { response: c.gaveUp, tooLarge: c.tooLarge },
  };
}

/** オーケストレーターが受ける足し分の確かめ（負でない整数に揃える） */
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
