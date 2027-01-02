import { recordD1Size } from "./d1/d1-size.ts";
import { readRowids } from "./d1/d1-usage.ts";
import { handleAccountResume } from "./dispatch/account-resume.ts";
import { handleUsage } from "./dispatch/account-usage.ts";
import { handleAskClaim, handleAskDone, handleAskFile } from "./dispatch/ask-endpoints.ts";
import { handleEntry } from "./dispatch/entry.ts";
import { handleFireBatch } from "./dispatch/fire.ts";
import { handleGithubSyncBatch } from "./dispatch/github-sync.ts";
import { handleIssueLabelBatch } from "./dispatch/issue-label.ts";
import { handleLabelTrial } from "./dispatch/label-trial.ts";
import { handleLocalCi } from "./dispatch/local-ci.ts";
import { handlePolicyComment } from "./dispatch/policy-comment.ts";
import { handleRefuse } from "./dispatch/refuse.ts";
import { handleClaim, handleDone, handleOwner } from "./dispatch/routine.ts";
import { handleSelfReview } from "./dispatch/self-review.ts";
import { handleInstalled, handleSessionPull } from "./dispatch/session-pull.ts";
import { handleSessionWork } from "./dispatch/session-work.ts";
import { handleSplitApproval } from "./dispatch/split-approval.ts";
import { recheckStoredApp, withStoredApp } from "./dispatch/stored-app.ts";
import { connectionsUnknown, withStoredConnections } from "./dispatch/stored-connections.ts";
import { publishToConsole } from "./dispatch/stored-ports.ts";
import { askThreadReviews } from "./dispatch/thread-review-pick.ts";
import { otherAccountCheck } from "./github/other-account.ts";
import { forwardPendingSafely } from "./ingest/forward.ts";
import { handleGithub, handleSignal } from "./ingest/ingest.ts";
import { recordRejection, registryUnavailable, reject, rejectJson } from "./ingest/rejection.ts";
import { uninstallForeign } from "./ingest/uninstall.ts";
import { handleApprovalSweep, handleRecheck } from "./reconcile/approval-recheck.ts";
import { keepCheckTotals } from "./reconcile/check-totals.ts";
import { isTotalsHour } from "./reconcile/core/check-totals.ts";
import { keepCostTotals } from "./reconcile/cost-totals.ts";
import { watchDeploy } from "./reconcile/deploy-watch.ts";
import { keepFindings } from "./reconcile/findings.ts";
import { watchHooks } from "./reconcile/hook-watch.ts";
import { watchJudges } from "./reconcile/judge-watch.ts";
import { forgetJudgments } from "./reconcile/judgments.ts";
import { keepPullFacts } from "./reconcile/pull-facts.ts";
import { recordReconcile, type ReconcileResult, runReconcile } from "./reconcile/reconcile.ts";
import { handleStarts, handleStartSweep } from "./reconcile/start-sweep.ts";
import { watchThreadPosts } from "./reconcile/thread-post-watch.ts";
import { queueKind } from "./repository/core/queues.ts";
import { scopedRoute } from "./repository/core/registry.ts";
import {
  eachWatched,
  lookupScope,
  repositoryOfMessage,
  scopeOfPrefix,
  withOwnSettings,
} from "./repository/scope.ts";
import { handleSlackPress, handleSlackRequest } from "./slack/slack-action.ts";
import { handleSlackTest } from "./slack/slack-test.ts";
import { deferSlackBatch, handleSlackBatch, runDigest } from "./slack/slack.ts";
import { watchThreadReviews } from "./slack/thread-review-watch.ts";
import { handleAxiomTest } from "./telemetry/axiom-test.ts";
import { reportCaughtError, trackRoute, withCoverage } from "./telemetry/coverage.ts";
import { handleHealth } from "./telemetry/health.ts";
import { publishIssues } from "./telemetry/issue-snapshot.ts";
import { handleOtlpLogs, handleOtlpMetrics, handleOtlpTraces } from "./telemetry/otlp.ts";
import { handleState } from "./telemetry/state.ts";

export { Director } from "./director/director.ts";

/** 登録した設定を、覚えを使わずに読み直した env。読めなければ、断る答え */
type Reread = () => Promise<Env | Response>;

type Route = {
  method: string;
  handle: (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
    reread: Reread,
  ) => Promise<Response> | Response;
  /** リポジトリを決めない口（出来事の本文で決める・リポジトリに付かない） */
  unscoped?: true;
};

