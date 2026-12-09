import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectRoot } from "./paths";
import { parseWorkflowIndex, parseWorkflowRecord, readWorkflowIndex, workflowIndexSync } from "../../operations/workflow-index";

const document = `schemaVersion: 1
workflows:
  - workflows/review/workflow.yaml
  - workflows/daily-check/workflow.yaml
`;
const record = { schemaVersion: 1, id: "workflow:review", name: "Review", owner: { id: "agent:orin", name: "Orin" }, runsVia: "On demand",
  recipe: { sources: [{ repository: "https://github.com/example/review", paths: ["src/main.ts"], role: "implementation" }], promptFile: null,
    notes: "private-payload-must-not-leak" }, capture: { status: "pending", remaining: ["Source revision and restore verification"] } };
const daily = { ...record, id: "automation:daily", name: "Daily check", owner: { id: "service:zo-usage", name: "Zo Usage" }, runsVia: "Zo", schedule: { kind: "scheduled", rrule: "DTSTART;TZID=Asia/Singapore:20261201T090000\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0" }, automation: { enabled: true } };
const index = { status: "available" as const, entries: [record, daily].map(record => parseWorkflowRecord(JSON.stringify(record))) };
const row = { id: "workflow:review", name: "Review", owner: "agent:orin", runsVia: "On demand" };
const checkedAt = "2026-12-09T02:00:00Z";

test("structured workflow sync detects stable-ID renames and owner/trigger changes without leaking recipes", () => {
  const result = workflowIndexSync(row, index, checkedAt);
  expect(result).toMatchObject({ status: "in-sync", label: "In sync", checkedAt });
  expect(result.scope).toContain("Live prompt contents, delivery/model mappings and GitHub publication are not verified");
  expect(JSON.stringify(result)).not.toContain("private-payload-must-not-leak");
  expect(workflowIndexSync({ id: daily.id, name: "Daily check", owner: "service:zo-usage", runsVia: "Zo", type: "automation", trigger: daily.schedule.rrule, status: "enabled" }, index, checkedAt).status).toBe("in-sync");
  expect(workflowIndexSync({ ...row, owner: "agent:durik", runsVia: "Zo" }, index, checkedAt)).toMatchObject({
    status: "out-of-sync", reason: "Owner differs; Runs via differs. Update the zo-workflows index after confirming the change."
  });
  expect(workflowIndexSync({ ...row, owner: null }, index, checkedAt).status).toBe("out-of-sync");
  expect(workflowIndexSync({ ...row, name: "Renamed review" }, index, checkedAt)).toMatchObject({ status: "out-of-sync", reason: "Name differs. Update the zo-workflows index after confirming the change." });
  expect(workflowIndexSync({ ...row, id: "workflow:another-review" }, index, checkedAt).status).toBe("not-indexed");
});

test("Zo schedule and enabled-state drift are detected instead of reporting an index match", () => {
  const task = { id: daily.id, name: daily.name, owner: daily.owner.id, runsVia: "Zo", type: "automation", trigger: daily.schedule.rrule, status: "enabled" };
  expect(workflowIndexSync(task, index, checkedAt).status).toBe("in-sync");
  expect(workflowIndexSync({ ...task, trigger: task.trigger.replace("BYHOUR=9", "BYHOUR=8"), status: "paused" }, index, checkedAt)).toMatchObject({ status: "out-of-sync", reason: "Schedule differs; Enabled state differs. Update the zo-workflows index after confirming the change." });
  expect(workflowIndexSync({ ...task, trigger: task.trigger.replace(/\n/g, "\\n") }, index, checkedAt).status).toBe("in-sync");
  expect(workflowIndexSync({ ...row, type: "automation" }, index, checkedAt)).toMatchObject({ status: "capture-needed", label: "Schedule not captured" });
});

test("workflow index never treats absent checks or old Zo metadata as a match", () => {
  expect(workflowIndexSync(row, { status: "unavailable" }, checkedAt).status).toBe("unavailable");
  expect(workflowIndexSync({ ...row, type: "automation" }, index, checkedAt, false)).toMatchObject({ status: "stale-source", label: "Update task list" });
  expect(workflowIndexSync(row, index, checkedAt, false).status).toBe("in-sync");
});

