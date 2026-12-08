import { projectRoot } from "./paths";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { backupCopyDeletionCapability, backupCopyRetentionKind, createBackupCopyDelete } from "../../operations/backup-copy-delete";
import { createOperationsHandler } from "../../operations/handler";
import { loadConfig } from "../../config";

const path = "/home/workspace/example.sqlite";
const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
const copyPath = "/home/workspace/Data/database-backups/20260101T000000Z/" + key + "/example.sqlite";
const row = { id: "database:" + path, name: "example.sqlite", path, backupCopies: [{ id: "database:" + copyPath, path: copyPath }] };
const inventory = { databases: [row], coverage: { databases: { complete: true } } };

test("retained recovery material is separate from ordinary and protected rolling copies", () => {
  expect(backupCopyRetentionKind(row, row.backupCopies[0])).toBe("ordinary");
  expect(backupCopyRetentionKind(row, { path: "/home/workspace/recovery/example.sqlite" })).toBe("retained");
  const path = "/root/.hermes/profiles/orin/projects.db";
  const native = { id: "database:" + path, path, nativeBackupOwner: "Orin" };
  expect(backupCopyRetentionKind(native, { path: "/root/.hermes/backups/orin/current-projects/projects.db" })).toBe("ordinary");
  expect(backupCopyRetentionKind(native, { path: "/root/.hermes/backups/orin/migration/projects.db" })).toBe("retained");
});

test("deletion capabilities are limited to source-scoped dated stores", () => {
  expect(backupCopyDeletionCapability(row, row.backupCopies[0]).available).toBe(true);
  expect(backupCopyDeletionCapability({ ...row, backupOnly: true }, row.backupCopies[0]).available).toBe(false);
  for (const copy of [path, "/home/workspace/Data/database-backups/migration/file", "/etc/passwd", copyPath.replace(key, "unknown")]) {
    expect(backupCopyDeletionCapability(row, { id: "database:" + copy, path: copy }).available).toBe(false);
  }
});

test("copy confirmations expire, bind exact IDs and cannot be replayed", async () => {
  let now = 1;
  const calls: any[] = [];
  const execute = async (_: any, databaseId: string, copyId: string, fingerprint?: string) => {
    calls.push({ databaseId, copyId, fingerprint });
    return fingerprint ? { deleted: true } : { fingerprint: "file-identity", databaseId, copyId };
  };
  const manager = createBackupCopyDelete(async () => inventory, execute, () => now);
  const preview = await manager.preview(row.id, row.backupCopies[0].id);
  expect(preview.fingerprint).toBeUndefined();
  expect((await manager.delete(row.id, row.backupCopies[0].id, preview.token)).deleted).toBe(true);
  await expect(manager.delete(row.id, row.backupCopies[0].id, preview.token)).rejects.toThrow();
  const expired = await manager.preview(row.id, row.backupCopies[0].id);
  now += 300001;
  await expect(manager.delete(row.id, row.backupCopies[0].id, expired.token)).rejects.toThrow();
  const changed = await manager.preview(row.id, row.backupCopies[0].id);
  await expect(manager.delete("database:other", row.backupCopies[0].id, changed.token)).rejects.toThrow();
  const setChanged = await manager.preview(row.id, row.backupCopies[0].id);
  row.backupCopies.push({ id: "database:another-copy", path: "/another-copy" });
  await expect(manager.delete(row.id, row.backupCopies[0].id, setChanged.token)).rejects.toThrow("saved copies changed");
  row.backupCopies.pop();
  expect(calls.filter(x => x.fingerprint)).toHaveLength(1);
});

test("copy deletion endpoint denies public, cross-site, unconfirmed and busy writes", async () => {
  let busy = false;
  let deleted = 0;
  const manager = { preview: async () => ({ token: "receipt", remainingCopies: 0 }), delete: async () => { deleted++; return { deleted: true }; } };
  for (const access of ["private", "public"]) {
    const config = loadConfig(projectRoot + "/../zo-router/" + access + ".routes.json");
    const handler = createOperationsHandler(config, [], false, undefined, { start: () => ({ running: false }), status: () => ({ running: busy }) }, undefined, undefined, manager);
    const url = "http://localhost/operations/api/backups/delete";
    const body = JSON.stringify({ databaseId: row.id, copyId: row.backupCopies[0].id, token: "receipt" });
    const headers = { "X-Garden-Action": "delete-backup-copy", Origin: config.gatewayUrl };
    if (access === "public") {
      expect((await handler(new Request(url, { method: "POST", headers, body }))).status).toBe(404);
      continue;
    }
    for (const invalid of [{}, { ...headers, Origin: "https://evil.invalid" }, { ...headers, "Sec-Fetch-Site": "cross-site" }]) {
      expect((await handler(new Request(url, { method: "POST", headers: invalid, body }))).status).toBe(403);
    }
    expect(deleted).toBe(0);
    expect((await handler(new Request(url, { method: "POST", headers, body: "{}" }))).status).toBe(400);
    busy = true;
    expect((await handler(new Request(url, { method: "POST", headers, body }))).status).toBe(409);
    busy = false;
    const preview = await handler(new Request(url + "?" + new URLSearchParams({ database: row.id, copy: row.backupCopies[0].id })));
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    expect((await handler(new Request(url, { method: "POST", headers, body }))).status).toBe(200);
    expect(deleted).toBe(1);
  }
});
