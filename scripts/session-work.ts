/**
 * 人と進めるセッションが、今の作業の種類と題を伝える（`POST /work`）。費用を作業ごとにまとめるため。
 *
 *   NODE_USE_ENV_PROXY=1 node --experimental-strip-types --no-warnings scripts/session-work.ts --kind <種類> --title "<題>" [--pr <前に作った PR の番号>]
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { isWorkKind, WORK_KINDS } from "../src/dispatch/core/work-kinds.ts";
import { readArgs } from "./args.ts";
import { git, type Ports, runCall, sendCall, type Sent, sessionCall } from "./session-call.ts";

const KINDS = Object.entries(WORK_KINDS).map(
  ([id, { name, meaning }]) => `${id}（${name}: ${meaning}）`,
);
const USAGE = `--kind <種類> --title <題> [--pr <前に作った PR の番号>] 種類は ${KINDS.join("・")}`;
const OPTIONS = {
  kind: { type: "string" },
  title: { type: "string" },
  pr: { type: "string" },
} as const;
const NOT_SET = "FACTORY_WORKER_URL か CLAUDE_CODE_SESSION_ID が無いので、作業を伝えません";

export async function tellWork(
  args: string[],
  env: Record<string, string | undefined>,
  ports: Ports,
): Promise<Sent> {
  const { kind, title, pr } = readArgs({ args, options: OPTIONS }, USAGE).values;
  if (kind === undefined || !isWorkKind(kind) || title === undefined) throw new Error(USAGE);
  if (pr !== undefined && !/^[1-9]\d*$/u.test(pr)) throw new Error(USAGE);
  const remote = ports.git("remote", "get-url", "origin");
  const asked = {
    path: "/work",
    body: { kind, title, ...(pr === undefined ? {} : { pr: Number(pr) }) },
    remote,
    notSet: NOT_SET,
  };
  return await sendCall(sessionCall(asked, env), ports);
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === import.meta.filename) {
  await runCall("session-work", () => tellWork(process.argv.slice(2), process.env, { git, fetch }));
}
