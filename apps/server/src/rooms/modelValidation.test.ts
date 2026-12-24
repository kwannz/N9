import { ProviderDriverKind, ProviderInstanceId } from "@n9tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  loadModelValidationContext,
  resolveEnvironmentDefaultModel,
  validateModelSelection,
} from "./modelValidation.ts";

const selection = {
  instanceId: ProviderInstanceId.make("n9"),
  model: "deepseek-chat",
};

describe("modelValidation context", () => {
  it.effect("fails closed when the validation context is missing", () =>
    Effect.sync(() => {
      const missingModel = validateModelSelection(null, null);
      assert.isFalse(missingModel.ok);
      assert.equal(missingModel.issue?.code, "default_model_missing");

      const missingProvider = validateModelSelection(null, selection);
      assert.isFalse(missingProvider.ok);
      assert.equal(missingProvider.issue?.code, "provider_unavailable");
      assert.include(missingProvider.issue?.message ?? "", "provider instance 'n9'");
    }),
  );

  it.effect("returns a null context when settings cannot be read", () =>
    Effect.gen(function* () {
      const context = yield* loadModelValidationContext({
        settings: { getSettings: Effect.fail("settings unavailable" as never) },
        providerRegistry: { getProviders: Effect.succeed([]) },
      } as never);
      assert.isNull(context);
      assert.equal(validateModelSelection(context, selection).issue?.code, "provider_unavailable");
      const resolved = resolveEnvironmentDefaultModel(context);
      assert.isNull(resolved.selection);
      assert.isNotNull(resolved.issue);
    }),
  );

  it.effect("fails closed when provider reads fail", () =>
    Effect.gen(function* () {
      const context = yield* loadModelValidationContext({
        settings: {
          getSettings: Effect.succeed({
            providerInstances: {
              [ProviderInstanceId.make("n9")]: {
                driver: ProviderDriverKind.make("n9"),
                enabled: true,
                config: {},
              },
            },
            projectSettingsOverrides: {},
            providerModelPreferences: {},
          }),
        },
        providerRegistry: { getProviders: Effect.fail("providers unavailable" as never) },
      } as never);
      assert.isNotNull(context);
      assert.deepEqual(context?.providers, []);
      assert.equal(validateModelSelection(context, selection).issue?.code, "provider_unavailable");
    }),
  );
});
