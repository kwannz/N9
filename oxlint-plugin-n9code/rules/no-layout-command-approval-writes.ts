import { defineRule } from "@oxlint/plugins";

const WRITES_MODULE = /(?:^|\/)(?:LayoutCommandApprovalWrites|FolderTrustWrites)(?:\.ts)?$/u;

const message =
  "Only the client RPC a person's session calls records an approval of a project's worktree layout command or trust in a folder (ws.ts). Nothing an agent can reach may import LayoutCommandApprovalWrites or FolderTrustWrites: read the answers through LayoutCommandApprovals or FolderTrust instead.";

const importsWrites = (source: unknown) =>
  typeof source === "object" &&
  source !== null &&
  "value" in source &&
  typeof source.value === "string" &&
  WRITES_MODULE.test(source.value);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep the modules that record worktree layout command approvals and folder trust out of everything but the client RPC.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ExportNamedDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ExportAllDeclaration(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
      ImportExpression(node) {
        if (importsWrites(node.source)) context.report({ node, message });
      },
    };
  },
});
