// 职责：提供一次性、无全局状态的 BotTemplate 目录导入与导出适配器，强制路径收拢、防软链环与原子写回。
// 边界：纯一次性磁盘 I/O，不维护后台同步状态或文件监听，不触碰数据库。
// 不变量：bundle 内任意软链（含悬空、中间目录与内部自环）一律 fail-closed 报 unsafe_path；导出先校验计划与上限再触盘并以同目录临时文件原子 rename；单 bundle ≤64 文件、单文件 ≤256 KiB、总计 ≤2 MiB。
// oxlint-disable effecttsgo/node-builtin-import -- Bundle import/export requires lstat/realpath confinement and atomic temp-file rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  BotTemplateError,
  ModelSelection,
  RuntimeMode,
  type BotBundleWarning,
  type BotSkillRef,
  type BotTemplateSpec,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BOT_BUNDLE_MAX_FILES = 64;
export const BOT_BUNDLE_MAX_FILE_BYTES = 256 * 1024;
export const BOT_BUNDLE_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

const DEFAULT_RUNTIME_MODE: RuntimeMode = "approval-required";
const MEMORY_DESCRIPTION_PREFIX = "One line per fact, newest first.";
const SAFE_SKILL_NAME = /^[A-Za-z0-9._-]+$/u;

const CREDENTIAL_FILENAMES = new Set([
  "credentials",
  "credentials.json",
  "secrets",
  "secrets.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const CREDENTIAL_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx"]);

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection);
const decodeRuntimeMode = Schema.decodeUnknownSync(RuntimeMode);
const isBotTemplateError = Schema.is(BotTemplateError);

export type ImportedBotTemplateSpec = Omit<BotTemplateSpec, "defaultModel"> & {
  readonly defaultModel?: ModelSelection | undefined;
};

export interface ImportedBotBundle {
  readonly canonicalRoot: string;
  readonly name: string;
  readonly spec: ImportedBotTemplateSpec;
  readonly defaultModelProvided: boolean;
  readonly warnings: ReadonlyArray<BotBundleWarning>;
}

export interface ExportBotBundleInput {
  readonly directoryPath: string;
  readonly name: string;
  readonly spec: BotTemplateSpec;
  readonly overwrite?: boolean;
}

export interface ExportedBotBundle {
  readonly canonicalRoot: string;
  readonly filesWritten: ReadonlyArray<string>;
}

export const isPathInsideRoot = (canonicalRoot: string, candidateCanonical: string): boolean => {
  const rel = NodePath.relative(canonicalRoot, candidateCanonical);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
};

const isDotSegment = (segment: string): boolean => segment.startsWith(".");

const isSafeSkillName = (name: string): boolean =>
  name.length > 0 && !name.startsWith(".") && name !== ".." && SAFE_SKILL_NAME.test(name);

const isCredentialFilename = (filename: string): boolean => {
  const lower = filename.toLowerCase();
  if (CREDENTIAL_FILENAMES.has(lower)) return true;
  if (lower.startsWith(".env")) return true;
  const ext = NodePath.extname(lower);
  return CREDENTIAL_EXTENSIONS.has(ext);
};

const decodeUtf8OrNull = (bytes: Buffer): string | null => {
  if (bytes.includes(0)) return null;
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return null;
  }
};

const lstatOrNull = (targetPath: string): NodeFS.Stats | null => {
  try {
    return NodeFS.lstatSync(targetPath);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

const parseMemoryLines = (content: string): Array<string> => {
  const notes: Array<string> = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("#")) continue;
    if (trimmed.startsWith(MEMORY_DESCRIPTION_PREFIX)) continue;
    const normalized = trimmed.replace(/^[-*]\s+/u, "").trim();
    if (normalized.length > 0) {
      notes.push(normalized);
    }
  }
  return notes;
};

