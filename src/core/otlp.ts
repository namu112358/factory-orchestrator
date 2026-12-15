import type { IssueTurnEvent } from "./github.ts";

/**
 * OpenTelemetry（OTLP/HTTP の JSON）で Claude Code が送る記録を、残す形に直す関数。
 * 形は opentelemetry-proto の examples（logs.json・metrics.json・trace.json）による。
 * 残す属性は、許した名前だけに絞る（プロンプトの本文・道具の入力・API の本文・メールアドレスは残さない）。
 * 知らない名前のイベント・知らない属性でも落とさず、名前と（許した）属性の JSON、受けた属性の名前の一覧を残す。
 */

/** 残す値（文字列は MAX_TEXT 文字で切る） */
export type Scalar = string | number | boolean;
export type Attributes = Record<string, Scalar>;

/** イベント（logs の 1 つの記録）を残す形 */
export type OtelEvent = {
  /** 重複を捨てる鍵。セッションの ID と event.sequence が無ければ null（受け口が中身から作る） */
  key: string | null;
  name: string;
  at: number;
  /** 時刻が記録にあったか（false なら at は受けた時刻。重複の鍵に受けた時刻を入れないため） */
  timeKnown: boolean;
  sessionId: string | null;
  ccrSessionId: string | null;
  promptId: string | null;
  sequence: number | null;
  issue: number | null;
  round: number | null;
  toolName: string | null;
  success: boolean | null;
  durationMs: number | null;
  errorType: string | null;
  /** tool_decision の decision、tool_result の decision_type */
  decision: string | null;
  /** tool_decision の source、tool_result の decision_source */
  decisionSource: string | null;
  permissionMode: string | null;
  statusCode: number | null;
  model: string | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** 許した属性だけ（記録の属性） */
  attributes: Attributes;
  /** 受けた記録の属性の名前（値は残さない。知らない形を後で調べるため） */
  attributeKeys: string[];
  /** 許した resource の属性だけ */
  resource: Attributes;
  resourceKeys: string[];
};

export type MetricKind =
  | "sum"
  | "gauge"
  | "histogram"
  | "exponentialHistogram"
  | "summary"
  | "unknown";

/** メトリクスの 1 つの点を残す形（粗くてよい。ヒストグラムなどは合計と件数だけ） */
export type OtelMetricPoint = {
  name: string;
  unit: string | null;
  kind: MetricKind;
  /** 1: 差分（delta）・2: 累積（cumulative）。無ければ null */
  temporality: number | null;
  value: number | null;
  count: number | null;
  startAt: number | null;
  at: number;
  /** 時刻が点にあったか（false なら at は受けた時刻） */
  timeKnown: boolean;
  sessionId: string | null;
  issue: number | null;
  round: number | null;
  attributes: Attributes;
  attributeKeys: string[];
  resource: Attributes;
};

/** 1 回に受ける記録（logs の記録・metrics の点）の数の上限。超えたら受け口は 413 */
export const MAX_RECORDS = 2000;
/** 記録の数が上限を超えた */
export const TOO_MANY = "too-many";

/** 文字列の値は 200 文字で切る */
export const MAX_TEXT = 200;
/** 属性の名前の一覧に入れる数の上限 */
const MAX_KEYS = 100;

/** イベントで残す記録の属性の名前（monitoring-usage の文書にある、本文を含まないもの） */
export const EVENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  "session.id",
  "ccr.session.id",
  "prompt.id",
  "event.name",
  "event.sequence",
  "event.timestamp",
  "app.version",
  "terminal.type",
  "tool_name",
  "tool_use_id",
  "success",
  "duration_ms",
  "error_type",
  "decision",
  "decision_type",
  "source",
  "decision_source",
  "permission_mode",
  "status_code",
  "attempt",
  "model",
  "speed",
  "cost_usd",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "prompt_length",
  "tool_result_size_bytes",
  "tool_input_size_bytes",
  "request_id",
  "anthropic.provider",
  "anthropic.custom_base_url",
]);

