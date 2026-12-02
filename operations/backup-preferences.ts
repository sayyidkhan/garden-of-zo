import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const defaultPath = join(import.meta.dir, "backup-preferences.local.json");

export const backupPreferences = ["back-up", "do-not-back-up", "not-assigned"] as const;
type BackupPreference = typeof backupPreferences[number];

export async function readBackupPreferences(path = defaultPath): Promise<{ excluded: Set<string>; included: Set<string> }> {
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { excluded: new Set(), included: new Set() };
    throw error;
  }
  if (text.length > 262144) throw new Error("Invalid backup preferences");
  const data = JSON.parse(text);
  const validIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= 2000 &&
    ids.every(id => typeof id === "string" && id.startsWith("database:") && id.length <= 4096);
  const included = data?.included === undefined ? [] : data.included;
  if (!validIds(data?.excluded) || !validIds(included)) {
    throw new Error("Invalid backup preferences");
  }
  const excluded = new Set<string>(data.excluded);
  if (included.some(id => excluded.has(id))) throw new Error("Invalid backup preferences");
  return { excluded, included: new Set(included) };
}

export function createBackupPreferences(path = defaultPath) {
  let queue = Promise.resolve();
  return {
    save: (inventory: any, databaseId: string, preference: BackupPreference) => {
      const update = queue.then(async () => {
        if (inventory.stale || !inventory.coverage?.databases?.complete ||
            !inventory.databases.some((row: any) => row.id === databaseId && !row.backupOnly)) {
          throw new Error("Choose a source database from a fresh, complete inventory.");
        }
        const { excluded, included } = await readBackupPreferences(path);
        excluded.delete(databaseId);
        included.delete(databaseId);
        if (preference === "do-not-back-up") excluded.add(databaseId);
        if (preference === "back-up") included.add(databaseId);
        const text = JSON.stringify({ excluded: [...excluded].sort(), included: [...included].sort() }) + "\n";
        if (Math.max(excluded.size, included.size) > 2000 || text.length > 262144) throw new Error("Too many backup preferences");
        const temporary = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
          await rename(temporary, path);
        } finally { await unlink(temporary).catch(() => {}); }
        return { databaseId, preference, excluded: excluded.has(databaseId) };
      });
      queue = update.then(() => {}, () => {});
      return update;
    }
  };
}
