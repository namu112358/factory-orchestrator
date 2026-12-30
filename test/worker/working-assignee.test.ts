/**
 * 作業中なのに担当者が空の Issue に担当者を入れる。受け口と毎時の突き合わせから、写しの受け手・偽の GitHub まで流す。
 * ログイン名はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory, type Mode } from "./support/factory.ts";
import { start } from "./support/plan-flow.ts";

const ISSUE = 74301;
const DAY = 86_400_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

async function working(mode: Mode = "live", author = "dev-z"): Promise<Factory> {
  const f = await Factory.create(mode);
  f.github.labels.set(ISSUE, new Set(["state:working"]));
  f.github.authors.set(ISSUE, { login: author, type: "User", association: "MEMBER" });
  f.github.updatedAt.set(ISSUE, Date.now());
  return f;
}

/** GitHub の出来事に、ラベルを付けた人を残す */
function markedBy(f: Factory, login: string, issue = ISSUE, name = "state:working"): void {
  const event = { event: "labeled", label: { name }, actor: { login } };
  f.github.events.set(issue, [...(f.github.events.get(issue) ?? []), event]);
}

const labeled = (f: Factory, sender: string, issue = ISSUE, mark = "state:working") => {
  markedBy(f, sender, issue, mark);
  return f.webhook({
    event: "issues",
    payload: {
      action: "labeled",
      issue: {
        number: issue,
        state: "open",
        updated_at: new Date(f.now).toISOString(),
        labels: f.github.labelsOf(issue).map((name) => ({ name })),
        assignees: (f.github.issueAssignees.get(issue) ?? []).map((login) => ({ login })),
        user: { login: f.github.authors.get(issue)?.login ?? "owner-person" },
      },
      label: { name: mark },
      sender: { login: sender },
    },
  });
};

/** 実装の札を付け、担当者がその人に替わるのを確かめる */
async function handsTo(f: Factory, login: string): Promise<void> {
  f.github.addLabel(ISSUE, "next:implement");
  await labeled(f, login, ISSUE, "next:implement");
  await f.pump();
  expect(assigneesOf(f)).toEqual([login]);
}

const assigneesOf = (f: Factory, issue = ISSUE) => f.github.issueAssignees.get(issue) ?? [];
const writesTo = (f: Factory) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${ISSUE}/`)).map((w) => w.method);

describe("作業中の Issue の担当者", () => {
  it("作業中のラベルを付けた人を入れる。もう一度届いても書かない", async () => {
    const f = await working();
    await labeled(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    await labeled(f, "dev-b");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
    expect(writesTo(f)).toEqual(["POST"]);
  });

  it("付けた人の分からない Issue は、毎時の突き合わせで、作った人を入れる", async () => {
    const f = await working();
    await f.cron();
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
    const before = f.github.writes.length;
    await f.cron();
    await f.pump();
    expect(f.github.writes).toHaveLength(before);
  });

  it("突き合わせだけで見つけても、作った人でなく、最後にラベルを付けた人を入れる。出来事が 100 件を超えても読む", async () => {
    const f = await working();
    markedBy(f, "dev-a");
    f.github.events
      .get(ISSUE)
      ?.push(...Array.from({ length: 100 }, () => ({ event: "mentioned" })));
    markedBy(f, "dev-b");
    await f.cron();
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-b"]);
  });

  it("担当者にできない人は飛ばして、作った人、リポジトリの持ち主の順に入れる", async () => {
    const f = await working();
    f.github.unassignable.add("dev-a");
    await labeled(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);

    const g = await working("live", "helper[bot]");
    await labeled(g, "helper[bot]");
    await g.pump();
    expect(assigneesOf(g)).toEqual(["owner"]);
  });

  it("だれも入れられなければ、作業中を外して人の番に移し、理由を 1 回だけ書く", async () => {
    const f = await working();
    for (const name of ["dev-a", "dev-z", "owner"]) f.github.unassignable.add(name);
    await labeled(f, "dev-a");
    await f.pump();
    await f.cron();
    await f.pump();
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
    await labeled(f, "dev-token");
    await f.pump();
    expect(assigneesOf(f)).toEqual([owner]);
  });

  it("続けて別の人が着手の札を付けたら、まとめて処理しても、後の人が担当者になる", async () => {
    const f = await working();
    await labeled(f, "dev-a");
    await handsTo(f, "dev-b");
  });

  it("仕組みが入れた作った人は、別の人が実装の札を付けたら、その人に替わる", async () => {
    const f = await working();
    await labeled(f, "helper[bot]");
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
    await handsTo(f, "dev-b");
  });

  it("AI の回が持たない Issue では、台帳に残る前の担当者を入れ直さない", async () => {
    const f = await working();
    f.github.issueAssignees.set(ISSUE, ["dev-old"]);
    await labeled(f, "helper[bot]");
    expect(await f.stub.issueOwners(ISSUE)).toMatchObject({ runOwner: "dev-old" });
    f.github.issueAssignees.set(ISSUE, []);
    await f.cron();
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-z"]);
  });

  it("積んだ後に人が担当者を入れたら書かない", async () => {
    const f = await working();
    await labeled(f, "dev-a");
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-x"]);
    expect(writesTo(f)).toEqual([]);
  });

  it("5xx なら受け直し、次に入れる", async () => {
    const f = await working();
    f.github.failAssignees = 1;
    await labeled(f, "dev-a");
    await f.pump();
    expect(assigneesOf(f)).toEqual([]);
    await f.advance(3_600_000);
    await f.pump();
    expect(assigneesOf(f)).toEqual(["dev-a"]);
  });

  it("書けなかった後に人が別の人を入れていたら、入らなかった人の控えを残さない", async () => {
    const f = await working();
    f.github.failAssignees = 1;
    await labeled(f, "dev-a");
    await f.pump();
    expect((await f.stub.issueOwners(ISSUE)).placed).toMatchObject([{ login: "dev-a" }]);
    f.github.issueAssignees.set(ISSUE, ["dev-x"]);
    await f.advance(3_600_000);
    await f.pump();
    expect((await f.stub.issueOwners(ISSUE)).placed).toEqual([]);
  });

  it("止まった会話の Issue は、担当者を入れずに印を外す", async () => {
    const f = await working();
    f.github.updatedAt.set(ISSUE, Date.now() - 4 * DAY);
    await f.cron();
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(assigneesOf(f)).toEqual([]);
  });

  it("影のときと止めているときは書かない", async () => {
    for (const mode of ["shadow", "paused"] as const) {
      const f = await working(mode);
      await labeled(f, "dev-a");
      await f.pump();
      expect(writesTo(f)).toEqual([]);
    }
  });
});
