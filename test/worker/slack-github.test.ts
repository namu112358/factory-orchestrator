/**
 * Slack の側が GitHub を読む口（slackGithub）と、押した人を確かめる口（refusalOf）が、トークンが無い・GitHub を読めないときに
 * 何を返すか。ログイン名・Slack の ID・トークンはどれも作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { refusalOf, type SlackActionEnv } from "../../src/slack/slack-edge.ts";
import { type SlackEnv, slackGithub } from "../../src/slack/slack.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";

const ISSUE = 7;

afterEach(() => {
  vi.restoreAllMocks();
});

/** GitHub のトークンはどれも無い形から、extra だけ置く */
const githubEnv = (extra: { [K in keyof SlackEnv]?: SlackEnv[K] | undefined } = {}): SlackEnv =>
  ({
    ...env,
    GITHUB_READ_TOKEN: undefined,
    GITHUB_WRITE_TOKEN: undefined,
    GITHUB_APP_ID: undefined,
    GITHUB_REPOSITORY: FAKE_REPOSITORY,
    SLACK_USERS: JSON.stringify({ alice: "U0AAAAAAA" }),
    ...extra,
  }) as SlackEnv;

/** 道が hit に当たる呼び出しだけ answer を返し、ほかは偽の GitHub に渡す。呼ばれた Authorization を残す */
function world(hit: (path: string) => boolean = () => false, answer?: () => Promise<Response>) {
  const github = new FakeGithub({ [ISSUE]: [] });
  const auth: (string | null)[] = [];
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    auth.push(new Headers(init?.headers).get("authorization"));
    return answer && hit(new URL(String(input)).pathname) ? answer() : github.fetch(input, init);
  };
  return { github, auth, fetch };
}

describe("Slack の側が GitHub を読む口（slackGithub）", () => {
  it("読み取りのトークンがあればそれで、無ければ書き込みのトークンで読む", async () => {
    for (const [extra, used] of [
      [{ GITHUB_READ_TOKEN: "read-token", GITHUB_WRITE_TOKEN: "write-token" }, "token read-token"],
      [{ GITHUB_WRITE_TOKEN: "write-token" }, "token write-token"],
    ] as const) {
      const w = world();
      const github = await slackGithub(githubEnv(extra), w.fetch, 1000);
      expect(github?.repo).toEqual({ owner: "owner", repo: "repo" });
      await github?.client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        owner: "owner",
        repo: "repo",
        issue_number: ISSUE,
      });
      expect(w.auth).toEqual([used]);
    }
  });

  it("トークンかリポジトリの名前が無ければ null", async () => {
    for (const extra of [
      {},
      { GITHUB_WRITE_TOKEN: "write-token", GITHUB_REPOSITORY: undefined },
      { GITHUB_WRITE_TOKEN: "write-token", GITHUB_REPOSITORY: "x" },
    ]) {
      const w = world();
      expect(await slackGithub(githubEnv(extra), w.fetch, 1000)).toBe(null);
      expect(w.auth).toEqual([]);
    }
  });
});

describe("押した人を確かめる口（refusalOf）が Issue を読めないとき", () => {
  const press = { user: "U0AAAAAAA", issue: ISSUE };
  const deps = (fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => ({
    fetch,
    now: () => 0,
  });
  const actionEnv = (extra: Parameters<typeof githubEnv>[0] = {}) =>
    githubEnv({ GITHUB_READ_TOKEN: "read-token", ...extra }) as SlackActionEnv;
  const isIssue = (path: string) => path.endsWith(`/issues/${ISSUE}`);

  it("GitHub のトークンが無ければ、GitHub を呼ばずに確かめられない側に倒す", async () => {
    const w = world();
    expect(await refusalOf(actionEnv({ GITHUB_READ_TOKEN: undefined }), press, deps(w.fetch))).toBe(
      "unverified",
    );
    expect(w.github.calls).toEqual([]);
  });

  it.each([
    ["誤りを返す", () => Promise.resolve(Response.json({ message: "x" }, { status: 500 })), 500],
    ["届かない", () => Promise.reject(new TypeError("network down")), "TypeError: network down"],
  ])(
    "Issue が %s ときは、status か元の誤りだけを出し、確かめられない側に倒す",
    async (_name, answer, shown) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const w = world(isIssue, answer);
      expect(await refusalOf(actionEnv(), press, deps(w.fetch))).toBe("unverified");
      expect(warn).toHaveBeenCalledWith(
        "押しの Issue を読めませんでした",
        ISSUE,
        expect.anything(),
      );
      const logged = warn.mock.calls[0]?.[2];
      expect(typeof logged === "number" ? logged : String(logged)).toBe(shown);
    },
  );

  it("番号が PR なら、担当者が分からないので確かめられない側に倒す", async () => {
    const w = world(isIssue, () =>
      Promise.resolve(Response.json({ number: ISSUE, pull_request: {} })),
    );
    expect(await refusalOf(actionEnv(), press, deps(w.fetch))).toBe("unverified");
  });
});
