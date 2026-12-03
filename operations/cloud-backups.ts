import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { supportsGardenBackup } from "./backup-owners";
import { nativeBackupCommand } from "./native-backups";

export async function cloudEnabled() {
  try {
    const settings = JSON.parse(await readFile(join(import.meta.dir, "backup-cloud-settings.local.json"), "utf8"));
    return settings.enabled === true && typeof settings.account === "string" && /^[^\s@]+@[^\s@]+$/.test(settings.account) && settings.account === settings.account.toLowerCase();
  } catch { return false; }
}

export async function cloudCommand(inventory: any, status = false, retryOnly = false): Promise<any> {
  if (!await cloudEnabled()) return { enabled: false, disabled: true, databases: {} };
  const scratch = join(import.meta.dir, "../_scratch");
  await mkdir(scratch, { recursive: true });
  const folder = await mkdtemp(join(scratch, "cloud-backup-"));
  try {
    const input = join(folder, "inventory.json");
    await writeFile(input, JSON.stringify(inventory), { mode: 0o600 });
    const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" };
    if (!status && process.env.ZO_CLIENT_IDENTITY_TOKEN) env.ZO_CLIENT_IDENTITY_TOKEN = process.env.ZO_CLIENT_IDENTITY_TOKEN;
    const child = Bun.spawn(["python3", join(import.meta.dir, "cloud_backups.py"), "--inventory", input, ...status ? ["--status"] : [], ...retryOnly ? ["--retry"] : []],
      { env, stdout: "pipe", stderr: "ignore" });
    const timeout = setTimeout(() => child.kill(), status ? 30_000 : 1_800_000);
    try {
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      if (code !== 0 || output.length > 4_000_000) throw new Error("Cloud backup unavailable");
      const result = JSON.parse(output);
      if (result.error) throw new Error("Cloud backup unavailable");
      return result;
    } finally { clearTimeout(timeout); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}

export function cloudScope(inventory: any, scope?: string | string[]) {
  const ids = scope === undefined ? null : new Set(typeof scope === "string" ? [scope] : scope);
  return { ...inventory, databases: inventory.databases.filter((row: any) =>
    !row.backupOnly && !row.backupExcluded && (!ids || ids.has(row.id)) &&
    (row.nativeBackupOwner ? Boolean(nativeBackupCommand(row)) : supportsGardenBackup(row))) };
}

export async function syncCloudBackups(inventory: any, scope?: string | string[], retryOnly = false) {
  try { return await cloudCommand(cloudScope(inventory, scope), false, retryOnly); }
  catch { return { uploaded: 0, unchanged: 0, failed: 1, error: "Drive backup could not finish. Local copies were kept; Garden will retry." }; }
}

export async function annotateCloudBackups(inventory: any) {
  let result;
  try { result = await cloudCommand(inventory, true); }
  catch { result = { enabled: true, unavailable: true, databases: {} }; }
  for (const row of inventory.databases) {
    if (!result.enabled || row.backupOnly || !supportsGardenBackup(row)) continue;
    row.cloudBackup = result.databases?.[row.id] || { matched: false, status: "unavailable" };
  }
  const { databases, ...summary } = result;
  return summary;
}