/**
 * 真偽値のときだけ残す属性。anthropic.custom_base_url は試しでは真偽値で届いたが、文字列で届くと
 * ゲートウェイの URL（`https://user:token@…` なら秘密の値も）になりうるので、文字列は捨てる
 */
const BOOLEAN_ONLY: ReadonlySet<string> = new Set(["anthropic.custom_base_url"]);

/** メトリクスの点で残す属性の名前 */
export const METRIC_ATTRIBUTES: ReadonlySet<string> = new Set([
  "session.id",
  "ccr.session.id",
  "app.version",
  "terminal.type",
  "model",
  "type",
  "tool_name",
  "decision",
  "source",
  "language",
]);

/** 残す resource の属性の名前。Issue と回は OTEL_RESOURCE_ATTRIBUTES の factory.issue・factory.round で届く前提 */
export const RESOURCE_ATTRIBUTES: ReadonlySet<string> = new Set([
  "service.name",
  "service.version",
  "factory.issue",
  "factory.round",
  "session.id",
  "ccr.session.id",
  "os.type",
  "host.arch",
]);

/**
 * 接頭辞の無い名前（点を含まない小文字・数字・_）には claude_code. を付ける。
 * 試し（クラウドのセッション）では、event.name に接頭辞の無い名前（tool_result など）が届いた。文書の名前は接頭辞付き。
 */
const SHORT_NAME = /^[a-z0-9_]{1,100}$/;
/**
 * 人と組織を指す属性（user.id・user.email・user.account_uuid・user.account_id・organization.id など）。
 * 値を残さないだけでなく、属性の名前の一覧にも入れない
 */
const PERSON_KEY = /^(?:user|organization)\./;
/** 本文（body）を名前として使ってよい形。これ以外の本文は読まずに捨てる */
const NAME_IN_BODY = /^claude_code\.[a-z0-9_.]{1,100}$/;
/** 名前が分からないイベントの名前 */
export const UNKNOWN_EVENT = "(unknown)";

export const TOOL_RESULT = "claude_code.tool_result";
export const API_REQUEST = "claude_code.api_request";

/**
 * 指揮への生存（heartbeat）にする記録の名前。道具の結果に加えて、API の呼び出しでも期限を延ばす
 * （道具を使わずに長く考えている間に、期限が切れないようにする。#48）。
 * スパン（otel_spans）は数えない（ログの記録だけで足りるかを先に測る）
 */
export const HEARTBEAT_EVENTS: ReadonlySet<string> = new Set([TOOL_RESULT, API_REQUEST]);

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 配列か、無ければ空の配列。配列でも無しでもなければ null（形が合わない） */
function listOf(o: Json, key: string): unknown[] | null {
  const v = o[key];
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : null;
}

/** OTLP の AnyValue を素の値に直す。配列・kvlist・bytes は直さない（undefined） */
function scalarOf(value: unknown): Scalar | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.stringValue === "string") return value.stringValue.slice(0, MAX_TEXT);
  if (typeof value.boolValue === "boolean") return value.boolValue;
  if (value.intValue !== undefined) return numberOf(value.intValue) ?? undefined;
  if (value.doubleValue !== undefined) return numberOf(value.doubleValue) ?? undefined;
  return undefined;
}

/** 数か、数の文字列を数に直す（OTLP の JSON では 64 ビットの整数が文字列で来る） */
function numberOf(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 属性の一覧（KeyValue の配列）を、名前と素の値の表に直す。形の合わない要素は飛ばす */
function attributesOf(list: unknown): { all: Map<string, Scalar | undefined>; keys: string[] } {
  const all = new Map<string, Scalar | undefined>();
  if (Array.isArray(list)) {
    for (const kv of list) {
      if (!isObject(kv) || typeof kv.key !== "string" || kv.key.length === 0) continue;
      all.set(kv.key.slice(0, MAX_TEXT), scalarOf(kv.value));
    }
  }
  const keys = [...all.keys()].filter((k) => !PERSON_KEY.test(k));
  return { all, keys: keys.sort().slice(0, MAX_KEYS) };
}

function pick(all: Map<string, Scalar | undefined>, allowed: ReadonlySet<string>): Attributes {
  const kept: Attributes = {};
  for (const [key, value] of [...all].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!allowed.has(key) || value === undefined) continue;
    if (BOOLEAN_ONLY.has(key) && typeof value !== "boolean") continue;
    kept[key] = value;
  }
  return kept;
}

