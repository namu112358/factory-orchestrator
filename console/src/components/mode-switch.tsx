import { useMutation, useQueryClient } from "@tanstack/react-query";
import { EyeIcon, type LucideIcon, PauseIcon, PlayIcon } from "lucide-react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  ApiError,
  type Mode,
  type Modes,
  modesQuery,
  type Repository,
  saveMode,
} from "../lib/api.ts";
import { MODE_WORDS } from "../lib/words.ts";

const CHOICES: readonly { mode: Mode; Icon: LucideIcon }[] = [
  { mode: "shadow", Icon: EyeIcon },
  { mode: "live", Icon: PlayIcon },
  { mode: "paused", Icon: PauseIcon },
];

const warningsOf = (error: Error | null): readonly string[] =>
  error instanceof ApiError ? error.warnings : [];

const withMode = (modes: Modes, repository: string, mode: Mode): Modes => ({
  ...modes,
  repositories: modes.repositories.map((r) => (r.repository === repository ? { ...r, mode } : r)),
});

export function ModeSwitch({
  account,
  repository,
}: Readonly<{ account: string; repository: Repository }>) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (asked: { mode: Mode; confirmed: boolean }) =>
      saveMode(account, { repository: repository.repository, ...asked }),
    onSuccess: (_, { mode }) =>
      queryClient.setQueryData(modesQuery(account).queryKey, (before) =>
        before === undefined ? before : withMode(before, repository.repository, mode),
      ),
    // 待たない。読み直しが遅い間も、次の切り替え（止める）を押せるようにする
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: modesQuery(account).queryKey });
    },
  });
  const warnings = warningsOf(save.error);
  return (
    <>
      <ToggleGroup
        aria-label={`${repository.repository} の動かし方`}
        className="grid w-full grid-cols-3 rounded-lg bg-muted p-1 sm:w-80"
        disabled={save.isPending}
        value={[repository.mode]}
        onValueChange={([mode]) => {
          if (mode !== undefined) save.mutate({ mode: mode as Mode, confirmed: false });
        }}
      >
        {CHOICES.map(({ mode, Icon }) => (
          <ToggleGroupItem
            key={mode}
            value={mode}
            className="h-10 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm sm:h-8 dark:aria-pressed:bg-input/50"
          >
            <Icon />
            {MODE_WORDS[mode]}
          </ToggleGroupItem>
        ))}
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
          onClose={() => save.reset()}
        />
      )}
    </>
  );
}
