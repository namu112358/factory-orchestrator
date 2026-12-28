/** POST /axiom-test: 管理画面から頼まれた、つながりの確かめ（docs/design/console.md の「連携」） */
import { probeAxiom } from "../dispatch/axiom-probe.ts";
import { answerTest } from "../dispatch/connection-test.ts";
import { axiomConfig, type AxiomEnv } from "./axiom.ts";

export function handleAxiomTest(
  request: Request,
  env: AxiomEnv,
  notFound: () => Response,
): Promise<Response> {
  const now = Date.now();
  return answerTest(request, env, {
    service: "axiom",
    now,
    notFound,
    run: async () => {
      const config = axiomConfig(env);
      if (config === null) return "no-config";
      return JSON.stringify(
        await probeAxiom(config, { fetch: (input, init) => fetch(input, init), now }),
      );
    },
  });
}
