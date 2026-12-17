import {
  type AxiomConfig,
  axiomConfigOf,
  type AxiomCounts,
  type AxiomKind,
  axiomTarget,
  type AxiomVars,
  axiomVerdict,
  isAxiomMessage,
  type SessionRun,
  sessionIdsByResource,
  splitOtlp,
  withFactory,
} from "./core/axiom.ts";
import { DIRECTOR_NAME } from "./director.ts";

/**
 * Axiom へ流す設定を持つ env（Issue #320。docs/axiom.md）。設定と秘密の値は任意なので、生成した Env の型には無い
 */
export type AxiomEnv = Env & { [K in keyof AxiomVars]?: string };

/** 流す設定。1 つでも欠ければ null（流さない） */
export function axiomConfig(env: AxiomEnv): AxiomConfig | null {
  return axiomConfigOf(env);
}

/**
 * セッションの ID から、指揮が知っている回を引く。分からなければ null、指揮に聞けなければ undefined
 * （受け口の src/otlp.ts が、生存の印と共用する。聞けた答えは 1 回の受け取りの間だけ覚える）
 */
export type SessionLookup = (sessionId: string) => Promise<SessionRun | null | undefined>;

/** 1 回の受け取りで、Issue と回を足すために指揮に聞くセッションの数の上限（聞きすぎないため） */
const MAX_LOOKUPS = 10;

/** 指揮へ数を足す。届かなくても受け口・受け手は止めない（数が少なめになるだけ） */
async function count(env: Env, delta: Partial<AxiomCounts>): Promise<void> {
  if (Object.values(delta).every((v) => !v)) return;
  try {
    await env.DIRECTOR.getByName(DIRECTOR_NAME).axiomCount(delta);
  } catch (error) {
    console.error("Axiom へ流した数を指揮に足せませんでした", delta, error);
  }
}

const encoder = new TextEncoder();

/**
 * 受けた OTLP の JSON を、Axiom へ流すキューに入れる（受け口の 3 つが呼ぶ）。設定が無ければ何もしない。
 * resource に factory.issue・factory.round が無ければ、セッションの ID から指揮に聞いた回を足す（聞けない・分からなければ足さない）。
 * キューの 1 件の上限に収まるよう、記録の件数で分けて入れる。1 件の記録だけで上限を超えるものは入れずに数える。
 * 決して投げない（キューに入れられなくても、受け口の答え・生存の印・D1 への書き込みは今のまま）
 */
export async function enqueueAxiom(
  env: AxiomEnv,
  kind: AxiomKind,
  input: unknown,
  lookup: SessionLookup,
): Promise<void> {
  const config = axiomConfig(env);
  if (!config) return;
  try {
    const ids = [...new Set(sessionIdsByResource(kind, input).flat())].slice(0, MAX_LOOKUPS);
    const runs = new Map<string, SessionRun | null>();
    for (const id of ids) {
      const found = await lookup(id);
      if (found !== undefined) runs.set(id, found);
    }
    const { body } = withFactory(kind, input, (id) => runs.get(id) ?? null);
    const { chunks, tooLarge } = splitOtlp(kind, body);
    let enqueued = 0;
    let enqueueFailed = 0;
    for (const chunk of chunks) {
      try {
        await env.AXIOM_QUEUE.send(
          { kind, body: encoder.encode(JSON.stringify(chunk)) },
          { contentType: "v8" },
        );
        enqueued++;
      } catch (error) {
        enqueueFailed++;
        console.error("Axiom へ流すキューに入れられませんでした", kind, error);
      }
    }
    if (tooLarge > 0)
      console.warn("1 件で大きすぎる記録を、Axiom へ流しませんでした", { kind, tooLarge });
    await count(env, { enqueued, enqueueFailed, tooLarge });
  } catch (error) {
    console.error("Axiom へ流す用意ができませんでした", kind, error);
  }
}

/** 受け手が外へ送る口（テストで偽の Axiom に差し替える） */
export type AxiomDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

/**
 * キューの受け手: 種類ごとの Axiom の受け口へ POST する（送り先とヘッダーは core の axiomTarget）。
 * 2xx は受け取る。429・5xx・届かないときは間をおいて受け直す（core の axiomVerdict）。受け直しの上限・そのほかの 4xx・
 * 形の合わない件・設定が無くなった件は、受け取って諦めた数に足す。数は 1 つの batch につき 1 回、指揮に足す
 */
export async function handleAxiomBatch(
  batch: MessageBatch<unknown>,
  env: AxiomEnv,
  deps: Partial<AxiomDeps> = {},
): Promise<void> {
  const send = deps.fetch ?? ((input, init) => fetch(input, init));
  const config = axiomConfig(env);
  let sent = 0;
  let gaveUp = 0;
  for (const message of batch.messages) {
    const m = message.body;
    if (!isAxiomMessage(m) || !config) {
      console.error(
        !config ? "Axiom の設定が無いので、記録を諦めます" : "Axiom へ流す件の形が合いません",
        message.id,
      );
      message.ack();
      gaveUp++;
      continue;
    }
    const target = axiomTarget(config, m.kind);
    let status: number | null = null;
    try {
      const response = await send(target.url, {
        method: "POST",
        headers: target.headers,
        body: m.body,
      });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      console.warn("Axiom に届きませんでした", m.kind, error);
    }
    const verdict = axiomVerdict(status, message.attempts);
    if (verdict.action === "sent") {
      message.ack();
      sent++;
    } else if (verdict.action === "retry") {
      message.retry({ delaySeconds: verdict.delaySeconds });
    } else {
      console.error("Axiom へ送るのを諦めました", {
        kind: m.kind,
        status,
        reason: verdict.reason,
        attempts: message.attempts,
      });
      message.ack();
      gaveUp++;
    }
  }
  await count(env, { sent, gaveUp });
}