/**
 * 署名が合わなかったら、管理画面から作った App の行を読み直して、もう 1 回だけ確かめる。App を作った直後の出来事
 * （GitHub は送り直さない）を、前に覚えた姿（行が無い・前の App）の秘密の値で断らないため
 */
async function receiveGithub(request: Request, env: Env): Promise<Response> {
  const raw = await request.arrayBuffer();
  const receive = (as: Env): Promise<Response> =>
    handleGithub(
      new Request(request.url, { method: "POST", headers: request.headers, body: raw }),
      as,
    );
  const first = await receive(env);
  if (first.status !== 401 || !request.headers.has("x-hub-signature-256")) return first;
  const fresh = await recheckStoredApp(env);
  return fresh === null ? first : receive(fresh);
}

const notFound = () => rejectJson("見つかりません", 404, "not-found");

const settingsUnknown = () =>
  Response.json({ error: "設定を読めません。時間をおいてやり直してください" }, { status: 503 });

/** 登録した設定を読めない間は、署名を確かめられず、どのトークンで送るかも決められない */
const whenSettingsKnown =
  (handle: (request: Request, env: Env) => Promise<Response>): Route["handle"] =>
  (request, env) =>
    connectionsUnknown(env) ? settingsUnknown() : handle(request, env);

const ROUTES: Record<string, Route> = {
  "/health": { method: "GET", handle: handleHealth, unscoped: true },
  "/github": { method: "POST", handle: receiveGithub, unscoped: true },
  "/signal": { method: "POST", handle: handleSignal },
  "/state": { method: "GET", handle: handleState },
  "/entry/1": { method: "GET", handle: handleEntry, unscoped: true },
  "/claim": { method: "POST", handle: handleClaim },
  "/done": { method: "POST", handle: (request, env) => handleDone(request, env) },
  "/ask/claim": { method: "POST", handle: (request, env) => handleAskClaim(request, env) },
  "/ask/file": { method: "POST", handle: (request, env) => handleAskFile(request, env) },
  "/ask/done": { method: "POST", handle: (request, env) => handleAskDone(request, env) },
  // どのリポジトリの回かは、本文の claim_url で決める（送るのは、宛先の合わない環境のセッション）
  "/refuse": { method: "POST", handle: handleRefuse, unscoped: true },
  "/owner": { method: "POST", handle: handleOwner },
  "/pull": { method: "POST", handle: (request, env) => handleSessionPull(request, env) },
  "/installed": { method: "GET", handle: (_request, env) => handleInstalled(env) },
  "/local-ci": { method: "GET", handle: (_request, env) => handleLocalCi(env) },
  "/self-review": { method: "GET", handle: (_request, env) => handleSelfReview(env) },
  "/usage": { method: "POST", handle: handleUsage },
  "/work": { method: "POST", handle: (request, env) => handleSessionWork(request, env) },
  "/trial": { method: "POST", handle: (request, env) => handleLabelTrial(request, env) },
  "/policy": { method: "POST", handle: (request, env) => handlePolicyComment(request, env) },
  "/recheck": { method: "POST", handle: (_request, env) => handleRecheck(env) },
  "/starts": { method: "POST", handle: (_request, env) => handleStarts(env) },
  "/resume": { method: "POST", handle: (request, env) => handleAccountResume(request, env) },
  "/split": { method: "POST", handle: (request, env) => handleSplitApproval(request, env) },
  "/slack": {
    method: "POST",
    handle: whenSettingsKnown((request, env) =>
      handleSlackRequest(request, env, { reject: rejectJson }),
    ),
    unscoped: true,
  },
  "/axiom-test": {
    method: "POST",
    handle: (request, env, _ctx, reread) => handleAxiomTest(request, env, { notFound, reread }),
  },
  "/slack-test": {
    method: "POST",
    handle: (request, env, _ctx, reread) => handleSlackTest(request, env, { notFound, reread }),
  },
  "/otlp/v1/logs": { method: "POST", handle: handleOtlpLogs },
  "/otlp/v1/metrics": { method: "POST", handle: handleOtlpMetrics },
  "/otlp/v1/traces": { method: "POST", handle: handleOtlpTraces },
};

/** パスの頭（`/r/<owner>/<name>`）のリポジトリが台帳に無ければ、知らないパスと同じに断る */
async function scopeOfRoute(env: Env, repository: string | null): Promise<Env | Response> {
  const scoped = await scopeOfPrefix(env, repository);
  if (scoped === "unknown") return notFound();
  return scoped === "unavailable" ? registryUnavailable() : scoped;
}