const formatMemoryMarkdown = (seedNotes: ReadonlyArray<string>): string => {
  const lines = [
    "# Memory",
    "",
    "One line per fact, newest first. Longer notes go in memory/<topic>.md.",
    "",
    ...seedNotes.map((note) => `- ${note}`),
    "",
  ];
  return lines.join("\n");
};

const resolveContainedRealPath = (
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
): string => {
  let realTarget: string;
  try {
    realTarget = NodeFS.realpathSync(targetPath);
  } catch {
    throw new BotTemplateError({
      code: "unsafe_path",
      message: `Unresolvable or dangling path inside bundle: ${displayPath}.`,
    });
  }
  if (!isPathInsideRoot(canonicalRoot, realTarget)) {
    throw new BotTemplateError({
      code: "unsafe_path",
      message: `Path escapes bundle root via symlink: ${displayPath}.`,
    });
  }
  return realTarget;
};

interface CollectedFile {
  readonly relPath: string;
  readonly bytes: Buffer;
}

const scanBundleDirectorySync = (
  directoryPath: string,
  overrideName?: string,
): ImportedBotBundle => {
  const rootLstat = lstatOrNull(directoryPath);
  if (rootLstat === null) {
    throw new BotTemplateError({
      code: "not_found",
      message: `Bot bundle directory does not exist: ${directoryPath}.`,
    });
  }
  if (rootLstat.isSymbolicLink()) {
    throw new BotTemplateError({
      code: "unsafe_path",
      message: `Bot bundle root cannot be a symbolic link: ${directoryPath}.`,
    });
  }
  if (!rootLstat.isDirectory()) {
    throw new BotTemplateError({
      code: "invalid_request",
      message: `Bot bundle path is not a directory: ${directoryPath}.`,
    });
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = NodeFS.realpathSync(directoryPath);
  } catch {
    throw new BotTemplateError({
      code: "unsafe_path",
      message: `Unable to canonicalize bot bundle directory: ${directoryPath}.`,
    });
  }

  const warnings: Array<BotBundleWarning> = [];
  const files: Array<CollectedFile> = [];
  const visitedRealDirs = new Set<string>([canonicalRoot]);
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (currentDir: string, relPrefix: string): void => {
    resolveContainedRealPath(canonicalRoot, currentDir, relPrefix || ".");
    const entries = NodeFS.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const fullPath = NodePath.join(currentDir, entry.name);
      const lstat = NodeFS.lstatSync(fullPath);

      // Fail closed on any symbolic link inside the bundle (escapes, dangling links, or internal loops).
      if (lstat.isSymbolicLink()) {
        throw new BotTemplateError({
          code: "unsafe_path",
          message: `Symbolic links are not allowed inside a bot bundle: ${relPath}.`,
        });
      }

      if (isDotSegment(entry.name)) {
        warnings.push({
          code: "skipped_dotfile",
          path: relPath,
          message: `Skipped dotfile or hidden entry: ${relPath}.`,
        });
        continue;
      }

      if (isCredentialFilename(entry.name)) {
        warnings.push({
          code: "skipped_credential_file",
          path: relPath,
          message: `Skipped credential file: ${relPath}.`,
        });
        continue;
      }

      const realEntry = resolveContainedRealPath(canonicalRoot, fullPath, relPath);
      const stat = NodeFS.statSync(realEntry);

      if (stat.isDirectory()) {
        if (visitedRealDirs.has(realEntry)) {
          throw new BotTemplateError({
            code: "unsafe_path",
            message: `Directory cycle detected inside bot bundle: ${relPath}.`,
          });
        }
        visitedRealDirs.add(realEntry);
        walk(realEntry, relPath);
        continue;
      }
      if (!stat.isFile()) continue;

      fileCount += 1;
      if (fileCount > BOT_BUNDLE_MAX_FILES) {
        throw new BotTemplateError({
          code: "bundle_limit_exceeded",
          message: `Bundle exceeds maximum file count of ${BOT_BUNDLE_MAX_FILES}.`,
        });
      }

      if (stat.size > BOT_BUNDLE_MAX_FILE_BYTES) {
        throw new BotTemplateError({
          code: "bundle_limit_exceeded",
          message: `File '${relPath}' exceeds maximum file size of ${BOT_BUNDLE_MAX_FILE_BYTES} bytes.`,
        });
      }

      if (totalBytes + stat.size > BOT_BUNDLE_MAX_TOTAL_BYTES) {
        throw new BotTemplateError({
          code: "bundle_limit_exceeded",
          message: `Bundle exceeds maximum total size of ${BOT_BUNDLE_MAX_TOTAL_BYTES} bytes.`,
        });
      }

      const bytes = NodeFS.readFileSync(realEntry);
      if (bytes.byteLength > BOT_BUNDLE_MAX_FILE_BYTES) {
        throw new BotTemplateError({
          code: "bundle_limit_exceeded",
          message: `File '${relPath}' exceeds maximum file size of ${BOT_BUNDLE_MAX_FILE_BYTES} bytes.`,
        });
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > BOT_BUNDLE_MAX_TOTAL_BYTES) {
        throw new BotTemplateError({
          code: "bundle_limit_exceeded",
          message: `Bundle exceeds maximum total size of ${BOT_BUNDLE_MAX_TOTAL_BYTES} bytes.`,
        });
      }
      files.push({ relPath, bytes });
    }
  };

  walk(canonicalRoot, "");

  let nameFromManifest: string | undefined;
  let defaultModel: ModelSelection | undefined;
  let defaultModelProvided = false;
  let runtimeModeLimit: RuntimeMode = DEFAULT_RUNTIME_MODE;
  let avatar: string | null | undefined;
  let systemPrompt: string | null | undefined;
  let specialty: string | null | undefined;
  let allowMcp = true;
  let allowedTools: ReadonlyArray<string> | null | undefined;
  let persona = "";
  let seedNotes: Array<string> = [];
  const skills: Array<BotSkillRef> = [];

  for (const file of files) {
    const text = decodeUtf8OrNull(file.bytes);
    if (text === null) {
      if (file.relPath === "bot.json") {
        throw new BotTemplateError({
          code: "invalid_request",
          message: "bot.json must be valid UTF-8 JSON.",
        });
      }
      warnings.push({
        code: "skipped_binary_file",
        path: file.relPath,
        message: `Skipped binary or non-UTF-8 file: ${file.relPath}.`,
      });
      continue;
    }

    if (file.relPath === "bot.json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BotTemplateError({
          code: "invalid_request",
          message: "bot.json is not valid JSON.",
        });
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new BotTemplateError({
          code: "invalid_request",
          message: "bot.json must be a JSON object.",
        });
      }
      const manifest = parsed as Record<string, unknown>;
      if ("admin" in manifest) {
        warnings.push({
          code: "stripped_admin_field",
          path: "bot.json",
          message: "Stripped legacy 'admin' field from bot.json during template import.",
        });
      }
      if (manifest.name !== undefined) {
        if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'name' must be a non-empty string when provided.",
          });
        }
        nameFromManifest = manifest.name.trim();
      }
      if (manifest.defaultModel !== undefined) {
        try {
          defaultModel = decodeModelSelection(manifest.defaultModel);
        } catch {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json contains an invalid defaultModel.",
          });
        }
        defaultModelProvided = true;
      }
      if (manifest.runtimeModeLimit !== undefined) {
        try {
          runtimeModeLimit = decodeRuntimeMode(manifest.runtimeModeLimit);
        } catch {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json contains an invalid runtimeModeLimit.",
          });
        }
      }
      if (manifest.avatar !== undefined) {
        if (
          manifest.avatar !== null &&
          (typeof manifest.avatar !== "string" || manifest.avatar.trim().length === 0)
        ) {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'avatar' must be null or a non-empty string.",
          });
        }
        avatar = manifest.avatar === null ? null : manifest.avatar.trim();
      }
      if (manifest.systemPrompt !== undefined) {
        if (manifest.systemPrompt !== null && typeof manifest.systemPrompt !== "string") {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'systemPrompt' must be null or a string.",
          });
        }
        systemPrompt = manifest.systemPrompt;
      }
      if (manifest.specialty !== undefined) {
        if (
          manifest.specialty !== null &&
          (typeof manifest.specialty !== "string" || manifest.specialty.trim().length === 0)
        ) {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'specialty' must be null or a non-empty string.",
          });
        }
        specialty = manifest.specialty === null ? null : manifest.specialty.trim();
      }
      if (manifest.allowMcp !== undefined) {
        if (typeof manifest.allowMcp !== "boolean") {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'allowMcp' must be a boolean.",
          });
        }
        allowMcp = manifest.allowMcp;
      }
      if (manifest.allowedTools !== undefined) {
        if (manifest.allowedTools === null) {
          allowedTools = null;
        } else if (
          Array.isArray(manifest.allowedTools) &&
          manifest.allowedTools.every((item) => typeof item === "string" && item.trim().length > 0)
        ) {
          allowedTools = manifest.allowedTools.map((item) => item.trim());
        } else {
          throw new BotTemplateError({
            code: "invalid_request",
            message: "bot.json 'allowedTools' must be null or an array of non-empty strings.",
          });
        }
      }
      continue;
    }

    if (file.relPath === "SOUL.md") {
      persona = text.trim();
      continue;
    }

    if (file.relPath === "MEMORY.md") {
      seedNotes = parseMemoryLines(text);
      continue;
    }

    const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/u.exec(file.relPath);
    if (skillMatch?.[1] !== undefined) {
      const skillName = skillMatch[1];
      if (!isSafeSkillName(skillName)) {
        throw new BotTemplateError({
          code: "unsafe_path",
          message: `Unsafe skill directory name in bundle: ${skillName}.`,
        });
      }
      skills.push({
        name: skillName,
        content: text,
      });
      continue;
    }

    warnings.push({
      code: "skipped_unknown_file",
      path: file.relPath,
      message: `Skipped unrecognized bundle file: ${file.relPath}.`,
    });
  }

  const resolvedName = (
    overrideName ??
    nameFromManifest ??
    NodePath.basename(canonicalRoot)
  ).trim();
  if (resolvedName.length === 0) {
    throw new BotTemplateError({
      code: "invalid_request",
      message: "Unable to determine a non-empty template name for imported bundle.",
    });
  }

  const spec: ImportedBotTemplateSpec = {
    persona,
    ...(defaultModel === undefined ? {} : { defaultModel }),
    runtimeModeLimit,
    ...(avatar !== undefined ? { avatar } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(specialty !== undefined ? { specialty } : {}),
    allowMcp,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    skills,
    seedNotes,
  };

  return {
    canonicalRoot,
    name: resolvedName,
    spec,
    defaultModelProvided,
    warnings,
  };
};

