import * as v from "valibot";

import { jstMinute } from "../../flow/core/jst-day.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { read, text } from "../../github/core/schema.ts";

/** 承認した方針を Issue に書く控え（docs/design/console.md の「方針の案」） */
export type PolicyApproval = {
  id: string;
  issue: number;
  text: string;
  approved_by: string;
  approved_at: number;
  expires_at: number;
};

/** `routines-metrics:` で始めるのは、自動コメントと読ませて、答え待ちの Issue への答えと数えさせないため（github/core/schema.ts） */
const markerOf = (id: string): string => `<!-- routines-metrics:policy-approval id=${id} -->`;

/** GitHub のコメントの上限（65,536 字）から、前後の文の分を引いた、囲みも含めた長さ */
const MAX_QUOTED = 64_000;

/** 承認した文は、隠しコメントも見え、人の名前で知らせが飛ばないように、囲みの中にそのまま出す */
function quoted(given: string): string {
  const runs = given.match(/`+/gu) ?? [];
  const fence = "`".repeat(runs.reduce((most, run) => Math.max(most, run.length), 2) + 1);
  return `${fence}markdown\n${given}\n${fence}`;
}

/** 文の中の「`」が長く続くほど囲みも伸びるので、囲んだ長さで比べて、収まるまで 1 割ずつ切る */
function fitting(given: string): string {
  let kept = given;
  while (quoted(kept).length > MAX_QUOTED) kept = kept.slice(0, Math.floor(kept.length * 0.9));
  return kept.toWellFormed();
}

export function policyComment(approval: PolicyApproval): string {
  const { id, text: whole } = approval;
  const kept = fitting(whole);
  return [
    markerOf(id),
    "",
    "この Issue の方針が、管理画面で承認されました。",
    "",
    `- 承認の ID: \`${id}\``,
    `- 承認した人: \`${approval.approved_by}\``,
    `- 期限: ${jstMinute(approval.expires_at)}（日本時間）`,
    "",
    kept.length < whole.length ? "承認した文（長いので、途中までです）:" : "承認した文:",
    "",
    quoted(kept),
    "",
    "このコメントは控えです。承認の元は管理画面の記録で、ここを書き換えても承認は変わりません。取り消しは、ここには出ません。",
  ].join("\n");
}

const commentShape = record({
  id: positiveInt,
  body: text,
  performed_via_github_app: v.nullish(record({ id: v.number() })),
});

/** 書いた答えの、コメントの番号。読めなければ null */
export const writtenId = (json: unknown): number | null => read(commentShape, json)?.id ?? null;

/** 前に書いて、答えを失ったコメントの番号。印はだれでも写せるので、この App のコメントだけを数える */
export function writtenBefore(
  comments: readonly unknown[],
  appId: string | undefined,
  id: string,
): number | null {
  const found = comments
    .map((json) => read(commentShape, json))
    .find(
      (comment) =>
        String(comment?.performed_via_github_app?.id) === appId &&
        comment?.body?.startsWith(markerOf(id)) === true,
    );
  return found?.id ?? null;
}
