import {
  type QueryClient,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  ApiError,
  isUnreachable,
  labelWritesQuery,
  type Mode,
  type Modes,
  modesQuery,
  type Repository,
  saveMode,
  statusQuery,
} from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_WORDS } from "../lib/words.ts";

const CHOICES: readonly Mode[] = ["shadow", "live", "paused"];

const warningsOf = (error: Error | null): readonly string[] =>
  error instanceof ApiError ? error.warnings : [];

const withMode = (modes: Modes, repository: string, mode: Mode): Modes => ({
  ...modes,
  repositories: modes.repositories.map((r) => (r.repository === repository ? { ...r, mode } : r)),
});

const saveKey = (account: string, repository: string) => ["mode", account, repository];

/** 最後に頼んだ切り替え。返事を待つ間に別のリポジトリの詳細に移っても、断られたことを残す */
function useLastSave(account: string, repository: string) {
  const filters = { mutationKey: saveKey(account, repository), exact: true };
  return useMutationState({ filters, select: (mutation) => mutation.state }).at(-1);
}

/** 断られた・確かめの答えを待っている・届いたか分からない切り替えがあるか */
export const useUnsaved = (account: string, repository: string): boolean =>
  useLastSave(account, repository)?.status === "error";

/** 待たない。読み直しが遅い間も、次の切り替え（止める）を押せるようにする */
function reread(queryClient: QueryClient, account: string, error: Error | null): void {
  void queryClient.invalidateQueries({ queryKey: modesQuery(account).queryKey });
  // ほかの画面も動かし方を出す。読み直すだけでは、読み終わるまで切り替える前の姿が残るので、控えごと捨てる
  for (const { queryKey } of [statusQuery(account), labelWritesQuery(account)]) {
    // 届かなかったときに捨てると、読み直しも届かず、読めていた中身まで消える
    void (isUnreachable(error)
      ? queryClient.invalidateQueries({ queryKey })
      : queryClient.resetQueries({ queryKey }));
  }
}

function useSaveMode(account: string, repository: string) {
  const queryClient = useQueryClient();
  const last = useLastSave(account, repository);
  const mutationKey = saveKey(account, repository);
  const { mutate } = useMutation({
    mutationKey,
    // 既定（5 分）では、ほかのリポジトリを見ている間に、断られたことが黙って消える
    gcTime: Infinity,
    mutationFn: (asked: { mode: Mode; confirmed: boolean }) =>
      saveMode(account, { repository, ...asked }),
    onSuccess: (_, { mode }) =>
      queryClient.setQueryData(modesQuery(account).queryKey, (before) =>
        before === undefined ? before : withMode(before, repository, mode),
      ),
    onSettled: (_, error) => reread(queryClient, account, error),
  });
  const forget = () => {
    const cache = queryClient.getMutationCache();
    for (const mutation of cache.findAll({ mutationKey, exact: true })) cache.remove(mutation);
  };
  return { mutate, forget, error: last?.error ?? null, isPending: last?.status === "pending" };
}

export function ModeSwitch({
  account,
  repository,
}: Readonly<{ account: string; repository: Repository }>) {
  const save = useSaveMode(account, repository.repository);
  const warnings = warningsOf(save.error);
  return (
    <>
      <ToggleGroup
        aria-label={`${repository.repository} の動かし方`}
        className="grid w-full grid-cols-3 rounded-lg bg-muted p-1"
        disabled={save.isPending}
        value={[repository.mode]}
        onValueChange={([mode]) => {
          if (mode !== undefined) save.mutate({ mode: mode as Mode, confirmed: false });
        }}
      >
        {CHOICES.map((mode) => {
          const { Icon, pressed } = MODE_LOOK[mode];
          return (
            <ToggleGroupItem
              key={mode}
              value={mode}
              className={`h-10 text-muted-foreground aria-pressed:shadow-sm sm:h-8 ${pressed}`}
            >
              <Icon />
              {MODE_WORDS[mode]}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
      {warnings.length === 0 && <ErrorNote error={save.error} />}
      {warnings.length > 0 && (
        <ConfirmDialog
          title={`${repository.repository} を動かしますか？`}
          description="GitHub に書き込み、AI を起動するようになります。先に、次の点を確かめてください。"
          warnings={warnings}
          action="このまま動かす"
          pending={save.isPending}
          onConfirm={() => save.mutate({ mode: "live", confirmed: true })}
          onClose={() => save.forget()}
        />
      )}
    </>
  );
}