const textOf = (v: Scalar | undefined): string | null =>
  v === undefined || v === "" ? null : String(v).slice(0, MAX_TEXT);
const numOf = (v: Scalar | undefined): number | null =>
  typeof v === "boolean" || v === undefined ? null : numberOf(v);

function intAtLeast(v: Scalar | undefined, min: number): number | null {
  const n = numOf(v);
  return n !== null && Number.isSafeInteger(n) && n >= min ? n : null;
}

/** "true"/"false"（文字列）か真偽値を、真偽値に直す */
function boolOf(v: Scalar | undefined): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

/** UNIX 時刻のナノ秒（文字列か数）をミリ秒に直す。0・読めないものは null */
export function nanosToMillis(v: unknown): number | null {
  let nanos: bigint;
  if (typeof v === "string" && /^\d{1,20}$/.test(v)) nanos = BigInt(v);
  else if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) nanos = BigInt(v);
  else return null;
  if (nanos === 0n) return null;
  return Number(nanos / 1_000_000n);
}

/** イベントの名前を決める。LogRecord の eventName → 属性の event.name → 本文が claude_code.* の形なら本文 */
function eventNameOf(record: Json, attrs: Map<string, Scalar | undefined>): string {
  const candidates = [record.eventName, attrs.get("event.name")];
  const body = isObject(record.body) ? record.body.stringValue : undefined;
  if (typeof body === "string" && NAME_IN_BODY.test(body)) candidates.push(body);
  for (const c of candidates) {
    if (typeof c !== "string" || c.length === 0) continue;
    const name = c.slice(0, MAX_TEXT);
    return SHORT_NAME.test(name) ? `claude_code.${name}` : name;
  }
  return UNKNOWN_EVENT;
}

/** resource から、Issue・回・セッションの ID を読む */
function resourceOf(resource: unknown) {
  const { all, keys } = attributesOf(isObject(resource) ? resource.attributes : undefined);
  return {
    all,
    keys,
    kept: pick(all, RESOURCE_ATTRIBUTES),
    issue: intAtLeast(all.get("factory.issue"), 1),
    round: intAtLeast(all.get("factory.round"), 0),
  };
}

function toEvent(record: Json, res: ReturnType<typeof resourceOf>, receivedAt: number): OtelEvent {
  const { all, keys } = attributesOf(record.attributes);
  // 記録の属性を先に見て、無ければ resource を見る
  const get = (key: string) => (all.has(key) ? all.get(key) : res.all.get(key));
  const name = eventNameOf(record, all);
  const isoTime = get("event.timestamp");
  const recorded =
    nanosToMillis(record.timeUnixNano) ??
    nanosToMillis(record.observedTimeUnixNano) ??
    (typeof isoTime === "string" && Number.isFinite(Date.parse(isoTime))
      ? Date.parse(isoTime)
      : null);
  const sessionId = textOf(get("session.id"));
  const ccrSessionId = textOf(get("ccr.session.id"));
  const sequence = intAtLeast(get("event.sequence"), 0);
  const session = sessionId ?? ccrSessionId;
  return {
    key: session !== null && sequence !== null ? `${session}:${sequence}:${name}` : null,
    name,
    at: recorded ?? receivedAt,
    timeKnown: recorded !== null,
    sessionId,
    ccrSessionId,
    promptId: textOf(get("prompt.id")),
    sequence,
    // Issue と回は resource の属性にも記録の属性にも届く（試しでは両方に文字列で届いた）。記録の属性を先に見る
    issue: intAtLeast(all.get("factory.issue"), 1) ?? res.issue,
    round: intAtLeast(all.get("factory.round"), 0) ?? res.round,
    toolName: textOf(all.get("tool_name")),
    success: boolOf(all.get("success")),
    durationMs: numOf(all.get("duration_ms")),
    errorType: textOf(all.get("error_type")),
    decision: textOf(all.get("decision") ?? all.get("decision_type")),
    decisionSource: textOf(all.get("source") ?? all.get("decision_source")),
    permissionMode: textOf(all.get("permission_mode")),
    statusCode: intAtLeast(all.get("status_code"), 0),
    model: textOf(all.get("model")),
    costUsd: numOf(all.get("cost_usd")),
    inputTokens: numOf(all.get("input_tokens")),
    outputTokens: numOf(all.get("output_tokens")),
    cacheReadTokens: numOf(all.get("cache_read_tokens")),
    cacheCreationTokens: numOf(all.get("cache_creation_tokens")),
    attributes: pick(all, EVENT_ATTRIBUTES),
    attributeKeys: keys,
    resource: res.kept,
    resourceKeys: res.keys,
  };
}

