import { THREAD_CONCLUSION_GUIDE, THREAD_REVIEW_GUIDE } from "../flow/guides.ts";
import { namingOf } from "../repository/naming.ts";
import { readTool } from "./core/ask-reading.ts";
import {
  type Changes,
  CHANGES_PAGE,
  changesOf,
  joinedChanges,
  pushedChanges,
  pushedOf,
  UNREAD_CHANGES,
} from "./core/later-changes.ts";
import {
  CONCLUSION_ANSWER_SCHEMA,
  CONCLUSION_READ_PATH,
  conclusionAnswers,
  conclusionInstructions,
  conclusionMaterial,
  conclusionRoutineGuide,
  type ConclusionText,
  judgeShown,
  reopenedOf,
} from "./core/thread-conclusion.ts";
import {
  REVIEW_ANSWER_SCHEMA,
  REVIEW_READ_PATH,
  reviewAnswers,
  type Reviewed,
  reviewInstructions,
  reviewMaterial,
  reviewRoutineGuide,
  type SeenReview,
  type ThreadReviewRequest,
} from "./core/thread-review.ts";
import {
  type ConclusionTarget,
  fatesOf,
  noteConclusions,
  noteUnconcluded,
  noteUnreadableConclusions,
  openConclusions,
} from "./thread-conclusion-store.ts";
import { orUnread, type ReviewRun, textOf, threadReader } from "./thread-review-run.ts";
import {
  noteReviews,
  noteUnreadable,
  noteUnreviewed,
  openReviews,
  type ReviewTarget,
} from "./thread-review-store.ts";

/** 判定の見直しの 2 つの段の、違う所。頼む・Routine か Claude API に聞く・受け直す所は同じ */

/** material: AI に見せる材料・seen: 答えを受けるのに要るもの（文は入れない） */
type Opened = { material: object; seen: SeenReview[] };

type Stage = {
  /** まだ答えの無いものの材料。無ければ null。last: もう受け直せない */
  open: (run: ReviewRun, last: boolean) => Promise<Opened | null>;
  instructions: string;
  routineGuide: string;
  schema: Record<string, unknown>;
  tool: ReturnType<typeof readTool>;
  answers: (answer: unknown, seen: readonly SeenReview[]) => Reviewed[];
  note: typeof noteReviews;
  noteFailure: typeof noteUnreviewed;
};

/** 読み直せないものは、AI に聞かずに終える */
async function readAll<T extends ReviewTarget, S>(
  targets: readonly T[],
  read: (target: T) => Promise<S | null>,
  noteUnread: (ids: number[]) => Promise<void>,
): Promise<{ target: T; shown: S }[]> {
  const found: { target: T; shown: S }[] = [];
  const unread: number[] = [];
  for (const target of targets) {
    const shown = await read(target);
    if (shown === null) unread.push(target.id);
    else found.push({ target, shown });
  }
  await noteUnread(unread);
  return found;
}

async function openReview(
  { env, d, ask, batch }: ReviewRun,
  last: boolean,
): Promise<Opened | null> {
  const at = { batch, now: d.now() };
  const found = await readAll(
    await openReviews(env, at),
    (target) => orUnread(textOf(ask, target, threadReader(ask, target.thread)), last),
    (ids) => noteUnreadable(env, at, ids),
  );
  if (found.length === 0) return null;
  return {
    material: reviewMaterial(found.map(({ shown }) => shown)),
    seen: found.map(({ target: { id, sha } }) => ({ id, sha })),
  };
}

const NO_CHANGES: Changes = { state: "none", commits: [] };

/** 1 件に 1 回だけ読む（外への呼び出しの数に、上限がある）。差分は、AI が要るものだけを読む */
async function changesInBase({ env, ask }: ReviewRun, target: ConclusionTarget) {
  return changesOf(
    await ask("GET /repos/{owner}/{repo}/commits", {
      sha: namingOf(env).baseBranch,
      path: target.kept.path,
      since: new Date(target.judgedAt).toISOString(),
      per_page: CHANGES_PAGE,
    }),
  );
}

