import { projectRoot } from "./paths";
import { expect, test } from "bun:test";
import { createGuidanceBackups, readGuidanceBackupResult, MAX_GUIDANCE_STATUS_BYTES } from "../../operations/guidance-backups";
import { createOperationsHandler } from "../../operations/handler";
import { loadConfig } from "../../config";

test("guidance checks share a running job and protect against repeated manual writes", async () => {
  let finish!: (result: any) => void;
  let starts = 0;
  const manager = createGuidanceBackups(async status => {
    if (status) return { id: "file-backup:workspace-guidance", status: "Saved locally" };
    starts++;
    return new Promise(resolve => { finish = resolve; });
  });
  const first = manager.start();
  expect(manager.start()).toBe(first);
  expect((await manager.status()).running).toBe(true);
  expect(starts).toBe(1);
  finish({ id: "file-backup:workspace-guidance" });
  await first;
  expect((await manager.status()).running).toBe(false);
  expect(() => manager.start()).toThrow("Wait a minute");
});

test("guidance action is fixed-source, private, and same-origin protected", async () => {
  let writes = 0;
  const guidance = { start: () => { writes++; return Promise.resolve({}); }, status: async () => ({ id: "file-backup:workspace-guidance", running: false }) };
  const path = "http://localhost/operations/api/guidance-backup";
  for (const access of ["private", "public"]) {
    const config = loadConfig(projectRoot + "/../zo-router/" + access + ".routes.json");
    const handler = createOperationsHandler(config, [], false, undefined, undefined, undefined, undefined, undefined, guidance);
    const request = (headers = {}, method = "POST") => handler(new Request(path, { method, headers }));
    if (access === "public") {
      expect((await request()).status).toBe(404);
      expect((await request({}, "GET")).status).toBe(404);
      continue;
    }
    expect((await request()).status).toBe(403);
    expect((await request({ "X-Garden-Action": "backup-workspace-guidance", Origin: "https://wrong.test" })).status).toBe(403);
    expect((await request({ "X-Garden-Action": "backup-workspace-guidance", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await request({}, "DELETE")).status).toBe(405);
    expect((await request({}, "GET")).status).toBe(200);
    expect((await request({ "X-Garden-Action": "backup-workspace-guidance", Origin: config.gatewayUrl })).status).toBe(202);
    expect(writes).toBe(1);
  }
});


test("large verified guidance histories retain their local evidence and cloud retry warning", async () => {
  const record = { id: "file-backup:workspace-guidance", status: "Needs attention", copies: 41,
    savedAt: 1796796801, error: "Google Drive copy needs a retry. Your verified local ZIP is kept.",
    records: Array.from({ length: 41 }, (_, i) => ({ name: "archive-" + i, localStatus: "Verified",
      items: Array.from({ length: 26 }, (_, n) => ({ path: "Reports/workspace-history/2026-11-" + n + ".md", bytes: 1024 })) })) };
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  expect(bytes.byteLength).toBeGreaterThan(32768);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 4096) controller.enqueue(bytes.slice(offset, offset + 4096));
    controller.close();
  } });
  const result = await readGuidanceBackupResult(stream, Promise.resolve(0));
  expect(result).toEqual(record);
  expect(result.records.every((entry: any) => entry.localStatus === "Verified")).toBe(true);
});

test("guidance worker output remains bounded and rejects failed or malformed evidence", async () => {
  let cancelled = false;
  const large = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(MAX_GUIDANCE_STATUS_BYTES));
    controller.enqueue(new Uint8Array(1));
  }, cancel() { cancelled = true; } });
  await expect(readGuidanceBackupResult(large, Promise.resolve(0))).rejects.toThrow("response limit");
  expect(cancelled).toBe(true);
  for (const [body, code] of [[JSON.stringify({ id: "file-backup:workspace-guidance" }), 1], ["broken json", 0], ["null", 0], ["{}", 0]] as const) {
    await expect(readGuidanceBackupResult(new Response(body).body!, Promise.resolve(code))).rejects.toThrow();
  }
});
