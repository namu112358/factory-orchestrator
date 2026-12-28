import { type DataTag, type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";

type Save<All, Asked> = {
  queryKey: DataTag<QueryKey, All, Error>;
  save: (asked: Asked) => Promise<unknown>;
  /** 書けたら、読み直しを待たずに画面に入れる姿 */
  apply: (before: All, asked: Asked) => All;
  onDone: () => void;
  /** 一緒に読み直すもの（この設定で中身が変わるか、断られた理由になるもの） */
  related?: QueryKey;
};

/** 設定を 1 つ書いて、画面に入れる。読み直しは待たない（遅い・失敗したときも、すぐ次の書き換えができるように） */
export function useSave<All, Asked>({ queryKey, save, apply, onDone, related }: Save<All, Asked>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: save,
    onSuccess: (_, asked) =>
      queryClient.setQueryData<All>(queryKey, (before) =>
        before === undefined ? before : apply(before, asked),
      ),
    onSettled: () => {
      onDone();
      void queryClient.invalidateQueries({ queryKey });
      if (related !== undefined) void queryClient.invalidateQueries({ queryKey: related });
    },
  });
}
