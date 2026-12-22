/**
 * 职责：读写用户尚未发出的内容（待发聊天、草稿、离线完成/稍后处理），存放在系统不会清理的目录。
 * 边界：只依赖 n9Platform 的文件接口；可重新拉取的数据仍用 readCacheFile/writeCacheFile。
 * 不变量：旧版缓存副本只在持久副本写成功后才删除；持久副本一旦存在就优先，残留缓存副本不会复活。
 */
import { n9Platform } from "./native.ts";

/** The saved file, carried over once from the cache directory where older builds kept it. */
export async function readDurableFile(path: string): Promise<string | undefined> {
  const platform = n9Platform();
  const saved = await platform.readDataFile(path);
  const contents = saved ?? (await platform.readCacheFile(path));
  if (contents === undefined) return undefined;
  try {
    if (saved === undefined) await platform.writeDataFile(path, contents);
    await platform.removeCacheFiles(path);
  } catch {
    // The cached copy is still there, so the next launch carries it over.
  }
  return contents;
}

export function writeDurableFile(path: string, contents: string): Promise<void> {
  return n9Platform().writeDataFile(path, contents);
}
