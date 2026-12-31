/**
 * この Worker の元のリポジトリ（配布元）。配った commit（GIT_SHA）はここのもの。どの Worker でも同じなので、環境変数にしない
 * （置き忘れた Worker で、配った後の見張りの Issue が黙って作られなくなるため）
 */
export const SOURCE_REPOSITORY = "namu112358/factory-orchestrator";
