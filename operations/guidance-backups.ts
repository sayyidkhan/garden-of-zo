import { join } from "node:path";

export function createGuidanceBackups(execute = async (status: boolean, due: boolean) => {
  const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" };
  if (!status && process.env.ZO_CLIENT_IDENTITY_TOKEN) env.ZO_CLIENT_IDENTITY_TOKEN = process.env.ZO_CLIENT_IDENTITY_TOKEN;
  const child = Bun.spawn(["python3.14", join(import.meta.dir, "guidance_backups.py"), ...status ? ["--status"] : [], ...due ? ["--due"] : []], { env, stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => child.kill(), status ? 30_000 : 300_000);
  try {
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0 || output.length > 32768) throw new Error("Guidance backup unavailable");
    const result = JSON.parse(output);
    if (!result.id) throw new Error("Guidance backup unavailable");
    return result;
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
