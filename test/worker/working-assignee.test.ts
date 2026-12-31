/**
 * 開いているのに担当者が空の Issue に担当者を入れる。受け口と毎時の突き合わせから、写しの受け手・偽の GitHub まで流す。
 * ログイン名はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUTO_APPROVER, childMarker } from "../../src/flow/core/split.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { start } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const ISSUE = 74301;
const PARENT = 74300;
const DAY = 86_400_000;
const MINUTE = 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type World = { mode?: Mode; author?: string; labels?: string[] };

async function unassigned(o: World = {}): Promise<Factory> {
  const f = await Factory.create(o.mode ?? "live");
  f.github.defaultAssignee = null;
  f.github.labels.set(ISSUE, new Set(o.labels ?? ["state:working"]));
  f.github.authors.set(ISSUE, {
    login: o.author ?? "dev-z",
    type: "User",
    association: "MEMBER",
  });
  f.github.updatedAt.set(ISSUE, Date.now());
  return f;
}

/** GitHub の出来事に、実装の札を付けた人を残す */
function markedBy(f: Factory, login: string): void {
  addEvent(f, { event: "labeled", label: { name: "next:implement" }, actor: { login } });
}

function addEvent(f: Factory, event: Record<string, unknown>): void {
  f.github.events.set(ISSUE, [...(f.github.events.get(ISSUE) ?? []), event]);
}

/** 担当者のいた Issue から、人が今、担当者を外した */
function unassignNow(f: Factory): void {
  f.github.issueAssignees.set(ISSUE, []);
  addEvent(f, { event: "unassigned", created_at: new Date(Date.now()).toISOString() });
}

/** Issue の今の姿の Webhook */
const issueEvent = (f: Factory, sender: string, more: Record<string, unknown>) =>
  f.webhook({
    event: "issues",
    payload: {
      issue: {
        number: ISSUE,
        state: "open",
        updated_at: new Date(f.now).toISOString(),
        labels: f.github.labelsOf(ISSUE).map((name) => ({ name })),
        assignees: assigneesOf(f).map((login) => ({ login })),
        user: { login: f.github.authors.get(ISSUE)?.login ?? "owner-person" },
        ...(f.github.parents.has(ISSUE)
          ? { parent_issue_url: `https://api.github.com/repos/owner/repo/issues/${PARENT}` }
          : {}),
      },
      sender: { login: sender },
      ...more,
    },
  });

const labeled = (f: Factory, sender: string, mark = "state:working") => {
  if (mark === "next:implement") markedBy(f, sender);
  return issueEvent(f, sender, { action: "labeled", label: { name: mark } });
};

/** 実装の札を付け、担当者がその人に替わるのを確かめる */
async function handsTo(f: Factory, login: string): Promise<void> {
  f.github.addLabel(ISSUE, "next:implement");
  await labeled(f, login, "next:implement");
  await f.pump();
  expect(assigneesOf(f)).toEqual([login]);
}

const assigneesOf = (f: Factory) => f.github.issueAssignees.get(ISSUE) ?? [];
const writesTo = (f: Factory) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${ISSUE}/`)).map((w) => w.method);

const NOBODY = ["dev-a", "dev-z"];

/** だれも担当者にできない Issue */
async function hopeless(labels: string[]): Promise<Factory> {
  const f = await unassigned({ labels });
  for (const name of NOBODY) f.github.unassignable.add(name);
  return f;
}

/** 分割の案を login が認め、子を作り終えた台帳 */
async function approvedSplit(login: string): Promise<void> {
  const at = [FAKE_REPOSITORY, PARENT, "0123456789ab"];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, proposed_at, approved_by)
       VALUES (?, ?, ?, 1, '{}', 0, ?)`,
    ).bind(...at, login),
    env.DB.prepare(
      `INSERT INTO issue_split_children (repository, issue, plan_id, key, child, child_id)
       VALUES (?, ?, ?, 'a', ?, 1)`,
    ).bind(...at, ISSUE),
  ]);
}

/** bot が PARENT を分けて作った子。approvedBy が null なら、台帳にまだ無い */
async function splitChild(approvedBy: string | null): Promise<Factory> {
  const f = await unassigned({ author: "helper[bot]", labels: [] });
  f.github.bodies.set(ISSUE, childMarker(PARENT, "0123456789ab", "a"));
  f.github.labels.set(PARENT, new Set(["type:epic"]));
  f.github.authors.set(PARENT, { login: "dev-q", type: "User", association: "MEMBER" });
  if (approvedBy !== null) await approvedSplit(approvedBy);
  return f;
}

/** 子が開いた知らせを届ける */
async function ask(f: Factory): Promise<void> {
  await issueEvent(f, "helper[bot]", { action: "opened" });
  await f.pump();
}

const sweep = async (f: Factory): Promise<void> => {
  await f.cron();
  await f.pump();
};

