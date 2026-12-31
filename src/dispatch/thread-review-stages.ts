import { THREAD_REVIEW_GUIDE } from "../flow/guides.ts";
import { readTool } from "./core/ask-reading.ts";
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
import { orUnread, type ReviewRun, textOf, threadReader } from "./thread-review-run.ts";
import {
  noteReviews,
  noteUnreadable,
  noteUnreviewed,
  openReviews,
  type ReviewTarget,
} from "./thread-review-store.ts";

/** 判定の見直しの、頼みの種類ごとに違う所。頼む・Routine か Claude API に聞く・受け直す所は同じ */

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
  const found = await readAll(
    await openReviews(env, { batch, now: d.now() }),
    (target) => orUnread(textOf(ask, target, threadReader(ask, target.thread)), last),
    (ids) => noteUnreadable(env, { batch, now: d.now() }, ids),
  );
  if (found.length === 0) return null;
  return {
    material: reviewMaterial(found.map(({ shown }) => shown)),
    seen: found.map(({ target: { id, sha } }) => ({ id, sha })),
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
};
