/** レビューのスレッドの判定のテストの台。GitHub・Claude API・Routine の起動は偽物で、値は作り物 */
import { env } from "cloudflare:workers";

import { handleIssueLabelBatch } from "../../../src/dispatch/issue-label.ts";
import { BASE, type Json, NOW, reply, riskEnv, SHA, world } from "./risk-world.ts";

export const BATCH = "11111111-1111-4111-8111-111111111111";

export type Comment = {
  id: number;
  login: string;
  type?: string;
  body?: string;
  editedAt?: string;
};
export type Thread = {
  id: string;
  path?: string;
  line?: number | null;
  diffSide?: string;
  comments: Comment[];
};

type Given = {
  threads: Thread[];
  /** GraphQL の PR に重ねるもの */
  pull?: Json;
  files?: Record<string, string>;
  diff?: Response;
  fire?: () => Response;
  claude?: Parameters<typeof world>[0] extends infer W
    ? W extends { claude?: infer C }
      ? C
      : never
    : never;
  writers?: string[];
};

export const finding = (id: number, body = `指摘 ${id}`, login = "pullfrog", type = "Bot") => ({
  id,
  login,
  type,
  body,
});
export const said = (id: number, body = `返信 ${id}`, login = "dev-a"): Comment => ({
  id,
  login,
  body,
});

const nodeOf = ({ id, path = "src/a.ts", line = 3, diffSide = "RIGHT", comments }: Thread) => ({
  id,
  isResolved: false,
  isOutdated: line === null,
  path,
  line,
  diffSide,
  comments: {
    pageInfo: { hasNextPage: false },
    nodes: comments.map((c) => ({
      fullDatabaseId: String(c.id),
      createdAt: "2027-01-01T00:00:00Z",
      lastEditedAt: c.editedAt ?? null,
      url: `https://github.test/pull/7#discussion_r${c.id}`,
      body: c.body ?? "",
      author: { type: c.type ?? "User", login: c.login },
    })),
  },
});

export function threadWorld(given: Given) {
  const pullRequest = () => ({
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    title: "題",
    body: "Refs #3",
    headRefName: "topic",
    headRefOid: SHA,
    baseRefOid: BASE,
    author: { type: "User", login: "dev-a" },
    ...given.pull,
    reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: given.threads.map(nodeOf),
    },
  });
  const w = world({
    files: given.files ?? { "src/a.ts": "1 行め\n2 行め\n3 行め\n" },
    ...(given.diff && { diff: given.diff }),
    ...(given.fire && { fire: given.fire }),
    claude: given.claude ?? (() => answering({})),
    routes: {
      [`git/commits/${SHA}`]: () => Response.json({ sha: SHA }),
      "/graphql": () => Response.json({ data: { repository: { pullRequest: pullRequest() } } }),
    },
  });
  /** 判定し直すために積まれた頼み */
  const again: unknown[] = [];
  /** 判定をスレッドに書く頼み */
  const posts: Json[] = [];
  return { ...w, given, again, posts };
}
export type ThreadWorld = ReturnType<typeof threadWorld>;

/** 閉じると答える。over で、スレッドごとに答えを替える */
export const verdicts = (ids: string[], over: Json = {}) => ({
  threads: ids.map((thread) => ({
    thread,
    verdict: "close",
    reason: "3 行めで直っている",
    ...over[thread],
  })),
});

export const answering = (answer: Json, more: Json = {}): Response =>
  reply({ content: [{ type: "text", text: JSON.stringify(answer) }], ...more });

export const threadEnv = (w: ThreadWorld): Json => ({
  REVIEW_THREAD_JUDGE: "true",
  GITHUB_READ_TOKEN: "test-read-token-not-real",
  GITHUB_SYNC_QUEUE: {
    sendBatch: (messages: Iterable<{ body: unknown }>) => {
      for (const { body } of messages) w.again.push(body);
      return Promise.resolve();
    },
    send: (body: Json) => Promise.resolve(void w.posts.push(body)),
  },
  DIRECTOR: {
    getByName: () => ({
      isWriter: (login: string) =>
        Promise.resolve({ writer: (w.given.writers ?? ["dev-a"]).includes(login) }),
    }),
  },
});

/** replies: 対象にしたときの、スレッドごとの最後の返信 */
export async function placeTargets(
  ids: string[],
  { sha = SHA, replies = {} }: { sha?: string; replies?: Record<string, number> } = {},
): Promise<void> {
  await env.DB.batch(
    ids.map((id) =>
      env.DB.prepare(
        `INSERT INTO review_thread_targets (repository, thread, sha, last_reply, pr, round, state,
           batch, found_at, updated_at) VALUES ('Acme/app', ?, ?, ?, 7, 1, 'asked', ?, ?, ?)`,
      ).bind(id, sha, replies[id] ?? 0, BATCH, NOW, NOW),
    ),
  );
}

export async function runJudge(
  w: ThreadWorld,
  privateJwk: string,
  { attempts = 1, now = NOW, over = {} }: { attempts?: number; now?: number; over?: Json } = {},
) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body: { kind: "thread-judge", pr: 7, batch: BATCH },
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  await handleIssueLabelBatch(
    { messages: [message] } as unknown as MessageBatch<unknown>,
    riskEnv(privateJwk, { ...threadEnv(w), ...over }),
    { fetch: w.fetch, now: () => now },
  );
  return state;
}

export const targetRows = async () =>
  (
    await env.DB.prepare(
      `SELECT thread, state, verdict, judged_by, failure, batch FROM review_thread_targets
       ORDER BY thread`,
    ).all()
  ).results;
export const judgmentRows = async () =>
  (await env.DB.prepare("SELECT * FROM review_thread_judgments ORDER BY thread").all()).results;