async function rereadOf(given: Env, repository: string | null): Promise<Env | Response> {
  const connected = await withStoredConnections(given, { fresh: true });
  if (connectionsUnknown(connected)) return settingsUnknown();
  return scopeOfRoute(await withStoredApp(connected), repository);
}

type Answer = { response: Response; env: Env; path: string };

async function respond(request: Request, given: Env, ctx: ExecutionContext): Promise<Answer> {
  const { repository, path } = scopedRoute(new URL(request.url).pathname);
  const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  // 管理画面で登録した設定と App の値を D1 から重ねる（App は、署名を確かめ直すときに見分けるので、後に重ねる）
  const env = await withStoredApp(await withStoredConnections(given));
  if (!route || (repository !== null && route.unscoped)) {
    return { response: notFound(), env, path };
  }
  if (request.method !== route.method) {
    const response = reject(
      Response.json(
        { error: "その方法は受けません" },
        { status: 405, headers: { allow: route.method } },
      ),
      "bad-method",
    );
    return { response, env, path };
  }
  // 受け手が投げたときは、Workers が返すのと同じ 500 として数える
  let status = 500;
  try {
    const scoped = route.unscoped ? env : await scopeOfRoute(env, repository);
    if (scoped instanceof Response) {
      status = scoped.status;
      return { response: scoped, env, path };
    }
    const response = await route.handle(request, scoped, ctx, () => rereadOf(given, repository));
    status = response.status;
    return { response, env: scoped, path };
  } finally {
    trackRoute(path, route.method, status);
  }
}

/** 依頼に載ったリポジトリごとに分ける。載っていない依頼（環境変数のリポジトリのもの）は undefined にまとめる */
function byRepository(
  messages: readonly Message<unknown>[],
): Map<string | undefined, Message<unknown>[]> {
  const groups = new Map<string | undefined, Message<unknown>[]>();
  for (const message of messages) {
    const repository = repositoryOfMessage(message.body);
    groups.set(repository, [...(groups.get(repository) ?? []), message]);
  }
  return groups;
}

async function receiveNotices(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (connectionsUnknown(env)) deferSlackBatch(batch);
  else await handleSlackBatch(batch, env);
}

/** キューの名前はリポジトリごとに違うので、名前の終わりで見分ける（src/repository/core/queues.ts） */
async function handleBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const kind = queueKind(batch.queue);
  if (kind === "fire") return await handleFireBatch(batch, env);
  if (kind === "github-sync") {
    return await handleGithubSyncBatch(batch, env, {
      slackPress: (message) => Promise.resolve(handleSlackPress(message)),
      approvalSweep: (message) => handleApprovalSweep(message, env),
      startSweep: (message) => handleStartSweep(message, env),
    });
  }
  if (kind === "issue-label") return await handleIssueLabelBatch(batch, env);
  if (kind === "slack") return await receiveNotices(batch, env);
  throw new Error(`知らないキューです: ${batch.queue}`);
}

/**
 * 1 つのリポジトリの毎時の仕事: まだオーケストレーターに渡せていない出来事を渡し直し、開いている Issue と台帳の Issue を見直しに積む
 * （src/reconcile/reconcile.ts）。続けて、人待ちの Issue を人ごとにまとめて Slack に出す（src/slack/slack.ts。失敗しても
 * 突き合わせの記録は残す）
 */
async function runHourly(
  env: Env,
  scheduledTime: number,
  rowids: Awaited<ReturnType<typeof readRowids>> | null,
): Promise<void> {
  // リポジトリごとの長さを残す（前のリポジトリにかかった時間を数えない）
  const startedAt = Date.now();
  // 渡し直しが落ちても（受け箱を読めないなど）、突き合わせは続ける
  const forward = await forwardPendingSafely(env);
  const record = async (result: ReconcileResult): Promise<void> => {
    try {
      await recordReconcile(env, scheduledTime, startedAt, result, forward, rowids);
    } catch (error) {
      // D1 に書けなくても、突き合わせ（見直しに積む）は済んでいる。記録は落とす
      console.error("突き合わせの記録を D1 に書けませんでした", error);
      reportCaughtError(error, "scheduled");
    }
  };
  let result: ReconcileResult;
  try {
    result = await runReconcile(env);
  } catch (error) {
    // 行を残さないと、配った後の見張りが、落ち続けていることに気付けない
    await record({ status: "failed", detail: "例外で落ちた", apiCalls: 0, issues: null });
    throw error;
  }
  if (result.status !== "ok")
    console.error("突き合わせをしませんでした", result.status, result.detail);
  try {
    await publishIssues(env, result);
  } catch (error) {
    // 前の控えが残り、画面には読んだ時刻が出る
    console.error("管理画面に渡す Issue の控えを置けませんでした", error);
    reportCaughtError(error, "scheduled");
  }
  try {
    const open = result.status === "ok" ? { metas: result.issueMeta ?? [] } : null;
    const made = await runDigest(env, scheduledTime, open);
    if (made.status === "no-github")
      console.warn("Issue の姿を読めなかったので、まとめを出しません");
  } catch (error) {
    console.error("人待ちのまとめを出せませんでした", error);
    reportCaughtError(error, "scheduled");
  }
  await record(result);
}

