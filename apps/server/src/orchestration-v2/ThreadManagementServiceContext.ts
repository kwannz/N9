import * as Context from "effect/Context";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";

export class ThreadManagementService extends Context.Service<
  ThreadManagementService,
  ThreadManagementServiceShape
>()("n9/orchestration-v2/ThreadManagementServiceContext/ThreadManagementService") {}
