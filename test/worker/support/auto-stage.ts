/** 「レビューする対象」の段で自動の進み方が変わるテストの、設定と書き手 */
import { Factory } from "./factory.ts";
import { label } from "./plan-flow.ts";

export const MEMBER = { login: "member", association: "MEMBER" };
export const STRANGER = { login: "stranger", association: "NONE" };

/** 台帳の行を重ねた後の環境変数。directorName は、行があることの印 */
export const WIDE = { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "9", directorName: "main" };
export const STANDARD = { ...WIDE, MERGE_MODE: "behavior" };

export async function factory(vars: Record<string, string>): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = vars;
  return f;
}

export async function opened(f: Factory, issue: number, author = MEMBER, labels: string[] = []) {
  f.github.authors.set(issue, author);
  await label(f, issue, labels);
  await f.settle();
}
