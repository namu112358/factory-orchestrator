import { limitOf } from "../flow/core/limits.ts";
import { dependentsOf } from "../github/core/dependents.ts";
import type { GithubReader } from "../github/reader.ts";
import type { IssueLinks } from "./core/issue-links.ts";
import { stopsReading } from "./findings.ts";

/** 1 回の突き合わせで、リポジトリごとに前提の番号を読む Issue の数の上限（1 件で 1 回読む） */
export const MAX_BLOCKER_READS = limitOf("blocker-reads");

type Read = { issues: number[] | null; stops: boolean };

/** 開いている、同じリポジトリの前提の番号。読めないか、答えが一覧の形でなければ null */
async function readBlockers(reader: GithubReader, issue: number): Promise<Read> {
  const { owner, repo } = reader.repository;
  try {
    const { data } = await reader.client.request(
      "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by",
      { owner, repo, issue_number: issue, per_page: 100 },
    );
    // 逆向きの一覧（blocking）と、行の形が同じ
    const found = dependentsOf(data, `${owner}/${repo}`);
    return { issues: found?.issues ?? null, stops: false };
  } catch (error) {
    console.warn("前提の番号を読めませんでした", issue, error);
    return { issues: null, stops: stopsReading(error) };
  }
}

/** 読みの残りか、外への呼び出しを使い切ったら、そこで止める */
async function readEach(
  reader: GithubReader,
  waiting: readonly number[],
): Promise<Map<number, number[]>> {
  const found = new Map<number, number[]>();
  for (const issue of waiting) {
    const { issues, stops } = await readBlockers(reader, issue);
    if (stops) break;
    if (issues !== null) found.set(issue, issues);
  }
  return found;
}

const isWaiting = ({ blockers }: IssueLinks): boolean => blockers !== null && blockers.count > 0;

/**
 * 前提が 1 件以上の Issue に、前提の番号を足す。件数が同じでも相手は入れ替わるので、前の控えは使い回さず毎回読む。
 * 読めなかった分と上限を超えた分は、番号が分からない（null）のまま残し、例外は投げない（突き合わせと控えを止めない）
 */
export async function withBlockers(
  reader: GithubReader,
  links: readonly IssueLinks[],
): Promise<IssueLinks[]> {
  const waiting = links.filter(isWaiting).map(({ issue }) => issue);
  const newest = waiting.toSorted((a, b) => b - a).slice(0, MAX_BLOCKER_READS);
  const found = await readEach(reader, newest);
  return links.map((link) => {
    const issues = found.get(link.issue);
    if (link.blockers === null || issues === undefined) return link;
    return { ...link, blockers: { ...link.blockers, issues } };
  });
}
