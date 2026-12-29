import { ownedPaths } from "./core/codeowners.ts";
import {
  pathsOf,
  RISK_CRITERIA_PATH,
  type RiskMaterial,
  type TargetPull,
  targetPullOf,
  tooLarge,
  type Verdict,
  withoutPurpose,
} from "./core/pull-risk.ts";
import { codeownersAt, type RiskReader, ruleFile } from "./pull-risk-read.ts";

/** 危なさを判定する PR と、その材料。Claude API に聞くときも、Routine にさせるときも、ここで読む */

type Issues = RiskMaterial["issues"];

/** 読ませずに決まったか、読んで決めるための材料 */
export type Read =
  | { verdict: Verdict }
  | { material: RiskMaterial; codeowners: string; owned: string[] };

const unreadVerdict = (pull: TargetPull, diff: string | null, issues: Issues): Verdict | null =>
  tooLarge(pull.changedFiles, diff) ?? withoutPurpose(pull.body, issues);

export async function readPull(reader: RiskReader, pull: TargetPull): Promise<Read> {
  const many = tooLarge(pull.changedFiles, "");
  if (many !== null) return { verdict: many };
  const [files, diff, issues, codeowners] = await Promise.all([
    reader.files(pull.number),
    reader.diff(pull.number),
    reader.issues(pull.body),
    codeownersAt(reader, pull),
  ]);
  const unread = unreadVerdict(pull, diff, issues);
  if (unread !== null) return { verdict: unread };
  const { number, title, body } = pull;
  return {
    material: { pull: { number, title, body }, issues, files, diff: diff ?? "" },
    codeowners,
    owned: ownedPaths(codeowners, pathsOf(files)),
  };
}

export type Target = { pull: TargetPull; criteria: string };

/** 判定する PR と、その基準。基準のファイルが無ければ null */
export async function targetOf(
  reader: RiskReader,
  { pr, sha }: { pr: number; sha: string },
  base: string,
): Promise<Target | null> {
  const pull = targetPullOf(await reader.pull(pr), { sha, into: base });
  const criteria = pull && (await ruleFile(reader, pull, RISK_CRITERIA_PATH));
  return pull === null || criteria === null ? null : { pull, criteria };
}
