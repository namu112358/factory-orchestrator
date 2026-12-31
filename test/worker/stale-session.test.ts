/**
 * 止まった会話の印（state:working）を、毎時の突き合わせから写しのキュー・受け手・偽の GitHub まで通して外す。値はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LabelDirector } from "../../src/dispatch/deps.ts";
import { handleStaleSession } from "../../src/dispatch/stale-session.ts";
import { sessionNotice } from "../../src/github/core/session-notice.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleSlackBatch, type SlackEnv } from "../../src/slack/slack.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY, type FakePull } from "./support/fake-github.ts";
import { SHA, start } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const DAY = 86_400_000;
const ISSUE = 8800;

let pem: string;

beforeEach(async () => {
  forgetReadTokens();
  pem ??= await testAppPem();
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const iso = (at: number) => new Date(at).toISOString();

/** 会話の AI が days 日前に印を付けた、担当者のいる Issue（AI の回は無い） */
function session(f: Factory, issue: number, days: number): void {
  const at = Date.now() - days * DAY;
  f.github.labels.set(issue, new Set(["state:working"]));
  f.github.issueAssignees.set(issue, ["dev-a"]);
  f.github.createdAt.set(issue, at);
  f.github.updatedAt.set(issue, at);
  f.github.timelines.set(issue, [
    {
      event: "labeled",
      label: { name: "state:working" },
      created_at: iso(at),
      actor: { login: "dev-a" },
    },
  ]);
}

/** days 日前にマージした PR */
const merged = (number: number, body: string, days: number): FakePull => ({
  number,
  ref: `claude/${number}`,
  sha: SHA(900),
  state: "closed",
  draft: false,
  mergedAt: iso(Date.now() - days * DAY),
  body,
});

/** App の名前で書く台 */
async function withApp(): Promise<Factory> {
  const f = await Factory.create("live");
  f.github.appSlug = "n-factory-orchestrator";
  f.extraVars = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem };
  return f;
}

const asked = (f: Factory) =>
  f.statusQueue.map((m) => m.body).filter((b) => (b as { kind?: string }).kind === "stale-session");
const writesTo = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/`)).map((w) => w.method);

describe("止まった会話の印", () => {
  it("3 日動きの無い Issue から外し、理由を 1 回だけ書く。動いている Issue は触らない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    session(f, ISSUE + 1, 2);
    await f.cron();
    expect(asked(f)).toEqual([{ kind: "stale-session", issue: ISSUE }]);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(f.github.comments.get(ISSUE)).toEqual([expect.stringContaining("state:working")]);
    expect(f.github.labelsOf(ISSUE + 1)).toEqual(["state:working"]);
    await f.cron();
    expect(asked(f)).toEqual([]);
  });

  it("積んだ後に会話が動いたら外さない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    await f.cron();
    f.github.updatedAt.set(ISSUE, Date.now());
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });

  it("AI の回が持っている Issue は、動きが無くても外さない", async () => {
    const f = await Factory.create("live");
    await start(f, ISSUE);
    f.github.labels.set(ISSUE, new Set(["next:implement", "state:working"]));
    f.github.issueAssignees.set(ISSUE, ["dev-a"]);
    f.github.createdAt.set(ISSUE, Date.now() - 4 * DAY);
    f.github.updatedAt.set(ISSUE, Date.now() - 4 * DAY);
    const before = f.github.writes.length;
    await f.cron();
    expect(asked(f)).toHaveLength(1);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toContain("state:working");
    expect(f.github.comments.get(ISSUE)).toBeUndefined();
    expect(f.github.writes.slice(before)).toEqual([]);
  });

  it("影では書かない", async () => {
    const f = await Factory.create("shadow");
    session(f, ISSUE, 4);
    await f.cron();
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });

  it("影では、AI の回が持っているかをオーケストレーターに聞かない", async () => {
    const heldByAi = vi.fn(() => Promise.resolve(false));
    const ack = vi.fn();
    const fetch = vi.fn();
    await handleStaleSession(
      { attempts: 1, ack } as unknown as Message<unknown>,
      { kind: "stale-session", issue: ISSUE },
      {
        env: { ...env, DIRECTOR_MODE: "shadow" } as unknown as Env,
        director: { heldByAi } as unknown as LabelDirector,
        d: { fetch, now: Date.now },
      },
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(heldByAi).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("外すのが 5xx なら受け直し、次に外す", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    await f.cron();
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    await f.advance(3_600_000);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(f.github.comments.get(ISSUE)).toHaveLength(1);
  });

  it("Refs の PR が開いている間と、マージの直後は外さず、マージから 3 日たったら人の番にする", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    const pull: FakePull = {
      number: 900,
      ref: "claude/session",
      sha: SHA(900),
      state: "open",
      draft: false,
      mergedAt: null,
      body: `Refs #${ISSUE}`,
    };
    f.github.pulls.push(pull);
    const hour = async () => {
      await f.cron();
      await f.pump();
      return f.github.labelsOf(ISSUE);
    };
    expect(await hour()).toEqual(["state:working"]);
    pull.state = "closed";
    pull.mergedAt = new Date(Date.now()).toISOString();
    expect(await hour()).toEqual(["state:working"]);
    vi.setSystemTime(Date.now() + 3 * DAY);
    expect(await hour()).toEqual(["next:human"]);
  });

  it("timeline を読み切れない Issue からは外さない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    // 偽の GitHub はページを分けないので、1 ページ分を置けば、どのページにも続きがあるように見える
    f.github.pulls.push(
      ...Array.from({ length: 100 }, (_, i) => ({
        number: 9000 + i,
        ref: `claude/${i}`,
        sha: SHA(900),
        state: "closed" as const,
        draft: false,
        mergedAt: new Date(Date.now() - 10 * DAY).toISOString(),
        body: `Refs #${ISSUE}`,
      })),
    );
    await f.cron();
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });
});

