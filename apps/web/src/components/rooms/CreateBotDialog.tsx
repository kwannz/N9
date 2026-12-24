// 职责：新建 Bot 对话框：填写名称、人设、运行模式上限、管理员与默认模型，创建后不加入任何房间。
// 边界：只调用 rooms.createBot；字段与入参规则来自 NewBotFields.tsx；Bot 列表由该命令自行刷新。
// 不变量：仅在打开时挂载；名称为空、没有可用模型或无权限时不能提交；提交中不能关闭或重复提交；失败时保留已填内容。
import type { EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { botModelChoices, selectPreferredBotModel } from "../chat/threadN9BotsPanel.logic";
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
import { toastManager } from "../ui/toast";
import { BotModelSelect, EMPTY_NEW_BOT, NewBotFields, newBotInput } from "./NewBotFields";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

export function CreateBotDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const createBot = useAtomCommand(roomEnvironment.createBot, { reportFailure: false });
  const canCreate = useAtomValue(roomEnvironment.createBot.permissionAtom(environmentId));
  const [draft, setDraft] = useState(EMPTY_NEW_BOT);
  const [modelKey, setModelKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choices = botModelChoices(providerInstanceEntriesFor(providers, settings, null));
  const model =
    choices.find((choice) => choice.key === modelKey) ??
    selectPreferredBotModel(null, choices, null) ??
    choices[0] ??
    null;
  const canSubmit =
    !submitting && canCreate && draft.newBotName.trim().length > 0 && model !== null;

  const submit = async () => {
    if (!canSubmit || model === null) return;
    setSubmitting(true);
    setError(null);
    const created = await createBot({ environmentId, input: newBotInput(draft, model) });
    setSubmitting(false);
    if (created._tag !== "Success") {
      setError(roomCommandFailure(created));
      return;
    }
    toastManager.add({ type: "success", title: gt`Created ${{ name: created.value.name }}` });
    props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New bot</T>
            </DialogTitle>
            <DialogDescription>
              <T>You can add it to rooms later.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <NewBotFields
              draft={draft}
              disabled={submitting}
              adminHint={<T>Other bots only work in the folders of their rooms.</T>}
              onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
            />
            <BotModelSelect
              choices={choices}
              selected={model}
              disabled={submitting}
              onChange={setModelKey}
            />
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              <T>Create bot</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
