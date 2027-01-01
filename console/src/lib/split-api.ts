import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

const workSchema = v.object({
  goal: v.string(),
  tasks: v.array(v.string()),
  acceptance: v.array(v.string()),
});
export type SplitWork = v.InferOutput<typeof workSchema>;

const splitSchema = v.object({
  issue: v.number(),
  /** 控えに無い Issue では null */
  title: v.nullable(v.string()),
  /** 案の番号 */
  plan: v.string(),
  /** building: 認めた後、分け終えるまで。stopped: 作っている途中で止まった（認めると続きから作る） */
  stage: v.picklist(["waiting", "building", "stopped"]),
  proposed_at: v.number(),
  children: v.array(
    v.object({
      ...workSchema.entries,
      key: v.string(),
      title: v.string(),
      /** 先に終わる必要のある子の key */
      after: v.array(v.string()),
      risk: v.string(),
      effort: v.string(),
    }),
  ),
  /** 元の Issue に残す仕事。無ければ、元の Issue は Epic になる */
  rest: v.nullable(workSchema),
  /** 元の受入条件を、どの子（rest なら元の Issue）が満たすか */
  covers: v.array(v.object({ criterion: v.string(), by: v.array(v.string()) })),
});
export type Split = v.InferOutput<typeof splitSchema>;

const splitsSchema = v.object({
  repositories: v.array(v.object({ repository: v.string(), splits: v.array(splitSchema) })),
});
type Splits = v.InferOutput<typeof splitsSchema>;

/** 子は本体の Worker が後から作るので、分けている間だけ読み直す。分け終えた案は、一覧から消える */
const BUILDING_READ_MS = 3000;
const isBuilding = (all: Splits | undefined): boolean =>
  all?.repositories.some((r) => r.splits.some((s) => s.stage === "building")) ?? false;

export const splitsOf = (all: Splits | undefined, repository: string): readonly Split[] =>
  all?.repositories.find((r) => r.repository === repository)?.splits ?? [];

export const splitsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "splits"],
    queryFn: async () => v.parse(splitsSchema, await request(accountPath(account, "splits"))),
    refetchInterval: ({ state }) => (isBuilding(state.data) ? BUILDING_READ_MS : false),
  });

type SplitRequest = { repository: string; issue: number; plan: string };

const approvedSchema = v.object({ stage: v.picklist(["building", "finished"]) });

/** plan は、画面に出ていた案の番号。今の案と違えば 409 */
export const approveSplit = async (account: string, body: SplitRequest) =>
  v.parse(approvedSchema, await request(accountPath(account, "splits"), { method: "POST", body }));

/** 認めた直後の一覧。読み直しに失敗しても、もう一度押せる姿に戻さない */
export const withBuilding = (all: Splits, asked: SplitRequest): Splits => ({
  repositories: all.repositories.map((r) => ({
    ...r,
    splits: r.splits.map((s) =>
      r.repository === asked.repository && s.issue === asked.issue && s.plan === asked.plan
        ? { ...s, stage: "building" as const }
        : s,
    ),
  })),
});
