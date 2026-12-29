import {
  AXIOM_KINDS,
  type AxiomConfig,
  type AxiomKind,
  axiomProbe,
  type AxiomProbeResult,
  type AxiomProbeStatus,
  axiomTarget,
  rejectedSome,
} from "./core/axiom-target.ts";

const TIMEOUT_MS = 10_000;

async function send(
  config: AxiomConfig,
  kind: AxiomKind,
  { fetch: fetcher, now }: { fetch: typeof globalThis.fetch; now: number },
): Promise<AxiomProbeStatus> {
  const { url, headers } = axiomTarget(config, kind);
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers,
      body: JSON.stringify(axiomProbe(kind, now)),
      // トークンを付けたまま、ほかの行き先へ付いていかない
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const rejected = response.ok && rejectedSome(await response.json().catch(() => null));
    return rejected ? "rejected" : response.status;
  } catch {
    return null;
  }
}

/** 3 つのデータセットに 1 件ずつ書いて確かめる（書くだけのトークンを、何も書かずに確かめる口が Axiom に無いため） */
export async function probeAxiom(
  config: AxiomConfig,
  d: { fetch: typeof globalThis.fetch; now: number },
): Promise<AxiomProbeResult> {
  const statuses = await Promise.all(
    AXIOM_KINDS.map(async (kind) => [kind, await send(config, kind, d)] as const),
  );
  return Object.fromEntries(statuses) as AxiomProbeResult;
}
