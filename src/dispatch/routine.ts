import { DIRECTOR_NAME, isPaused } from "../director/contract.ts";
import { JOB_GUIDES } from "../flow/guides.ts";
import { checkKey, credential } from "../ingest/ingest.ts";
import { reject, rejectJson } from "../ingest/rejection.ts";
import { claimBranch } from "../repository/core/naming.ts";
import { namingOf } from "../repository/naming.ts";
import { headFitsIssue, prCreator } from "./core/open-pull.ts";
import { parseOwnerInput } from "./core/owner.ts";
import { type DoneInput, parseClaimInput, parseDoneInput } from "./core/run.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { openPull, type OpenPullEnv } from "./open-pull.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

const CLAIM_KEY_HEADER = "x-factory-claim-key";
const DONE_TOKEN_HEADER = "x-factory-done-token";

const BAD_BODY = Symbol("bad-body");
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return BAD_BODY;
  }
}

const badInput = (raw: unknown) =>
  rejectJson("本文の形が合いません", 400, raw === BAD_BODY ? "bad-body" : "bad-shape");

/**
 * POST /claim: 鍵（ROUTINE_CLAIM_KEY）は `X-Factory-Claim-Key` で受ける（無ければ `Authorization: Bearer`）。
 * 本文は `{ "issue": 7, "run": 2, "session_id": "<任意>" }`。session_id は routine_claims に残し、
 * OpenTelemetry の記録（otel_events.session_id）を Issue と回に結ぶのに使う。
 * 取れなくても 200（「何もせずに終える」を返す）。
 * 取れたら、手順の文（`guides`。docs/jobs/ のファイル名 → 中身）も返す。Routine は、リポジトリの docs/jobs/ ではなく、これを読む。
 * 仕事の手順は互いを参照するので、仕事ごとに絞らず全部を返す（Routine は答えをファイルに置き、要る手順だけを取り出して読む）。
 * pr_creator: app なら、係は PR を作らず、`/done` の pull_request で渡す（指揮の App が作る。src/dispatch/core/open-pull.ts）。
 */
export async function handleClaim(request: Request, env: Env): Promise<Response> {
  const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const raw = await readJson(request);
  const input = parseClaimInput(raw);
  if (!input) return badInput(raw);
  if (isPaused(env.DIRECTOR_MODE)) return json({ claimed: false, action: "exit" });
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).claim(input);
  if (!result.claimed) return json({ claimed: false, action: "exit" });
  const naming = namingOf(env);
  return json({
    claimed: true,
    action: "work",
    issue: input.issue,
    run: input.run,
    job: result.job,
    branch: claimBranch(input.issue, naming, { pullRef: result.pullRef, login: result.owner }),
    base: naming.baseBranch,
    token: result.token,
    done_url: new URL("/done", request.url).href,
    pr_creator: prCreator(env as Env & OpenPullEnv),
    guides: JOB_GUIDES,
  });
}

/** 受けられない `/done` の答え（finish と checkDone で同じ） */
function refused(reason: "unauthorized" | "stale" | "conflict" | "mismatch"): Response {
  if (reason === "unauthorized") return rejectJson("認められません", 401, "bad-key");
  if (reason === "stale") return rejectJson("回が古いので受けません", 409, "stale");
  if (reason === "mismatch") {
    // Routine が見分けて failed で呼び直せるよう、理由を本文に入れる
    const body = { error: "終わり方が、この回の仕事に合いません", reason: "mismatch" };
    return reject(Response.json(body, { status: 409 }), "mismatch");
  }
  return rejectJson("前に違う終わり方を受けています", 409, "conflict");
}

/** PR を作る前に断る答え。作ってよければ null */
function pullUnfit(
  input: DoneInput & { pullRequest: NonNullable<DoneInput["pullRequest"]> },
  env: Env,
  naming: ReturnType<typeof namingOf>,
): Response | null {
  if (isPaused(env.DIRECTOR_MODE)) {
    return json({ error: "係を止めているので、PR を作りません", reason: "not-live" }, 503);
  }
  if (!headFitsIssue(input.pullRequest.head, input.issue, naming)) {
    return rejectJson("ブランチが、この Issue のものではありません", 400, "bad-head");
  }
  return null;
}

