// 职责：默认以自定义参数创建独立 Bot，也可从模板创建；创建成功后回调新 Bot。
// 边界：只调用 bots.create；Avatar、Allowed tools、Skills 不渲染但保留原值。
import { type Bot, type EnvironmentId } from "@n9tools/contracts";
import { activeBotTemplates } from "@n9tools/client-runtime/state/bot-templates";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  botRuntimeModeChoices,
  buildBotSpec,
  emptyBotSpecDraft,
  resolveBotSpecModel,
  type BotSpecDraft,
} from "./botSpecDraft";
import { BotSpecFields, useBotSpecOptions } from "./BotSpecFields";
import { botEnvironment, botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

type BotCreateMode = "custom" | "template";

interface BotCreateFormState {
  readonly mode: BotCreateMode;
  readonly draft: BotSpecDraft;
  readonly templateId: string;
  readonly version: string;
  readonly saveAsTemplate: boolean;
  readonly templateName: string | null;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: BotCreateFormState = {
  mode: "custom",
  draft: emptyBotSpecDraft(),
  templateId: "",
  version: "",
  saveAsTemplate: false,
  templateName: null,
  submitting: false,
  error: null,
};

export function BotCreateDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated?: (bot: Bot) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const create = useAtomCommand(botEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(props.environmentId));
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const activeTemplates = activeBotTemplates(templatesQuery.data?.templates ?? []);
  const { providers, modelChoices, defaultModelKey, managedPolicy } = useBotSpecOptions(
    props.environmentId,
  );
  const scopeKey = `${props.environmentId}\u0000${props.open ? "open" : "closed"}`;
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: BotCreateFormState;
  }>(() => ({ scope: scopeKey, form: EMPTY_FORM }));
  const form = storedForm.scope === scopeKey ? storedForm.form : EMPTY_FORM;
  const updateForm = (patch: Partial<BotCreateFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const resolvedModel = resolveBotSpecModel(form.draft, modelChoices, {
    initialModel: null,
    defaultModelKey,
  });
  const runtimeChoices = botRuntimeModeChoices({
    providers,
    selection: resolvedModel.selection,
    managedPolicy,
    resolve: messages,
  });
  const selectedRuntimeChoice = runtimeChoices.find(
    (choice) => choice.mode === form.draft.runtimeModeLimit,
  );
  const selectedTemplate =
    activeTemplates.find((template) => template.templateId === form.templateId) ?? null;
  const templateNameInput = form.templateName ?? form.draft.name;
  const effectiveTemplateName =
    templateNameInput.trim().length > 0 ? templateNameInput.trim() : form.draft.name.trim();
  const templateNameConflict =
    form.mode === "custom" &&
    form.saveAsTemplate &&
    effectiveTemplateName.length > 0 &&
    activeTemplates.some(
      (template) => template.name.trim().toLowerCase() === effectiveTemplateName.toLowerCase(),
    );
  const versionQuery = useEnvironmentQuery(
    selectedTemplate === null
      ? null
      : botTemplateEnvironment.listVersions({
          environmentId: props.environmentId,
          input: { templateId: selectedTemplate.templateId },
        }),
  );
  const versions = versionQuery.data?.versions ?? [];
  const initialVersion = selectedTemplate?.headVersion ?? 1;
  const version = form.version === "" ? initialVersion : Number.parseInt(form.version, 10);
  const valid =
    canCreate &&
    form.draft.name.trim().length > 0 &&
    !form.submitting &&
    !templateNameConflict &&
    (form.mode === "template"
      ? selectedTemplate !== null && Number.isSafeInteger(version) && version > 0
      : resolvedModel.selection !== null && selectedRuntimeChoice?.disabledReason === undefined);

  const resetAndClose = () => {
    if (form.submitting) return;
    setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid) return;
    updateForm({ submitting: true, error: null });
    const savingAsTemplate = form.mode === "custom" && form.saveAsTemplate;
    const finish = (result: Awaited<ReturnType<typeof create>>) => {
      const failure = roomCommandFailure(result);
      if (failure !== null) {
        const errorMessage =
          savingAsTemplate && /bot template named/i.test(failure)
            ? messages(
                msg("An active template with this name already exists. Choose another name."),
              )
            : failure;
        updateForm({ submitting: false, error: errorMessage });
        return;
      }
      if (result._tag === "Success") props.onCreated?.(result.value);
      resetAndClose();
    };
    if (form.mode === "template") {
      const template = selectedTemplate;
      if (template === null) return;
      finish(
        await create({
          environmentId: props.environmentId,
          input: {
            templateId: template.templateId,
            pinnedVersion: version,
            name: form.draft.name.trim(),
          },
        }),
      );
      return;
    }
    const model = resolvedModel.selection;
    if (model === null) return;
    finish(
      await create({
        environmentId: props.environmentId,
        input: {
          spec: buildBotSpec(form.draft, model),
          name: form.draft.name.trim(),
          ...(form.saveAsTemplate
            ? {
                saveAsTemplate: true,
                templateName: effectiveTemplateName,
              }
            : {}),
        },
      }),
    );
  };

  const versionChoices = versions.toSorted((left, right) => right.version - left.version);

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && form.submitting) return;
        if (!open) resetAndClose();
        else props.onOpenChange(open);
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
              <T>Add Bot</T>
            </DialogTitle>
            <DialogDescription>
              <T>The new Bot lives independently of rooms.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <ToggleGroup
              aria-label={gt`Creation mode`}
              value={[form.mode]}
              disabled={form.submitting}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "custom" || value === "template") {
                  updateForm({ mode: value, error: null });
                }
              }}
            >
              <Toggle value="custom">
                <T>Custom</T>
              </Toggle>
              <Toggle value="template">
                <T>From template</T>
              </Toggle>
            </ToggleGroup>
            {form.mode === "custom" ? (
              <>
                <BotSpecFields
                  draft={form.draft}
                  onDraftChange={(draft) => updateForm({ draft })}
                  modelChoices={modelChoices}
                  defaultModelKey={defaultModelKey}
                  initialModel={null}
                  providers={providers}
                  managedPolicy={managedPolicy}
                  disabled={form.submitting}
                  showChangeNote={false}
                  onNavigate={resetAndClose}
                />
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={form.saveAsTemplate}
                    disabled={form.submitting}
                    onCheckedChange={(checked) =>
                      updateForm({
                        saveAsTemplate: checked === true,
                        ...(checked === true ? {} : { templateName: null }),
                      })
                    }
                  />
                  <T>Save as template</T>
                </label>
                {form.saveAsTemplate ? (
                  <div className="flex flex-col gap-1.5 text-sm">
                    <label className="flex flex-col gap-1.5">
                      <span className="font-medium">
                        <T>Template name</T>
                      </span>
                      <Input
                        value={templateNameInput}
                        disabled={form.submitting}
                        onChange={(event) =>
                          updateForm({ templateName: event.currentTarget.value })
                        }
                      />
                    </label>
                    {templateNameInput.trim().length === 0 ? (
                      <p className="text-muted-foreground text-xs">
                        <T>Leave blank to use the Bot name.</T>
                      </p>
                    ) : null}
                    {templateNameConflict ? (
                      <p role="alert" className="text-sm text-destructive">
                        <T>
                          An active template with this name already exists. Choose another name.
                        </T>
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">
                    <T>Template</T>
                  </span>
                  <Select
                    value={form.templateId}
                    disabled={form.submitting}
                    onValueChange={(value) => {
                      const nextId = String(value);
                      const tpl = activeTemplates.find(
                        (template) => template.templateId === nextId,
                      );
                      updateForm({
                        templateId: nextId,
                        version: "",
                        ...(form.draft.name.trim().length === 0 && tpl !== undefined
                          ? {
                              draft: {
                                ...form.draft,
                                name: tpl.name,
                              },
                            }
                          : {}),
                      });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Template`}>
                      <SelectValue>
                        {selectedTemplate === null ? <T>Pick a template</T> : selectedTemplate.name}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {activeTemplates.map((template) => (
                        <SelectItem key={template.templateId} value={template.templateId}>
                          {template.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {activeTemplates.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      <T>No active templates yet. Create one first.</T>{" "}
                      <Link
                        to="/bot-templates"
                        search={{ env: props.environmentId, new: "1" }}
                        aria-disabled={form.submitting}
                        tabIndex={form.submitting ? -1 : undefined}
                        onClick={(event) => {
                          if (form.submitting) {
                            event.preventDefault();
                            return;
                          }
                          resetAndClose();
                        }}
                        className={
                          form.submitting
                            ? "text-primary hover:underline pointer-events-none opacity-64"
                            : "text-primary hover:underline"
                        }
                      >
                        <T>Create a new template</T>
                      </Link>
                    </p>
                  ) : null}
                </label>
                {versionChoices.length === 0 ? null : (
                  <label className="flex flex-col gap-1.5 text-sm">
                    <span className="font-medium">
                      <T>Version</T>
                    </span>
                    <Select
                      value={String(version)}
                      disabled={form.submitting}
                      onValueChange={(value) => updateForm({ version: String(value) })}
                    >
                      <SelectTrigger aria-label={gt`Version`}>
                        <SelectValue>{`v${version}`}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {versionChoices.map((choice) => (
                          <SelectItem key={choice.version} value={String(choice.version)}>
                            {`v${choice.version}`}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>
                )}
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">
                    <T>Name</T>
                  </span>
                  <Input
                    value={form.draft.name}
                    disabled={form.submitting}
                    onChange={(event) =>
                      updateForm({ draft: { ...form.draft, name: event.currentTarget.value } })
                    }
                  />
                </label>
              </>
            )}
          </DialogPanel>
          {form.error === null ? null : (
            <p role="alert" className="px-6 pb-2 text-sm text-destructive">
              {form.error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={form.submitting}
              onClick={resetAndClose}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid}>
              {form.submitting ? <T>Creating…</T> : <T>Create</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
