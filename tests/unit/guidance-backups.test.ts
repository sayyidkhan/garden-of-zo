import { projectRoot } from "./paths";
import { expect, test } from "bun:test";
import { createGuidanceBackups } from "../../operations/guidance-backups";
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
