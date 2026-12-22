// 职责：从已激活 BotTemplate 版本实例化独立 Bot 的对话框；不打开或创建房间。
// 边界：只调用 bots.create；模板为空时引导到模板管理页创建模板。
import { type Bot, type EnvironmentId } from "@n9tools/contracts";
import { activeBotTemplates } from "@n9tools/client-runtime/state/bot-templates";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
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
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { botEnvironment, botTemplateEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

interface BotCreateFormState {
  readonly templateId: string;
  readonly version: string;
  readonly name: string;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: BotCreateFormState = {
  templateId: "",
  version: "",
  name: "",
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
  const create = useAtomCommand(botEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(props.environmentId));
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const activeTemplates = activeBotTemplates(templatesQuery.data?.templates ?? []);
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
  const selectedTemplate =
    activeTemplates.find((template) => template.templateId === form.templateId) ?? null;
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
    selectedTemplate !== null &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    !form.submitting;

  const resetAndClose = () => {
    if (form.submitting) return;
    setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid || selectedTemplate === null) return;
    updateForm({ submitting: true, error: null });
    const result = await create({
      environmentId: props.environmentId,
      input: {
        templateId: selectedTemplate.templateId,
        pinnedVersion: version,
        name: form.name.trim(),
      },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure });
      return;
    }
    if (result._tag === "Success") props.onCreated?.(result.value);
    resetAndClose();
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
              <T>Create Bot from template</T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose an active template version. The new Bot lives independently of rooms.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Template</T>
              </span>
              <Select
                value={form.templateId}
                disabled={form.submitting}
                onValueChange={(value) => {
                  const nextId = String(value);
                  const tpl = activeTemplates.find((template) => template.templateId === nextId);
                  updateForm({
                    templateId: nextId,
                    version: "",
                    ...(form.name.trim().length === 0 && tpl !== undefined
                      ? { name: tpl.name }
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
                  <T>No active templates yet.</T>{" "}
                  <Link
                    to="/bot-templates"
                    search={{ env: props.environmentId, new: "1" }}
                    onClick={resetAndClose}
                    className="text-primary hover:underline"
                  >
                    <T>Create a template</T>
                  </Link>
                </p>
              ) : null}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Name</T>
              </span>
              <Input
                value={form.name}
                disabled={form.submitting}
                onChange={(event) => updateForm({ name: event.currentTarget.value })}
              />
            </label>
            {versionChoices.length === 0 ? null : (
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Version</T>
                </span>
                <Select
                  value={form.version || String(initialVersion)}
                  disabled={form.submitting}
                  onValueChange={(value) => updateForm({ version: String(value) })}
                >
                  <SelectTrigger aria-label={gt`Version`}>
                    <SelectValue>{versionChoices[0]?.version ?? initialVersion}</SelectValue>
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
            {form.error === null ? null : (
              <p role="alert" className="text-destructive text-xs">
                {form.error}
              </p>
            )}
          </DialogPanel>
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
