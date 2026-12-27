import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { read, text } from "../../github/core/schema.ts";

const markerOf = (sha: string): string => `<!-- factory:trunk-auto-merge ${sha} -->`;

/** Trunk は、合図の後ろに文があっても受ける（試しのリポジトリで確かめた） */
export const enqueueComment = (sha: string): string =>
  `/trunk merge\n\nマージの決まりと \`auto_merge_conditions\` を満たしたので、Trunk Auto Merge が、列に入れるよう頼みました。\n\n${markerOf(sha)}`;

const commentShape = record({
  body: text,
  performed_via_github_app: v.nullable(record({ id: v.number() })),
});

/**
 * この頭の commit で、もう頼んだか。人が列から外した・列のテストで落ちた PR を、同じ commit のまま入れ直さないため。
 * ほかの人が印を書いて止められないように、この App のコメントだけを数える
 */
export const alreadyAsked = (
  comments: readonly unknown[],
  appId: string | undefined,
  sha: string,
): boolean =>
  comments.some((json) => {
    const comment = read(commentShape, json);
    const mine = String(comment?.performed_via_github_app?.id) === appId;
    return mine && comment?.body?.includes(markerOf(sha)) === true;
  });

const pullShape = record({ state: text, draft: v.boolean(), head: record({ sha: text }) });

/** 合図は commit でなく PR に効くので、判定した commit のまま、開いているかを書く直前に確かめる */
export const stillAt = (json: unknown, sha: string): boolean => {
  const pull = read(pullShape, json);
  return pull?.state === "open" && !pull.draft && pull.head.sha === sha;
};
