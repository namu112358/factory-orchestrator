/** Issue の番。ai: Routine が実装する・外: PR のレビューや CI を待つ・人: 人が決める・待ち: 関門の前で空きを待つ・終わり: マージされたか閉じた */
export type Turn = "ai" | "outside" | "human" | "waiting" | "done";

/**
 * AI の番で Routine に頼む仕事（台帳に持つ「次に起動する仕事」）。
 * refine: Issue の本文を着手できる形にする（リファインメント）（ラベル refine で始まる）・implement: 実装する（今までの流れ）・
 * fix: PR の指摘と落ちた検査を直す（外の番で Pullfrog の合否か CI が失敗したとき）。
 * 前からある台帳の行は、implement として読む。
 */
export type Work = "refine" | "implement" | "fix";

/**
 * Routine に頼む仕事。implement: 実装（出し直しも同じ）・refine: Issue のリファインメント（出し直しも同じ）・
 * fix: 指摘と落ちた検査の直し（出し直しも同じ）・rereview: レビューの起こし直し（外の番の期限切れ）。仕事を足すときは、ここと docs/jobs/ に手順のファイルを足す
 */
export type Job = Work | "rereview";

/**
 * 指揮が GitHub に写す・外すラベル（Issue #66 の組。core/labels.ts）。
 * 旧ラベル（refine:auto・status:blocked-question・status:needs-human）は、外すときと、突き合わせで新しいラベルに写すときだけ使う（付けない）
 */
export type StatusLabel =
  | "refine"
  | "status:ready"
  | "status:in-progress"
  | "implement:auto"
  | "implement:interactive"
  | "needs:answer"
  | "needs:help"
  | "refine:auto"
  | "status:blocked-question"
  | "status:needs-human";

/**
 * Issue ごとの状態。保存しやすいよう、素の値だけで持つ。時刻は UNIX 時刻のミリ秒。
 * deadline: 期限（無ければ null）。人の番で期限があるのは、前の決まり（#51 より前）で作った直し待ちの行だけ（今の決まりは作らない）。
 * expired: 続いた「着手しない」期限切れの回数（着手までの期限・外の番の期限）。回を取ったとき・出来事で番が移ったときに 0 に戻す。
 * stalled: 続いた「着手した後に黙った」期限切れの回数（AI の番で回を取った後の期限）。回を取っても 0 に戻さず、番が移ったときだけ戻す
 *   （取る → 黙る → 出し直し → 取る → 黙る、の輪を 2 回で止めるため）。
 * run: 回の番号。関門を通るたびと、期限切れで出し直すたびに 1 つ上がる。
 * claimed: AI の番で、Routine がその回を取ったか。
 * waitingSince: 待ちの番になった時刻（待ちの番でなければ null）。
 * work: 待ちの番・AI の番で、関門を通ったとき（と期限切れの出し直し）に起動する仕事。着手の合図（status:ready と implement:auto）が
 *   そろうと implement に、refine を付けると refine になる。refine の回が refined で終わると implement に替わる。外の番で指摘か CI の失敗を
 *   受けると fix になる。人の番では「前の仕事」（人が needs:* を外したときに戻す待ち）を表す。外の番から人の番にしたときは fix
 *   （今ある PR の直し）にする。PR が閉じたときだけ implement（新しい PR を作る）。
 * fixes: 今の PR で起動した直し（fix）の回数。関門を通って新しく着手するときに 0 に戻す。上限（rules.ts の MAX_FIXES）を超えたら人の番にする。
 * ciSha・reviewSha: 外の番で、CI のチェック（check）・Pullfrog の合否（pullfrog-approval）が成功した PR の頭の commit（無ければ null）。
 *   両方が同じ commit になったら、PR を Ready にする（draft を外す）。PR ができた・直しを起動した・直し終えたときに null に戻す。
 * passed: 外の番で、PR の頭の commit で両方が通り、Ready にして人の Approve（とその後の Mergify のマージ）を待っているか（Approve 待ち。
 *   Issue #122）。Approve 待ちは期限を持たない（人の番にしない）。外の番を出るときに false に戻す。
 * expiredHuman: 人の番で、係が期限切れで人の番にした（needs:help を写した）か（Issue #122）。この間に PR の頭の commit で
 *   両方のチェックが通ったら、人がラベルを外さなくても、係が needs:help を外して Approve 待ちに進める。人が付けた needs:*・
 *   Routine が blocked で回した人の番・ほかの理由の人の番では false。人の番を出るとき・人が needs:* を付けたときに false に戻す。
 */
