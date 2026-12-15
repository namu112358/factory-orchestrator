/** Issue の番。ai: Routine が実装する・外: PR のレビューや CI を待つ・人: 人が決める・待ち: 関門の前で空きを待つ・終わり: マージされたか閉じた */
export type Turn = "ai" | "outside" | "human" | "waiting" | "done";

/**
 * AI の番で Routine に頼む仕事（台帳に持つ「次に起動する仕事」）。
 * refine: Issue の本文を着手できる形に整える（ラベル refine:auto で始まる）・implement: 実装する（今までの流れ）・
 * fix: PR の指摘と落ちた検査を直す（外の番で Pullfrog の合否か CI が失敗したとき）。
 * 前からある台帳の行は、implement として読む。
 */
export type Work = "refine" | "implement" | "fix";

/**
 * Routine に頼む仕事。implement: 実装（出し直しも同じ）・refine: Issue を整える（出し直しも同じ）・
 * fix: 指摘と落ちた検査の直し（出し直しも同じ）・rereview: レビューの起こし直し（外の番の期限切れ）。仕事を足すときは、ここと docs/jobs/ に手順のファイルを足す
 */
export type Job = Work | "rereview";

/** GitHub に写すラベル */
export type StatusLabel =
  | "status:ready"
  | "status:in-progress"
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
 * work: 待ちの番・AI の番で、関門を通ったとき（と期限切れの出し直し）に起動する仕事。人が status:ready を付けると implement に、
 *   refine:auto を付けると refine になる。refine の回が refined で終わると implement に替わる。外の番で指摘か CI の失敗を受けると fix になる。
 * fixes: 今の PR で起動した直し（fix）の回数。関門を通って新しく着手するときに 0 に戻す。上限（rules.ts の MAX_FIXES）を超えたら人の番にする。
 * passed: 外の番で、Pullfrog の合否（pullfrog-approval）が通り、Mergify のマージを待っているか。外の番を出るときに false に戻す。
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
  passed: boolean;
};

/** 指揮が受ける出来事。at は出来事の時刻（UNIX 時刻のミリ秒） */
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
  | { type: "review-changes"; at: number }
  | { type: "review-passed"; humanCheck: boolean; at: number }
  | { type: "blocked"; at: number }
  | { type: "merged"; at: number }
  | { type: "closed"; at: number };

/**
 * すること。fire: Routine の起動を頼む・label: GitHub のラベルを写す（外すのが先、付けるのが後）。
 * label の seq は、指揮が Issue ごとに付ける写しの番号（判定の関数は付けない）。受け手は、いちばん新しい写しだけを書く。
 */
export type Action =
  | { type: "fire"; issue: number; run: number; job: Job }
  | { type: "label"; issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq?: number };

/** 1 回の判定の答え。accepted が false なら状態は変わらず、することも無い（回を取る出来事では「取れない」） */
export type Step = { state: IssueState; actions: Action[]; accepted: boolean };
