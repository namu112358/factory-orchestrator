/**
 * AI の回の PR に残る、返信の無い指摘を GitHub から読む（選び方は core/findings.ts）。読めなければ「不明」（null）にし、見直しは止めない
 */
import type { Naming } from "../repository/core/naming.ts";
import { needsFindingsRead } from "./core/findings-read.ts";
import {
  bodyFindingsOf,
  bodyLoginsToAsk,
  bodyRepliesOf,
  threadLoginsToAsk,
  unansweredBodies,
  type UnansweredFindings,
  unansweredFindings,
  unansweredThreads,
} from "./core/findings.ts";
import type { Observed, ObservedPull, Reads } from "./core/observe.ts";
import {
  refusalTypeOf,
  REVIEW_THREADS_QUERY,
  type ReviewThread,
  threadsPageOf,
} from "./core/review-threads.ts";
import { readAllRows } from "./read-rows.ts";
import type { RepositoryClient } from "./repository-client.ts";

type Reading = { reader: RepositoryClient; count: { calls: number } };

type Judge = {
  naming: Naming;
  /** 答えは observe.ts の WriterAnswer */
  isWriter?: ((login: string) => Promise<{ writer: boolean | null; asked: boolean }>) | undefined;
};

/** 不明にする理由（見直しの記録に残る） */
class Unknown extends Error {}

/** 上限と権限の不足を、形の違いと見分けられるよう、GitHub が付けた誤りの種類を足す */
function threadsUnread(answer: unknown): Unknown {
  const type = refusalTypeOf(answer);
  const reason = "スレッドの答えを読めません";
  return new Unknown(type === null ? reason : `${reason}: ${type}`);
}

/** スレッドの 1 ページ。読めないものや、ほかの commit のものが混ざれば不明 */
function wholePageOf(answer: unknown, headSha: string) {
  const page = threadsPageOf(answer);
  if (page === null) throw threadsUnread(answer);
  if (page.headSha !== headSha) throw new Unknown("読む間に頭の commit が替わりました");
  if (page.unreadable > 0) throw new Unknown("最後まで読めないスレッドがあります");
  return page;
}

/** 未解決のスレッドの全部。欠けがあれば不明（どれに返信が無いかを言い切れない） */
async function readThreads(
  { number, headSha }: Pick<ObservedPull, "number" | "headSha">,
  { client, repo: { owner, repo: name } }: RepositoryClient,
): Promise<ReviewThread[]> {
  const threads: ReviewThread[] = [];
  let after: string | null = null;
  do {
    const variables = { owner, name, number, after };
    const { data } = await client.request("POST /graphql", {
      query: REVIEW_THREADS_QUERY,
      variables,
    });
    const page = wholePageOf(data, headSha);
    threads.push(...page.threads);
    after = page.next;
  } while (after !== null);
  return threads;
}

const readReviews = (number: number, { client, repo }: RepositoryClient): Promise<unknown[]> =>
  readAllRows("reviews", async (query) => {
    const route = "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews";
    const { data, headers } = await client.request(route, {
      ...repo,
      pull_number: number,
      ...query,
    });
    return { rows: data, link: headers.link };
  });

/** since より後に書いたか書き換えた、PR のコメント */
const readComments = (
  number: number,
  since: number,
  { client, repo }: RepositoryClient,
): Promise<unknown[]> =>
  readAllRows("comments", async (query) => {
    const { data, headers } = await client.request(
      "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
      { ...repo, issue_number: number, since: new Date(since).toISOString(), ...query },
    );
    return { rows: data, link: headers.link };
  });

/** 本文の指摘への返信。指摘が無ければ読まない */
async function readReplies(
  number: number,
  bodies: readonly { at: number }[],
  reader: RepositoryClient,
) {
  if (bodies.length === 0) return [];
  const since = Math.min(...bodies.map((b) => b.at));
  const replies = bodyRepliesOf(await readComments(number, since, reader));
  if (replies === null) throw new Unknown("コメントの答えを読めません");
  return replies;
}

/** 書き込みの権限がある人。1 人でも聞けなければ不明（権限のある人の指摘や返信を、無いものと読まない） */
async function writersAmong(
  logins: readonly string[],
  { isWriter }: Judge,
  { count }: Reading,
): Promise<Set<string>> {
  const writers = new Set<string>();
  for (const login of new Set(logins)) {
    const { writer, asked } = (await isWriter?.(login)) ?? { writer: null, asked: false };
    if (asked) count.calls++;
    if (writer === null) throw new Unknown("書き込みの権限を聞けません");
    if (writer) writers.add(login);
  }
  return writers;
}

/** reviews: もう読んだレビューの全部。次のページがあれば null（最後まで読み直す） */
type Target = Pick<ObservedPull, "number" | "headSha"> & { reviews: unknown };

async function readUnanswered(target: Target, judge: Judge, reading: Reading) {
  const { reader } = reading;
  const bodies = bodyFindingsOf(target.reviews ?? (await readReviews(target.number, reader)));
  if (bodies === null) throw new Unknown("レビューの答えを読めません");
  const threads = await readThreads(target, reader);
  const replies = await readReplies(target.number, bodies, reader);
  const logins = [...threadLoginsToAsk(threads), ...bodyLoginsToAsk([...bodies, ...replies])];
  const writers = await writersAmong(logins, judge, reading);
  return unansweredFindings([
    ...unansweredThreads(threads, writers, judge.naming),
    ...unansweredBodies(bodies, replies, writers),
  ]);
}

type Seen = { observed: Observed; detail: string | null };

/** moreReviews: reads のレビューに次のページがある。aiPull: AI の回が作った PR か */
type Around = Judge & {
  reads: Reads;
  moreReviews: boolean;
  aiPull?: ((pr: number) => boolean) | undefined;
};

/** 不明にした理由を、見直しの detail に足したもの */
function detailWith(detail: string | null, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  const note = `返信の無い指摘は不明です（${reason}）`;
  return detail === null ? note : `${detail}。${note}`;
}

/** 読む PR（needsFindingsRead）なら、今の姿に、返信の無い指摘を足す。読めなければ不明にし、理由を detail に足す */
export async function withFindings(seen: Seen, around: Around, reading: Reading): Promise<Seen> {
  const { observed, detail } = seen;
  const { pull } = observed;
  const { reads, naming, moreReviews } = around;
  if (pull === null || !needsFindingsRead(reads, pull, naming, around.aiPull)) return seen;
  const put = (findings: UnansweredFindings | null) => ({
    ...observed,
    pull: { ...pull, findings },
  });
  try {
    const target = { ...pull, reviews: moreReviews ? null : reads.reviews };
    return { observed: put(await readUnanswered(target, around, reading)), detail };
  } catch (error) {
    return { observed: put(null), detail: detailWith(detail, error) };
  }
}
