import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `n9`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallN9Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>Run this from the checkout you built N9 from:</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          The server binary ships with this build; there is no hosted install script. If{" "}
          <code className="font-mono">n9</code> is not found, add the folder you built it into to
          your PATH.
        </T>
      </p>
    </div>
  );
}
