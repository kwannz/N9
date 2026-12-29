// oxlint-disable effecttsgo/node-builtin-import -- Test uses temp directories for importDirectory/exportDirectory coverage.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  BotTemplateId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type AuthEnvironmentScope,
  type BotTemplateSpec,
  type ServerProvider,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { CurrentCaller } from "../rooms/access/RoomManagementGuard.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotTemplateService from "./BotTemplateService.ts";

const baseSpec: BotTemplateSpec = {
  persona: "Disciplined engineer",
  defaultModel: {
    instanceId: ProviderInstanceId.make("n9"),
    model: "deepseek-chat",
  },
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  skills: [],
  seedNotes: ["Keep changes minimal"],
};

const makeOwnerCaller = (
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthOrchestrationReadScope,
    AuthProvidersManageScope,
    AuthFilesystemReadScope,
    AuthFilesystemWriteScope,
  ],
) => ({
  kind: "ws_session" as const,
  sessionId: AuthSessionId.make("sess-owner"),
  scopes,
});

const testProvider = {
  instanceId: ProviderInstanceId.make("n9"),
  driver: ProviderDriverKind.make("n9"),
  displayName: "N9 Harness",
  enabled: true,
  installed: true,
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  models: [
    {
      slug: "deepseek-chat",
      name: "DeepSeek Chat",
      aliases: ["deepseek-flash"],
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    {
      slug: "env-default-model",
      name: "Env Default Model",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: "legacy-model",
      name: "Legacy Model",
      isCustom: false,
      isLegacy: true,
      capabilities: null,
    },
    {
      slug: "gpt-image-1",
      name: "GPT Image 1",
      isCustom: false,
      supportsTextGeneration: false,
      capabilities: null,
    },
    {
      slug: "model-with-options",
      name: "Model With Options",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            currentValue: "low",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
  ],
} as unknown as ServerProvider;

const withTemplateDb = <A, E>(
  run: (
    service: BotTemplateService.BotTemplateServiceShape,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const service = yield* BotTemplateService.BotTemplateService;
    return yield* run(service);
  }).pipe(
    Effect.provide(
      BotTemplateService.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(
          Layer.mergeAll(
            ServerSettings.layerTest({
              defaultModelSelection: {
                instanceId: ProviderInstanceId.make("n9"),
                model: "env-default-model",
              },
              providerInstances: {
                [ProviderInstanceId.make("n9")]: {
                  driver: ProviderDriverKind.make("n9"),
                  enabled: true,
                  config: {},
                },
              },
            }),
            ProviderRegistryMock.layer([testProvider]),
          ),
        ),
      ),
    ),
  );

describe("BotTemplateService", () => {
  it.effect(
    "hides bot_snapshot templates from list and refuses to hard-delete referenced snapshots",
    () =>
      withTemplateDb((service) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const now = "2026-01-01T00:00:00.000Z";
          const specJson = JSON.stringify(baseSpec);
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:snapshot', 'bot:snapshot', 'bot:snapshot', 'active', 1,
              '{"kind":"bot_snapshot"}', ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES ('tpl:snapshot', 1, ${specJson}, 'hash-1', NULL, ${now})
          `;
          yield* sql`
            INSERT INTO bots (
              bot_id, name, name_key, status, template_id, pinned_version,
              baseline_json, overrides_json, standalone_thread_id,
              created_at, updated_at, deleted_at
            ) VALUES (
              'bot:1', 'SnapshotBot', 'snapshotbot', 'active', 'tpl:snapshot', 1,
              ${specJson}, '{}', NULL, ${now}, ${now}, NULL
            )
          `;

          expect((yield* service.list({})).templates).toEqual([]);
          expect((yield* service.list({ includeDeleted: true })).templates).toEqual([]);
          const inUse = yield* service
            .remove({ templateId: BotTemplateId.make("tpl:snapshot"), mode: "hard" })
            .pipe(Effect.flip);
          expect(inUse.code).toBe("in_use");

          yield* sql`DELETE FROM bots WHERE bot_id = 'bot:1'`;
          const removed = yield* service.remove({
            templateId: BotTemplateId.make("tpl:snapshot"),
            mode: "hard",
          });
          expect(removed.mode).toBe("hard");
          expect(
            yield* sql`SELECT template_id FROM bot_templates WHERE template_id = 'tpl:snapshot'`,
          ).toEqual([]);
        }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
      ),
  );

  it.effect(
    "filters snapshots in SQL before decoding and keeps manual rows including deleted ones",
    () =>
      withTemplateDb((service) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const now = "2026-01-01T00:00:00.000Z";
          const specJson = JSON.stringify(baseSpec);
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:corrupt-snapshot', 'bot:corrupt', 'bot:corrupt', 'active', 1,
              '{"kind":"bot_snapshot"}', ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES ('tpl:corrupt-snapshot', 1, '{not json', 'hash-corrupt', NULL, ${now})
          `;
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:manual', 'Manual', 'manual', 'active', 1,
              '{"kind":"manual"}', ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES ('tpl:manual', 1, ${specJson}, 'hash-manual', NULL, ${now})
          `;
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:deleted', 'Deleted', 'deleted', 'deleted', 1,
              '{"kind":"manual"}', ${now}, ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES ('tpl:deleted', 1, ${specJson}, 'hash-deleted', NULL, ${now})
          `;
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:legacysource', 'Legacy', 'legacy', 'active', 1,
              '{"kind":"legacy_bot","legacyBotId":"bot:old"}', ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES ('tpl:legacysource', 1, ${specJson}, 'hash-legacy', NULL, ${now})
          `;

          expect(
            (yield* service.list({})).templates.map((template) => template.templateId).toSorted(),
          ).toEqual(["tpl:legacysource", "tpl:manual"]);
          expect(
            (yield* service.list({ includeDeleted: true })).templates
              .map((template) => template.templateId)
              .toSorted(),
          ).toEqual(["tpl:deleted", "tpl:legacysource", "tpl:manual"]);
        }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
      ),
  );

  it.effect("enforces commandId idempotent replay vs conflicting payload", () =>
    withTemplateDb((service) =>
      Effect.gen(function* () {
        const first = yield* service.create({
          name: "Builder",
          spec: baseSpec,
          commandId: "cmd-create-1",
        });
        const replay = yield* service.create({
          name: "Builder",
          spec: baseSpec,
          commandId: "cmd-create-1",
        });
        expect(replay).toEqual(first);

        const conflict = yield* service
          .create({
            name: "Builder-Different",
            spec: baseSpec,
            commandId: "cmd-create-1",
          })
          .pipe(Effect.flip);
        expect(conflict.code).toBe("conflict");

        const crossActionConflict = yield* service
          .update({
            templateId: first.templateId,
            expectedHeadVersion: 1,
            name: "BuilderV2",
            commandId: "cmd-create-1",
          })
          .pipe(Effect.flip);
        expect(crossActionConflict.code).toBe("conflict");
      }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
    ),
  );

  it.effect("enforces CAS expectedHeadVersion on update and tracks immutable versions", () =>
    withTemplateDb((service) =>
      Effect.gen(function* () {
        const created = yield* service.create({
          name: "Architect",
          spec: baseSpec,
          changeNote: "initial",
        });
        expect(created.headVersion).toBe(1);

        const updated = yield* service.update({
          templateId: created.templateId,
          expectedHeadVersion: 1,
          spec: { ...baseSpec, persona: "Updated architect" },
          changeNote: "v2 persona",
        });
        expect(updated.headVersion).toBe(2);
        expect(updated.spec.persona).toBe("Updated architect");

        const stale = yield* service
          .update({
            templateId: created.templateId,
            expectedHeadVersion: 1,
            spec: { ...baseSpec, persona: "Stale write" },
          })
          .pipe(Effect.flip);
        expect(stale.code).toBe("conflict");

        const v1 = yield* service.getVersion({ templateId: created.templateId, version: 1 });
        expect(v1.spec.persona).toBe("Disciplined engineer");

        const versions = yield* service.listVersions({ templateId: created.templateId });
        expect(versions.versions.map((v) => v.version)).toEqual([2, 1]);

        const cloned = yield* service.clone({
          sourceTemplateId: created.templateId,
          sourceVersion: 1,
          name: "ArchitectClone",
        });
        expect(cloned.headVersion).toBe(1);
        expect(cloned.spec.persona).toBe("Disciplined engineer");
        expect(cloned.source).toEqual({
          kind: "cloned",
          sourceTemplateId: created.templateId,
          sourceVersion: 1,
        });
      }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
    ),
  );

  it.effect(
    "handles soft-delete, restore name_key conflict with newName resolution, and hard-delete in_use guard",
    () =>
      withTemplateDb((service) =>
        Effect.gen(function* () {
          const original = yield* service.create({ name: "Lead", spec: baseSpec });
          const removed = yield* service.remove({ templateId: original.templateId });
          expect(removed.mode).toBe("soft");
          expect(removed.deletedAt).not.toBeNull();

          expect((yield* service.list({})).templates).toEqual([]);
          expect((yield* service.list({ includeDeleted: true })).templates.length).toBe(1);

          // Another active template can now claim "Lead" (case-insensitive).
          const replacement = yield* service.create({ name: "lead", spec: baseSpec });
          expect(replacement.name).toBe("lead");

          // Restoring original without newName must fail with conflict.
          const restoreConflict = yield* service
            .restore({ templateId: original.templateId })
            .pipe(Effect.flip);
          expect(restoreConflict.code).toBe("conflict");

          // Restoring with newName succeeds cleanly.
          const restored = yield* service.restore({
            templateId: original.templateId,
            newName: "Lead-Restored",
          });
          expect(restored.status).toBe("active");
          expect(restored.name).toBe("Lead-Restored");
          expect(restored.deletedAt).toBeNull();

          // Hard delete must fail closed if room_member_instances references this template.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO rooms (
              room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
              runtime_mode_ceiling, orchestration_json, epoch, route_generation,
              metadata_version, paused, archived_at, created_at, updated_at
            ) VALUES (
              'room:ref-1', 'Ref Room', NULL, 'User', 'mentions', 4,
              'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
              0, 0, 0, 0, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            )
          `;
          yield* sql`
            INSERT INTO room_member_instances (
              instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
              display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
              current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
              created_at, updated_at
            ) VALUES (
              'rmi:1', 'room:ref-1', NULL, ${restored.templateId}, 1, 'removed',
              'Lead-Restored', ${JSON.stringify(baseSpec)}, '{}', '{"kind":"all_mounted"}', '[]',
              NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1,
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z'
            )
          `;

          const hardInUse = yield* service
            .remove({ templateId: restored.templateId, mode: "hard" })
            .pipe(Effect.flip);
          expect(hardInUse.code).toBe("in_use");

          // Unreferenced template can be hard-deleted.
          const hardOk = yield* service.remove({
            templateId: replacement.templateId,
            mode: "hard",
          });
          expect(hardOk.mode).toBe("hard");
          const notFound = yield* service
            .get({ templateId: replacement.templateId })
            .pipe(Effect.flip);
          expect(notFound.code).toBe("not_found");
        }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
      ),
  );

  it.effect("validates and normalizes template default models", () =>
    withTemplateDb((service) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const insertSource = (id: string, defaultModel: BotTemplateSpec["defaultModel"]) =>
          Effect.gen(function* () {
            const specJson = JSON.stringify({ ...baseSpec, defaultModel });
            yield* sql`
              INSERT INTO bot_templates (
                template_id, name, name_key, status, head_version, source_json,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${id}, ${id}, ${id}, 'active', 1, '{"kind":"manual"}',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
              )
            `;
            yield* sql`
              INSERT INTO bot_template_versions (
                template_id, version, spec_json, content_hash, change_note, created_at
              ) VALUES (
                ${id}, 1, ${specJson}, 'hash-1',
                NULL, '2026-01-01T00:00:00.000Z'
              )
            `;
          });
        yield* insertSource("tpl:alias-source", {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-flash",
        });
        yield* insertSource("tpl:bad-source", {
          instanceId: ProviderInstanceId.make("n9"),
          model: "gpt-image-1",
        });
        const n9 = ProviderInstanceId.make("n9");
        const cases = [
          ["unknown", { instanceId: n9, model: "missing-model" }, "model_unavailable"],
          ["legacy", { instanceId: n9, model: "legacy-model" }, "model_unavailable"],
          ["image", { instanceId: n9, model: "gpt-image-1" }, "model_unavailable"],
          [
            "options",
            {
              instanceId: n9,
              model: "model-with-options",
              options: [{ id: "effort", value: "turbo" }],
            },
            "invalid_model_options",
          ],
        ] as const;
        for (const [label, defaultModel, code] of cases) {
          const rejected = yield* service
            .create({ name: `bad-${label}`, spec: { ...baseSpec, defaultModel } })
            .pipe(Effect.flip);
          expect(rejected.code).toBe(code);
        }
        const badClone = yield* service
          .clone({
            sourceTemplateId: BotTemplateId.make("tpl:bad-source"),
            name: "Bad clone",
          })
          .pipe(Effect.flip);
        expect(badClone.code).toBe("model_unavailable");
        expect(badClone.message).toContain("gpt-image-1");
        const cloned = yield* service.clone({
          sourceTemplateId: BotTemplateId.make("tpl:alias-source"),
          name: "Alias clone",
        });
        expect(cloned.spec.defaultModel).toEqual({
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        });
      }).pipe(Effect.provideService(CurrentCaller, makeOwnerCaller())),
    ),
  );

  it.effect("fails closed when caller is missing, bot_mcp, or lacks filesystem scopes", () =>
    withTemplateDb((service) =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-tpl-svc-"));
        try {
          NodeFS.writeFileSync(NodePath.join(tempDir, "SOUL.md"), "Imported persona");

          const noCaller = yield* service.list({}).pipe(Effect.flip);
          expect(noCaller.code).toBe("forbidden");

          const botCaller = yield* service.create({ name: "BotAttempt", spec: baseSpec }).pipe(
            Effect.provideService(CurrentCaller, {
              kind: "bot_mcp",
              threadId: ThreadId.make("thread-1"),
            }),
            Effect.flip,
          );
          expect(botCaller.code).toBe("forbidden");

          const missingFsRead = yield* service
            .importDirectory({ directoryPath: tempDir })
            .pipe(
              Effect.provideService(CurrentCaller, makeOwnerCaller([AuthProvidersManageScope])),
              Effect.flip,
            );
          expect(missingFsRead.code).toBe("forbidden");

          const imported = yield* service
            .importDirectory({
              directoryPath: tempDir,
              name: "ImportedBot",
              commandId: "cmd-import-1",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemReadScope]),
              ),
            );
          expect(imported.template.name).toBe("ImportedBot");
          expect(imported.template.spec.persona).toBe("Imported persona");
          expect(imported.template.spec.defaultModel).toEqual({
            instanceId: ProviderInstanceId.make("n9"),
            model: "env-default-model",
          });

          const exportTarget = NodePath.join(tempDir, "out");
          const missingFsWrite = yield* service
            .exportDirectory({
              templateId: imported.template.templateId,
              directoryPath: exportTarget,
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemReadScope]),
              ),
              Effect.flip,
            );
          expect(missingFsWrite.code).toBe("forbidden");

          const exported = yield* service
            .exportDirectory({
              templateId: imported.template.templateId,
              directoryPath: exportTarget,
              commandId: "cmd-export-1",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemWriteScope]),
              ),
            );
          expect(exported.filesWritten).toContain("SOUL.md");

          // Idempotent replay of exportDirectory succeeds even though directory is now non-empty.
          const replayedExport = yield* service
            .exportDirectory({
              templateId: imported.template.templateId,
              directoryPath: exportTarget,
              commandId: "cmd-export-1",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemWriteScope]),
              ),
            );
          expect(replayedExport).toEqual(exported);

          // Removing the source directory after import must NOT break idempotent commandId replay.
          NodeFS.rmSync(NodePath.join(tempDir, "SOUL.md"));
          const replayedImport = yield* service
            .importDirectory({
              directoryPath: tempDir,
              name: "ImportedBot",
              commandId: "cmd-import-1",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemReadScope]),
              ),
            );
          expect(replayedImport).toEqual(imported);

          // Reusing an export commandId for importDirectory fails closed with conflict before scanning disk.
          const crossActionImportConflict = yield* service
            .importDirectory({
              directoryPath: NodePath.join(tempDir, "non-existent-dir"),
              commandId: "cmd-export-1",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemReadScope]),
              ),
              Effect.flip,
            );
          expect(crossActionImportConflict.code).toBe("conflict");

          // Concurrent exportDirectory calls with the same commandId serialize cleanly without double-write conflict.
          const concurrentExportDir = NodePath.join(tempDir, "concurrent-out");
          const [firstConcurrent, secondConcurrent] = yield* Effect.all(
            [
              service.exportDirectory({
                templateId: imported.template.templateId,
                directoryPath: concurrentExportDir,
                commandId: "cmd-export-concurrent",
              }),
              service.exportDirectory({
                templateId: imported.template.templateId,
                directoryPath: concurrentExportDir,
                commandId: "cmd-export-concurrent",
              }),
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.provideService(
              CurrentCaller,
              makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemWriteScope]),
            ),
          );
          expect(secondConcurrent).toEqual(firstConcurrent);

          // Mismatched payload on an existing export commandId fails with conflict without overwriting disk.
          const sentinelPath = NodePath.join(concurrentExportDir, "SOUL.md");
          NodeFS.writeFileSync(sentinelPath, "sentinel-untouched");
          const exportConflict = yield* service
            .exportDirectory({
              templateId: imported.template.templateId,
              directoryPath: concurrentExportDir,
              overwrite: true,
              commandId: "cmd-export-concurrent",
            })
            .pipe(
              Effect.provideService(
                CurrentCaller,
                makeOwnerCaller([AuthProvidersManageScope, AuthFilesystemWriteScope]),
              ),
              Effect.flip,
            );
          expect(exportConflict.code).toBe("conflict");
          expect(NodeFS.readFileSync(sentinelPath, "utf8")).toBe("sentinel-untouched");
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    ),
  );
});
