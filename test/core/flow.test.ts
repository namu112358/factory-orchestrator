import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

import { OWN_LABELS, refinedLabels } from "../../src/director/core/label-of.ts";
import { selfUnlocks, waitKindOf } from "../../src/director/core/plan.ts";
import { outcomeFits } from "../../src/dispatch/core/run.ts";
import { type CodeLists, FLOW, flowErrors, WAIT_DEF } from "../../src/flow/core/flow.ts";
import { LABEL_SPECS, LABELS } from "../../src/flow/core/labels.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { CHILD_START } from "../../src/flow/core/split.ts";
import {
  AFTER_DEPLOY_KINDS,
  DIRECTOR_ENDS,
  DONE_OUTCOMES,
  HUMAN_REASONS,
  JOBS,
  PHASES,
  RECORD_ENDS,
  TRIAGE_KINDS,
  WAIT_REASONS,
} from "../../src/flow/core/types.ts";
import { ACTION_TEXT, REASON_TEXT } from "../../src/slack/core/slack.ts";

const CODE: CodeLists = {
  labels: Object.values(LABELS),
  ownLabels: [...OWN_LABELS, CHILD_START],
  jobs: JOBS,
  phases: PHASES,
  doneOutcomes: DONE_OUTCOMES,
  directorEnds: DIRECTOR_ENDS,
  recordEnds: RECORD_ENDS,
  waits: WAIT_REASONS,
  waitKinds: ["answer", "help"],
  slack: HUMAN_REASONS,
  selfUnlocks: WAIT_REASONS.filter(selfUnlocks),
  triageKinds: TRIAGE_KINDS,
  afterDeploy: AFTER_DEPLOY_KINDS,
};

const copy = (): Record<string, Record<string, unknown>[]> => structuredClone(FLOW) as never;
const errorsOf = (change: (f: Record<string, Record<string, unknown>[]>) => void): string[] => {
  const f = copy();
  change(f);
  return flowErrors(f, CODE);
};

describe("flow.json", () => {
  it("形とコードの一覧に合う", () => {
    assert.deepEqual(flowErrors(FLOW, CODE), []);
  });

  it("壊すと誤りになる（項目を消す・知らない項目・理由を足す・ID を重ねる）", () => {
    assert.match(errorsOf((f) => delete f.waits[0].todo).join("\n"), /waits\[0\] に todo が無い/u);
    assert.match(
      errorsOf((f) => (f.labels[0].extra = "x")).join("\n"),
      /labels\[0\] に知らない項目 extra/u,
    );
    assert.match(
      errorsOf((f) => f.waits.push({ ...f.waits[0], id: "new-reason" })).join("\n"),
      /waits の new-reason はコードに無い/u,
    );
    assert.match(
      errorsOf((f) => f.slack.push({ ...f.slack[0] })).join("\n"),
      /slack の approval が重なっている/u,
    );
    assert.match(
      errorsOf((f) => (f.jobs = f.jobs.filter((j) => j.id !== "fix"))).join("\n"),
      /jobs に fix が無い/u,
    );
    assert.match(
      errorsOf((f) => (f.afterDeploy[0].id = "labels")).join("\n"),
      /afterDeploy に label が無い\nafterDeploy の labels はコードに無い/u,
    );
  });

  it("いちばん上の誤りは、場所を flow.json と書く", () => {
    assert.match(errorsOf((f) => delete f.waits).join("\n"), /^flow\.json に waits が無い/mu);
  });

  it("壊すと誤りになる（値とつながり）", () => {
    const scope = (f: object) => (f as { scope: Record<string, Record<string, string>> }).scope;
    const at = (section: string, id: string) => (f: Record<string, Record<string, unknown>[]>) =>
      f[section].find((r) => r.id === id || r.name === id)!;
    const cases: [(f: Record<string, Record<string, unknown>[]>) => void, RegExp][] = [
      [(f) => (at("labels", "next:refine")(f).color = "red"), /labels\[\d+\]\.color が色の形/u],
      [(f) => (at("labels", "next:refine")(f).addedBy = ["human"]), /next:refine の addedBy/u],
      [
        (f) => (at("labels", "state:needs-help")(f).addedBy = ["human"]),
        /state:needs-help の addedBy/u,
      ],
      [(f) => (at("jobs", "fix")(f).phase = "repairing"), /phase の repairing/u],
      [(f) => (at("ends", "fixed")(f).jobs = []), /fixed を受ける仕事が無い/u],
      [(f) => (at("ends", "stopped")(f).jobs = ["fix"]), /stopped はオーケストレーターの終わり方/u],
      [(f) => (at("ends", "blocked")(f).wait = "asking"), /blocked の wait の asking/u],
      [(f) => (at("ends", "refined")(f).adds = ["status:done"]), /refined の adds の status:done/u],
      [(f) => (at("ends", "expired")(f).by = "routine"), /ends（routine） の expired/u],
      [(f) => (at("waits", "answer")(f).unlock = "答えた"), /answer の unlock/u],
      [(f) => (at("waits", "expired")(f).unlock = null), /expired の unlock/u],
      [(f) => (at("waits", "missing")(f).slack = "lost"), /missing の slack の lost/u],
      [(f) => (at("waits", "human")(f).kind = "stop"), /human の kind の stop/u],
      [(f) => (at("waits", "human")(f).humanRelease = "yes"), /humanRelease が真偽でない/u],
      [(f) => (at("triage", "risk:minor")(f).kind = "size"), /risk:minor の kind の size/u],
      [(f) => (at("triage", "risk:critical")(f).rank = null), /risk:critical の rank は/u],
      [(f) => (scope(f).auto.risk = "risk:unknown"), /scope\.auto\.risk の risk:unknown は/u],
      [(f) => (scope(f).auto.risk = "effort:low"), /scope\.auto\.risk の effort:low は/u],
      [
        (f) => ((f as unknown as { review: { risk: string } }).review.risk = "effort:high"),
        /review\.risk の effort:high は triage の risk に無い/u,
      ],
      [
        (f) => (scope(f).auto.effort = "effort:huge"),
        /scope\.auto\.effort が scope\.refine\.effort より重い/u,
      ],
      [
        (f) => (scope(f).wide.effort = "effort:low"),
        /auto\.effort が scope\.wide\.effort より重い/u,
      ],
      [(f) => (at("triage", "priority:p3")(f).rank = null), /priority:p3 の rank は/u],
      [(f) => (at("triage", "pair:use")(f).rank = 0), /pair:use の rank は/u],
      [
        (f) => (at("triage", "priority:p3")(f).name = "next:refine"),
        /triage next:refine は labels と重なっ/u,
      ],
      [
        (f) => {
          at("waits", "answer")(f).humanRelease = false;
        },
        /answer は人も自動でも解けない/u,
      ],
    ];
    for (const [change, want] of cases) assert.match(errorsOf(change).join("\n"), want);
  });

  it("自動の範囲と拾う上限の線、実装しない種類", () => {
    assert.deepEqual(FLOW.scope, {
      auto: { risk: "risk:moderate", effort: "effort:medium" },
      refine: { risk: "risk:moderate", effort: "effort:high" },
      wide: { risk: "risk:severe", effort: "effort:high" },
    });
    assert.deepEqual(FLOW.review, { risk: "risk:severe" });
    assert.deepEqual(
      FLOW.triage.filter((t) => t.kind === "exclude").map((t) => t.name),
      ["type:epic", "type:spike", "type:kaizen"],
    );
    assert.deepEqual(
      FLOW.triage.filter((t) => t.kind === "pair").map((t) => t.name),
      ["pair:use", "pair:skip"],
    );
  });

  it("仕事ごとに手順のファイル（docs/jobs/<仕事>.md）がある", () => {
    for (const job of JOBS) {
      assert.ok(existsSync(new URL(`../../docs/jobs/${job}.md`, import.meta.url)), job);
    }
  });

  it("自動では解かない理由は answer・answer-loop・human・pr-merged で、人がラベルを外して解けないのは missing だけ", () => {
    assert.deepEqual(WAIT_REASONS.filter((r) => !selfUnlocks(r)).toSorted(byCodeUnit), [
      "answer",
      "answer-loop",
      "human",
      "pr-merged",
    ]);
    assert.deepEqual(
      WAIT_REASONS.filter((r) => !WAIT_DEF[r].humanRelease),
      ["missing"],
    );
  });
});

