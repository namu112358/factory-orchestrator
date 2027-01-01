import { isPaused } from "../director/contract.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { routePrefix } from "../repository/core/registry.ts";
import { Unanswered } from "./app-github.ts";
import {
  type Ask,
  type AskAt as At,
  askByToken,
  type AskHandler,
  noteAnswered,
  noteClaimed,
} from "./ask-store.ts";
import { type AskKind, parseAskInput } from "./core/routine-ask.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { labelAsk } from "./issue-label-routine.ts";
import { riskAsk } from "./pull-risk-routine.ts";
import { badInput, CLAIM_TOKEN_HEADER, readJson } from "./routine.ts";
import { threadAsk } from "./thread-judge-routine.ts";
import { threadReviewAsk } from "./thread-review-routine.ts";

/**
 * 判定用の Routine のセッションが呼ぶ口（docs/design/routines.md の「判定用の Routine」）。セッションは GitHub を読まず、
 * 材料も、差分に無いファイルも、ここから受け取る。どの口も、その頼みだけに効く札で通す
 */

const HANDLERS: Record<AskKind, AskHandler> = {
  "pull-risk": riskAsk,
  "issue-label": labelAsk,
  "thread-judge": threadAsk,
  "thread-review": threadReviewAsk("thread-review"),
  "thread-conclusion": threadReviewAsk("thread-conclusion"),
};

const handlerOf = (kind: string): AskHandler | null =>
  Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind as AskKind] : null;

type Given = NonNullable<ReturnType<typeof parseAskInput>>;
type Known = { ask: Ask; handler: AskHandler; given: Given };

async function known(request: Request, { env, d }: At): Promise<Known | Response> {
  const token = request.headers.get(CLAIM_TOKEN_HEADER);
  if (!token) return rejectJson("認められません", 401, "no-key");
  const raw = await readJson(request);
  const given = parseAskInput(raw);
  if (given === null) return badInput(raw);
  const ask = await askByToken(env, { id: given.ask, token, now: d.now() });
  if (typeof ask === "string") return rejectJson("認められません", 401, ask);
  const handler = handlerOf(ask.kind);
  return handler === null
    ? rejectJson("この版の Worker の頼みではありません", 409, "stale")
    : { ask, handler, given };
}

type Endpoint = (request: Request, env: Env, deps?: Partial<Deps>) => Promise<Response>;

type Run = (at: At, asked: Known) => Promise<Response>;

/** GitHub から読めなかったら、セッションが送り直せるように 502 を返す */
async function answered(run: Run, at: At, asked: Known): Promise<Response> {
  try {
    return await run(at, asked);
  } catch (error) {
    if (!(error instanceof Unanswered)) throw error;
    return Response.json({ error: "GitHub から読めませんでした" }, { status: 502 });
  }
}

const endpoint =
  (run: Run): Endpoint =>
  async (request, env, deps) => {
    const at = { env, d: { ...defaultDeps(), ...deps } };
    if (isPaused(env.DIRECTOR_MODE)) return rejectJson("止めています", 409, "stale");
    const asked = await known(request, at);
    return asked instanceof Response ? asked : answered(run, at, asked);
  };

export const handleAskClaim = endpoint(async (at, { ask, handler }) => {
  const work = ask.state === "answered" ? null : await handler.claim(at, ask);
  if (work === null) return Response.json({ claimed: false });
  const { env, d } = at;
  const { guide, material, context } = work;
  await noteClaimed(env, ask.id, { context, now: d.now() });
  const urlOf = (path: string) =>
    new URL(`${routePrefix(env)}/ask/${path}`, env.WORKER_PUBLIC_URL).href;
  return Response.json({
    claimed: true,
    guide,
    material,
    file_url: urlOf("file"),
    done_url: urlOf("done"),
  });
});

const notClaimed = () => rejectJson("先に /ask/claim を呼んでください", 409, "conflict");

export const handleAskFile = endpoint(async (at, { ask, handler, given }) =>
  ask.state === "claimed" ? Response.json(await handler.file(at, ask, given.path)) : notClaimed(),
);

export const handleAskDone = endpoint(async (at, { ask, handler, given }) => {
  if (ask.state === "answered") return Response.json({ done: true });
  if (ask.state !== "claimed") return notClaimed();
  if (!(await handler.answer(at, ask, given.answer)))
    return rejectJson("答えの形が合いません", 400, "bad-shape");
  await noteAnswered(at.env, ask.id, at.d.now());
  return Response.json({ done: true });
});
