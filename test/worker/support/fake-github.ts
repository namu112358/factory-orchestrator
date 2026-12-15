/**
 * 偽の GitHub（Issue のラベルの付け外しだけ）。外へは出ない。
 * `DELETE /repos/{owner}/{repo}/issues/{n}/labels/{name}`: 付いていれば外して 200、無ければ 404（本物と同じ）。
 * `POST /repos/{owner}/{repo}/issues/{n}/labels`（`{ labels: [...] }`）: 足して 200。付いていても同じ。
 * failNext に数を置くと、その回数だけ status を返して失敗する。
 */
export class FakeGithub {
  readonly labels = new Map<number, Set<string>>();
  readonly calls: { method: string; path: string }[] = [];
  failNext: { count: number; status: number } = { count: 0, status: 502 };

  constructor(initial: Record<number, string[]> = {}) {
    for (const [issue, names] of Object.entries(initial))
      this.labels.set(Number(issue), new Set(names));
  }

  labelsOf(issue: number): string[] {
    return [...(this.labels.get(issue) ?? [])].sort();
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    this.calls.push({ method: request.method, path: decodeURIComponent(pathname) });
    if (this.failNext.count > 0) {
      this.failNext.count--;
      return new Response(null, { status: this.failNext.status });
    }
    const match = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(pathname);
    if (!match) return new Response(null, { status: 404 });
    const issue = Number(match[1]);
    const set = this.labels.get(issue) ?? new Set<string>();
    this.labels.set(issue, set);
    if (request.method === "DELETE" && match[2]) {
      const name = decodeURIComponent(match[2]);
      if (!set.delete(name))
        return Response.json({ message: "Label does not exist" }, { status: 404 });
      return Response.json([...set].map((n) => ({ name: n })));
    }
    if (request.method === "POST" && !match[2]) {
      const body = await request.json<{ labels: string[] }>();
      for (const name of body.labels) set.add(name);
      return Response.json([...set].map((n) => ({ name: n })));
    }
    return new Response(null, { status: 405 });
  };
}
