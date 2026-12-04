import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { nativeBackupCommand } from "./native-backups";

type Row = Record<string, any>;
export class BackupCopyDeleteError extends Error {
  constructor(message: string, public status = 409) { super(message); }
}
const dated = /^20\d{6}T\d{6}(?:\.\d{6})?Z$/;
const workspace = "/home/workspace";
const ledger = workspace + "/Start/pal/pal-projects/stakefolio/stakefolio-ledger";
const aliases: Record<string, string> = {
  [workspace + "/Start/garden-of-zo/zo-order-tracker/zorder-data/zorder.sqlite"]: workspace + "/Data/zorder/zorder.sqlite",
  [workspace + "/hackathon/itachiscrow/.zo-data/usage.sqlite"]: workspace + "/Github/itachiscrow/.zo-data/usage.sqlite"
};
export function backupCopyDeletionCapability(row: Row, copy: Row) {
  const unavailable = { available: false, reason: "Protected copy or unconfirmed source. Delete it through the owning project's recovery procedure." };
  if (row.backupOnly || !row.path || !copy.path || row.path === copy.path || copy.id !== "database:" + copy.path || resolve(copy.path) !== copy.path) return unavailable;
  const name = basename(row.path);
  if (nativeBackupCommand(row)) {
    const root = "/root/.hermes/backups/" + row.nativeBackupOwner.toLowerCase();
    const parts = copy.path.slice(root.length + 1).split("/");
    if (copy.path.startsWith(root + "/") && parts.length === 2 && dated.test(parts[0]) && parts[1] === name) return { available: true };
  }
  for (const source of [row.path, aliases[row.path]].filter(Boolean)) {
    const root = source.startsWith(ledger + "/") ? ledger + "/backups/garden-databases" : workspace + "/Data/database-backups";
    const key = createHash("sha256").update(source).digest("hex").slice(0, 16);
    const parts = copy.path.slice(root.length + 1).split("/");
    if (copy.path.startsWith(root + "/") && parts.length === 3 && dated.test(parts[0]) && parts[1] === key && parts[2] === name) return { available: true };
  }
  return unavailable;
}

export function backupCopyRetentionKind(row: Row, copy: Row) {
  if (backupCopyDeletionCapability(row, copy).available) return "ordinary";
  if (nativeBackupCommand(row) && row.nativeBackupOwner === "Orin") {
    const folder = basename(row.path) === "karma.sqlite" ? "current-karma" : "current-projects";
    if (copy.path === "/root/.hermes/backups/orin/" + folder + "/" + basename(row.path)) return "ordinary";
  }
  return "retained";
}

async function run(inventory: any, databaseId: string, copyId: string, fingerprint?: string) {
  const scratch = join(import.meta.dir, "../_scratch");
  await mkdir(scratch, { recursive: true });
  const folder = await mkdtemp(join(scratch, "copy-delete-"));
  try {
    const input = join(folder, "inventory.json");
    await writeFile(input, JSON.stringify(inventory), { mode: 0o600 });
    const command = ["python3", join(import.meta.dir, "backup_copy_delete.py"), "--inventory", input, "--database", databaseId, "--copy", copyId];
    if (fingerprint) command.push("--fingerprint", fingerprint);
    const child = Bun.spawn(command, { env: { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" }, stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => child.kill(), 30_000);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      let result;
      try { result = JSON.parse(text); } catch { throw new BackupCopyDeleteError("The copy could not be checked. Refresh Garden and try again."); }
      if (code !== 0 || result.error) throw new BackupCopyDeleteError(result.error || "The copy could not be deleted.");
      return result;
    } finally { clearTimeout(timer); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}

export function createBackupCopyDelete(collect: () => Promise<any>, execute = run, now = Date.now, capability = backupCopyDeletionCapability) {
  const receipts = new Map<string, { databaseId: string; copyId: string; fingerprint: string; copySet: string; expires: number }>();
  const copySet = (inventory: any, id: string) => createHash("sha256").update(JSON.stringify(
    inventory.databases.find((row: Row) => row.id === id).backupCopies.map((copy: Row) =>
      [copy.id, copy.path, copy.modifiedAt, copy.bytes]).sort((a: any[], b: any[]) => String(a[0]).localeCompare(String(b[0])))
  )).digest("hex");
  let deleting = false;
  const inventoryFor = async (databaseId: string, copyId: string) => {
    const data = await collect();
    if (data.stale || !data.coverage?.databases?.complete) throw new BackupCopyDeleteError("Refresh Garden before deleting a backup copy.");
    const row = data.databases.find((item: Row) => item.id === databaseId && !item.backupOnly);
    const copy = row?.backupCopies?.find((item: Row) => item.id === copyId);
    if (!copy || !capability(row, copy).available) throw new BackupCopyDeleteError("Choose a supported saved copy from a confirmed database.", 400);
    return data;
  };
  return {
    preview: async (databaseId: string, copyId: string) => {
      for (const [token, receipt] of receipts) if (receipt.expires < now()) receipts.delete(token);
      if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
      const inventory = await inventoryFor(databaseId, copyId);
      const result = await execute(inventory, databaseId, copyId);
      const token = randomUUID();
      receipts.set(token, { databaseId, copyId, fingerprint: result.fingerprint, copySet: copySet(inventory, databaseId), expires: now() + 300_000 });
      const { fingerprint, ...preview } = result;
      return { ...preview, token };
    },
    delete: async (databaseId: string, copyId: string, token: string) => {
      if (deleting) throw new BackupCopyDeleteError("Wait for the current copy deletion to finish.");
      const receipt = receipts.get(token);
      receipts.delete(token);
      if (!receipt || receipt.expires < now() || receipt.databaseId !== databaseId || receipt.copyId !== copyId) {
        throw new BackupCopyDeleteError("Confirmation expired or changed. Open the delete confirmation again.");
      }
      deleting = true;
      try {
        const inventory = await inventoryFor(databaseId, copyId);
        if (copySet(inventory, databaseId) !== receipt.copySet) throw new BackupCopyDeleteError("The saved copies changed. Open the confirmation again to check which copies will remain.");
        return await execute(inventory, databaseId, copyId, receipt.fingerprint);
      }
      finally { deleting = false; }
    }
  };
}