describe("実装の済んだ、止まった会話", () => {
  /** ラベルの付け外しとコメントの順 */
  const steps = (f: Factory) =>
    f.github.writes
      .filter((w) => w.path.includes(`/issues/${ISSUE}/`))
      .map((w) => `${w.method} ${w.path.split(`/issues/${ISSUE}/`)[1]}`);

  const hour = async (f: Factory) => {
    await f.cron();
    await f.pump();
  };

  it("理由を書き、next:human を付けてから state:working を外す。どれも 1 回だけ", async () => {
    const f = await withApp();
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE}`, 4), merged(901, `Closes #${ISSUE}`, 5));
    await hour(f);
    expect(steps(f)).toEqual(["POST comments", "POST labels", "DELETE labels/state:working"]);
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
    expect(f.github.comments.get(ISSUE)).toEqual([expect.stringContaining("#900・#901")]);
    vi.setSystemTime(Date.now() + 4 * DAY);
    await hour(f);
    expect(f.github.comments.get(ISSUE)).toHaveLength(1);
  });

  it("途中で落ちても、受け直しで続きから書き、コメントを重ねない", async () => {
    const f = await withApp();
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE}`, 4));
    await hour(f);
    // 作業中を外す書き込みだけが失敗したのと同じ姿
    f.github.labels.get(ISSUE)?.add("state:working");
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
    expect(f.github.comments.get(ISSUE)).toHaveLength(1);
  });

  it("触れただけの PR のマージでは、印を外すだけにする", async () => {
    const f = await withApp();
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Closes #1\n\n#${ISSUE} の話の続き`, 4));
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
  });

  it("オーケストレーター自身の書き込みがあっても 3 日を数え直さず、人の書き込みでは数え直す", async () => {
    const f = await withApp();
    const wrote = (issue: number, login: string) => {
      session(f, issue, 5);
      const at = Date.now() - DAY;
      f.github.updatedAt.set(issue, at);
      f.github.timelines
        .get(issue)
        ?.push({ event: "assigned", created_at: iso(at), actor: { login } });
    };
    wrote(ISSUE, "n-factory-orchestrator[bot]");
    wrote(ISSUE + 1, "dev-a");
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(f.github.labelsOf(ISSUE + 1)).toEqual(["state:working"]);
  });

  it("人が本文を直した後にオーケストレーターが書いても、本文の直しを動きに数える", async () => {
    const f = await withApp();
    session(f, ISSUE, 5);
    const edit = {
      action: "edited",
      issue: { number: ISSUE, labels: [], state: "open" },
      sender: { login: "dev-a" },
      repository: { full_name: FAKE_REPOSITORY },
    };
    await f.webhook({ event: "issues", payload: edit });
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual(["state:working"]);
    vi.setSystemTime(Date.now() + 3 * DAY);
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
  });
});