/**
 * ExportLogsServiceRequest（JSON）を、残すイベントの一覧に直す。形が合わなければ null。
 * resourceLogs・scopeLogs・logRecords が配列（か無し）で、要素がオブジェクトであることだけを確かめる。
 * 中身（名前・属性）が知らない形でも、イベントとして残す。記録が maxRecords を超えたら TOO_MANY（そこで読むのをやめる）。
 */
export function parseLogs(
  input: unknown,
  receivedAt: number,
  maxRecords = MAX_RECORDS,
): OtelEvent[] | typeof TOO_MANY | null {
  if (!isObject(input)) return null;
  const resourceLogs = listOf(input, "resourceLogs");
  if (resourceLogs === null) return null;
  const events: OtelEvent[] = [];
  for (const rl of resourceLogs) {
    if (!isObject(rl)) return null;
    const res = resourceOf(rl.resource);
    const scopeLogs = listOf(rl, "scopeLogs");
    if (scopeLogs === null) return null;
    for (const sl of scopeLogs) {
      if (!isObject(sl)) return null;
      const records = listOf(sl, "logRecords");
      if (records === null) return null;
      for (const record of records) {
        if (!isObject(record)) return null;
        if (events.length >= maxRecords) return TOO_MANY;
        events.push(toEvent(record, res, receivedAt));
      }
    }
  }
  return events;
}

const METRIC_KINDS: readonly Exclude<MetricKind, "unknown">[] = [
  "sum",
  "gauge",
  "histogram",
  "exponentialHistogram",
  "summary",
];

function pointValue(kind: MetricKind, p: Json): { value: number | null; count: number | null } {
  if (kind === "sum" || kind === "gauge") {
    return { value: numberOf(p.asDouble) ?? numberOf(p.asInt), count: null };
  }
  return { value: numberOf(p.sum), count: numberOf(p.count) };
}

/**
 * ExportMetricsServiceRequest（JSON）を、残す点の一覧に直す。形が合わなければ null。
 * 知らない種類のメトリクス（データの欄が分からない）も、値の無い 1 行として残す。点が maxRecords を超えたら TOO_MANY。
 */