/** D1 は全部のリポジトリで 1 つなので、リポジトリごとの繰り返しの外で 1 回だけ呼ぶ */
async function keepD1Size(env: Env): Promise<void> {
  await recordD1Size(env.DB, Date.now()).catch((error: unknown) => {
    console.error("D1 の大きさを残せませんでした", error);
    reportCaughtError(error, "scheduled");
  });
}

/** 毎時の仕事の終わりの見張り */
async function runWatches(scoped: Env, now: number): Promise<void> {
  await Promise.all([
    watchJudges(scoped, now),
    watchThreadPosts(scoped, now),
    watchThreadReviews(scoped, now),
    watchHooks(scoped, now),
  ]);
}

/** レビューのスレッドの判定の見直しを頼み、期限の過ぎた控えと結果を消す */
async function reviewJudgments(
  env: Env,
  skip: ReturnType<typeof otherAccountCheck>,
): Promise<void> {
  await eachWatched(
    env,
    (scoped) => askThreadReviews(scoped, Date.now()),
    (repository, error) => {
      console.error("スレッドの判定の見直しを頼めませんでした", repository, error);
      reportCaughtError(error, "scheduled");
    },
    skip,
  );
  await forgetJudgments(env, Date.now()).catch((error: unknown) => {
    console.error("レビューのスレッドの判定の控えを消せませんでした", error);
    reportCaughtError(error, "scheduled");
  });
}

/** 検査とレビューの指摘を、リポジトリごとに足す */
async function keepAllFindings(
  env: Env,
  skip: ReturnType<typeof otherAccountCheck>,
): Promise<void> {
  await eachWatched(
    env,
    (scoped) => keepFindings(scoped, Date.now()),
    (repository, error) => {
      console.error("検査とレビューの指摘を足せませんでした", repository, error);
      reportCaughtError(error, "scheduled");
    },
    skip,
  );
}

/** D1 に 1 つの仕事なので、リポジトリごとには回さない */
async function totalChecks(env: Env, scheduledTime: number): Promise<void> {
  if (!isTotalsHour(scheduledTime)) return;
  await keepCheckTotals(env, scheduledTime).catch((error: unknown) => {
    console.error("CI の時間の合計を足せませんでした", error);
    reportCaughtError(error, "scheduled");
  });
}

/** D1 を共有するリポジトリの分をまとめて入れるので、リポジトリごとには回さない */
async function totalCosts(env: Env): Promise<void> {
  await keepCostTotals(env, Date.now()).catch((error: unknown) => {
    console.error("利用記録の合計を残せませんでした", error);
    reportCaughtError(error, "scheduled");
  });
}

