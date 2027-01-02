/** 分割の記録に、分割で作った子として載っているか（docs/design/director.md の「見立ての確定」） */
import { repositoryOf } from "../repository/repository.ts";

/** 読めなければ投げる（呼び手が、確かめられないものとして標準の上限で見る） */
export async function splitRecorded(env: Env, issue: number): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS found FROM issue_split_children WHERE repository = ? AND child = ? LIMIT 1",
  )
    .bind(repositoryOf(env), issue)
    .first();
  return row !== null;
}
