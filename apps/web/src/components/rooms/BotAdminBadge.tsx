import { T } from "gt-react";

import { Badge } from "../ui/badge";

/** Marks a bot that may work in any folder of the environment, not only its room's. */
export function BotAdminBadge() {
  return (
    <Badge variant="warning" size="sm">
      <T>Admin</T>
    </Badge>
  );
}
