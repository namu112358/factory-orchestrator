/** 見本の管理画面に入れる、分割の案（console-demo-data.ts） */
import type { Row } from "./console-demo-data.ts";

const work = (name: string) => ({
  goal: `${name}ようにする。`,
  tasks: [`${name}所を作る`],
  acceptance: [`${name}（テスト）`],
});
const child = (key: string, title: string, name: string) => ({
  key,
  title,
  ...work(name),
  risk: "risk:moderate",
  effort: "effort:low",
});

/** 認めるのを待つ分割の案。「人の番」の Issue に 1 つ */
export const splitProposal = (at: number): Row => [
  `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at)
   VALUES ('acme/app', 28, 'dec0de000028', 1, ?, 4, ?)`,
  JSON.stringify({
    children: [
      child("api", "feat: 通知の宛先を返す API を足す", "通知の宛先を読める"),
      { ...child("screen", "feat: 宛先を選ぶ画面を足す", "宛先を画面で選べる"), after: ["api"] },
    ],
    rest: work("古い宛先の設定を使わない"),
    covers: [
      { criterion: "通知の宛先を画面で選べる", by: ["api", "screen"] },
      { criterion: "古い設定が残らない", by: ["rest"] },
    ],
  }),
  at,
];