/** 土台の一覧には出ない、マージ前の PR に足された変更。fork の PR も読めるよう、ブランチでなく PR の ref で引く */
async function changesInPull(ask: ReviewRun["ask"], { sha, pull, kept }: ConclusionTarget) {
  if (pull.merged) return NO_CHANGES;
  const head = `refs/pull/${pull.number}/head`;
  const compared = await ask("GET /repos/{owner}/{repo}/compare/{basehead}", {
    basehead: `${sha}...${head}`,
  });
  const pushed = pushedOf(compared);
  if (pushed === null) return UNREAD_CHANGES;
  if (pushed.shas.size === 0) return NO_CHANGES;
  const params = { sha: head, path: kept.path, per_page: CHANGES_PAGE };
  return pushedChanges(pushed, await ask("GET /repos/{owner}/{repo}/commits", params));
}

/** 後の出来事は、読めなくても「読めなかった」と見せて続ける。null: 判定したときの文が分からない */
async function conclusionText(
  run: ReviewRun,
  target: ConclusionTarget,
  last: boolean,
): Promise<ConclusionText | null> {
  const { env, ask } = run;
  const found = await orUnread(threadReader(ask, target.thread)(), last);
  const text = await orUnread(
    textOf(ask, target, () => Promise.resolve(found ?? "gone")),
    last,
  );
  if (text === null) return null;
  const now = found === "gone" ? null : found;
  const { closed, review, closing, pull } = target;
  const inBase = (await orUnread(changesInBase(run, target), last)) ?? UNREAD_CHANGES;
  const inPull = (await orUnread(changesInPull(ask, target), last)) ?? UNREAD_CHANGES;
  const changes = joinedChanges(inBase, inPull);
  return {
    text,
    closed,
    judge: judgeShown(target.judge, closing, now),
    review,
    reopened: reopenedOf(closing, now),
    pull,
    changes,
    pushed: new Set(inPull.commits.map(({ sha }) => sha)),
    fates: await fatesOf(
      env,
      changes.commits.map(({ sha }) => sha),
    ),
  };
}

async function openConclusion(run: ReviewRun, last: boolean): Promise<Opened | null> {
  const { env, d, batch } = run;
  const at = { batch, now: d.now() };
  const found = await readAll(
    await openConclusions(env, at),
    (target) => conclusionText(run, target, last),
    (ids) => noteUnreadableConclusions(env, at, ids),
  );
  if (found.length === 0) return null;
  return {
    material: conclusionMaterial(found.map(({ shown }) => shown)),
    seen: found.map(({ target: { id, sha }, shown }) => ({
      id,
      sha,
      later: shown.changes.commits.map((commit) => commit.sha),
    })),
  };
}

export const STAGES: Record<ThreadReviewRequest["kind"], Stage> = {
  "thread-review": {
    open: openReview,
    instructions: reviewInstructions(THREAD_REVIEW_GUIDE),
    routineGuide: reviewRoutineGuide(THREAD_REVIEW_GUIDE),
    schema: REVIEW_ANSWER_SCHEMA,
    tool: readTool("スレッドを判定したときの commit の", REVIEW_READ_PATH),
    answers: reviewAnswers,
    note: noteReviews,
    noteFailure: noteUnreviewed,
  },
  "thread-conclusion": {
    open: openConclusion,
    instructions: conclusionInstructions(THREAD_CONCLUSION_GUIDE),
    routineGuide: conclusionRoutineGuide(THREAD_CONCLUSION_GUIDE),
    schema: CONCLUSION_ANSWER_SCHEMA,
    tool: readTool("判定したときの commit の中身か、後の変更の差分の", CONCLUSION_READ_PATH),
    answers: conclusionAnswers,
    note: noteConclusions,
    noteFailure: noteUnconcluded,
  },
};
