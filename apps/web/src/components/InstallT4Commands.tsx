import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `t4`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT4Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>
          Run this from the checkout you built <code className="font-mono">t4</code> from:
        </T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          The server binary ships with this build; there is no hosted install script. If{" "}
          <code className="font-mono">t4</code> is not found, add the folder you built it into to
          your PATH.
        </T>
      </p>
    </div>
  );
}
