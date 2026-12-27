import { Badge } from "@/components/ui/badge";

/** コンマでつないだラベル */
export const LabelBadges = ({ labels }: Readonly<{ labels: string }>) =>
  labels
    .split(",")
    .filter(Boolean)
    .map((label) => (
      <Badge key={label} variant="outline">
        {label}
      </Badge>
    ));
