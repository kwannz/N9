// 职责：Web 端环境原子绑定的唯一入口：把共享 create*EnvironmentAtoms 工厂绑定到本端运行时。
// 边界：只创建并导出环境原子对象，不承载业务状态逻辑；原透传文件保留兼容转发。
// 不变量：每个环境对象全应用单实例；导出类型与共享工厂返回严格一致。
import { createAttachmentEnvironmentAtoms } from "@n9tools/client-runtime/state/attachments";
import { createAuthEnvironmentAtoms } from "@n9tools/client-runtime/state/auth";
import { createGitEnvironmentAtoms } from "@n9tools/client-runtime/state/git";
import { createIssueTrackerEnvironmentAtoms } from "@n9tools/client-runtime/state/issue-trackers";
import { createMcpAppEnvironmentAtoms } from "@n9tools/client-runtime/state/mcp-apps";
import { createCanvasEnvironmentAtoms } from "@n9tools/client-runtime/state/canvas";
import { createPreviewEnvironmentAtoms } from "@n9tools/client-runtime/state/preview";
import { createReviewEnvironmentAtoms } from "@n9tools/client-runtime/state/review";
import { createSourceControlEnvironmentAtoms } from "@n9tools/client-runtime/state/source-control";
import { createTerminalEnvironmentAtoms } from "@n9tools/client-runtime/state/terminal";

import { connectionAtomRuntime } from "../connection/runtime";

export const attachmentEnvironment = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime);
export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);
export const mcpAppEnvironment = createMcpAppEnvironmentAtoms(connectionAtomRuntime);
export const canvasEnvironment = createCanvasEnvironmentAtoms(connectionAtomRuntime);
export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);
export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime);
export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);
export const terminalEnvironment = createTerminalEnvironmentAtoms(connectionAtomRuntime);
