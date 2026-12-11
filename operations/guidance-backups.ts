import { join } from "node:path";

// Match the private metadata reader's limit; histories include per-archive file inventories.
export const MAX_GUIDANCE_STATUS_BYTES = 8_000_000;
export async function readGuidanceBackupResult(stdout: ReadableStream<Uint8Array>, exited: Promise<number>) {
  const reader = stdout.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_GUIDANCE_STATUS_BYTES) {
        await reader.cancel();
        throw new Error("Guidance backup evidence exceeds the response limit");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const code = await exited;
  if (code !== 0) throw new Error("Guidance backup unavailable");
  const result = JSON.parse(await new Blob(chunks).text());
  if (!result || typeof result !== "object" || Array.isArray(result) || !result.id) throw new Error("Guidance backup unavailable");
  return result;
}

export function createGuidanceBackups(execute = async (status: boolean, due: boolean) => {
  const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" };
  if (!status && process.env.ZO_CLIENT_IDENTITY_TOKEN) env.ZO_CLIENT_IDENTITY_TOKEN = process.env.ZO_CLIENT_IDENTITY_TOKEN;
  const child = Bun.spawn(["python3.14", join(import.meta.dir, "guidance_backups.py"), ...status ? ["--status"] : [], ...due ? ["--due"] : []], { env, stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => child.kill(), status ? 30_000 : 300_000);
  try {
    return await readGuidanceBackupResult(child.stdout, child.exited);
  } catch (error) {
    child.kill();
    throw error;
  } finally { clearTimeout(timeout); }
}) {
  let running: Promise<any> | null = null;
  let lastManual = -Infinity;
  return {
    status: async () => {
      try { return { ...await execute(true, false), running: Boolean(running) }; }
      catch { return { id: "file-backup:workspace-guidance", name: "Workspace guidance backup", status: "Needs attention", lastResult: "Backup evidence is unavailable. Refresh and retry.", running: Boolean(running) }; }
    },
    start: (due = false) => {
      if (running) return running;
      if (!due && Date.now() - lastManual < 60_000) throw new Error("Wait a minute before checking again.");
      if (!due) lastManual = Date.now();
      running = execute(false, due).finally(() => { running = null; });
      return running;
    }
  };
}
