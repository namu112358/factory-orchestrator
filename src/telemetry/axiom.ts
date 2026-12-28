import {
  type AxiomConfig,
  axiomConfigOf,
  type AxiomKind,
  axiomTarget,
  type AxiomVars,
} from "../dispatch/core/axiom-target.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import {
  type AxiomCounts,
  AXIOM_DEADLINE_MS,
  AXIOM_TIMEOUT_MS,
  axiomVerdict,
  type SessionRun,
  sessionIdsByResource,
  splitOtlp,
  withFactory,
  withRepository,
} from "./core/axiom.ts";

/** docs/runbooks/axiom.md。設定と秘密の値は任意なので、生成した Env の型には無い */
export type AxiomEnv = Env & { [K in keyof AxiomVars]?: string };

/** 1 つでも欠ければ null（流さない） */
export function axiomConfig(env: AxiomEnv): AxiomConfig | null {
  return axiomConfigOf(env);
}

/**
 * 分からなければ null、オーケストレーターに聞けなければ undefined
 * （src/telemetry/otlp.ts が、生存の印と共用する。聞けた答えは 1 回の受け取りの間だけ覚える）
 */
export type SessionLookup = (sessionId: string) => Promise<SessionRun | null | undefined>;

/** 1 回の受け取りでオーケストレーターに聞くセッションの数の上限（聞きすぎないため） */
const MAX_LOOKUPS = 10;

/** 届かなくても受け口は止めない（数が少なめになるだけ） */
async function count(env: Env, delta: Partial<AxiomCounts>): Promise<void> {
  if (Object.values(delta).every((v) => !v)) return;
  try {
    await directorOf(env).axiomCount(delta);
  } catch (error) {
    console.error("Axiom へ流した数をオーケストレーターに足せませんでした", delta, error);
  }
}

/** テストで偽の Axiom・偽の時計に差し替える */
export type AxiomDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const DEFAULT_DEPS: AxiomDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

type Destination = {
  kind: AxiomKind;
  target: ReturnType<typeof axiomTarget>;
  deadline: number;
  d: AxiomDeps;
};

async function sendChunk(
  body: string,
  { kind, target, deadline, d }: Destination,
): Promise<boolean> {
  for (let attempts = 1; ; attempts++) {
    let status: number | null = null;
    try {
      const response = await d.fetch(target.url, {
        method: "POST",
        headers: target.headers,
        body,
        signal: AbortSignal.timeout(AXIOM_TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      console.warn("Axiom に届きませんでした", kind, error);
    }
    const verdict = axiomVerdict(status, attempts, deadline - d.now());
    if (verdict.action === "sent") return true;
    if (verdict.action === "give-up") {
      console.error("Axiom へ送るのを諦めました", {
        kind,
        status,
        reason: verdict.reason,
        attempts,
      });
      return false;
    }
    await d.sleep(verdict.delayMs);
  }
}

/**
 * resource に factory.issue・factory.round が無ければ、セッションの ID からオーケストレーターに聞いた回を足す（聞けない・分からなければ足さない）。
 * どの resource にも、env のリポジトリを factory.repository として足す。
 * 本文が大きければ記録の件数で分け、分けた本文を並べて Axiom へ送る。1 件の記録だけで上限を超えるものは送らずに数える。
 * 数は 1 回の受け取りにつき 1 回、オーケストレーターに足す。
 * 決して投げない（送れなくても、受け口の答え・生存の印・D1 への書き込みは変わらない）
 */
export async function sendAxiom(
  env: AxiomEnv,
  kind: AxiomKind,
  input: unknown,
  { lookup, ...deps }: { lookup: SessionLookup } & Partial<AxiomDeps>,
): Promise<void> {
  const config = axiomConfig(env);
  if (!config) return;
  const d: AxiomDeps = { ...DEFAULT_DEPS, ...deps };
  try {
    const deadline = d.now() + AXIOM_DEADLINE_MS;
    const ids = [...new Set(sessionIdsByResource(kind, input).flat())].slice(0, MAX_LOOKUPS);
    const runs = new Map<string, SessionRun | null>();
    for (const id of ids) {
      const found = await lookup(id);
      if (found !== undefined) runs.set(id, found);
    }
    const { body } = withFactory(kind, input, (id) => runs.get(id) ?? null);
    const { chunks, tooLarge } = splitOtlp(kind, withRepository(kind, body, repositoryOf(env)));
    const to: Destination = { kind, target: axiomTarget(config, kind), deadline, d };
    const results = await Promise.all(chunks.map((chunk) => sendChunk(JSON.stringify(chunk), to)));
    const sent = results.filter(Boolean).length;
    if (tooLarge > 0)
      console.warn("1 件で大きすぎる記録を、Axiom へ流しませんでした", { kind, tooLarge });
    await count(env, { enqueued: chunks.length, sent, gaveUp: chunks.length - sent, tooLarge });
  } catch (error) {
    console.error("Axiom へ流す用意ができませんでした", kind, error);
  }
}
