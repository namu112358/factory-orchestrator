/**
 * 担当者が空の PR に担当者を入れる。受け口と毎時の突き合わせから、写しの受け手・偽の GitHub まで流す。ログイン名はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PULL_ASSIGNEE_DELAY_SECONDS } from "../../src/github/core/pull-assignee.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FAKE_REPOSITORY, type FakePull } from "./support/fake-github.ts";
import { clearRecords } from "./support/records.ts";

const PR = 74401;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

async function withPull(over: Partial<FakePull> = {}, mode: Mode = "live") {
  const f = await Factory.create(mode);
  f.github.listsPulls = true;
  const pull: FakePull = {
    number: PR,
    ref: "topic",
    sha: "a".repeat(40),
    state: "open",
    draft: true,
    mergedAt: null,
    author: "dev-a",
    ...over,
  };
  f.github.pulls.push(pull);
  return { f, pull };
}

const opened = (f: Factory, pull: FakePull) =>
  f.webhook({
    event: "pull_request",
    payload: {
      action: "opened",
      pull_request: {
        number: pull.number,
        state: pull.state,
        user: { login: pull.author },
        assignees: [],
        head: { ref: pull.ref, sha: pull.sha, repo: { full_name: FAKE_REPOSITORY } },
        base: { ref: "main", repo: { full_name: FAKE_REPOSITORY } },
      },
      sender: { login: "dev-a" },
    },
  });

async function wait(f: Factory): Promise<void> {
  vi.setSystemTime(f.now + PULL_ASSIGNEE_DELAY_SECONDS * 1000);
  await f.pump();
}

async function sweep(f: Factory): Promise<void> {
  await f.cron();
  await wait(f);
}

const assigning = (f: Factory) => f.github.writes.filter((w) => w.path.endsWith("/assignees"));

describe("担当者が空の PR", () => {
  it("人の名義で開くと、少し待ってから、作った人を入れる", async () => {
    const { f, pull } = await withPull();
    await opened(f, pull);
    await f.pump();
    expect(pull.assignees).toBeUndefined();
    await wait(f);
    expect(pull.assignees).toEqual(["dev-a"]);
  });

  it("待つ間に作った側が足していれば、何も書かない", async () => {
    const { f, pull } = await withPull();
    await opened(f, pull);
    pull.assignees = ["dev-b"];
    await wait(f);
    expect(assigning(f)).toEqual([]);
  });

  it("出来事を落としても、毎時の突き合わせで入れる。入った後は書かない", async () => {
    const { f, pull } = await withPull();
    await sweep(f);
    expect(pull.assignees).toEqual(["dev-a"]);
    await sweep(f);
    expect(assigning(f)).toHaveLength(1);
  });

  it("bot の PR は、最後に push した人。いなければ、閉じる Issue の担当者", async () => {
    const { f, pull } = await withPull({ author: "helper[bot]", body: "Closes #74402" });
    f.github.pushers.set("topic", ["mergify[bot]", "dev-b"]);
    await sweep(f);
    expect(pull.assignees).toEqual(["dev-b"]);

    const other = await withPull({ author: "helper[bot]", body: "Closes #74402" });
    other.f.github.labels.set(74402, new Set());
    other.f.github.issueAssignees.set(74402, ["dev-c"]);
    await sweep(other.f);
    expect(other.pull.assignees).toEqual(["dev-c"]);
  });

  it("版の PR と、作った人を担当者にできない fork の PR は、リポジトリの持ち主", async () => {
    const release = await withPull({ author: "github-actions[bot]", ref: "release-please--main" });
    await sweep(release.f);
    expect(release.pull.assignees).toEqual(["owner"]);

    const fork = await withPull({ author: "stranger", fork: true });
    fork.f.github.unassignable.add("stranger");
    fork.f.github.pushers.set("topic", ["dev-b"]);
    await sweep(fork.f);
    expect(fork.pull.assignees).toEqual(["owner"]);
  });

  it("担当者にできない人は飛ばし、push した人・閉じる Issue の担当者を先に試してから持ち主にする", async () => {
    const own = await withPull({ body: "Closes #74402" });
    own.f.github.pushers.set("topic", ["dev-b"]);
    own.f.github.unassignable.add("dev-a");
    await sweep(own.f);
    expect(own.pull.assignees).toEqual(["dev-b"]);

    const fork = await withPull({ author: "stranger", fork: true, body: "Closes #74402" });
    const { github } = fork.f;
    github.unassignable.add("stranger");
    github.pushers.set("topic", ["dev-b"]);
    github.labels.set(74402, new Set());
    github.issueAssignees.set(74402, ["dev-c"]);
    await sweep(fork.f);
    expect(fork.pull.assignees).toEqual(["dev-c"]);
  });

  it("push した人を一時的に読めなければ、持ち主を入れずに受け直す", async () => {
    const { f, pull } = await withPull({ author: "helper[bot]" });
    f.github.pushers.set("topic", ["dev-b"]);
    f.github.failActivity = 1;
    await sweep(f);
    expect(assigning(f)).toEqual([]);
    vi.setSystemTime(f.now + 600_000);
    await f.pump();
    expect(pull.assignees).toEqual(["dev-b"]);
  });

  it("列の試しの PR には入れない", async () => {
    const { f, pull } = await withPull({ author: "mergify[bot]", ref: "mergify/merge-queue/abc" });
    await opened(f, pull);
    await wait(f);
    await sweep(f);
    expect(assigning(f)).toEqual([]);
  });

  it("書き込みが一時的に失敗したら受け直し、だれも入れられなければ空のまま終える", async () => {
    const { f, pull } = await withPull();
    f.github.failAssignees = 1;
    await sweep(f);
    expect(pull.assignees).toBeUndefined();
    vi.setSystemTime(f.now + 600_000);
    await f.pump();
    expect(pull.assignees).toEqual(["dev-a"]);

    const none = await withPull();
    for (const name of ["dev-a", "owner"]) none.f.github.unassignable.add(name);
    await sweep(none.f);
    expect(none.pull.assignees).toEqual([]);
  });

  it("影では書かない", async () => {
    const { f, pull } = await withPull({}, "shadow");
    await opened(f, pull);
    await wait(f);
    await sweep(f);
    expect(assigning(f)).toEqual([]);
  });
});
