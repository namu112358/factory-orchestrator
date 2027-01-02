/**
 * POST /pull: 人と進めるセッションの PR を、オーケストレーターの App が作る。AI の回（`/done`）と作者をそろえ、守りに
 * 関わる PR（.github/CODEOWNERS のパス・人を待つ区分）を、どちらでも持ち主が Approve で進められるようにするため（持ち主の
 * 名前の PR は、本人が Approve できない）。
 */
import { isPaused, isShadow } from "../director/contract.ts";
import { LABELS } from "../flow/core/labels.ts";
import type { ReadTokenEnv } from "../github/read-token.ts";
import { checkKey } from "../ingest/ingest.ts";
import { reject, rejectJson } from "../ingest/rejection.ts";
import { handoverModeOf } from "../repository/core/handover-mode.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { issueOfBranch, parseSessionPull, prCreator, type SessionPull } from "./core/open-pull.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { type OpenedPull, openPull, type OpenPullEnv } from "./open-pull.ts";
import { pullPersonOf } from "./pull-person.ts";

/** 任意の秘密の値なので、生成した Env の型には無い（無ければすべて断る） */
export type SessionKeyEnv = { SESSION_PULL_KEY?: string };
type SessionPullEnv = Env & OpenPullEnv & ReadTokenEnv & SessionKeyEnv;

/** `Authorization` は見ない（同じホストへの `Authorization` には、プロキシが OTLP の鍵を差し込む） */
export const PULL_KEY_HEADER = "x-factory-pull-key";

const unavailable = (error: string, reason: string) =>
  Response.json({ error, reason }, { status: 503 });

/** 作れない設定の答え。作ってよければ null */
function unfit(env: SessionPullEnv): Response | null {
  if (isPaused(env.DIRECTOR_MODE))
    return unavailable("止めている間なので、PR を作りません", "not-live");
  if (prCreator(env) !== "app") return unavailable("PR を作る App がありません", "no-app");
  return null;
}

/**
 * AI が進めている Issue のブランチの答え。作ってよければ null。
 * `/done` の回の確かめを回り込ませず、同じ Issue に 2 つめの PR も作らない
 */
async function heldAnswer(env: SessionPullEnv, head: string): Promise<Response | null> {
  const issue = issueOfBranch(head, namingOf(env));
  if (issue === null) return null;
  try {
    if (!(await directorOf(env).heldByAi(issue))) return null;
  } catch (error) {
    console.error("AI が進めているかをオーケストレーターに聞けませんでした", { issue }, error);
    const body = { error: "AI が進めているかを確かめられません", reason: "director-unavailable" };
    return Response.json(body, { status: 502 });
  }
  const error = `Issue #${issue} は AI が進めているので、PR を作りません。人が引き取るなら、Issue に ${LABELS.human} を付け、1 分ほど待ってから流し直します`;
  return reject(Response.json({ error, reason: "held-by-ai" }, { status: 409 }), "held-by-ai");
}

/** 費用を PR に結ぶ記録。書けなくても、作った PR は返す（同じブランチで呼び直せば書ける） */
async function recordSession(
  env: SessionPullEnv,
  row: { pr: number; title: string; sessionId: string; at: number },
): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
      .bind(repositoryOf(env), row.sessionId, row.pr, row.title, row.at)
      .run();
    return true;
  } catch (error) {
    console.error("セッションと PR の結びを D1 に書けませんでした", { pr: row.pr }, error);
    return false;
  }
}

/**
 * 担当者を足せなかった答え。PR はもうできているので断らず、呼んだセッションに足させる（だれの PR か分からないまま残さない）。
 * セッションの gh は、頼んだ人の資格で動く
 */
function assignTodo(env: SessionPullEnv, pr: number, status: number | undefined): string {
  console.error("PR の担当者を足せませんでした", { pr, status });
  const url = `repos/${repositoryOf(env)}/issues/${pr}/assignees`;
  return `PR の担当者を足せませんでした。空なら、頼んだ人を足してから進めます: gh api -X POST ${url} -f "assignees[]=$(gh api user --jq .login)"`;
}

/**
 * レビューを頼む設定のリポジトリで、呼んだセッションにさせること（頼まないなら null）。Worker の App の名義のメンションでは
 * Pullfrog が動かない。答え待ちの PR では、人の名義のコメントが答えと読まれる（github/core/answer.ts）ので頼まない。
 * もう開いていた PR にも同じ答えを返すので、頼み済みの commit と、人の名義の PR を文で除く
 */
