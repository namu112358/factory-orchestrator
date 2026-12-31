import { routePrefix } from "../repository/core/registry.ts";
import { repositoryOf } from "../repository/repository.ts";
import {
  type Asked,
  askExpiry,
  askRoutinesOf,
  noteFired,
  noteFireFailed,
  openAsk,
} from "./ask-store.ts";
import { newSecret } from "./claim-store.ts";
import { classifyFireStatus } from "./core/dispatch.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import { ASK_DEADLINE_MS, askFireText, MAX_ASK_FIRES, refireSeconds } from "./core/routine-ask.ts";
import type { Deps } from "./deps.ts";
import { postFire } from "./fire-call.ts";
import { accountOf } from "./label-ask.ts";

/**
 * wait: 受け直して、答えを待つか起動し直す・elsewhere: 重なった別の依頼が、もう待っている・
 * unavailable: Routine では判定できない（起動できない・期限までに答えが無い）
 */
export type AskOutcome =
  | { kind: "wait"; delaySeconds: number }
  | { kind: "elsewhere" }
  | { kind: "unavailable" };

const UNAVAILABLE: AskOutcome = { kind: "unavailable" };

const waitUntil = (until: number, now: number): AskOutcome => ({
  kind: "wait",
  delaySeconds: Math.ceil((until - now) / 1000),
});

type Sent = { fired: boolean; httpStatus: number | null };

async function send(env: Env, d: Deps, routine: RoutinePort, text: string): Promise<Sent> {
  try {
    const { status, body } = await postFire(env, d, routine, text);
    await body?.cancel();
    return { fired: classifyFireStatus(status) === "fired", httpStatus: status };
  } catch (error) {
    console.error("判定用の Routine を起動できませんでした", error);
    return { fired: false, httpStatus: null };
  }
}

/** 登録した順に、起動できるまで試す */
async function sendToAny(
  env: Env,
  d: Deps,
  routines: readonly RoutinePort[],
  text: string,
): Promise<Sent> {
  let last: Sent = { fired: false, httpStatus: null };
  for (const routine of routines) {
    last = await send(env, d, routine, text);
    if (last.fired) return last;
  }
  return last;
}

/** もう頼んだ判定。受け直した依頼だけが待つ（重なった依頼まで待つと、期限の後に 2 度判定する） */
async function waiting(env: Env, d: Deps, asked: Asked, attempts: number): Promise<AskOutcome> {
  const now = d.now();
  const expiry = await askExpiry(env, asked);
  if (expiry <= now) return UNAVAILABLE;
  return attempts > 1 ? waitUntil(expiry, now) : { kind: "elsewhere" };
}

type Asking = {
  routines: readonly RoutinePort[];
  asked: Asked;
  /** 答えを受けるのに要るもの */
  context: object;
  /** キューの依頼を受け取った回数 */
  attempts: number;
  /** 代わりの Claude API が、今使えそうか。使えなければ、間を空けて起動し直す */
  fallback: boolean;
};

export const askRoutines = (env: Env): Promise<RoutinePort[]> => askRoutinesOf(env, accountOf(env));

/** 判定を、登録した Routine に頼む */
export async function askByRoutine(
  env: Env,
  d: Deps,
  { routines, asked, context, attempts, fallback }: Asking,
): Promise<AskOutcome> {
  if (routines.length === 0) return UNAVAILABLE;
  const now = d.now();
  const expiresAt = now + ASK_DEADLINE_MS;
  const id = crypto.randomUUID();
  const { token, hash: tokenHash } = await newSecret();
  const maxFires = fallback ? 1 : MAX_ASK_FIRES;
  const fires = await openAsk(env, asked, { id, tokenHash, context, now, expiresAt, maxFires });
  if (fires === null) return waiting(env, d, asked, attempts);
  const claimUrl = new URL(`${routePrefix(env)}/ask/claim`, env.WORKER_PUBLIC_URL).href;
  const text = askFireText({ id, repository: repositoryOf(env), claimUrl, token });
  const { fired, httpStatus } = await sendToAny(env, d, routines, text);
  if (fired && httpStatus !== null) {
    await noteFired(env, id, httpStatus);
    return waitUntil(expiresAt, d.now());
  }
  console.error("判定用の Routine が起動しませんでした", httpStatus);
  await noteFireFailed(env, id, { httpStatus, now: d.now() });
  return fires < maxFires ? { kind: "wait", delaySeconds: refireSeconds(fires) } : UNAVAILABLE;
}
