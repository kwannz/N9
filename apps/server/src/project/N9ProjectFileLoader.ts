import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { PROJECT_FILE_NAME, type N9ProjectFile } from "@n9tools/contracts";
import { N9ProjectFileFromJson } from "@n9tools/shared/n9ProjectFile";

const decodeN9ProjectFileJson = Schema.decodeEffect(N9ProjectFileFromJson);

export class N9ProjectFileLoadError extends Schema.TaggedError<N9ProjectFileLoadError>()(
  "N9ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the project file at ${this.filePath}.`;
  }
}

export class N9ProjectFileLoader extends Context.Service<
  N9ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<N9ProjectFile>>;
  }
>()("n9/project/N9ProjectFileLoader") {}

const logN9ProjectFileLoadError = (error: N9ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: N9ProjectFileLoader["Service"]["load"] = Effect.fn("N9ProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logN9ProjectFileLoadError(
                  new N9ProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<N9ProjectFile>();
      }
      return yield* decodeN9ProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logN9ProjectFileLoadError(
              new N9ProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<N9ProjectFile>())),
        }),
      );
    },
  );

  return N9ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(N9ProjectFileLoader, make);
