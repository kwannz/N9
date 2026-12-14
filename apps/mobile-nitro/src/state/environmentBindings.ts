// 职责：Nitro 端环境原子绑定的唯一入口：把共享 create*EnvironmentAtoms 工厂绑定到本端运行时。
// 边界：只创建并导出环境原子对象，不承载业务状态逻辑；原透传文件保留兼容转发。
// 不变量：每个环境对象全应用单实例；导出类型与共享工厂返回严格一致。
import { createAuthEnvironmentAtoms } from "@t4tools/client-runtime/state/auth";
import { createEnvironmentCatalogAtoms } from "@t4tools/client-runtime/state/connections";
import { createGitEnvironmentAtoms } from "@t4tools/client-runtime/state/git";
import { createIssueTrackerEnvironmentAtoms } from "@t4tools/client-runtime/state/issue-trackers";
import { createMcpAppEnvironmentAtoms } from "@t4tools/client-runtime/state/mcp-apps";
import { createReviewEnvironmentAtoms } from "@t4tools/client-runtime/state/review";
import { createShellEnvironmentAtoms } from "@t4tools/client-runtime/state/shell";
import { createSourceControlEnvironmentAtoms } from "@t4tools/client-runtime/state/source-control";
import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t4tools/client-runtime/state/vcs";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime);
export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);
export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);
export const mcpAppEnvironment = createMcpAppEnvironmentAtoms(connectionAtomRuntime);
export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime);
export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);
export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime);
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);
