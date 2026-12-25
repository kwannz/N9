// 职责：侧栏分组的新建与编辑对话框：名称输入框加该分区条目的勾选列表，三个分区共用。
// 边界：不知道分组存在哪里；Bots / Projects 由调用方写本地状态，Chats 由调用方写服务端线程组。
// 不变量：仅在打开时挂载；名称为空或保存后分组没有成员时不能提交；提交中不能关闭或重复提交；
// 提交带上列表里出现过的全部条目，供调用方保留列表之外的成员。
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import type { SidebarGroupDraft } from "./sidebarSections.logic";

export interface SidebarGroupDialogItem {
  readonly key: string;
  /** The keys the group stores for this item; leave out when that is `key`. */
  readonly memberKeys?: readonly string[];
  readonly label: string;
  /** The other group this item leaves when it is chosen. */
  readonly currentGroup?: string | undefined;
}

export function SidebarGroupDialog(props: {
  /**
   * The group to edit; leave out to create one. `members` holds every member that still exists.
   * Members missing from `items` cannot be unticked and stay in the group.
   */
  readonly group?: { readonly name: string; readonly members: readonly string[] };
  readonly items: readonly SidebarGroupDialogItem[];
  readonly onSubmit: (draft: SidebarGroupDraft) => void | Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { group, items } = props;
  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(group?.members));
  const [busy, setBusy] = useState(false);
  const chosen = items.filter((item) => selected.has(item.key));
  const canSubmit = !busy && name.trim().length > 0 && selected.size > 0;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    const memberKeys = (from: typeof items) =>
      from.flatMap((item) => item.memberKeys ?? [item.key]);
    await props.onSubmit({
      name: name.trim(),
      keys: memberKeys(chosen),
      listed: memberKeys(items),
    });
    props.onClose();
  };
  const setItem = (key: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{group ? <T>Edit group</T> : <T>New group</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt`Group name`}
              autoFocus
              placeholder={gt`Group name`}
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
            />
            <div role="group" aria-label={gt`Items in this group`} className="mt-3 flex flex-col">
              {items.length === 0 ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>Nothing to group yet</T>
                </p>
              ) : null}
              {items.map((item) => (
                <label
                  key={item.key}
                  className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-accent"
                >
                  <Checkbox
                    checked={selected.has(item.key)}
                    disabled={busy}
                    onCheckedChange={(checked) => setItem(item.key, checked)}
                  />
                  <span className="min-w-0 flex-1 truncate" dir={textDirection(item.label)}>
                    {item.label}
                  </span>
                  {item.currentGroup ? (
                    <span className="max-w-32 shrink-0 truncate text-xs text-muted-foreground">
                      <T>
                        In <Var>{item.currentGroup}</Var>
                      </T>
                    </span>
                  ) : null}
                </label>
              ))}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {group ? <T>Save</T> : <T>Create group</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
