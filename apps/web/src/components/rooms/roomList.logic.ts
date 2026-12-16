// 职责：把房间列表分成默认显示的活动房间与折叠的已归档房间。
// 边界：只读契约里的 archivedAt，不发请求、不依赖 React。
// 不变量：每个房间恰好落在一侧；活动房间保持服务端顺序，已归档房间最近归档的在前。

interface ArchivableRoom {
  readonly room: { readonly archivedAt: string | null };
}

export function splitArchivedRooms<Summary extends ArchivableRoom>(
  rooms: ReadonlyArray<Summary>,
): { readonly active: ReadonlyArray<Summary>; readonly archived: ReadonlyArray<Summary> } {
  const active: Array<Summary> = [];
  const archived: Array<Summary> = [];
  for (const summary of rooms) {
    if (summary.room.archivedAt === null) active.push(summary);
    else archived.push(summary);
  }
  // ISO timestamps sort lexically.
  archived.sort((a, b) => (b.room.archivedAt ?? "").localeCompare(a.room.archivedAt ?? ""));
  return { active, archived };
}
