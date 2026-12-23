// 职责：BotTemplate 新建/编辑对话框；编辑时以 expectedHeadVersion 自动递增版本。
// 边界：只调用 botTemplates.create / botTemplates.update；不渲染 Avatar、Allowed tools、Skills，但保留其原值。
import type {
  BotTemplate,
  BotTemplateSpec,
  EnvironmentId,
  ModelSelection,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import {
  botRuntimeModeChoices,
  botSpecDraftFromTemplate,
  buildBotSpec,
  emptyBotSpecDraft,
  resolveBotSpecModel,
  type BotSpecDraft,
} from "./botSpecDraft";
import { BotSpecFields, useBotSpecOptions } from "./BotSpecFields";

export function BotTemplateEditorDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly template: BotTemplate | null;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const { providers, modelChoices, defaultModelKey, managedPolicy } = useBotSpecOptions(
    props.environmentId,
  );
  const [draft, setDraft] = useState<BotSpecDraft>(() =>
    props.template === null ? emptyBotSpecDraft() : botSpecDraftFromTemplate(props.template),
  );
  const initialModel: ModelSelection | null = props.template?.spec.defaultModel ?? null;
  const resolvedModel = resolveBotSpecModel(draft, modelChoices, {
    initialModel,
    defaultModelKey,
  });
  const runtimeChoices = botRuntimeModeChoices({
    providers,
    selection: resolvedModel.selection,
    managedPolicy,
    resolve: messages,
  });
  const selectedRuntimeChoice = runtimeChoices.find(
    (choice) => choice.mode === draft.runtimeModeLimit,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const createTemplate = useAtomCommand(botTemplateEnvironment.create, { reportFailure: false });
  const updateTemplate = useAtomCommand(botTemplateEnvironment.update, { reportFailure: false });
  const canCreate = useAtomValue(botTemplateEnvironment.create.permissionAtom(props.environmentId));
  const canUpdate = useAtomValue(botTemplateEnvironment.update.permissionAtom(props.environmentId));
  const canSave = props.template === null ? canCreate : canUpdate;
  const valid =
    draft.name.trim().length > 0 &&
    resolvedModel.selection !== null &&
    selectedRuntimeChoice?.disabledReason === undefined &&
    canSave &&
    !submitting;

  const submit = async () => {
    const model = resolvedModel.selection;
    if (!valid || model === null) return;
    setSubmitting(true);
    setError(null);
    const spec: BotTemplateSpec = buildBotSpec(draft, model);
    const note = draft.changeNote.trim();
    const result =
      props.template === null
        ? await createTemplate({
            environmentId: props.environmentId,
            input: {
              name: draft.name.trim(),
              spec,
            },
          })
        : await updateTemplate({
            environmentId: props.environmentId,
            input: {
              templateId: props.template.templateId,
              expectedHeadVersion: props.template.headVersion,
              name: draft.name.trim(),
              spec,
              ...(note.length > 0 ? { changeNote: note } : {}),
            },
          });
    setSubmitting(false);
    setError(roomCommandFailure(result));
    if (result._tag === "Success") props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (submitting) return;
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.template === null ? <T>New template</T> : <T>Edit template</T>}
            </DialogTitle>
            <DialogDescription>
              <T>
                Templates are reusable bot definitions. Rooms instantiate them as isolated member
                instances pinned to a version.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <BotSpecFields
              draft={draft}
              onDraftChange={setDraft}
              modelChoices={modelChoices}
              defaultModelKey={defaultModelKey}
              initialModel={initialModel}
              providers={providers}
              managedPolicy={managedPolicy}
              disabled={submitting}
              showChangeNote={props.template !== null}
              onNavigate={() => {
                if (!submitting) props.onClose();
              }}
            />
          </DialogPanel>
          {error === null ? null : (
            <p role="alert" className="px-6 pb-2 text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid}>
              <T>Save template</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
