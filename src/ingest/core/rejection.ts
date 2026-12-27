/**
 * 受け口が断ったリクエストを、D1 の rejected_requests の 1 行（の鍵）に直す（`migrations/0007_rejections.sql`）。
 * 値（ヘッダ・鍵・本文・クエリ・IP・User-Agent）は受けない。受けるのはパス・メソッド・状態・理由・ヘッダが「あるか」だけ。
 */

/** パスをこれに丸める */
export type Port =
  | "github"
  | "signal"
  | "claim"
  | "done"
  | "owner"
  | "trial"
  | "state"
  | "otlp-logs"
  | "otlp-metrics"
  | "otlp-traces"
  | "other";

export type RejectReason =
  | "not-configured" //   受け口の側に鍵・秘密の値が置かれていない
  | "no-key" //           鍵・合言葉が無い
  | "bad-key" //          鍵・合言葉が合わない
  | "expired" //          起動の札の期限が過ぎた
  | "used" //             起動の札を、別のセッションがもう使った
  | "no-signature" //     GitHub の署名のヘッダが無い
  | "bad-signature" //    GitHub の署名が合わない（形が違うものも）
  | "missing-header" //   GitHub の配送の ID・出来事の種類のヘッダが無い
  | "bad-body" //         本文が JSON として読めない
  | "bad-shape" //        JSON だが、形が合わない
  | "bad-type" //         本文の種類（Content-Type）が違う
  | "bad-encoding" //     本文が圧縮されている（Content-Encoding）
  | "too-large" //        本文が大きすぎる
  | "too-many" //         記録・点が多すぎる
  | "stale" //            回が古い
  | "conflict" //         前に違う終わり方を受けている
  | "mismatch" //         終わり方が、回を取ったときの仕事に合わない
  | "already-split" //    もう分けた Issue を、また分けようとした
  | "bad-head" //         PR を作るブランチが、その Issue のものでない
  | "held-by-ai" //       AI が進めている Issue のブランチから、人の PR を作ろうとした
  | "not-found" //        知らないパス
  | "bad-method" //       口に合わないメソッド
  | "unknown"; //         断ったが、理由の印が無い（受け口の書き漏れ）

/** 値は持たない */
export type KeyKind = "header" | "bearer" | "authorization-other" | "signature" | "none";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "OTHER";

/** 1 分（ミリ秒）。同じ分・口・メソッド・状態・理由・鍵の種類は 1 行にまとめて数える */
export const REJECTION_BUCKET_MS = 60_000;

const PORTS: Record<string, Port> = {
  "/github": "github",
  "/signal": "signal",
  "/claim": "claim",
  "/done": "done",
  "/owner": "owner",
  "/trial": "trial",
  "/state": "state",
  "/otlp/v1/logs": "otlp-logs",
  "/otlp/v1/metrics": "otlp-metrics",
  "/otlp/v1/traces": "otlp-traces",
};

/** 口ごとの、鍵を受ける専用のヘッダ（無い口は Authorization だけを見る）。小文字 */
const KEY_HEADERS: Partial<Record<Port, string>> = {
  github: "x-hub-signature-256",
  signal: "x-factory-signal-key",
  claim: "x-factory-claim-key",
  done: "x-factory-done-token",
  owner: "x-factory-claim-key",
};

const METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** クエリは見ない */
export function portOf(pathname: string): Port {
  return (Object.hasOwn(PORTS, pathname) ? PORTS[pathname] : undefined) ?? "other";
}

export function methodOf(method: string): Method {
  const upper = method.toUpperCase();
  return METHODS.has(upper) ? (upper as Method) : "OTHER";
}

/**
 * header はヘッダの名前を受けて、その値が「あるか」だけを返す関数。
 * 受け口と同じ順に見る: 口の専用のヘッダがあればそれ。無ければ Authorization（Bearer か、それ以外か）。
 * GitHub は署名のヘッダだけを見る。
 */
export function keyKindOf(
  port: Port,
  has: (name: string) => boolean,
  authorization: string | null,
): KeyKind {
  const own = KEY_HEADERS[port];
  if (port === "github") return own && has(own) ? "signature" : "none";
  if (own && has(own)) return "header";
  if (authorization === null) return "none";
  return authorization.startsWith("Bearer ") ? "bearer" : "authorization-other";
}

export function minuteOf(at: number): number {
  return Math.floor(at / REJECTION_BUCKET_MS) * REJECTION_BUCKET_MS;
}

/** 5xx は受けた後の失敗なので残さない */
export function isRejection(status: number): boolean {
  return status >= 400 && status <= 499;
}

/** rejected_requests の 1 行の鍵 */
export type RejectionKey = {
  minute: number;
  port: Port;
  method: Method;
  status: number;
  reason: RejectReason;
  keyKind: KeyKind;
};

export function rejectionKey(o: {
  pathname: string;
  method: string;
  status: number;
  reason: RejectReason | null;
  has: (name: string) => boolean;
  authorization: string | null;
  at: number;
}): RejectionKey {
  const port = portOf(o.pathname);
  return {
    minute: minuteOf(o.at),
    port,
    method: methodOf(o.method),
    status: o.status,
    reason: o.reason ?? "unknown",
    keyKind: keyKindOf(port, o.has, o.authorization),
  };
}

/** expected が空なら not-configured */
export function keyReason(
  expected: string | undefined,
  given: string | null,
  same: boolean,
): RejectReason | null {
  if (!expected) return "not-configured";
  if (given === null) return "no-key";
  return same ? null : "bad-key";
}
