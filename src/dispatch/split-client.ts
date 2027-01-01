import { authorStanding } from "../github/core/observe.ts";
import { pageRows } from "../github/core/schema.ts";
import { directorOf } from "../repository/scope.ts";
import { placeAssignee, type Turn, watchedCall } from "./assign.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import {
  isElsewhere,
  listsIssue,
  lostChild,
  lostComment,
  mayHaveNewer,
  splitIssueOf,
  writtenComment,
} from "./core/split-answers.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

/** GitHub が受けなかったので、ここで止める（受け手が verdict で受け直すかを決める） */
export class SplitStopped extends Error {
  readonly verdict: GithubVerdict;

  constructor(what: string, verdict: GithubVerdict) {
    super(what);
    this.verdict = verdict;
  }
}

type Made = { number: number; id: number };
type Answer = Awaited<ReturnType<typeof githubCall>>;

/** 分割で GitHub を読み書きする口。失敗は SplitStopped で投げる */
export class SplitClient {
  private readonly d: Deps;
  private readonly attempts: number;
  private readonly github: ReturnType<typeof writeClient>;

  private constructor(github: ReturnType<typeof writeClient>, d: Deps, attempts: number) {
    this.github = github;
    this.d = d;
    this.attempts = attempts;
  }

  static async open(env: Env, d: Deps, attempts: number): Promise<SplitClient> {
    const token = await writeTokenFor(env, d, "issue");
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
      throw new SplitStopped("GitHub の書き込みのトークンかリポジトリの名前が置かれていません", {
        kind: "fatal",
      });
    }
    return new SplitClient(writeClient(env, token, d), d, attempts);
  }

  private ask(
    route: string,
    params: Record<string, unknown> = {},
    removing = false,
  ): Promise<Answer> {
    const { client, repo } = this.github;
    return githubCall(
      this.d,
      () =>
        client.request(`${route.replace(" ", " /repos/{owner}/{repo}/issues")}`, {
          ...repo,
          ...params,
        }),
      this.attempts,
      removing,
    );
  }

  private async must(
    route: string,
    params: Record<string, unknown> = {},
    removing = false,
  ): Promise<unknown> {
    const answer = await this.ask(route, params, removing);
    if (answer.verdict.kind !== "ok") {
      throw new SplitStopped(`${route} が HTTP ${answer.status}`, answer.verdict);
    }
    return answer.body;
  }

  async issue(issue: number) {
    const json = await this.must("GET /{issue}", { issue });
    const found = splitIssueOf(json);
    if (found === null) throw new SplitStopped("Issue の答えを読めません", { kind: "fatal" });
    return { ...found, standing: authorStanding(json) };
  }

  /** 親の Issue の番号。無ければ null、別のリポジトリの Issue なら elsewhere */
  async parent(issue: number): Promise<number | "elsewhere" | null> {
    const answer = await this.ask("GET /{issue}/parent", { issue });
    if (answer.status === 404) return null;
    const parent = splitIssueOf(answer.body);
    if (parent === null) {
      // 受けた答えなのに読めないとき、ok のままだと、作れたと数えて知らせずに終わる
      const verdict = answer.verdict.kind === "ok" ? ({ kind: "fatal" } as const) : answer.verdict;
      throw new SplitStopped(`親の Issue を読めません（HTTP ${answer.status}）`, verdict);
    }
    const { owner, repo } = this.github.repo;
    return isElsewhere(parent.repository_url, `${owner}/${repo}`) ? "elsewhere" : parent.number;
  }

  async comment(
    issue: number,
    body: string,
  ): Promise<{ id: number; author: string | null } | null> {
    return writtenComment(await this.must("POST /{issue}/comments", { issue, body }));
  }

  /** 前の受け取りで書き、答えを失ったコメント。since より後のものから探す */
  async lostComment(
    issue: number,
    marker: string,
    { author, since }: { author: string; since: number },
  ): Promise<{ id: number; body: string } | null> {
    const from = new Date(since).toISOString();
    for (let page = 1; ; page++) {
      const query = { issue, since: from, per_page: 100, page };
      const list = await this.must("GET /{issue}/comments", query);
      const found = lostComment(list, marker, author);
      if (found !== null || pageRows(list).length < 100) return found;
    }
  }

  async create(child: { title: string; body: string; labels: string[] }): Promise<Made> {
    const made = splitIssueOf(await this.must("POST ", child));
    // 作れたのに番号を読めないときは、受け直しが印で見つける
    if (made === null) {
      throw new SplitStopped("作った Issue の答えを読めません", {
        kind: "retry",
        delaySeconds: 60,
      });
    }
    return { number: made.number, id: made.id };
  }

  /** 前の受け取りで作り、答えを失った子。案を出した時刻（since）より後に作った Issue から探す */
  async lost(
    marker: string,
    { author, since }: { author: string; since: number },
  ): Promise<Made | null> {
    for (let page = 1; ; page++) {
      const query = { state: "all", sort: "created", direction: "desc", per_page: 100, page };
      const list = await this.must("GET ", query);
      const found = lostChild(list, marker, author);
      if (found !== null || !mayHaveNewer(list, since, 100)) return found;
    }
  }

  /** 結ぶ。前の受け取りで結び終えていれば 422 になるので、一覧で確かめて済んだことにする */
  private async join(path: string, issue: number, body: object, joined: number): Promise<void> {
    const answer = await this.ask(`POST /{issue}/${path}`, { issue, ...body });
    if (answer.verdict.kind === "ok") return;
    if (answer.status === 422) {
      const list = await this.must(`GET /{issue}/${path}`, { issue, per_page: 100 });
      if (listsIssue(list, joined)) return;
    }
    throw new SplitStopped(`${path} が HTTP ${answer.status}`, answer.verdict);
  }

  addSubIssue(parent: number, childId: number): Promise<void> {
    return this.join("sub_issues", parent, { sub_issue_id: childId }, childId);
  }

  blockedBy(issue: number, beforeId: number): Promise<void> {
    return this.join("dependencies/blocked_by", issue, { issue_id: beforeId }, beforeId);
  }

  async addLabels(issue: number, labels: string[]): Promise<void> {
    await this.must("POST /{issue}/labels", { issue, labels });
  }

  async removeLabel(issue: number, name: string): Promise<void> {
    await this.must("DELETE /{issue}/labels/{name}", { issue, name }, true);
  }

  /** 仕組みが入れた担当者として控え、担当者にする。担当者にできない人か、GitHub が受けない（やり直しても同じ）なら false */
  async assign(env: Env, issue: number, login: string): Promise<boolean> {
    const { client, repo } = this.github;
    const turn: Turn = { attempts: this.attempts, live: null };
    const call = watchedCall(this.d, client, turn);
    const stopped = await placeAssignee(env, call, { ...repo, issue_number: issue }, login);
    if (stopped === null) return true;
    if (stopped.verdict.kind === "retry") {
      throw new SplitStopped("子の担当者を書けませんでした", stopped.verdict);
    }
    // 入らなかった人の控えを消す
    await directorOf(env).assignSettled(issue, { login, live: turn.live });
    return false;
  }

  async rewrite(issue: number, body: string): Promise<void> {
    await this.must("PATCH /{issue}", { issue, body });
  }
}
