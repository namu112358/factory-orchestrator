import * as v from "valibot";

import { finiteNumber, intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";

const DEPLOY_CHECKS = [
  "fire",
  "reconcile",
  "inbox",
  "label",
  "ready",
  "status",
  "comment",
  "people",
] as const;

export type DeployCheck = (typeof DEPLOY_CHECKS)[number];

const CHECK_TEXT: Record<DeployCheck, string> = {
  fire: "Claude の起動",
  reconcile: "毎時の突き合わせ（GitHub の読み取り）",
  inbox: "オーケストレーターにすぐ渡せなかった出来事",
  label: "GitHub への書き込み（ラベル）",
  ready: "GitHub への書き込み（PR を Ready にする）",
  status: "GitHub への書き込み（ステータス）",
  comment: "GitHub への書き込み（コメント）",
  people: "GitHub への書き込み（担当者とレビューの依頼）",
};

const SideSchema = record({ total: intAtLeast(0), bad: intAtLeast(0) });

const WorsenedSchema = record({
  check: v.picklist(DEPLOY_CHECKS),
  before: SideSchema,
  after: SideSchema,
});

export type Worsened = v.InferOutput<typeof WorsenedSchema>;

/** sha: 配った commit（分からなければ null）・baselineDays: 比べた、配る前の日数 */
export const DeployNoticeSchema = record({
  kind: v.literal("deploy"),
  id: nonEmptyText(),
  sha: v.nullable(nonEmptyText()),
  deployedAt: finiteNumber,
  baselineDays: finiteNumber,
  worsened: v.pipe(v.array(WorsenedSchema), v.minLength(1)),
});

export type DeployNotice = v.InferOutput<typeof DeployNoticeSchema>;

/** 戻してからもう 1 度同じ版を配っても、別の知らせにする */
export function deployNoticeId(version: string, deployedAt: number): string {
  return `deploy:${version}:${deployedAt}`;
}

const worsenedLine = ({ check, before, after }: Worsened, days: number): string =>
  check === "inbox"
    ? `• ${CHECK_TEXT[check]}: ${after.bad} 件（配る前の ${days} 日は ${before.bad} 件）`
    : `• ${CHECK_TEXT[check]}: ${after.total} 件のうち ${after.bad} 件が失敗` +
      `（配る前の ${days} 日は ${before.total} 件のうち ${before.bad} 件）`;

export function deployText(notice: DeployNotice): string {
  const iso = new Date(notice.deployedAt).toISOString();
  const seconds = Math.floor(notice.deployedAt / 1000);
  const sha = notice.sha === null ? "" : `・commit ${notice.sha.slice(0, 7)}`;
  return [
    `⚠️ Worker を配った後に、失敗が増えています（配った時刻 <!date^${seconds}^{date_num} {time}|${iso}>${sha}）`,
    ...notice.worsened.map((row) => worsenedLine(row, notice.baselineDays)),
    "GitHub や Claude の側の障害のこともあります。自動では戻しません。戻すときの手順: docs/runbooks/deploy.md の「戻す」",
  ].join("\n");
}
