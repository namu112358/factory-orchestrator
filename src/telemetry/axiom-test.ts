/** POST /axiom-test: 管理画面から頼まれた、つながりの確かめ（docs/design/console.md の「連携」） */
import { probeAxiom } from "../dispatch/axiom-probe.ts";
import { answerTest, type TestEdge } from "../dispatch/connection-test.ts";
import { axiomConfig, type AxiomEnv } from "./axiom.ts";

const send: typeof fetch = (input, init) => fetch(input, init);

export function handleAxiomTest(
  request: Request,
  env: AxiomEnv,
  edge: TestEdge<AxiomEnv>,
): Promise<Response> {
  const now = Date.now();
  return answerTest(request, env, {
    service: "axiom",
    now,
    ...edge,
    run: async (_asked, current) => {
      const config = axiomConfig(current);
      if (config === null) return "no-config";
      return JSON.stringify(await probeAxiom(config, { fetch: send, now }));
    },
  });
}
