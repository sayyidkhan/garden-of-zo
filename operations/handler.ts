import { createHash } from "node:crypto";
import { join } from "node:path";
import { collectInventory, createSnapshotCache } from "./inventory";
import type { RouterConfig } from "../config";
import { createTaskListSync, TaskSyncError } from "./scheduled-tasks";
import { databaseViewerCapability, readDatabasePage, DatabaseViewError } from "./database-viewer";
import { createBackupUpdate } from "./backup-update";
import { backupPreferences, createBackupPreferences } from "./backup-preferences";
import { createBackupSchedule, validBackupSettings } from "./backup-schedule";
import { nativeBackupCommand } from "./native-backups";
import { createOwnerBackupSchedules } from "./owner-backup-schedules";
import { backupCopyDeletionCapability, backupCopyRetentionKind, createBackupCopyDelete, BackupCopyDeleteError } from "./backup-copy-delete";
import { annotateCloudBackups } from "./cloud-backups";
import { createGuidanceBackups } from "./guidance-backups";

const validBackupId = (id: unknown): id is string =>
  typeof id === "string" && id.length > "database:".length && id.length <= 4096 && id.startsWith("database:");

export function createOperationsHandler(config: RouterConfig, catalog: RouterConfig[], prewarm = false, syncTasks = createTaskListSync(), backupUpdate: Pick<ReturnType<typeof createBackupUpdate>, "start" | "status"> & Partial<Pick<ReturnType<typeof createBackupUpdate>, "runScheduled" | "retryCloud">> = createBackupUpdate(() => collectInventory(catalog)), preferences = createBackupPreferences(), scheduleOverride?: ReturnType<typeof createBackupSchedule>, copyDeletion = createBackupCopyDelete(() => collectInventory(catalog)), guidance = createGuidanceBackups()) {
  let snapshot = createSnapshotCache(() => collectInventory(catalog));
  let savingBackupPreference = false;
  const schedule = scheduleOverride ?? createBackupSchedule(() =>
    savingBackupPreference ? null : backupUpdate.runScheduled?.() ?? null);
  const ownerSchedules = createOwnerBackupSchedules(id =>
    savingBackupPreference ? null : backupUpdate.runScheduled?.(id) ?? null);
  if (prewarm && config.access === "private") {
    void snapshot().catch(() => {});
    const tick = () => {
      void guidance.start(true).catch(() => console.error("Garden could not check the workspace guidance backup."));
      void schedule.tick().then(() => ownerSchedules.tick()).then(() => backupUpdate.retryCloud?.()).catch(() =>
        console.error("Garden could not read or save its backup schedule."));
    };
    tick();
    setInterval(tick, 30_000).unref();
  }
  return async (request: Request): Promise<Response> => {
    const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin", "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'" };
    if (config.access !== "private") return new Response("Not found", { status: 404, headers });
    const url = new URL(request.url);
    if (url.pathname === "/operations/api/guidance-backup") {
      if (!["GET", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "GET, POST" } });
      const origin = request.headers.get("origin");
      if ((origin && ![new URL(config.gatewayUrl).origin, url.origin].includes(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "") ||
          (request.method === "POST" && request.headers.get("x-garden-action") !== "backup-workspace-guidance")) {
        return Response.json({ error: "Check this backup from private Garden." }, { status: 403, headers });
      }
      if (request.method === "POST") {
        // Fixed source allowlist; request bodies never select paths or a Drive destination.
        try { void guidance.start().catch(() => {}); }
        catch { return Response.json({ error: "Wait a minute before checking again." }, { status: 429, headers }); }
      }
      return Response.json(await guidance.status(), { status: request.method === "POST" ? 202 : 200, headers });
    }
    if (url.pathname === "/operations/api/backups/delete") {
      if (!["GET", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "GET, POST" } });
      const origin = request.headers.get("origin");
      if ((origin && ![new URL(config.gatewayUrl).origin, url.origin].includes(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "") ||
          (request.method === "POST" && request.headers.get("x-garden-action") !== "delete-backup-copy")) {
        return Response.json({ error: "Delete copies from private Garden." }, { status: 403, headers });
      }
      if (savingBackupPreference || backupUpdate.status().running) return Response.json({ error: "Wait for the current backup or settings change to finish." }, { status: 409, headers });
      let body;
      try {
        if (request.method === "GET") body = { databaseId: url.searchParams.get("database"), copyId: url.searchParams.get("copy") };
        else {
          if (Number(request.headers.get("content-length")) > 16384) throw new Error();
          const text = await request.text();
          if (text.length > 16384) throw new Error();
          body = JSON.parse(text);
          if (typeof body.token !== "string" || body.token.length > 128) throw new Error();
        }
        if (!validBackupId(body.databaseId) || !validBackupId(body.copyId)) throw new Error();
      } catch { return Response.json({ error: "Choose a saved copy and confirm its deletion." }, { status: 400, headers }); }
      if (savingBackupPreference || backupUpdate.status().running) return Response.json({ error: "Wait for the current backup or settings change to finish." }, { status: 409, headers });
      if (request.method === "POST") savingBackupPreference = true;
      try {
        const result = request.method === "GET" ? await copyDeletion.preview(body.databaseId, body.copyId) : await copyDeletion.delete(body.databaseId, body.copyId, body.token);
        if (request.method === "POST") snapshot = createSnapshotCache(() => collectInventory(catalog));
        return Response.json(result, { headers });
      } catch (error) {
        return Response.json({ error: error instanceof BackupCopyDeleteError ? error.message : "The copy could not be deleted. Refresh Garden and try again." }, { status: error instanceof BackupCopyDeleteError ? error.status : 409, headers });
      } finally { if (request.method === "POST") savingBackupPreference = false; }
    }
    if (url.pathname === "/operations/api/backups/schedule") {
      if (!["GET", "POST"].includes(request.method)) {
        return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "GET, POST" } });
      }
      const origin = request.headers.get("origin");
      if ((origin && ![new URL(config.gatewayUrl).origin, url.origin].includes(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "") ||
          (request.method === "POST" && request.headers.get("x-garden-action") !== "set-backup-schedule")) {
        return Response.json({ error: "Manage the backup schedule from private Garden." }, { status: 403, headers });
      }
      const databaseId = url.searchParams.get("database");
      if (databaseId && !validBackupId(databaseId)) return Response.json({ error: "Choose a database from Garden." }, { status: 400, headers });
      if (databaseId) {
        try {
          const inventory = await snapshot(request.method === "POST");
          if (inventory.stale || !inventory.coverage.databases.complete || inventory.coverage.backupOwnersComplete === false) {
            throw new Error("Incomplete backup inventory");
          }
          const row = inventory.databases.find(item => item.id === databaseId);
          if (!row || row.backupOnly || !nativeBackupCommand(row) ||
              !["unreported", "manual"].includes(row.backupSchedule?.status || row.backupSchedule?.source)) {
            return Response.json({ error: "This database already has an app schedule or no supported backup procedure." }, { status: 400, headers });
          }
        } catch {
          return Response.json({ error: "Refresh Garden before changing the schedule." }, { status: 503, headers });
        }
      }
      if (request.method === "GET") return Response.json(databaseId ? await ownerSchedules.get(databaseId) : await schedule.get(), { headers });
      let settings;
      try {
        if (Number(request.headers.get("content-length")) > 1024) throw new Error();
        const text = await request.text();
        if (text.length > 1024) throw new Error();
        settings = JSON.parse(text);
        if (!databaseId && settings && Object.keys(settings).length === 1 && Object.hasOwn(settings, "keepCopies")) {
          const current = await schedule.get();
          if (current.unavailable) throw new Error();
          settings = { enabled: current.enabled, time: current.time, keepCopies: settings.keepCopies };
        }
        if (!validBackupSettings(settings)) throw new Error();
        if (databaseId && settings.keepCopies !== undefined) throw new Error();
      } catch { return Response.json({ error: "Choose a daily time in Singapore time." }, { status: 400, headers }); }
      if (request.method === "POST" && (savingBackupPreference || backupUpdate.status().running)) {
        return Response.json({ error: "Wait for the current backup or preference save to finish." }, { status: 409, headers });
      }
      savingBackupPreference = true;
      try { return Response.json(databaseId ? await ownerSchedules.save(databaseId, settings) : await schedule.save(settings), { headers }); }
      catch { return Response.json({ error: "The schedule could not be saved. Try again after the current check finishes." }, { status: 409, headers }); }
      finally { savingBackupPreference = false; }
    }
    if (url.pathname === "/operations/api/backups/preference") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers });
      const origin = request.headers.get("origin");
      if (request.headers.get("x-garden-action") !== "set-backup-preference" ||
          (origin && ![new URL(config.gatewayUrl).origin, url.origin].includes(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "")) {
        return Response.json({ error: "Change backup preferences from private Garden." }, { status: 403, headers });
      }
      if (savingBackupPreference || backupUpdate.status().running) {
        return Response.json({ error: "Wait for the current backup check or preference save to finish." }, { status: 409, headers });
      }
      let body, preference;
      try {
        if (Number(request.headers.get("content-length")) > 8192) throw new Error();
        const text = await request.text();
        if (text.length > 8192) throw new Error();
        body = JSON.parse(text);
        if (!body || typeof body.databaseId !== "string" || body.databaseId.length > 4096 ||
            !body.databaseId.startsWith("database:")) throw new Error();
        preference = body.preference;
        if (preference === undefined && typeof body.excluded === "boolean") {
          preference = body.excluded ? "do-not-back-up" : "back-up";
        }
        if (!backupPreferences.includes(preference)) throw new Error();
      } catch { return Response.json({ error: "Choose a database and a backup preference." }, { status: 400, headers }); }
      if (savingBackupPreference || backupUpdate.status().running) {
        return Response.json({ error: "Wait for the current backup check or preference save to finish." }, { status: 409, headers });
      }
      savingBackupPreference = true;
      try {
        const result = await preferences.save(await snapshot(true), body.databaseId, preference);
        snapshot = createSnapshotCache(() => collectInventory(catalog));
        return Response.json(result, { headers });
      } catch {
        return Response.json({ error: "Preference was not saved. Refresh Garden and try again." }, { status: 409, headers });
      } finally { savingBackupPreference = false; }
    }
    if (url.pathname === "/operations/api/backups/update") {
      if (request.method === "POST" && savingBackupPreference) return Response.json({ error: "Wait for the backup preference to finish saving." }, { status: 409, headers });
      if (!["GET", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "GET, POST" } });
      const origin = request.headers.get("origin");
      if ((origin && ![new URL(config.gatewayUrl).origin, url.origin].includes(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "") ||
          (request.method === "POST" && request.headers.get("x-garden-action") !== "update-backups")) {
        return Response.json({ error: "Open private Garden and use Check & update backups." }, { status: 403, headers });
      }
      const databaseId = url.searchParams.get("database");
      let selectedIds: string[] | undefined;
      if (databaseId === "selection" && request.method === "POST") {
        try {
          if (Number(request.headers.get("content-length")) > 65536) throw new Error();
          const text = await request.text();
          if (text.length > 65536) throw new Error();
          const ids: unknown = JSON.parse(text)?.databaseIds;
          if (!Array.isArray(ids) || !ids.length || !ids.every(validBackupId)) throw new Error();
          selectedIds = ids;
        } catch {
          return Response.json({ error: "Choose one or more databases from Garden." }, { status: 400, headers });
        }
      } else if (databaseId !== null && !validBackupId(databaseId)) {
        return Response.json({ error: "Choose a database from Garden." }, { status: 400, headers });
      }
      if (request.method === "POST" && (await schedule.get()).running) {
        return Response.json({ error: "A scheduled Garden backup is running. Wait for it to finish." }, { status: 409, headers });
      }
      if (request.method === "POST" && savingBackupPreference) return Response.json({ error: "Wait for the backup preference to finish saving." }, { status: 409, headers });
      try {
        return Response.json(request.method === "POST" ? backupUpdate.start(selectedIds ?? databaseId ?? undefined) : backupUpdate.status(), { headers });
      } catch {
        return Response.json({ error: "Another backup check is running or just finished. Wait a minute, then try again." }, { status: 409, headers });
      }
    }
    if (url.pathname === "/operations/api/scheduled-tasks/sync") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "POST" } });
      const origin = request.headers.get("origin");
      const allowedOrigins = new Set([new URL(config.gatewayUrl).origin, url.origin]);
      if (request.headers.get("x-garden-action") !== "sync-tasks" ||
          (origin && !allowedOrigins.has(origin)) ||
          ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "")) {
        return Response.json({ error: "Open private Garden and use Update task list." }, { status: 403, headers });
      }
      try {
        const list = await syncTasks();
        return Response.json({ observedAt: list.observedAt, count: list.automations.length }, { headers });
      } catch (error) {
        return Response.json({ error: error instanceof TaskSyncError ? error.message : "The task list could not be updated. Try again." },
          { status: error instanceof TaskSyncError ? error.status : 503, headers });
      }
    }
    if (!["GET", "HEAD"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
    const path = url.pathname;
    if (path === "/operations" || path === "/operations/") {
      url.searchParams.set("garden-list", "1");
      return new Response(null, { status: 302, headers: { ...headers, location: "/" + url.search } });
    }
    if (path === "/operations/api/database-viewer") {
      if (request.method === "HEAD") return new Response(null, { headers });
      if (["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || "") ||
          (request.headers.has("origin") && ![url.origin, new URL(config.gatewayUrl).origin].includes(request.headers.get("origin")!))) {
        return Response.json({ error: "Open the viewer from private Garden." }, { status: 403, headers });
      }
      try {
        const inventory = await snapshot();
        return Response.json(await readDatabasePage(inventory.databases, url.searchParams), { headers });
      } catch (error) {
        return Response.json({ error: error instanceof DatabaseViewError ? error.message : "Database viewer unavailable. Try again." },
          { status: error instanceof DatabaseViewError ? error.status : 503, headers });
      }
    }
    if (path === "/operations/api/inventory") {
      try {
        const inventory = await snapshot(url.searchParams.get("fresh") === "1");
        const databases = await Promise.all(inventory.databases.map(async row => ({ ...row,
          nativeBackupAvailable: Boolean(nativeBackupCommand(row)),
          backupCopies: (row.backupCopies || []).map(copy => ({ ...copy, deletion: backupCopyDeletionCapability(row, copy), retentionKind: backupCopyRetentionKind(row, copy) })),
          viewerKey: createHash("sha256").update(row.id).digest("hex").slice(0, 24), viewer: await databaseViewerCapability(row) })));
        await ownerSchedules.annotate(databases);
        const cloudBackup = await annotateCloudBackups({ ...inventory, databases });
        return Response.json({ ...inventory, databases, backupSchedule: await schedule.get(), cloudBackup, fileBackups: [await guidance.status()] }, { headers });
      }
      catch { return Response.json({ error: "Inventory unavailable; check the private gateway logs." }, { status: 503, headers }); }
    }
    const file = path === "/operations/client.js" ? "client.js" : null;
    if (!file) return new Response("Not found", { status: 404, headers });
    return new Response(request.method === "HEAD" ? null : Bun.file(join(import.meta.dir, file)), { headers: { ...headers, "content-type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" } });
  };
}