export function parseMetrics(
  input: unknown,
  receivedAt: number,
  maxRecords = MAX_RECORDS,
): OtelMetricPoint[] | typeof TOO_MANY | null {
  if (!isObject(input)) return null;
  const resourceMetrics = listOf(input, "resourceMetrics");
  if (resourceMetrics === null) return null;
  const points: OtelMetricPoint[] = [];
  for (const rm of resourceMetrics) {
    if (!isObject(rm)) return null;
    const res = resourceOf(rm.resource);
    const scopeMetrics = listOf(rm, "scopeMetrics");
    if (scopeMetrics === null) return null;
    for (const sm of scopeMetrics) {
      if (!isObject(sm)) return null;
      const metrics = listOf(sm, "metrics");
      if (metrics === null) return null;
      for (const metric of metrics) {
        if (!isObject(metric)) return null;
        const name = typeof metric.name === "string" ? metric.name.slice(0, MAX_TEXT) : "";
        const unit =
          typeof metric.unit === "string" && metric.unit ? metric.unit.slice(0, MAX_TEXT) : null;
        const kind: MetricKind = METRIC_KINDS.find((k) => isObject(metric[k])) ?? "unknown";
        const data = kind === "unknown" ? {} : (metric[kind] as Json);
        const temporality = intAtLeast(numberOf(data.aggregationTemporality) ?? undefined, 0);
        const dataPoints = kind === "unknown" ? null : listOf(data, "dataPoints");
        const base = { name: name || UNKNOWN_EVENT, unit, kind, temporality, resource: res.kept };
        const sessionOf = (all: Map<string, Scalar | undefined>) =>
          textOf(all.get("session.id") ?? res.all.get("session.id")) ??
          textOf(all.get("ccr.session.id") ?? res.all.get("ccr.session.id"));
        if (dataPoints === null || dataPoints.length === 0) {
          if (points.length >= maxRecords) return TOO_MANY;
          points.push({
            ...base,
            value: null,
            count: null,
            startAt: null,
            at: receivedAt,
            timeKnown: false,
            sessionId: sessionOf(new Map()),
            issue: res.issue,
            round: res.round,
            attributes: {},
            attributeKeys: [],
          });
          continue;
        }
        for (const p of dataPoints) {
          if (!isObject(p)) return null;
          if (points.length >= maxRecords) return TOO_MANY;
          const { all, keys } = attributesOf(p.attributes);
          const time = nanosToMillis(p.timeUnixNano);
          points.push({
            ...base,
            ...pointValue(kind, p),
            startAt: nanosToMillis(p.startTimeUnixNano),
            at: time ?? receivedAt,
            timeKnown: time !== null,
            sessionId: sessionOf(all),
            issue: res.issue,
            round: res.round,
            attributes: pick(all, METRIC_ATTRIBUTES),
            attributeKeys: keys,
          });
        }
      }
    }
  }
  return points;
}

/** スパンの状態（OTLP の Status.code。無ければ unset） */
export type SpanStatus = "unset" | "ok" | "error";

/** トレースの 1 つのスパンを残す形 */
export type OtelSpan = {
  /** 重複を捨てる鍵（`<traceId>:<spanId>`）。どちらかが形に合わなければ null（受け口が中身から作る） */
  key: string | null;
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  name: string;
  /** 始まりの時刻（startTimeUnixNano。無ければ受けた時刻） */
  at: number;
  /** 始まりの時刻がスパンにあったか（false なら at は受けた時刻） */
  timeKnown: boolean;
  endAt: number | null;
  /** 終わり − 始まり（ミリ秒。小数あり）。時刻が無ければ属性の duration_ms */
  durationMs: number | null;
  status: SpanStatus;
  sessionId: string | null;
  ccrSessionId: string | null;
  issue: number | null;
  round: number | null;
  toolName: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  success: boolean | null;
  /** スパンの events の名前（重ならない・名前の順。events の属性は値も名前も残さない） */
  eventNames: string[];
  /** 許したスパンの属性だけ */
  attributes: Attributes;
  /** 受けたスパンの属性の名前（値は残さない） */
  attributeKeys: string[];
  resource: Attributes;
  resourceKeys: string[];
};

/**
 * スパンで残す属性の名前（本文を含まないもの）。
 * user_prompt・tool_input・full_command・file_path・道具の出力などの本文は、ここに入れない（名前だけ残る）
 */
export const SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "session.id",
  "ccr.session.id",
  "prompt.id",
  "app.version",
  "terminal.type",
  "span.type",
  "model",
  "speed",
  "attempt",
  "request_id",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "stop_reason",
  "ttft_ms",
  "success",
  "tool_name",
  "tool_use_id",
  "duration_ms",
  "error_class",
  "error_type",
  "status_code",
  "decision",
  "decision_type",
  "source",
  "decision_source",
  "permission_mode",
  "user_prompt_length",
  "prompt_length",
  "tool_input_size_bytes",
  "tool_result_size_bytes",
  "anthropic.provider",
  "anthropic.custom_base_url",
]);

/** トレースの ID（16 バイト）とスパンの ID（8 バイト）の形。OTLP の JSON では 16 進の文字列 */
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const ZERO = /^0+$/;

