import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { OrcaBotsSidebarSectionView } from "./OrcaBotsSidebarSection";
import { OrcaItemDetailPane } from "./OrcaItemDetailPane";
import { OrcaItemsList } from "./OrcaItemsList";
import { OrcaWorkbenchShell } from "./OrcaWorkbenchShell";
import {
  WORKBENCH_ITEM_NO_FILTER,
  type WorkbenchItem,
  type WorkbenchNeedAsk,
  type WorkbenchSidebarRowModel,
} from "./types";

const NOW = Date.UTC(2026, 6, 10, 12, 0, 0);

function makeItem(number: number, overrides: Partial<WorkbenchItem> = {}): WorkbenchItem {
  return {
    uid: `item:${number}`,
    number,
    ownerBotId: "bot:alpha",
    ownerName: "Alpha",
    roomId: null,
    title: `Task ${number}`,
    description: `Description for task ${number}`,
    doneMeans: null,
    status: "working",
    chatTitle: "Alpha",
    chatKind: "home",
    question: null,
    wait: null,
    closeNote: null,
    snoozedUntil: null,
    links: [],
    lastEventId: `ev:${number}`,
    othersLastEventId: `ev:${number}`,
    lastActivityAt: NOW - number * 60_000,
    createdAt: NOW - number * 120_000,
    updatedAt: NOW - number * 60_000,
    closedAt: null,
    source: "work_ledger",
    ...overrides,
  };
}

function SidebarHarness(props: {
  readonly rows: readonly WorkbenchSidebarRowModel[];
  readonly onOpenRow: (row: WorkbenchSidebarRowModel) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "bots" | "groups" | "attention">("all");
  return (
    <OrcaBotsSidebarSectionView
      rows={props.rows}
      expanded={expanded}
      onToggleExpanded={() => setExpanded((value) => !value)}
      activeKey="bot:alpha"
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      onSearchOpenChange={setSearchOpen}
      onSearchQueryChange={setSearchQuery}
      filter={filter}
      onFilterChange={setFilter}
      onOpenRow={props.onOpenRow}
      now={NOW}
    />
  );
}

function ItemsDetailHarness(props: {
  readonly asks: readonly WorkbenchNeedAsk[];
  readonly items: readonly WorkbenchItem[];
}) {
  const [selected, setSelected] = useState<WorkbenchItem | null>(null);
  if (selected !== null) {
    return <OrcaItemDetailPane item={selected} onBack={() => setSelected(null)} now={NOW} />;
  }
  return (
    <OrcaItemsList
      asks={props.asks}
      items={props.items}
      filter={WORKBENCH_ITEM_NO_FILTER}
      onOpenItem={setSelected}
      now={NOW}
    />
  );
}

describe("Orca bot-workbench UI", () => {
  it("renders mixed Bots and Groups in the sidebar and filters via inline search", async () => {
    const onOpenRow = vi.fn();
    const rows: WorkbenchSidebarRowModel[] = [
      {
        key: "bot:alpha",
        kind: "bot",
        id: "alpha",
        name: "Alpha Reviewer",
        avatar: null,
        status: "attention",
        needsYouCount: 1,
        unread: true,
        previewLine: "Waiting for approval",
        ageAt: NOW - 120_000,
      },
      {
        key: "group:room1",
        kind: "group",
        id: "room1",
        name: "Release Crew",
        avatar: null,
        memberAvatars: [
          { id: "alpha", name: "Alpha Reviewer", avatar: null },
          { id: "beta", name: "Beta Builder", avatar: null },
        ],
        status: "working",
        needsYouCount: 0,
        unread: false,
        previewLine: "Running integration suite",
        ageAt: NOW - 300_000,
      },
    ];

    await using screen = await render(<SidebarHarness rows={rows} onOpenRow={onOpenRow} />);

    await expect.element(screen.getByText("Alpha Reviewer")).toBeVisible();
    await expect.element(screen.getByText("Release Crew")).toBeVisible();
    await expect.element(screen.getByTestId("orca-group-faces")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Search bots and groups" }));
    await userEvent.type(screen.getByRole("searchbox"), "Release");

    await expect.element(screen.getByText("Release Crew")).toBeVisible();
    await expect.element(screen.getByText("Alpha Reviewer")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Open group Release Crew" }));
    expect(onOpenRow).toHaveBeenCalledWith(rows[1]);
  });

  it("caps groups at 5 rows, expands with Show more, and navigates to detail pane with Escape back", async () => {
    const onApprove = vi.fn();
    const asks: WorkbenchNeedAsk[] = [
      {
        key: "proposal:1",
        kind: "proposal",
        botId: "bot:alpha",
        roomId: null,
        title: "Beta → Alpha",
        detail: "Deploy release?",
        primaryAction: { actionKind: "approve", onRun: onApprove },
      },
    ];
    const items: WorkbenchItem[] = [
      makeItem(1, { status: "working", title: "Build step 1" }),
      makeItem(2, { status: "working", title: "Build step 2" }),
      makeItem(3, { status: "working", title: "Build step 3" }),
      makeItem(4, { status: "working", title: "Build step 4" }),
      makeItem(5, { status: "working", title: "Build step 5" }),
      makeItem(6, { status: "working", title: "Build step 6" }),
    ];

    await using screen = await render(<ItemsDetailHarness asks={asks} items={items} />);

    await expect.element(screen.getByText("Beta → Alpha")).toBeVisible();
    await expect.element(screen.getByText("Build step 5")).toBeVisible();
    await expect.element(screen.getByText("Build step 6")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    await expect.element(screen.getByText("Build step 6")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onApprove).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByText("Build step 6"));
    await expect.element(screen.getByTestId("orca-item-detail-pane")).toBeVisible();
    await expect.element(screen.getByText("Description for task 6")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByTestId("orca-items-list")).toBeVisible();
  });

  it("renders three-column shell with toggleable right panel", async () => {
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "700px";
    document.body.append(container);
    await using screen = await render(
      <SidebarProvider>
        <OrcaWorkbenchShell
          title="Alpha Reviewer"
          center={<div>Center chat stream</div>}
          rightPanel={<div>Right activity panel</div>}
          defaultRightOpen
        />
      </SidebarProvider>,
      { container },
    );

    await expect.element(screen.getByText("Center chat stream")).toBeVisible();
    await expect.element(screen.getByTestId("orca-workbench-right-panel")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Hide activity panel" }));
    await expect.element(screen.getByTestId("orca-workbench-right-panel")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show activity panel" }));
    await expect.element(screen.getByTestId("orca-workbench-right-panel")).toBeVisible();
    container.remove();
  });
});