describe("flow.json から作る値", () => {
  it("人待ちの書き先のラベルの種類", () => {
    for (const reason of WAIT_REASONS) assert.equal(waitKindOf(reason), WAIT_DEF[reason].kind);
    assert.equal(waitKindOf("answer"), "answer");
    assert.equal(waitKindOf("answer-loop"), "help");
    assert.equal(WAIT_DEF["answer-loop"].slack, "help");
    assert.equal(waitKindOf("pr-closed"), "help");
    assert.equal(waitKindOf("missing"), null);
  });

  it("Slack の理由の文と、すること", () => {
    assert.deepEqual(
      Object.keys(REASON_TEXT).toSorted(byCodeUnit),
      [...HUMAN_REASONS].toSorted(byCodeUnit),
    );
    assert.equal(REASON_TEXT.answer, "問いへの答え待ち");
    assert.equal(
      ACTION_TEXT.reopened,
      "PR のブランチに土台の最新を取り込むか、空でない commit を積む",
    );
  });

  it("仕事ごとに受ける終わり方", () => {
    const fits = (job: (typeof JOBS)[number]) => DONE_OUTCOMES.filter((o) => outcomeFits(job, o));
    assert.deepEqual(fits("refine"), ["refined", "refined-interactive", "blocked", "failed"]);
    assert.deepEqual(fits("research"), ["researched", "blocked", "failed"]);
    assert.deepEqual(fits("implement"), ["pr-created", "blocked", "failed"]);
    assert.deepEqual(fits("fix"), ["fixed", "blocked", "failed"]);
    assert.deepEqual(fits("rereview"), ["pr-created", "blocked", "failed"]);
  });

  it("整えの終わり方から書くラベル", () => {
    assert.deepEqual(refinedLabels("refined"), [LABELS.implement]);
    assert.deepEqual(refinedLabels("refined-interactive"), [LABELS.human]);
    for (const outcome of DONE_OUTCOMES.filter((o) => !/^(refined|researched)/u.test(o))) {
      assert.deepEqual(refinedLabels(outcome), [], outcome);
    }
  });

  it("作るラベルの組（名前・色・説明）", () => {
    assert.deepEqual(
      new Set(LABEL_SPECS.map((l) => l.name)),
      new Set([...Object.values(LABELS), ...FLOW.triage.map((t) => t.name)]),
    );
    for (const name of ["pair:use", "pair:skip"]) {
      assert.ok(
        LABEL_SPECS.some((l) => l.name === name),
        name,
      );
    }
    assert.deepEqual(
      LABEL_SPECS.find((l) => l.name === LABELS.implement),
      {
        name: "next:implement",
        color: "0e8a16",
        description: "整っていて、AI に実装させてよい（閉じるまで残る）",
      },
    );
  });
});