function idOf(v: unknown, shape: RegExp): string | null {
  if (typeof v !== "string") return null;
  const id = v.toLowerCase();
  return shape.test(id) && !ZERO.test(id) ? id : null;
}

/** Status.code（数か、STATUS_CODE_* の名前）を、短い語に直す。無い・知らないものは unset */
function statusOf(status: unknown): SpanStatus {
  const code = isObject(status) ? status.code : undefined;
  if (code === 1 || code === "1" || code === "STATUS_CODE_OK") return "ok";
  if (code === 2 || code === "2" || code === "STATUS_CODE_ERROR") return "error";
  return "unset";
}

/** 始まりと終わり（ナノ秒）から、かかった時間（ミリ秒）。読めない・終わりが前なら null */
function spanMillis(start: unknown, end: unknown): number | null {
  const nanos = (v: unknown) =>
    typeof v === "string" && /^\d{1,20}$/.test(v)
      ? BigInt(v)
      : typeof v === "number" && Number.isSafeInteger(v) && v > 0
        ? BigInt(v)
        : null;
  const s = nanos(start);
  const e = nanos(end);
  if (s === null || e === null || s === 0n || e < s) return null;
  return Number(e - s) / 1_000_000;
}

/** スパンの events の名前（値・属性は読まない） */
function eventNamesOf(events: unknown): string[] {
  if (!Array.isArray(events)) return [];
  const names = new Set<string>();
  for (const e of events) {
    if (isObject(e) && typeof e.name === "string" && e.name.length > 0) {
      names.add(e.name.slice(0, MAX_TEXT));
    }
  }
  return [...names].sort().slice(0, MAX_KEYS);
}

function toSpan(span: Json, res: ReturnType<typeof resourceOf>, receivedAt: number): OtelSpan {
  const { all, keys } = attributesOf(span.attributes);
  const get = (key: string) => (all.has(key) ? all.get(key) : res.all.get(key));
  const traceId = idOf(span.traceId, TRACE_ID);
  const spanId = idOf(span.spanId, SPAN_ID);
  const start = nanosToMillis(span.startTimeUnixNano);
  const name = typeof span.name === "string" && span.name ? span.name.slice(0, MAX_TEXT) : "";
  return {
    key: traceId !== null && spanId !== null ? `${traceId}:${spanId}` : null,
    traceId,
    spanId,
    parentSpanId: idOf(span.parentSpanId, SPAN_ID),
    name: name || UNKNOWN_EVENT,
    at: start ?? receivedAt,
    timeKnown: start !== null,
    endAt: nanosToMillis(span.endTimeUnixNano),
    durationMs:
      spanMillis(span.startTimeUnixNano, span.endTimeUnixNano) ?? numOf(all.get("duration_ms")),
    status: statusOf(span.status),
    sessionId: textOf(get("session.id")),
    ccrSessionId: textOf(get("ccr.session.id")),
    issue: intAtLeast(all.get("factory.issue"), 1) ?? res.issue,
    round: intAtLeast(all.get("factory.round"), 0) ?? res.round,
    toolName: textOf(all.get("tool_name")),
    model: textOf(all.get("model")),
    inputTokens: numOf(all.get("input_tokens")),
    outputTokens: numOf(all.get("output_tokens")),
    cacheReadTokens: numOf(all.get("cache_read_tokens")),
    cacheCreationTokens: numOf(all.get("cache_creation_tokens")),
    success: boolOf(all.get("success")),
    eventNames: eventNamesOf(span.events),
    attributes: pick(all, SPAN_ATTRIBUTES),
    attributeKeys: keys,
    resource: res.kept,
    resourceKeys: res.keys,
  };
}

/**
 * ExportTraceServiceRequest（JSON）を、残すスパンの一覧に直す。形が合わなければ null。
 * resourceSpans・scopeSpans・spans が配列（か無し）で、要素がオブジェクトであることだけを確かめる。
 * 知らない名前・属性のスパンも残す。スパンが maxRecords を超えたら TOO_MANY（そこで読むのをやめる）。
 */
