/** 見本の管理画面に入れる、分割の案（console-demo-data.ts） */
import type { Row } from "./console-demo-data.ts";

const splitWork = (name: string) => ({
  goal: `${name}ようにする。`,
  tasks: [`${name}所を作る`],
  acceptance: [`${name}（テスト）`],
});

/** 認めるのを待つ分割の案。「人の番」の Issue に 1 つ */
export const splitProposal = (at: number): Row => [
  `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at)
   VALUES ('acme/app', 28, 'dec0de000028', 1, ?, 4, ?)`,
  JSON.stringify({
    children: [
      {
        key: "api",
        title: "feat: 通知の宛先を返す API を足す",
        ...splitWork("通知の宛先を読める"),
        risk: "risk:moderate",
        effort: "effort:low",
      },
      {
        key: "screen",
        title: "feat: 通知の宛先を選ぶ画面を足す",
        ...splitWork("通知の宛先を画面で選べる"),
        after: ["api"],
        risk: "risk:moderate",
        effort: "effort:medium",
      },
    ],
    rest: splitWork("古い宛先の設定を使わない"),
    covers: [
      { criterion: "通知の宛先を画面で選べる", by: ["api", "screen"] },
      { criterion: "古い設定が残らない", by: ["rest"] },
    ],
  }),
  at,
];
