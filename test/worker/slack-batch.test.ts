/** Slack の知らせの batch の受け手が、形の合わない知らせと失敗した知らせをどう終えるか。Slack の ID・ログイン名・トークンは作り物 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RETRY_AFTER_SECONDS } from "../../src/dispatch/core/dispatch.ts";
import {
  SLACK_MAX_ATTEMPTS,
  type DigestNotice,
  type DmNotice,
  type RestNotice,
} from "../../src/slack/core/slack.ts";
import {
  handleSlackBatch,
  SLACK_POST_URL,
  SLACK_QUEUE_NAME,
  type SlackEnv,
} from "../../src/slack/slack.ts";
import { T0 } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

const slackEnv = {
  ...env,
  DIRECTOR_MODE: "live",
  SLACK_BOT_TOKEN: "xoxb-test-not-a-real-token",
  SLACK_USERS: JSON.stringify({ alice: "U0AAAAAAA" }),
  SLACK_DIGEST_CHANNEL: "C0CCCCCCC",
} as unknown as SlackEnv;

/** D1 に届かない環境 */
const noD1 = {
  ...slackEnv,
  DB: {
    prepare: () => {
      throw new Error("D1 に届かない（試験）");
    },
  },
} as unknown as SlackEnv;

/** この Issue の知らせだけ、オーケストレーターに届かない */
const UNREACHABLE_ISSUE = 902;

const dm = (issue: number): DmNotice => ({
  kind: "dm",
  id: `n-${issue}`,
  issue,
  reason: "help",
  pr: null,
});
const digest: DigestNotice = { kind: "digest", id: "digest:test", at: T0, count: 3, groups: [] };
const rest: RestNotice = { kind: "rest", id: "rest:test", owner: "alice", until: T0 };

const sent = () => Response.json({ ok: true, channel: "D0AAAAAAA", ts: "1.000100" });

/**
 * 知らせを 1 つの batch で受け手に渡し、キューへの答えと、呼んだ相手を返す。メッセージの id は m-0 から。
 * answers は、Slack が順に返す答え（足りなければ送れたとする）
 */
async function deliver(
  bodies: readonly unknown[],
  attempts = 1,
  on = slackEnv,
  answers: readonly Response[] = [],
) {
  const slackAnswers = [...answers];
  const calls: string[] = [];
  const fetch = (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url === SLACK_POST_URL) return Promise.resolve(slackAnswers.shift() ?? sent());
    const issue = Number(url.split("/").at(-1));
    const assignees = [{ login: "alice" }, { login: "bob" }];
    return Promise.resolve(
      Response.json({ number: issue, title: "題", state: "open", user: assignees[0], assignees }),
    );
  };
  const director = {
    isHumanEntry: (issue: number) =>
      issue === UNREACHABLE_ISSUE
        ? Promise.reject(new Error("オーケストレーターに届かない（試験）"))
        : Promise.resolve(true),
  };
  const messages = bodies.map((body, i) => ({
    id: `m-${i}`,
    timestamp: new Date(T0),
    body,
    attempts,
  }));
  const batch = createMessageBatch(SLACK_QUEUE_NAME, messages);
  // getQueueResult は待つ秒数を返さないので、渡した値を控える
  const delays = new Map<string, number | undefined>();
  for (const message of batch.messages) {
    const retry = message.retry.bind(message);
    Object.defineProperty(message, "retry", {
      value: (options?: QueueRetryOptions) => {
        delays.set(message.id, options?.delaySeconds);
        retry(options);
      },
    });
  }
  await handleSlackBatch(batch, on, { fetch, now: () => T0, director });
  const { explicitAcks, retryMessages } = await getQueueResult(batch, createExecutionContext());
  const retries = retryMessages.map(({ msgId }) => ({ msgId, delaySeconds: delays.get(msgId) }));
  return { acks: explicitAcks, retries, calls };
}

/** console.error に出したもの */
let logged: unknown[][] = [];

beforeEach(async () => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => void logged.push(line));
  await clearRecords();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slack の知らせの batch の受け手", () => {
  it("形の合わない本文は、Slack も GitHub も呼ばずに受け取る", async () => {
    const bodies = [null, "dm", { kind: "unknown", id: "x" }, { ...dm(901), issue: 0 }];
    const result = await deliver(bodies);
    expect(result).toEqual({ acks: ["m-0", "m-1", "m-2", "m-3"], retries: [], calls: [] });
    expect(logged).toEqual(bodies.map((_, i) => ["知らせの形が合いません", `m-${i}`]));
  });

  it("上限の前に失敗したら、決まった秒数を待って受け直す", async () => {
    const result = await deliver([dm(UNREACHABLE_ISSUE)], SLACK_MAX_ATTEMPTS - 1);
    expect(result).toEqual({
      acks: [],
      retries: [{ msgId: "m-0", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS }],
      calls: [],
    });
    expect(logged).toEqual([["知らせを処理できませんでした", "m-0", expect.any(Error)]]);
  });

  it.each([
    [
      "dm",
      dm(UNREACHABLE_ISSUE),
      { kind: "dm", id: "n-902", issue: UNREACHABLE_ISSUE, count: null },
    ],
    ["digest", digest, { kind: "digest", id: "digest:test", issue: null, count: 3 }],
    ["rest", rest, { kind: "rest", id: "rest:test", issue: null, count: null }],
  ])("上限で受け取るとき、捨てた %s の中身をログに残す", async (_, notice, dropped) => {
    const result = await deliver([notice], SLACK_MAX_ATTEMPTS, noD1);
    expect(result).toEqual({ acks: ["m-0"], retries: [], calls: [] });
    expect(logged).toEqual([
      [
        "知らせをあきらめました（D1・オーケストレーターに届かない）",
        JSON.stringify(dropped),
        expect.any(Error),
      ],
    ]);
  });

  it("宛先が 2 人とも受け直しなら、順に関わらず、大きいほうの秒数で受け直す", async () => {
    const both = {
      ...slackEnv,
      SLACK_USERS: JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB" }),
    };
    const limited = () => new Response("", { status: 429, headers: { "retry-after": "90" } });
    const down = () => new Response("", { status: 503 });
    for (const [issue, answers] of [
      [906, [limited(), down()]],
      [907, [down(), limited()]],
    ] as const) {
      const result = await deliver([dm(issue)], 1, both, answers);
      expect(result.acks).toEqual([]);
      expect(result.retries).toEqual([{ msgId: "m-0", delaySeconds: 90 }]);
      expect(result.calls.filter((url) => url === SLACK_POST_URL)).toHaveLength(2);
    }
  });

  it("形の合わない知らせや失敗した知らせの後ろの知らせも処理する", async () => {
    const bodies = [{ kind: "unknown" }, dm(903), dm(UNREACHABLE_ISSUE), dm(904)];
    const early = await deliver(bodies);
    expect(early.acks).toEqual(["m-0", "m-1", "m-3"]);
    expect(early.retries).toEqual([{ msgId: "m-2", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS }]);
    expect(early.calls.filter((url) => url === SLACK_POST_URL)).toHaveLength(2);

    // 上限で捨てた知らせの後ろも同じ
    const last = await deliver([dm(UNREACHABLE_ISSUE), dm(905)], SLACK_MAX_ATTEMPTS);
    expect(last.acks).toEqual(["m-0", "m-1"]);
    expect(last.calls.filter((url) => url === SLACK_POST_URL)).toHaveLength(1);
  });
});