export function parseTraces(
  input: unknown,
  receivedAt: number,
  maxRecords = MAX_RECORDS,
): OtelSpan[] | typeof TOO_MANY | null {
  if (!isObject(input)) return null;
  const resourceSpans = listOf(input, "resourceSpans");
  if (resourceSpans === null) return null;
  const spans: OtelSpan[] = [];
  for (const rs of resourceSpans) {
    if (!isObject(rs)) return null;
    const res = resourceOf(rs.resource);
    const scopeSpans = listOf(rs, "scopeSpans");
    if (scopeSpans === null) return null;
    for (const ss of scopeSpans) {
      if (!isObject(ss)) return null;
      const list = listOf(ss, "spans");
      if (list === null) return null;
      for (const span of list) {
        if (!isObject(span)) return null;
        if (spans.length >= maxRecords) return TOO_MANY;
        spans.push(toSpan(span, res, receivedAt));
      }
    }
  }
  return spans;
}

/**
 * 重複を捨てる鍵を作るための、中身の決まった並びの文字列（受け口が SHA-256 にする）。残す項目だけから作る。
 * 時刻が記録に無かった（at が受けた時刻の）ときは at を入れない（送り直すたびに行が増えないため）
 */
export function fingerprint(value: OtelEvent | OtelMetricPoint | OtelSpan): string {
  // 中の属性の表は、名前の順に入れてある（pick）。上の段だけ名前の順に並べ直す
  const entries = Object.entries(value)
    .filter(([key]) => value.timeKnown || key !== "at")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(entries));
}

/** 生存の配送の ID（`otlp:<Issue>:<回>:<受けた分>`）。同じ分のものは 1 つにまとめる */
export function heartbeatDeliveryId(issue: number, run: number, receivedAt: number): string {
  return `otlp:${issue}:${run}:${Math.floor(receivedAt / HEARTBEAT_INTERVAL_MS)}`;
}

/**
 * 生存にする記録（HEARTBEAT_EVENTS）のうち、Issue と回が無く、セッションの ID があるもの（受け口が指揮に聞いて回に結ぶ）。
 * 1 つの記録につき、聞く ID の並び（session.id、次に ccr.session.id）を返す。同じ並びは 1 つにまとめる。
 */
export function sessionsToResolve(events: readonly OtelEvent[]): string[][] {
  const seen = new Map<string, string[]>();
  for (const e of events) {
    if (!HEARTBEAT_EVENTS.has(e.name) || (e.issue !== null && e.round !== null)) continue;
    const ids = [e.sessionId, e.ccrSessionId].filter((id): id is string => id !== null);
    if (ids.length > 0) seen.set(ids.join("\n"), ids);
  }
  return [...seen.values()];
}

/** 指揮へ heartbeat を渡すのは、Issue と回ごとに 1 分に 1 回まで */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * 生存にする記録（HEARTBEAT_EVENTS: claude_code.tool_result・claude_code.api_request）のうち、Issue と回の分かるものを、
 * 指揮への生存（heartbeat）に直す。配送の ID は `otlp:<Issue>:<回>:<受けた分>` で、同じ分のものは 1 つにまとめる（受け箱が同じ ID の 2 回めを捨てるので、
 * 別々の送信でも 1 分に 1 回まで）。時刻は受けた時刻を使う（フックの知らせの生存と同じ）。
 */
export function heartbeatsFrom(
  events: readonly OtelEvent[],
  receivedAt: number,
): { deliveryId: string; turn: IssueTurnEvent }[] {
  const seen = new Map<string, { deliveryId: string; turn: IssueTurnEvent }>();
  for (const e of events) {
    if (!HEARTBEAT_EVENTS.has(e.name) || e.issue === null || e.round === null) continue;
    const deliveryId = heartbeatDeliveryId(e.issue, e.round, receivedAt);
    if (seen.has(deliveryId)) continue;
    seen.set(deliveryId, {
      deliveryId,
      turn: { issue: e.issue, event: { type: "heartbeat", run: e.round, at: receivedAt } },
    });
  }
  return [...seen.values()];
}