export type IssueState = {
  issue: number;
  turn: Turn;
  deadline: number | null;
  expired: number;
  stalled: number;
  run: number;
  claimed: boolean;
  waitingSince: number | null;
  work: Work;
  fixes: number;
  ciSha: string | null;
  reviewSha: string | null;
  passed: boolean;
  expiredHuman: boolean;
};

/** チェックが付いた PR と、そのチェックの commit（PR の頭と同じと確かめたもの） */
export type PrHead = { pr: number; sha: string };

/**
 * 指揮が受ける出来事。at は出来事の時刻（UNIX 時刻のミリ秒）。
 * check-halted: CI か Pullfrog の合否のチェックが、取り消し（cancelled）か人の承認待ち（action_required）で終わった。
 * pr-closed: PR がマージされずに閉じた。
 * ready-failed: 指揮が頼んだ「PR を Ready にする」書き込みを、受け手があきらめた（sha は頼んだ PR の頭の commit）。
 * hold: 人が人の番のラベル（needs:help）を付けた。待ちの番・まだ取られていない回を、人の番に戻す（ラベルは写さない）。
 * resume: 人が人の番のラベル（needs:answer・needs:help）を外し、もう残っていない。前の仕事の待ちに戻す。
 *   auto: implement:auto があり implement:interactive が無いか・ready: status:ready があるか（どちらも外した後のラベルで読む）。
 * touch: 番に関係のないラベルが付いた・外れた。番の状態は動かさず、見直しの合図にだけ使う（plan の指揮。Issue #188）。
 */
export type TurnEvent =
  | { type: "ready"; at: number }
  | { type: "unready"; at: number }
  | { type: "refine"; at: number }
  | { type: "unrefine"; at: number }
  | { type: "claim"; run: number; at: number }
  | { type: "heartbeat"; run: number; at: number }
  | { type: "pr-opened"; at: number }
  | { type: "pr-ready"; at: number }
  | { type: "ci-failed"; at: number }
  | { type: "ci-passed"; head: PrHead; at: number }
  | { type: "review-changes"; at: number }
  | { type: "review-passed"; humanCheck: boolean; head?: PrHead; at: number }
  | { type: "check-halted"; at: number }
  | { type: "pr-closed"; at: number }
  | { type: "ready-failed"; sha: string; at: number }
  | { type: "blocked"; at: number }
  | { type: "hold"; at: number }
  | { type: "resume"; auto: boolean; ready: boolean; at: number }
  | { type: "merged"; at: number }
  | { type: "closed"; at: number }
  | { type: "touch"; at: number };

/**
 * すること。fire: Routine の起動を頼む・label: GitHub のラベルを写す（付けるのが先、外すのが後）・
 * ready: draft の PR を Ready for Review にする（PR の頭が sha のときだけ。受け手が確かめる）。
 * label の seq は、指揮が Issue ごとに付ける写しの番号（判定の関数は付けない）。受け手は、いちばん新しい写しだけを書く。
 */
export type Action =
  | { type: "fire"; issue: number; run: number; job: Job }
  | { type: "label"; issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq?: number }
  | { type: "ready"; issue: number; pr: number; sha: string }
  /** Issue のステータスを name にする（plan のときで、PLAN_WRITE_STATUS が "1" のときだけ。Issue #136。今の決まりは出さない） */
  | { type: "status"; issue: number; name: string };

/** 1 回の判定の答え。accepted が false なら状態は変わらず、することも無い（回を取る出来事では「取れない」） */
export type Step = { state: IssueState; actions: Action[]; accepted: boolean };
