// 职责：让测试文件里的临时仓库可以使用自带的过滤器和网络程序，等同机主已信任这些文件夹。
// 边界：只供测试在模块顶层调用；只改本测试进程的环境变量。
// 不变量：未信任时的拒绝行为由 VcsProcess.test.ts 覆盖，那里不得调用本函数。
import { afterEach, beforeEach, vi } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";

import { TRUSTED_REPOSITORY_KEY } from "../repositoryPrograms.ts";
import { gitConfigEnv } from "../VcsProcess.ts";

export const trustTestRepositories = () => {
  beforeEach(() => {
    // Added to the entries the shared test setup already passes this way.
    const added = gitConfigEnv(
      process.env,
      TRUSTED_REPOSITORY_KEY,
      "*",
      HostProcess.Platform.defaultValue(),
    );
    for (const [name, value] of Object.entries(added)) vi.stubEnv(name, value);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
};