describe("人の番にした知らせ", () => {
  type Box = { queued: unknown[]; down: boolean };

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM slack_notices").run();
  });

  /** 知らせのキューを箱に替えた台 */
  async function withSlack(): Promise<{ f: Factory; box: Box }> {
    const f = await withApp();
    const box: Box = { queued: [], down: false };
    const send = (body: unknown) =>
      box.down
        ? Promise.reject(new Error("キューに渡せない（試験）"))
        : Promise.resolve(void box.queued.push(body));
    Object.assign(f.extraVars, { SLACK_QUEUE: { send } });
    return { f, box };
  }

  const hour = async (f: Factory) => {
    await f.cron();
    await f.pump();
  };

  /** 箱の知らせを受け手に渡し、Slack に送った宛先と文を返す */
  async function deliver(f: Factory, box: Box, extra: Partial<SlackEnv> = {}) {
    const posts: { channel: string; text: string }[] = [];
    const ack = vi.fn();
    const messages = box.queued.map((body) => ({ id: "s", attempts: 1, body, ack }));
    const live = {
      ...f.workerEnv(),
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_USERS: JSON.stringify({ "dev-a": "U0AAAAAAA" }),
      ...extra,
    } as unknown as SlackEnv;
    await handleSlackBatch({ messages } as unknown as MessageBatch<unknown>, live, {
      now: Date.now,
      fetch: (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith("https://slack.com/")) return f.github.fetch(input, init);
        posts.push(JSON.parse(String(init?.body)) as { channel: string; text: string });
        return Promise.resolve(Response.json({ ok: true, channel: "D0AAAAAAA", ts: "1.0" }));
      },
    });
    expect(ack).toHaveBeenCalledTimes(messages.length);
    return posts;
  }

  it("担当者に、番号・題・リンク・することを 1 回だけ DM で知らせる", async () => {
    const { f, box } = await withSlack();
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE}`, 4));
    await hour(f);
    // 作業中を外す書き込みだけが失敗したのと同じ姿
    f.github.labels.get(ISSUE)?.add("state:working");
    await hour(f);
    expect(box.queued).toHaveLength(2);
    const posts = await deliver(f, box);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.channel).toBe("U0AAAAAAA");
    for (const part of [`/issues/${ISSUE}|#${ISSUE}>`, "Issue を閉じる", "`next:implement`"])
      expect(posts[0]?.text).toContain(part);
    const { results } = await env.DB.prepare(
      "SELECT kind, issue, reason, result FROM slack_notices WHERE issue = ?",
    )
      .bind(ISSUE)
      .all();
    expect(results).toEqual([
      { kind: "dm", issue: ISSUE, reason: "merged-session", result: "sent" },
    ]);
  });

  it("印を付け直してまた止まったら、もう 1 回知らせる", async () => {
    const { f, box } = await withSlack();
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE}`, 4));
    await hour(f);
    expect(await deliver(f, box)).toHaveLength(1);
    vi.setSystemTime(Date.now() + DAY);
    session(f, ISSUE, 0);
    vi.setSystemTime(Date.now() + 4 * DAY);
    await hour(f);
    expect(await deliver(f, box)).toHaveLength(1);
  });

  it("印を外すだけのときと、影では積まない", async () => {
    const { f, box } = await withSlack();
    session(f, ISSUE, 5);
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    f.mode = "shadow";
    session(f, ISSUE + 1, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE + 1}`, 4));
    await hour(f);
    expect(f.github.labelsOf(ISSUE + 1)).toEqual(["state:working"]);
    expect(box.queued).toEqual([]);
  });

  it("キューに渡せなくても、コメントとラベルは書く", async () => {
    const { f, box } = await withSlack();
    box.down = true;
    session(f, ISSUE, 5);
    f.github.pulls.push(merged(900, `Refs #${ISSUE}`, 4));
    await hour(f);
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
    expect(f.github.comments.get(ISSUE)).toHaveLength(1);
  });

  it("受け手は、影・閉じた Issue・Slack の分からない担当者には送らない", async () => {
    const { f, box } = await withSlack();
    const reasons: unknown[] = [];
    const cases = [
      [{ DIRECTOR_MODE: "shadow" }, "open"],
      [{}, "closed"],
      [{ SLACK_USERS: "{}" }, "open"],
    ] as const;
    for (const [i, [extra, state]] of cases.entries()) {
      session(f, ISSUE + i, 5);
      if (state === "closed") f.github.closed.add(ISSUE + i);
      box.queued = [sessionNotice(ISSUE + i, 1)];
      expect(await deliver(f, box, extra as unknown as Partial<SlackEnv>)).toEqual([]);
      const row = await env.DB.prepare("SELECT detail FROM slack_notices WHERE issue = ?")
        .bind(ISSUE + i)
        .first("detail");
      reasons.push(row);
    }
    expect(reasons).toEqual(["not-live", "closed", "no-slack-user"]);
  });
});
