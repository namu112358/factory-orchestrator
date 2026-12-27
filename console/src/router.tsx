import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";

import { ApiError, meQuery } from "./lib/api.ts";
import { routeTree } from "./routeTree.gen.ts";

/** 画面に埋め込まれるスクリプトを、CSP で許すための値（server.ts が要求ごとに作る） */
const readNonce = createIsomorphicFn()
  .server(() => getGlobalStartContext()?.nonce)
  .client(() => undefined);

export function getRouter() {
  const nonce = readNonce();
  // ログインの控えは短い。どの要求で期限切れが分かっても、ログインの案内に替える（__root.tsx）
  const onError = (error: Error) => {
    if (!(error instanceof ApiError) || error.status !== 401) return;
    void queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
  };
  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (query.queryKey[0] !== meQuery.queryKey[0]) onError(error);
      },
    }),
    mutationCache: new MutationCache({ onError }),
    // 既定（online）は、端末がオフラインの間の要求を黙って待たせる。古い中身と、送れていない切り替えに気づけない。always にすると、戻ったときの読み直しが既定で切れるので、入れ直す
    defaultOptions: {
      queries: { retry: false, staleTime: 10_000, networkMode: "always", refetchOnReconnect: true },
      mutations: { networkMode: "always" },
    },
  });
  return createRouter({
    routeTree,
    ...(nonce === undefined ? {} : { ssr: { nonce } }),
    Wrap: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

declare module "@tanstack/react-start" {
  interface Register {
    server: { requestContext: { nonce: string } };
  }
}
