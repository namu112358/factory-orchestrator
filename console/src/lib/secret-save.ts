import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

/** 秘密の値を送る。送った値を、画面の控え（mutation の variables）に残さない */
export function useSecretSave<T>(account: string, send: (secret: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  // 控えを消すと誤りも一緒に消えるので、別に持つ
  const [problem, setProblem] = useState<Error | null>(null);
  const save = useMutation({
    mutationFn: send,
    gcTime: 0,
    onMutate: () => setProblem(null),
    onError: setProblem,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["account", account] }),
    onSettled: () => {
      save.reset();
    },
  });
  return { save, problem };
}
