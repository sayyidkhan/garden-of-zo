import { join } from "node:path";

const palRoot = join(import.meta.dir, "../../../pal");
const orinScript = join(palRoot, "pal-agent-orin/scripts/backup.py");
const runaScript = join(palRoot, "pal-agent-runa/scripts/backup_databases.sh");
const commands = new Map([
  [join(palRoot, "pal-agent-orin/workspace/karma.sqlite"), { owner: "Orin", command: ["python3", orinScript, "--karma-only"] }],
  ["/root/.hermes/profiles/orin/state.db", { owner: "Orin", command: ["python3", orinScript, "--state-only"] }],
  ["/root/.hermes/profiles/orin/projects.db", { owner: "Orin", command: ["python3", orinScript, "--projects-only"] }],
  ["/root/.hermes/profiles/runa/state.db", { owner: "Runa", command: ["bash", runaScript, "--database", "state.db"] }],
  ["/root/.hermes/profiles/runa/projects.db", { owner: "Runa", command: ["bash", runaScript, "--database", "projects.db"] }]
]);

export const independentlyScheduledBackupIds = [...commands.entries()]
  .filter(([, entry]) => entry.owner !== "Orin").map(([path]) => "database:" + path);

export function nativeBackupCommand(row: Record<string, any>) {
  const entry = commands.get(row.path);
  return entry && row.id === "database:" + row.path && entry.owner === row.nativeBackupOwner ? entry.command : undefined;
}

export function gardenManagesNativeBackup(row: Record<string, any>) {
  return row.nativeBackupOwner === "Orin" && row.owner === "agent:orin" && Boolean(nativeBackupCommand(row));
}

export async function runNativeBackup(row: Record<string, any>) {
  const command = nativeBackupCommand(row);
  if (!command) throw new Error("No backup procedure is available for this database.");
  const startedAt = Date.now() / 1000;
  const child = Bun.spawn(command, {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1", RUNA_BACKUP_RETENTION_DAYS: "0" },
    stdout: "pipe", stderr: "ignore"
  });
  const timeout = setTimeout(() => child.kill(), 120_000);
  try {
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error("The owner's backup procedure failed. Existing copies were kept.");
    const unchanged = output.split("\n").some(line => {
      try { return JSON.parse(line).status === "unchanged"; } catch { return false; }
    });
    if (unchanged) return true;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cleanup = Bun.spawn(["python3", join(import.meta.dir, "database_backups.py"), "--retain-native", row.path, "--since", String(startedAt)], {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" }, stdout: "pipe", stderr: "ignore"
      });
      cleanupTimer = setTimeout(() => cleanup.kill(), 120_000);
      const [text, code] = await Promise.all([new Response(cleanup.stdout).text(), cleanup.exited]);
      if (code !== 0) throw new Error();
      const result = JSON.parse(text);
      if (!Number.isSafeInteger(result.prunedCopies) || result.prunedCopies < 0) throw new Error();
      return { unchanged: false, prunedCopies: result.prunedCopies };
    } catch {
      return { unchanged: false, retentionWarnings: [{ source: row.path, error: "Backup saved, but older copies could not be removed. Check backup permissions and verification evidence." }] };
    } finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
  } finally { clearTimeout(timeout); }
}