function mentionTodo(env: SessionPullEnv, pr: number): string | null {
  const { reviewMention } = namingOf(env);
  if (reviewMention === null) return null;
  const url = `repos/${repositoryOf(env)}/issues/${pr}/comments`;
  return `この PR が bot の作った draft で、${LABELS.human} も ${LABELS.answer} も付いていない間は、push するたびに、レビューを頼みます。今の頭の commit は、まだ頼んでいないときだけ頼みます（文は変えず、ほかの文を足さない）: gh api -X POST ${url} -f body="${reviewMention}"`;
}

/** 積んだ PR をスタックにつなげなかった答え（つながった・試みなかったなら null）。PR はもうできているので断らない */
function stackTodo(pr: number, stack: OpenedPull["stack"]): string | null {
  if (stack === undefined || stack.linked) return null;
  const { http_status: status, detail } = stack;
  console.error("積んだ PR をスタックにつなげませんでした", { pr, status, detail });
  return `PR #${pr} を、下の層の PR とスタック（GitHub の Stacked PR）につなげませんでした（HTTP ${status}）。同じ base を渡して流し直すと、つなぎ直します。続くなら、stack の detail を頼んだ人に伝えます`;
}

/** PR の向き先と、足す担当者と、スタックにつなぐ下の層のブランチ */
async function placing(env: SessionPullEnv, input: SessionPull, deps: Deps) {
  const { baseBranch } = namingOf(env);
  const base = input.base ?? baseBranch;
  // 向き先を渡さずに続けるとき、積んだ PR を、既定のブランチに向けて作り直さない
  const reuse = input.base === undefined;
  // 影では、ほかの書き込みと同じく、担当者を足さず（routine.ts の openPullForDone と同じ）、スタックにもつながない
  if (isShadow(env.DIRECTOR_MODE)) return { base, reuse, assignee: null, stackOn: null };
  const assignee = await pullPersonOf(env, deps, input.pull);
  return { base, reuse, assignee, stackOn: base === baseBranch ? null : base };
}

/** 同じブランチの PR がもう開いていれば、その番号を返し、呼んだセッションを結ぶ（別のセッションが PR を続けるとき） */
async function create(env: SessionPullEnv, input: SessionPull, deps: Deps): Promise<Response> {
  const placed = await placing(env, input, deps);
  const opened = await openPull(env, deps, input.pull, placed);
  if (!opened.ok) {
    console.error("人と進めるセッションの PR を作れませんでした", { reason: opened.reason });
    const error = "PR を作れませんでした";
    const body = { error, reason: "pr-create-failed", detail: opened.reason };
    return Response.json(body, { status: 502 });
  }
  const { number: pr, assignment, stack } = opened;
  const { sessionId, pull } = input;
  const recorded = await recordSession(env, { pr, title: pull.title, sessionId, at: deps.now() });
  const assigned = assignment?.assigned === true;
  const todos = [
    assigned ? null : assignTodo(env, pr, assignment?.status),
    stackTodo(pr, stack),
    mentionTodo(env, pr),
  ].filter((todo) => todo !== null);
  return Response.json({
    pull_request: pr,
    recorded,
    assignee: assigned ? placed.assignee : null,
    ...(stack === undefined ? {} : { stack }),
    ...(todos.length > 0 ? { todo: todos.join("\n") } : {}),
  });
}

export async function handleSessionPull(
  request: Request,
  given: Env,
  deps: Deps = defaultDeps(),
): Promise<Response> {
  const env: SessionPullEnv = given;
  const keyFailure = await checkKey(env.SESSION_PULL_KEY, request.headers.get(PULL_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const input = parseSessionPull(await request.json().catch(() => null));
  if (input === null) return rejectJson("本文の形が合いません", 400, "bad-shape");
  return unfit(env) ?? (await heldAnswer(env, input.pull.head)) ?? (await create(env, input, deps));
}

/**
 * GET /installed: オーケストレーターが入っているリポジトリか。プラグイン（`.claude/hooks/factory-pull/`）が、入っていない
 * リポジトリで何もしないために聞く。台帳に無ければ、ここへ来る前に 404 になる。App を外したリポジトリの行は止め札で残るので、
 * 入っていないと答える。ハンドオーバーモードは、止めている間も台帳のまま答える。鍵は見ない（分かるのは、台帳にあって
 * 止まっていないかと、モードだけ）。HANDOVER_MODE は wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い
 */
export function handleInstalled(env: Pick<Env, "DIRECTOR_MODE">): Response {
  const { HANDOVER_MODE } = env as { HANDOVER_MODE?: string };
  return Response.json({
    installed: !isPaused(env.DIRECTOR_MODE),
    handover: handoverModeOf(HANDOVER_MODE),
  });
}
