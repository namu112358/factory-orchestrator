/** 会話で進めた PR（Issue のブランチでない、App が作った PR）を、偽の GitHub と受け口に置く。値はすべて作り物 */
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import { ROUTINE_PR_AUTHOR } from "../../../src/flow/core/rules.ts";
import type { Factory } from "./factory.ts";
import type { FakePull } from "./fake-github.ts";
import { iso, pullRepos, pullRequest } from "./inputs.ts";
import { SHA } from "./plan-flow.ts";

export const REF = "someone/thread-x";

type Delivered =
  | "assigned"
  | "opened"
  | "closed"
  | "converted_to_draft"
  | "edited"
  | "ready_for_review"
  | "labeled"
  | "unlabeled";

/** PR の今の姿を、Webhook として届ける */
export async function deliver(f: Factory, pull: FakePull, kind: Delivered = "opened", at = f.now) {
  const base = kind === "closed" ? "closed" : "opened";
  const w = pullRequest(1, pull.number, at, base);
  const { head, base: target, ...rest } = w.payload.pull_request;
  const payload = {
    ...w.payload,
    action: kind,
    pull_request: {
      ...rest,
      state: pull.state,
      draft: pull.draft,
      user: { login: pull.author ?? ROUTINE_PR_AUTHOR },
      head: { ...head, ref: pull.ref, sha: pull.sha },
      base: { ...target, ref: pull.base ?? target.ref },
    },
  };
  expect((await f.webhook({ event: w.event, payload })).status).toBe(200);
}

/** 会話が PR を開いた */
export async function opened(
  f: Factory,
  number: number,
  over: Partial<FakePull> = {},
): Promise<FakePull> {
  const pull: FakePull = {
    number,
    ref: REF,
    sha: SHA(number),
    state: "open",
    draft: false,
    mergedAt: null,
    assignees: ["someone"],
    ...over,
  };
  f.github.pulls.push(pull);
  await deliver(f, pull);
  return pull;
}

/** PR の台帳に残る、AFK の間に Approve を待っていた印 */
export const awaitMarkOf = (f: Factory, pr: number) =>
  runInDurableObject(f.stub, (_director, state) =>
    state.storage.sql
      .exec<{ afk_since: number | null }>("SELECT afk_since FROM pulls WHERE pr = ?", pr)
      .one(),
  ).then((row) => row.afk_since);

/** 持ち主が今の頭の commit に Approve した。merge-approval は neutral のまま替わらない */
export async function ownerApproves(f: Factory, { number, ref, sha }: FakePull): Promise<void> {
  const user = { login: "maintainer", type: "User" };
  const at = { commit_id: sha, submitted_at: iso(f.now), author_association: "OWNER" };
  const review = { id: 1, state: "APPROVED", ...at, user };
  f.github.reviews.set(number, [review]);
  const { headRepo: repo, base } = pullRepos();
  const pull_request = { number, head: { ref, sha, repo }, base };
  const payload = { action: "submitted", review, pull_request, sender: user };
  await f.webhook({ event: "pull_request_review", payload });
}
