import { probeAxiom } from "../dispatch/axiom-probe.ts";
import { factsOf, testConnection } from "./ask-worker.ts";
import { sealKeyOf, storeConnection } from "./connection-store.ts";
import {
  connecting,
  disconnecting,
  type Given,
  showConnection,
  whenAllowed,
} from "./connections.ts";
import { axiomVerdictOf, parseAxiomInput, parseProbeResult } from "./core/axiom.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { originOf } from "./worker-url.ts";

/**
 * Axiom の送り先とトークンを登録し、つながりを確かめる API（docs/design/console.md の「連携」）。
 * 変えられるのは、アカウントを管理する人と、台帳のどれかのリポジトリの Admin
 */

export const showAxiom = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const placed = (await factsOf(env, account))?.axiom_env ?? null;
    const body = await showConnection(env, who, { account, service: "axiom", placed });
    return { status: 200, body };
  });

async function register(
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  { body, fetch, now }: Given,
): Promise<ApiAnswer> {
  const input = parseAxiomInput(body);
  if (input === null) return refuse(400, "トークンかデータセットの名前の形が合いません");
  const key = await sealKeyOf(env, at.account);
  if ("refused" in key) return key.refused;
  const { token, domain, ...datasets } = input;
  const verdict = axiomVerdictOf(await probeAxiom({ token, domain, datasets }, { fetch, now }));
  if ("error" in verdict) return refuse(verdict.status, verdict.error);
  const shown = { domain, ...datasets, metrics_ok: verdict.metrics };
  return storeConnection(env, { ...at, service: "axiom" }, { key, secret: input, shown });
}

export const connectAxiom = connecting(register);

export const disconnectAxiom = disconnecting("axiom");

function answerOf(result: string | undefined): ApiAnswer {
  if (result === "no-config") return refuse(409, "Axiom の設定がまだありません");
  const probed = parseProbeResult(result);
  if (probed === null) {
    return refuse(502, "本体の Worker から結果が届きませんでした。時間をおいてやり直してください");
  }
  const verdict = axiomVerdictOf(probed);
  return "error" in verdict
    ? refuse(verdict.status, verdict.error)
    : { status: 200, body: { metrics_ok: verdict.metrics } };
}

/** 本体の Worker に、今使っている設定で 1 件ずつ書かせる */
export const testAxiom = (
  env: PortsEnv,
  who: Session,
  account: string,
  { now, fetch }: Given,
): Promise<ApiAnswer> =>
  whenAllowed(env, who, account, async () => {
    const by = who.login.toLowerCase();
    const url = originOf((await factsOf(env, account))?.url ?? "");
    const asked = { service: "axiom", repository: null, login: null, by } as const;
    const result = await testConnection(env, asked, {
      url,
      path: "axiom-test",
      now,
      fetch,
    });
    return typeof result === "object" ? result : answerOf(result);
  });
