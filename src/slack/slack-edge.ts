import { GITHUB_API_VERSION } from "../github/api.ts";
import { fetchWriter } from "../github/writer.ts";
import { repositoryOf } from "../repository/repository.ts";
/**
 * Slack のボタン（「答えた・続ける」src/slack/slack-action.ts・「答える」src/slack/slack-answer.ts）の受け口と受け手が共に使うもの
 */
import { ephemeral, isIssuePerson, loginOfSlackId, type Refusal } from "./core/slack-action.ts";
import { issueMeta, parseSlackUsers } from "./core/slack.ts";
import type { NoticeDirector, SlackEnv } from "./slack.ts";

/** Slack の答えの 3 秒に収めるため、受け口から外へ呼ぶ 1 回の上限は短くする */
export const EDGE_TIMEOUT_MS = 800;
export const CALL_TIMEOUT_MS = 30_000;

export const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

export type SlackActionEnv = SlackEnv & { SLACK_SIGNING_SECRET?: string };

/** テストで、偽の Slack・偽の GitHub・別の名前の指揮に差し替える。waitUntil が無ければ、後の仕事も待ってから答える */
export type SlackActionDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
  director?: NoticeDirector;
  waitUntil?: (promise: Promise<unknown>) => void;
};

export const defaultDeps = (): SlackActionDeps => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});

export const githubApi = (env: SlackActionEnv): string =>
  env.GITHUB_API_URL || "https://api.github.com";

export const githubHeaders = (token: string) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "x-github-api-version": GITHUB_API_VERSION,
  "user-agent": "routines-metrics-slack",
});

/** 押した人にだけ見える文を送る。届かなくても押しの扱いは変えない */
export async function tellPresser(
  d: SlackActionDeps,
  responseUrl: string | null,
  text: string,
  timeoutMs: number,
): Promise<void> {
  if (responseUrl === null) return;
  try {
    const response = await d.fetch(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(ephemeral(text)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
  } catch (error) {
    console.warn("押した人に文を送れませんでした", error);
  }
}

/** 担当者（いなければ作った人）のログイン名。読めなければ null */
async function issuePeople(
  env: SlackActionEnv,
  issue: number,
  d: SlackActionDeps,
): Promise<string[] | null> {
  const token = env.GITHUB_READ_TOKEN || env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return null;
  try {
    const response = await d.fetch(`${githubApi(env)}/repos/${repository}/issues/${issue}`, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(EDGE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return issueMeta(await response.json().catch(() => null))?.people ?? null;
  } catch (error) {
    console.warn("押しの Issue を読めませんでした", issue, error);
    return null;
  }
}

/** 通れば null。担当者でなければ、書き込みの権限を聞く（聞けなければ断る側に倒す） */
export async function refusalOf(
  env: SlackActionEnv,
  press: { user: string; issue: number },
  d: SlackActionDeps,
): Promise<Refusal | null> {
  const login = loginOfSlackId(parseSlackUsers(env.SLACK_USERS), press.user);
  if (login === null) return "unknown-user";
  const people = await issuePeople(env, press.issue, d);
  if (people !== null && isIssuePerson(people, login)) return null;
  const writer = await fetchWriter(env, login, d.fetch, EDGE_TIMEOUT_MS);
  if (writer === true) return null;
  return people === null || writer === null ? "unverified" : "not-allowed";
}

/** 押しの鍵を slack_actions に取る。取れたら true。もう取られていれば false */
export async function takeKey(
  env: SlackActionEnv,
  press: { key: string; issue: number },
  kind: "continue" | "answer",
  now: number,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO slack_actions (repository, key, kind, issue, at) VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(repositoryOf(env), press.key, kind, press.issue, now)
    .run();
  return result.meta.changes > 0;
}

/** 戻せなければ、同じ押しはもう書かれない（ログに残す。人は GitHub で書ける） */
export async function releaseKey(
  env: SlackActionEnv,
  press: { key: string; issue: number },
): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM slack_actions WHERE repository = ? AND key = ?")
      .bind(repositoryOf(env), press.key)
      .run();
  } catch (error) {
    console.error("押しの鍵を戻せませんでした", press.issue, press.key, error);
  }
}