/**
 * pull_request の付いた `/done` で、指揮の App が係の PR を作る。合言葉と回を先に確かめ（受けられない `/done` で PR を作らない）、
 * ブランチがその Issue のものかを確かめる。作れなければ 502（Routine は呼び直すか、failed で終える）。作れたら PR の番号。
 * 前に受けた終わりの呼び直しなら作らずに null（その間に PR が閉じていても、finish の duplicate と同じに通す）。
 * 止め札（paused）では作らずに 503（終わりも受けない。受けると、PR の無いまま pr-created に進むため）。shadow では作る
 * （アカウントを移す・ラベルの名前を替える手順は、影の間も動いているセッションが最後まで PR を作れる前提）
 */
async function openPullForDone(
  input: DoneInput & { pullRequest: NonNullable<DoneInput["pullRequest"]> },
  token: string,
  env: Env,
  deps: Deps,
): Promise<{ pull: number } | Response | null> {
  const naming = namingOf(env);
  const unfit = pullUnfit(input, env, naming);
  if (unfit) return unfit;
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const checked = await director.checkDone({ ...input, token });
  if (!checked.ok) return refused(checked.reason);
  if (checked.repeated) return null;
  const opened = await openPull(
    env as Env & OpenPullEnv,
    deps,
    input.pullRequest,
    naming.baseBranch,
  );
  if (opened.ok) return { pull: opened.number };
  console.error("係の PR を作れませんでした", { issue: input.issue, reason: opened.reason });
  return json({ error: "PR を作れませんでした", reason: "pr-create-failed" }, 502);
}

/**
 * POST /done: 合言葉（`/claim` が返した token）は `X-Factory-Done-Token` で受ける（無ければ `Authorization: Bearer`）。
 * 任意の `prereview`（push の前のレビューの結果）は、形の合う項目だけを D1 に残し、合わない値は捨てて `/done` そのものは受ける。
 * 任意の `comment_id`（問いを書いたコメントの番号）は、指揮が答え待ちの入りに持ち、人の番の DM に文を出すのに使う（形が合わなければ捨てる）。
 * 任意の `pull_request`（`{ head, title, body }`。pr-created だけ）があれば、受ける前に指揮の App が係の PR を作る（openPullForDone）。
 * 同じ `/done` を 2 回受けても、答えは同じ。
 */
export async function handleDone(
  request: Request,
  env: Env,
  deps: Deps = defaultDeps(),
): Promise<Response> {
  const token = credential(request, DONE_TOKEN_HEADER);
  if (!token) return rejectJson("認められません", 401, "no-key");
  const raw = await readJson(request);
  const parsed = parseDoneInput(raw);
  if (!parsed) return badInput(raw);
  const { pullRequest, ...input } = parsed;
  const opened =
    pullRequest === undefined
      ? null
      : await openPullForDone({ ...input, pullRequest }, token, env, deps);
  if (opened instanceof Response) return opened;
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).finish({ ...input, token });
  if (!result.ok) return refused(result.reason);
  return json({
    done: true,
    issue: input.issue,
    run: input.run,
    outcome: result.outcome,
    ...(opened === null ? {} : { pull_request: opened.pull }),
  });
}

/**
 * POST /owner: セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`.claude/hooks/owner-guard.mjs` が聞く）。
 * 鍵は `/claim` と同じ。`/claim` で名乗った session_id で引く（読むだけ。番は動かさない）。答えはいずれも 200。
 * 止め札（paused）では、どのセッションにも stale と答え、フックに push と PR の操作を断らせる。
 */
export async function handleOwner(request: Request, env: Env): Promise<Response> {
  const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const raw = await readJson(request);
  const input = parseOwnerInput(raw);
  if (!input) return badInput(raw);
  if (isPaused(env.DIRECTOR_MODE)) return json({ owner: "stale" });
  const owner = await env.DIRECTOR.getByName(DIRECTOR_NAME).owner(input.sessionIds);
  return json({ owner });
}