export default withCoverage({
  /**
   * 断った応答（4xx）は、返した後で rejected_requests に数を残す（`src/ingest/rejection.ts`。書き込みの失敗は応答を変えない）。
   */
  async fetch(request, env, ctx): Promise<Response> {
    const answer = await respond(request, env, ctx);
    // 断った記録の口の名前は、リポジトリの頭（`/r/<owner>/<name>`）を外したパスで決める
    const bare = new Request(new URL(answer.path, request.url), {
      method: request.method,
      headers: request.headers,
    });
    ctx.waitUntil(recordRejection(answer.env, bare, answer.response, Date.now()));
    return answer.response;
  },

  /**
   * 毎時: 表ごとの rowid の最大（1 日の書き込みの見積もりの目印。src/d1/d1-usage.ts）と D1 の大きさを読み、対象のリポジトリごとに、
   * 渡し直し・突き合わせ・人待ちのまとめを回す（runHourly）。1 つのリポジトリで落ちても、ほかのリポジトリは続ける。終わりに、配った後に
   * 失敗が増えていないかを見る（src/reconcile/deploy-watch.ts）
   */
  async scheduled(controller, given): Promise<void> {
    const placed = await withStoredApp(given, controller.scheduledTime);
    const env = await withStoredConnections(placed, { now: controller.scheduledTime });
    // 1 日の書き込みの見積もりの目印は、書く前に読む（読めなければ残さない）
    const rowids = await readRowids(env.DB).catch((error: unknown) => {
      console.error("表ごとの rowid を読めませんでした", error);
      reportCaughtError(error, "scheduled");
      return null;
    });
    await keepD1Size(env);
    // 管理画面の Worker が読む、口を暗号にする公開鍵と、この Worker の様子。置けなくても、毎時の仕事は続ける
    await publishToConsole(placed, fetch, controller.scheduledTime).catch((error: unknown) => {
      console.error("管理画面に渡す公開鍵と様子を置けませんでした", error);
      reportCaughtError(error, "scheduled");
    });
    // よそのインストールが残ると、skip が、別の Worker の受け持つリポジトリを自分のものと読むので、先に消す
    await uninstallForeign(env, controller.scheduledTime).catch((error: unknown) => {
      console.error("よそのアカウントの App のインストールを消す仕事が落ちました", error);
      reportCaughtError(error, "scheduled");
    });
    const skip = otherAccountCheck(env);
    await eachWatched(
      env,
      (scoped) => runHourly(scoped, controller.scheduledTime, rowids),
      (repository, error) => {
        console.error("毎時の仕事が落ちました", repository, error);
        reportCaughtError(error, "scheduled");
      },
      skip,
    );
    // この回の突き合わせの記録も比べるので、最後に見る
    await watchDeploy(env, Date.now(), skip).catch((error: unknown) => {
      console.error("配った後の見張りができませんでした", error);
      reportCaughtError(error, "scheduled");
    });
    await eachWatched(
      env,
      (scoped) => runWatches(scoped, Date.now()),
      (repository, error) => {
        console.error("判定とフックの見張りができませんでした", repository, error);
        reportCaughtError(error, "scheduled");
      },
      skip,
    );
    await keepAllFindings(env, skip);
    await reviewJudgments(env, skip);
    await totalChecks(env, controller.scheduledTime);
    await totalCosts(env);
    // 過去の分を埋める間は長くかかるので、ほかの仕事を待たせないよう、最後に流す
    await eachWatched(
      env,
      (scoped) => keepPullFacts(scoped, Date.now()),
      (repository, error) => {
        console.error("マージした PR の記録を足せませんでした", repository, error);
        reportCaughtError(error, "scheduled");
      },
      skip,
    );
  },

  /**
   * キューの受け手: 起動の依頼は `/fire` を呼び、GitHub への写しはラベルを付け外しし、人待ちの知らせは Slack に送る。
   * 台帳のリポジトリの依頼は、依頼に載ったリポジトリの環境変数（動かし方・設定・オーケストレーター）で受ける（src/repository/scope.ts）
   */
  async queue(batch, given): Promise<void> {
    const env = await withStoredApp(await withStoredConnections(given));
    for (const [repository, messages] of byRepository(batch.messages)) {
      // 本物の MessageBatch の項目は列挙できないことがあるので、広げずに 1 つずつ写す
      const part: MessageBatch<unknown> = {
        queue: batch.queue,
        metadata: batch.metadata,
        messages,
        ackAll: () => messages.forEach((message) => message.ack()),
        retryAll: (options) => messages.forEach((message) => message.retry(options)),
      };
      if (repository === undefined) {
        await handleBatch(part, await withOwnSettings(env));
        continue;
      }
      const found = await lookupScope(env, repository);
      if (found.env !== null) {
        await handleBatch(part, found.env);
        continue;
      }
      if (found.unavailable) {
        // 台帳を読めないだけなら、行はまだあるかもしれない。捨てずに受け直す
        console.error("台帳を読めないので、依頼を受け直します", batch.queue, repository);
        part.retryAll();
        continue;
      }
      // 台帳から外したリポジトリの依頼。受け直しても行は戻らないので、受け取って捨てる
      console.error(
        "台帳に無いリポジトリの依頼を捨てます",
        batch.queue,
        repository,
        messages.length,
      );
      part.ackAll();
    }
  },
} satisfies ExportedHandler<Env>);
