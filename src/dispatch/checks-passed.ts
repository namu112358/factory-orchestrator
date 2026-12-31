/** 人の Approve のほかに、付いたチェックが全部通ったかを、App の名前でチェックに書く頼みの受け手（積むのは毎時の突き合わせ） */
import { isShadow } from "../director/contract.ts";
import { CHECKS_PASSED_NAME } from "../flow/core/rules.ts";
import {
  type ChecksPassedRequest,
  checksPassedRun,
  headsToMark,
  openChecks,
  type Passed,
  UNREAD,
} from "../github/core/checks-passed.ts";
import { readHeadChecks } from "../github/observe.ts";
import { openPulls } from "../github/pull-verdict.ts";
import { namingOf } from "../repository/naming.ts";
import { directorOf } from "../repository/scope.ts";
import { settleWork } from "./app-github.ts";
import type { Deps } from "./deps.ts";
import { askEach, type CommitCheck, githubFor, settle } from "./merge-protections.ts";

const marks: CommitCheck<Passed>["marks"] = async (read, sha) =>
  headsToMark(await openPulls(read)).includes(sha);

const checkIn = (env: Env, d: Deps): CommitCheck<Passed> => ({
  name: CHECKS_PASSED_NAME,
  runOf: checksPassedRun,
  unreadable: UNREAD,
  marks,
  judge: async (read, sha) => {
    if (!(await marks(read, sha))) return null;
    const { checks, statusesRead } = await readHeadChecks(env, sha, d.fetch);
    const open = openChecks(checks, namingOf(env), await directorOf(env).knownGates());
    return { ...open, note: statusesRead ? undefined : "denied" };
  },
});

export async function handleChecksPassed(
  message: Message<unknown>,
  { sha }: ChecksPassedRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    message.ack();
    return;
  }
  await settleWork(message, "付いたチェックが全部通ったかのチェック", async () => {
    const github = await githubFor(env, message.attempts, d, checkIn(env, d));
    await (sha === null
      ? askEach(env, "checks-passed", headsToMark(await openPulls(github.read)))
      : settle(github, sha));
  });
}
