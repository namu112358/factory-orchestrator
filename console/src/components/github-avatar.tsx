import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

type Props = { name: string; size?: "default" | "sm" };

/** 名前の横に添える、GitHub のアイコン。読めなければ頭文字を出す */
export function GitHubAvatar({ name, size = "default" }: Readonly<Props>) {
  return (
    <Avatar size={size} aria-hidden="true">
      <AvatarImage src={`https://avatars.githubusercontent.com/${name}?s=64`} alt="" />
      <AvatarFallback className="bg-primary/10 text-info uppercase dark:bg-primary/40">
        {name.slice(0, 1)}
      </AvatarFallback>
    </Avatar>
  );
}