describe("開いている Issue の空の担当者", () => {
  it("開くか開き直すと、どのラベルでも、作った人を入れる。もう一度届いても書かない", async () => {
    for (const action of ["opened", "reopened"])
      for (const labels of [[], ["next:human"], ["type:epic"], ["next:refine"]]) {
        await clearRecords();
        const f = await unassigned({ labels });
        await issueEvent(f, "dev-a", { action });
        await f.pump();
        expect(assigneesOf(f)).toEqual(["dev-z"]);
        await issueEvent(f, "dev-a", { action });
        await f.pump();
        expect(writesTo(f)).toEqual(["POST"]);
      }
  });

  it("親を持つ子を開き直しても、親を開け直す確かめと並べて積み、担当者を入れる", async () => {
    const f = await unassigned({ labels: [] });
    f.github.parents.set(ISSUE, PARENT);
    f.github.labels.set(PARENT, new Set());
    await issueEvent(f, "dev-a", { action: "reopened" });
    expect(f.statusQueue.map((m) => m.body)).toEqual([
      { kind: "parent-issue-reopen", child: ISSUE },
      { kind: "working-assignee", issue: ISSUE },
    ]);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("実装の札を付けた人が分かっていれば、作った人より先にする。作業中のラベルを付けた人は見ない", async () => {
    const f = await unassigned();
    markedBy(f, "dev-a");
    markedBy(f, "helper[bot]");
    await labeled(f, "dev-b");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);

    const g = await unassigned();
    await labeled(g, "dev-b");
    await g.pump();
    expect(assigneesOf(g)).toEqual(["dev-z"]);
  });

  it("前からある空の Issue は、人の番や Epic でも、ラベルが無くても、毎時の突き合わせで埋まる", async () => {
    for (const labels of [[], ["next:human"], ["type:epic"], ["state:working"]]) {
      await clearRecords();
      const f = await unassigned({ labels });
      await sweep(f);
      expect(assigneesOf(f)).toEqual(["dev-z"]);
      expect(f.github.labelsOf(ISSUE)).toEqual(labels);
      const before = f.github.writes.length;
      await sweep(f);
      expect(f.github.writes).toHaveLength(before);
    }
  });

  it("突き合わせだけで見つけても、最後に実装の札を付けた人を入れる。出来事が 100 件を超えても読む", async () => {
    const f = await unassigned({ labels: ["next:implement"] });
    markedBy(f, "dev-a");
    for (let i = 0; i < 100; i++) addEvent(f, { event: "mentioned" });
    markedBy(f, "dev-b");
    await sweep(f);
    expect(assigneesOf(f)).toEqual(["dev-b"]);
  });

  it("担当者にできない人は飛ばして、作った人を入れる", async () => {
    const f = await unassigned();
    f.github.unassignable.add("dev-a");
    markedBy(f, "dev-a");
    await labeled(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("だれも指示していない bot の Issue には、リポジトリの持ち主を入れず、人に決めてもらう", async () => {
    const f = await unassigned({ author: "helper[bot]", labels: [] });
    await issueEvent(f, "helper[bot]", { action: "opened" });
    await f.pump();
    await sweep(f);
    expect(assigneesOf(f)).toEqual([]);
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
    expect(f.github.comments.get(ISSUE)).toEqual([expect.stringContaining("担当者")]);
  });

  it("AI の回が持つ Issue には、ラベルを付けたアカウントでなく、回の持ち主を入れる", async () => {
    const f = await Factory.create("live");
    await start(f, ISSUE);
    const { runOwner: owner } = await f.stub.issueOwners(ISSUE);
    expect(owner).not.toBeNull();
    f.github.issueAssignees.set(ISSUE, []);
    f.github.labels.set(ISSUE, new Set(["next:implement", "state:working"]));
    markedBy(f, "dev-token");
    await labeled(f, "dev-token");
    await f.pump();
    expect(assigneesOf(f)).toEqual([owner]);
  });

  it("続けて別の人が実装の札を付けたら、まとめて処理しても、後の人が担当者になる", async () => {
    const f = await unassigned();
    await labeled(f, "dev-a");
    await handsTo(f, "dev-b");
  });

  it("仕組みが入れた作った人は、別の人が実装の札を付けたら、その人に替わる", async () => {
    const f = await unassigned();
    await labeled(f, "helper[bot]");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
    await handsTo(f, "dev-b");
  });

  it("AI の回が持たない Issue では、台帳に残る前の担当者を入れ直さない", async () => {
    const f = await unassigned();
    f.github.issueAssignees.set(ISSUE, ["dev-old"]);
    await labeled(f, "helper[bot]");
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ runOwner: "dev-old" });
    f.github.issueAssignees.set(ISSUE, []);
    await f.cron();
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("積んだ後に人が担当者を入れたら書かない", async () => {
    const f = await unassigned();
    await labeled(f, "dev-a");
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-x"]);
    expect(writesTo(f)).toEqual([]);
  });

  it("止まった会話の Issue は、担当者を入れる前に印を外す", async () => {
    const f = await unassigned();
    f.github.createdAt.set(ISSUE, Date.now() - 4 * DAY);
    f.github.updatedAt.set(ISSUE, Date.now() - 4 * DAY);
    await f.cron();
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("影のときと止めているときは書かない", async () => {
    for (const mode of ["shadow", "paused"] as const) {
      const f = await unassigned({ mode });
      await issueEvent(f, "dev-a", { action: "opened" });
      await sweep(f);
      expect(writesTo(f)).toEqual([]);
    }
  });
});

describe("bot が分割で作った子の空の担当者", () => {
  it("分割を認めた人を入れる。実装の札を付けた人がいれば、その人を先にする", async () => {
    const f = await splitChild("boss");
    await sweep(f);
    expect(assigneesOf(f)).toEqual(["boss"]);
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "boss" }]);

    await clearRecords();
    const g = await splitChild("boss");
    markedBy(g, "dev-a");
    await sweep(g);
    expect(assigneesOf(g)).toEqual(["dev-a"]);
  });

  it("自動で分けたか、認めた人を担当者にできなければ、元の Issue の担当者を入れる", async () => {
    for (const approvedBy of [AUTO_APPROVER, "boss"]) {
      await clearRecords();
      const f = await splitChild(approvedBy);
      f.github.unassignable.add("boss");
      f.github.issueAssignees.set(PARENT, ["helper[bot]", "dev-p"]);
      await sweep(f);
      expect(assigneesOf(f)).toEqual(["dev-p"]);
    }
  });

  it("元の Issue にも担当者がいなければ、元の Issue を作った人を入れる", async () => {
    const f = await splitChild(AUTO_APPROVER);
    await ask(f);
    expect(assigneesOf(f)).toEqual(["dev-q"]);
  });

  it("子を作った直後で台帳にまだ無ければ、人に聞かずに待つ", async () => {
    const f = await splitChild(null);
    await ask(f);
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    await approvedSplit("boss");
    await f.advance(MINUTE);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["boss"]);
  });

  it("台帳にいつまでも無ければ、人に決めてもらう", async () => {
    const f = await splitChild(null);
    await ask(f);
    for (let i = 0; i < 3; i++) {
      await f.advance(MINUTE);
      await f.pump();
    }
    expect(assigneesOf(f)).toEqual([]);
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
  });
});

describe("担当者をすぐに入れられないとき", () => {
  it("だれも入れられなければ、人の番に移して理由を 1 回だけ書き、毎時の突き合わせで重ねない", async () => {
    for (const labels of [["next:refine"], ["state:working"]]) {
      await clearRecords();
      const f = await hopeless(labels);
      await issueEvent(f, "dev-a", { action: "opened" });
      await f.pump();
      await sweep(f);
      await sweep(f);
      expect(assigneesOf(f)).toEqual([]);
      expect(f.github.labelsOf(ISSUE)).toContain("next:human");
      expect(f.github.labelsOf(ISSUE)).not.toContain("state:working");
      expect(f.github.comments.get(ISSUE)).toEqual([expect.stringContaining("担当者")]);
    }
  });

  it("だれも入れられなくても、もう人の番の Issue には、コメントもラベルも書かない", async () => {
    const f = await hopeless(["next:human"]);
    await sweep(f);
    expect(f.github.comments.get(ISSUE)).toBeUndefined();
    expect(f.github.labelsOf(ISSUE)).toEqual(["next:human"]);
  });

  it("担当者が外されてから 5 分は書かず、その後も空なら入れる", async () => {
    const f = await unassigned({ labels: [] });
    unassignNow(f);
    await sweep(f);
    await f.advance(4 * MINUTE);
    await f.pump();
    expect(writesTo(f)).toEqual([]);
    await f.advance(MINUTE);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("外されてから 5 分の間に人が別の人を入れたら、足さない", async () => {
    const f = await unassigned({ labels: [] });
    unassignNow(f);
    await sweep(f);
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.advance(5 * MINUTE);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-x"]);
    expect(writesTo(f)).toEqual([]);
  });

  it("5xx なら受け直し、次に入れる", async () => {
    const f = await unassigned();
    f.github.failAssignees = 1;
    await labeled(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual([]);
    await f.advance(3_600_000);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("書けなかった後に人が別の人を入れていたら、入らなかった人の控えを残さない", async () => {
    const f = await unassigned();
    f.github.failAssignees = 1;
    await labeled(f, "dev-a");
    await f.pump();
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-z" }]);
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.advance(3_600_000);
    await f.pump();
    expect((await f.stub.issueOwners(ISSUE)).placed).toEqual([]);
  });
});