test("structured index rejects malformed versions, duplicate paths, traversal and wrong record types", () => {
  expect(parseWorkflowIndex(document)).toEqual(["workflows/review/workflow.yaml", "workflows/daily-check/workflow.yaml"]);
  for (const source of [document.replace("schemaVersion: 1", "schemaVersion: 2"), document.replace("daily-check", "review"),
    document.replace("workflows/review/workflow.yaml", "../secrets.yaml"), document.replace("workflows/review/workflow.yaml", "/tmp/workflows/review/workflow.yaml"),
    document.replace("workflows/review/workflow.yaml", "workflows/nested/review.yaml"), "# No index", "schemaVersion: 1\nworkflows: wrong"]) {
    expect(() => parseWorkflowIndex(source)).toThrow();
  }
  expect(() => parseWorkflowRecord(JSON.stringify({ ...record, owner: null }))).toThrow();
  expect(() => parseWorkflowRecord(JSON.stringify({ ...record, runsVia: "Invented" }))).toThrow();
  expect(() => parseWorkflowRecord(JSON.stringify({ ...record, recipe: { sources: [], promptFile: "../private.md" } }))).toThrow();
  expect(parseWorkflowIndex("schemaVersion: 1\nworkflows: []")).toEqual([]);
});

test("workflow prompt, restore, timer and asset references stay inside their owning folder", () => {
  const bundle = { ...record, recipe: { ...record.recipe, promptFile: "workflows/review/prompt.md" }, recovery: {file:"workflows/review/restore.md"}, assetsDirectory:"workflows/review/assets" };
  expect(parseWorkflowRecord(JSON.stringify(bundle), "workflows/review")).toMatchObject({id:record.id});
  expect(() => parseWorkflowRecord(JSON.stringify({...bundle, recipe:{...bundle.recipe,promptFile:"workflows/other/prompt.md"}}), "workflows/review")).toThrow();
  expect(() => parseWorkflowRecord(JSON.stringify({...bundle, recovery:{file:"workflows/other/restore.md"}}), "workflows/review")).toThrow();
  expect(() => parseWorkflowRecord(JSON.stringify({...bundle, assetsDirectory:"workflows/other/assets"}), "workflows/review")).toThrow();
  expect(() => parseWorkflowRecord(JSON.stringify({...bundle, schedule:{timerFile:"workflows/other/schedule.timer"}}), "workflows/review")).toThrow();
});

test("structured reader fails closed for missing, invalid, oversized, duplicate and symlinked records", async () => {
  await mkdir(join(projectRoot, "_scratch"), { recursive: true });
  const dir = await mkdtemp(join(projectRoot, "_scratch/workflow-index-test-"));
  const file = join(dir, "index.yaml"), records = join(dir, "workflows"), review = join(records, "review/workflow.yaml"), dailyFile = join(records, "daily-check/workflow.yaml");
  try {
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await writeFile(file, document);
    await mkdir(join(records, "review"), { recursive: true });
    await mkdir(join(records, "daily-check"), { recursive: true });
    await writeFile(review, JSON.stringify(record));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await writeFile(dailyFile, JSON.stringify(daily));
    expect(await readWorkflowIndex(file)).toEqual(index);
    await writeFile(dailyFile, JSON.stringify({ ...daily, id: record.id }));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await writeFile(dailyFile, JSON.stringify({ ...daily, name: " review " }));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await writeFile(dailyFile, JSON.stringify(daily));
    await symlink(file, join(dir, "linked.yaml"));
    expect((await readWorkflowIndex(join(dir, "linked.yaml"))).status).toBe("unavailable");
    await rename(records, join(dir, "real-records"));
    await symlink(join(dir, "real-records"), records);
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await unlink(records);
    await rename(join(dir, "real-records"), records);
    await rename(join(records, "review"), join(dir, "outside-review"));
    await symlink(join(dir, "outside-review"), join(records, "review"));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await unlink(join(records, "review"));
    await rename(join(dir, "outside-review"), join(records, "review"));
    await unlink(review);
    await symlink(dailyFile, review);
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await unlink(review);
    await writeFile(review, "x".repeat(64 * 1024 + 1));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    await writeFile(file, "x".repeat(64 * 1024 + 1));
    expect((await readWorkflowIndex(file)).status).toBe("unavailable");
    expect((await readWorkflowIndex(dir)).status).toBe("unavailable");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
