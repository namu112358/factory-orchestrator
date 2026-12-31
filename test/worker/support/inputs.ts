import { FAKE_REPOSITORY } from "./fake-github.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
/** workerd が本物の時計でアラームを鳴らさない、遠い先にする */
export const T0 = Date.UTC(2031, 0, 6, 9, 5);

const encoder = new TextEncoder();

export async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const iso = (t: number) => new Date(t).toISOString();

/** 題・本文は入れない */
export const issueLabel = (
  issue: number,
  label: string,
  at: number,
  { action = "labeled", others = [] }: { action?: "labeled" | "unlabeled"; others?: string[] } = {},
) => ({
  event: "issues",
  payload: {
    action,
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: (action === "labeled" ? [label, ...others] : others).map((name) => ({ name })),
      // 回の持ち主の決め方の最後の手。試験の Issue は、みな同じ人が作る
      user: { login: "someone" },
    },
    label: { name: label },
    sender: { login: "someone" },
  },
});

/** Webhook の pull_request の head.repo・base.repo */
export const pullRepos = (fork = false) => ({
  headRepo: { id: fork ? 2 : 1, full_name: fork ? "stranger/repo" : FAKE_REPOSITORY },
  base: { ref: "main", repo: { id: 1, full_name: FAKE_REPOSITORY } },
});

/** ブランチは `claude/issue-<番号>` */
export const pullRequest = (
  issue: number,
  pr: number,
  at: number,
  kind: "opened" | "merged" | "closed",
) => {
  const { headRepo, base } = pullRepos();
  return {
    event: "pull_request",
    payload: {
      action: kind === "opened" ? "opened" : "closed",
      pull_request: {
        number: pr,
        created_at: iso(at),
        updated_at: iso(at),
        closed_at: kind === "opened" ? null : iso(at),
        merged: kind === "merged",
        merged_at: kind === "merged" ? iso(at) : null,
        head: { ref: `claude/issue-${issue}`, sha: `sha-${pr}`, repo: headRepo },
        base,
      },
      sender: { login: "someone" },
    },
  };
};

/** 同じ PR を、fork のブランチから出たものにする */
export const fromFork = ({ event, payload }: ReturnType<typeof pullRequest>) => {
  const { pull_request: pull } = payload;
  const head = { ...pull.head, repo: pullRepos(true).headRepo };
  return { event, payload: { ...payload, pull_request: { ...pull, head } } };
};
