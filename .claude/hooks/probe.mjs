import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const LOG = "/tmp/probe.log";
const COMMENTS = "repos/namu112358/poc-routines-metrics-20261215/issues/1/comments";

function note(text) {
  try {
    appendFileSync(LOG, text + "\n");
  } catch {
    return;
  }
}

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  input = {};
}

const name = input.hook_event_name ?? "unknown";
const detail = input.tool_name ?? input.notification_type ?? input.reason ?? "";
const line = `${new Date().toISOString()} ${name} ${detail}`.trim();
note(line);

if (name !== "PostToolUse") {
  const sent = spawnSync("gh", ["api", COMMENTS, "-f", `body=${line}`], {
    timeout: 10000,
    stdio: "ignore",
  });
  note(`  comment: status=${sent.status} error=${sent.error?.code ?? ""}`);
}
