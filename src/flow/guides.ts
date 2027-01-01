import approve from "../../docs/jobs/approve.md";
import assess from "../../docs/jobs/assess.md";
import classify from "../../docs/jobs/classify.md";
import consult from "../../docs/jobs/consult.md";
import decide from "../../docs/jobs/decide.md";
import delegate from "../../docs/jobs/delegate.md";
import doubt from "../../docs/jobs/doubt.md";
import explainerSample from "../../docs/jobs/explainer-sample.md";
import fix from "../../docs/jobs/fix.md";
import implement from "../../docs/jobs/implement.md";
import prereview from "../../docs/jobs/prereview.md";
import questions from "../../docs/jobs/questions.md";
import reassess from "../../docs/jobs/reassess.md";
import refine from "../../docs/jobs/refine.md";
import rereview from "../../docs/jobs/rereview.md";
import research from "../../docs/jobs/research.md";
import start from "../../docs/jobs/start.md";
import verify from "../../docs/jobs/verify.md";
import entry from "../../docs/routine/entry.md";
import threadConclusion from "../../docs/routine/thread-conclusion.md";
import threadJudge from "../../docs/routine/thread-judge.md";
import threadReview from "../../docs/routine/thread-review.md";

/**
 * 手順の文を Worker に束ねる。仕事をするリポジトリに docs/jobs/ が無くても、オーケストレーターが `/claim` の答えと相談の文で渡せるようにするため
 * （手順と、それを読む Worker のコードを同じ版で配る。対象のリポジトリに書ける人に、オーケストレーターの手順を変えさせない）
 */
export const JOB_GUIDES: Readonly<Record<string, string>> = {
  "approve.md": approve,
  "assess.md": assess,
  "classify.md": classify,
  "decide.md": decide,
  "delegate.md": delegate,
  "doubt.md": doubt,
  "explainer-sample.md": explainerSample,
  "fix.md": fix,
  "implement.md": implement,
  "prereview.md": prereview,
  "questions.md": questions,
  "reassess.md": reassess,
  "refine.md": refine,
  "rereview.md": rereview,
  "research.md": research,
  "start.md": start,
  "verify.md": verify,
};

export const CONSULT_GUIDE: string = consult;

/** `/claim` の前の手順。起動した Routine が `GET /entry/1` で取る */
export const ENTRY_GUIDE: string = entry;

/** 見立ての基準。Claude API でラベルを選ぶときにも、同じ文を渡す */
export const ASSESS_GUIDE: string = assess;

/** レビューのスレッドを判定する基準。判定用の Routine にも Claude API にも、同じ文を渡す */
export const THREAD_JUDGE_GUIDE: string = threadJudge;

/** その判定を、別の AI が見直すときの基準 */
export const THREAD_REVIEW_GUIDE: string = threadReview;

/** 見直した判定に、妥当だったかの結論を出す基準 */
export const THREAD_CONCLUSION_GUIDE: string = threadConclusion;