const ensureSafeDirectorySegments = (canonicalRoot: string, relDir: string): string => {
  if (relDir === "" || relDir === ".") return canonicalRoot;
  const segments = relDir.split("/").filter((segment) => segment.length > 0);
  let current = canonicalRoot;
  let relSoFar = "";
  for (const segment of segments) {
    relSoFar = relSoFar.length === 0 ? segment : `${relSoFar}/${segment}`;
    current = NodePath.join(current, segment);
    const stat = lstatOrNull(current);
    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        throw new BotTemplateError({
          code: "unsafe_path",
          message: `Refusing to traverse symbolic link directory during export: ${relSoFar}.`,
        });
      }
      if (!stat.isDirectory()) {
        throw new BotTemplateError({
          code: "invalid_request",
          message: `Export path segment is not a directory: ${relSoFar}.`,
        });
      }
    } else {
      NodeFS.mkdirSync(current);
    }
    resolveContainedRealPath(canonicalRoot, current, relSoFar);
  }
  return current;
};

const writeFileAtomically = (destination: string, content: string): void => {
  const tempPath = `${destination}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    NodeFS.renameSync(tempPath, destination);
  } catch (error) {
    try {
      NodeFS.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure when temp file was never created.
    }
    throw error;
  }
};

const writeBotBundleDirectorySync = (input: ExportBotBundleInput): ExportedBotBundle => {
  // Build and validate the entire export plan before touching the filesystem.
  const plannedFiles = new Map<string, string>();
  const trimmedName = input.name.trim();
  if (trimmedName.length === 0) {
    throw new BotTemplateError({
      code: "invalid_request",
      message: "Template name cannot be empty for export.",
    });
  }

  const manifest: Record<string, unknown> = {
    name: trimmedName,
    defaultModel: input.spec.defaultModel,
    runtimeModeLimit: input.spec.runtimeModeLimit,
    allowMcp: input.spec.allowMcp,
  };
  if (input.spec.avatar !== undefined) manifest.avatar = input.spec.avatar;
  if (input.spec.systemPrompt !== undefined) manifest.systemPrompt = input.spec.systemPrompt;
  if (input.spec.specialty !== undefined) manifest.specialty = input.spec.specialty;
  if (input.spec.allowedTools !== undefined) manifest.allowedTools = input.spec.allowedTools;

  plannedFiles.set("bot.json", `${JSON.stringify(manifest, null, 2)}\n`);
  plannedFiles.set("SOUL.md", input.spec.persona.length > 0 ? `${input.spec.persona}\n` : "");
  if (input.spec.seedNotes.length > 0) {
    plannedFiles.set("MEMORY.md", formatMemoryMarkdown(input.spec.seedNotes));
  }

  for (const skill of input.spec.skills) {
    if (!isSafeSkillName(skill.name)) {
      throw new BotTemplateError({
        code: "unsafe_path",
        message: `Unsafe skill name for export: ${skill.name}.`,
      });
    }
    plannedFiles.set(`skills/${skill.name}/SKILL.md`, skill.content);
  }

  if (plannedFiles.size > BOT_BUNDLE_MAX_FILES) {
    throw new BotTemplateError({
      code: "bundle_limit_exceeded",
      message: `Export exceeds maximum file count of ${BOT_BUNDLE_MAX_FILES}.`,
    });
  }

  let totalBytes = 0;
  for (const [relPath, content] of plannedFiles) {
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > BOT_BUNDLE_MAX_FILE_BYTES) {
      throw new BotTemplateError({
        code: "bundle_limit_exceeded",
        message: `Exported file '${relPath}' exceeds maximum file size of ${BOT_BUNDLE_MAX_FILE_BYTES} bytes.`,
      });
    }
    totalBytes += byteLength;
    if (totalBytes > BOT_BUNDLE_MAX_TOTAL_BYTES) {
      throw new BotTemplateError({
        code: "bundle_limit_exceeded",
        message: `Export exceeds maximum total size of ${BOT_BUNDLE_MAX_TOTAL_BYTES} bytes.`,
      });
    }
  }

  const resolvedTarget = NodePath.resolve(input.directoryPath);
  const targetLstat = lstatOrNull(resolvedTarget);
  if (targetLstat !== null) {
    if (targetLstat.isSymbolicLink()) {
      throw new BotTemplateError({
        code: "unsafe_path",
        message: `Export target cannot be a symbolic link: ${input.directoryPath}.`,
      });
    }
    if (!targetLstat.isDirectory()) {
      throw new BotTemplateError({
        code: "invalid_request",
        message: `Export target is not a directory: ${input.directoryPath}.`,
      });
    }
    const existing = NodeFS.readdirSync(resolvedTarget);
    if (existing.length > 0 && !input.overwrite) {
      throw new BotTemplateError({
        code: "conflict",
        message: `Export target directory is not empty: ${input.directoryPath}.`,
      });
    }
  } else {
    // Reject dangling or existing symlink parents before creating target directory.
    let probe = NodePath.dirname(resolvedTarget);
    while (true) {
      const probeStat = lstatOrNull(probe);
      if (probeStat !== null) {
        if (probeStat.isSymbolicLink()) {
          // Allow OS-level canonical symlink ancestors like /var -> /private/var only if they resolve to a real directory.
          try {
            if (!NodeFS.statSync(probe).isDirectory()) {
              throw new BotTemplateError({
                code: "unsafe_path",
                message: `Export target parent is not a valid directory: ${probe}.`,
              });
            }
          } catch (error) {
            if (isBotTemplateError(error)) throw error;
            throw new BotTemplateError({
              code: "unsafe_path",
              message: `Export target has a dangling symbolic link ancestor: ${probe}.`,
            });
          }
        }
        break;
      }
      const next = NodePath.dirname(probe);
      if (next === probe) break;
      probe = next;
    }
    NodeFS.mkdirSync(resolvedTarget, { recursive: true });
  }

  const canonicalRoot = NodeFS.realpathSync(resolvedTarget);

  // Pre-validate every existing intermediate directory and leaf target before writing any file.
  for (const relPath of plannedFiles.keys()) {
    const segments = relPath.split("/");
    let current = canonicalRoot;
    let relSoFar = "";
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      relSoFar = relSoFar.length === 0 ? segment : `${relSoFar}/${segment}`;
      current = NodePath.join(current, segment);
      const stat = lstatOrNull(current);
      if (stat === null) break;
      if (stat.isSymbolicLink()) {
        throw new BotTemplateError({
          code: "unsafe_path",
          message: `Refusing to traverse or overwrite symbolic link during export: ${relSoFar}.`,
        });
      }
      const isLeaf = index === segments.length - 1;
      if (isLeaf && stat.isDirectory()) {
        throw new BotTemplateError({
          code: "invalid_request",
          message: `Export destination is a directory: ${relSoFar}.`,
        });
      }
      if (!isLeaf && !stat.isDirectory()) {
        throw new BotTemplateError({
          code: "invalid_request",
          message: `Export path segment is not a directory: ${relSoFar}.`,
        });
      }
    }
  }

  const filesWritten: Array<string> = [];
  for (const [relPath, content] of plannedFiles) {
    const relDir = NodePath.posix.dirname(relPath);
    const parentDir = ensureSafeDirectorySegments(canonicalRoot, relDir === "." ? "" : relDir);
    const destination = NodePath.join(parentDir, NodePath.posix.basename(relPath));
    const leafStat = lstatOrNull(destination);
    if (leafStat !== null) {
      if (leafStat.isSymbolicLink()) {
        throw new BotTemplateError({
          code: "unsafe_path",
          message: `Refusing to overwrite symbolic link during export: ${relPath}.`,
        });
      }
      if (leafStat.isDirectory()) {
        throw new BotTemplateError({
          code: "invalid_request",
          message: `Export destination is a directory: ${relPath}.`,
        });
      }
    }
    writeFileAtomically(destination, content);
    filesWritten.push(relPath);
  }

  filesWritten.sort();
  return { canonicalRoot, filesWritten };
};

export const importBotBundleDirectory = (
  directoryPath: string,
  overrideName?: string,
): Effect.Effect<ImportedBotBundle, BotTemplateError> =>
  Effect.try({
    try: () => scanBundleDirectorySync(directoryPath, overrideName),
    catch: (error) =>
      isBotTemplateError(error)
        ? error
        : new BotTemplateError({
            code: "internal",
            message: error instanceof Error ? error.message : String(error),
          }),
  });

export const exportBotBundleDirectory = (
  input: ExportBotBundleInput,
): Effect.Effect<ExportedBotBundle, BotTemplateError> =>
  Effect.try({
    try: () => writeBotBundleDirectorySync(input),
    catch: (error) =>
      isBotTemplateError(error)
        ? error
        : new BotTemplateError({
            code: "internal",
            message: error instanceof Error ? error.message : String(error),
          }),
  });
