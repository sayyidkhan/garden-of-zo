import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";

type Entry = { id: string; name: string; owner: string; runsVia: string; schedule?: { rrule: string; enabled: boolean } };
type Workflow = { id: string; name: string; owner?: string | null; runsVia?: string; type?: string; trigger?: string; status?: string };
export type WorkflowIndex = { status: "available"; entries: Entry[] } | { status: "unavailable" };
const normalise = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const recordPath = /^workflows\/[a-z0-9][a-z0-9-]*\/workflow\.yaml$/;
const text = (value: unknown, limit = 500): value is string => typeof value === "string" && Boolean(value.trim()) && value.length <= limit;
const object = (value: any) => value !== null && typeof value === "object" && !Array.isArray(value);

export function parseWorkflowIndex(source: string): string[] {
  const index = Bun.YAML.parse(source) as any;
  if (!object(index) || index.schemaVersion !== 1 || !Array.isArray(index.workflows) ||
      index.workflows.length > 1000 || index.workflows.some((path: unknown) => typeof path !== "string" || !recordPath.test(path)) ||
      new Set(index.workflows).size !== index.workflows.length) throw new Error("Invalid workflow index");
  return index.workflows;
}

// Validate the record, then expose only comparison metadata, never prompt/recipe text.
export function parseWorkflowRecord(source: string, folder?: string): Entry {
  const record = Bun.YAML.parse(source) as any;
  if (!object(record) || record.schemaVersion !== 1 || !text(record.id, 256) || !text(record.name) ||
      !object(record.owner) || !text(record.owner.id, 256) || !text(record.owner.name, 256) ||
      !["Zo", "On demand", "Not configured", "Not recorded"].includes(record.runsVia) ||
      !object(record.recipe) || !Array.isArray(record.recipe.sources) || record.recipe.sources.length > 100 ||
      !object(record.capture) || !["pending", "partial", "captured"].includes(record.capture.status) ||
      !Array.isArray(record.capture.remaining) || record.capture.remaining.length > 100 ||
      record.capture.remaining.some((item: unknown) => !text(item, 2000))) throw new Error("Invalid workflow record");
  const references = [[record.recipe.promptFile, "prompt.md"], [record.recovery?.file, "restore.md"], [record.schedule?.timerFile, "schedule.timer"], [record.assetsDirectory, "assets"]];
  for (const [reference, name] of references) {
    if (reference == null) continue;
    if (typeof reference !== "string" || !/^workflows\/[a-z0-9][a-z0-9-]*\/(prompt\.md|restore\.md|schedule\.timer|assets)$/.test(reference) ||
        !reference.endsWith("/" + name) || (folder && reference !== folder + "/" + name)) throw new Error("Invalid workflow bundle reference");
  }
  for (const source of record.recipe.sources) {
    if (!object(source) || typeof source.repository !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(source.repository) ||
        !["implementation", "definition", "supporting-state"].includes(source.role) || !Array.isArray(source.paths) || source.paths.length > 100 ||
        source.paths.some((path: unknown) => !text(path, 1024) || path.startsWith("/") || path.split("/").includes(".."))) throw new Error("Invalid recipe source");
  }
  let schedule: Entry["schedule"];
  if (record.schedule?.kind === "scheduled") {
    if (!text(record.schedule.rrule, 16000) || typeof record.automation?.enabled !== "boolean") throw new Error("Invalid captured schedule");
    schedule = { rrule: record.schedule.rrule, enabled: record.automation.enabled };
  }
  return { id: record.id, name: record.name, owner: record.owner.id, runsVia: record.runsVia, ...(schedule ? { schedule } : {}) };
}

async function readBoundedFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid index file");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("Index file too large");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await file.close(); }
}

export async function readWorkflowIndex(path = join(import.meta.dir, "../../zo-workflows/index.yaml")): Promise<WorkflowIndex> {
  try {
    const root = dirname(path);
    if (!(await lstat(root)).isDirectory()) return { status: "unavailable" };
    const paths = parseWorkflowIndex(await readBoundedFile(path, 64 * 1024));
    if (paths.length && !(await lstat(join(root, "workflows"))).isDirectory()) return { status: "unavailable" };
    const entries: Entry[] = [];
    const ids = new Set<string>(), names = new Set<string>();
    let bytes = 0;
    for (const relative of paths) {
      if (!(await lstat(join(root, dirname(relative)))).isDirectory()) throw new Error("Invalid workflow folder");
      const content = await readBoundedFile(join(root, relative), 64 * 1024);
      bytes += Buffer.byteLength(content);
      if (bytes > 512 * 1024) throw new Error("Workflow records too large");
      const entry = parseWorkflowRecord(content, dirname(relative));
      if (ids.has(entry.id) || names.has(normalise(entry.name))) throw new Error("Duplicate workflow");
      ids.add(entry.id); names.add(normalise(entry.name));
      entries.push(entry);
    }
    return { status: "available", entries };
  } catch { return { status: "unavailable" }; }
}

export function workflowIndexSync(row: Workflow, index: WorkflowIndex, checkedAt: string, automationFresh = true) {
  const base = { checkedAt, scope: "Stable ID, name, owner ID, Runs via and captured Zo schedule/enabled state in the local YAML records. Live prompt contents, delivery/model mappings and GitHub publication are not verified." };
  if (index.status !== "available") return { ...base, status: "unavailable", label: "Unable to check", reason: "The zo-workflows index is missing, unreadable or invalid." };
  if (row.type === "automation" && !automationFresh) return { ...base, status: "stale-source", label: "Update task list", reason: "Update Garden's saved Zo task list before comparing its index entry." };
  const entry = index.entries.find(entry => entry.id === row.id);
  if (!entry) return { ...base, status: "not-indexed", label: "Not indexed", reason: "This workflow ID has no entry in zo-workflows. Add it to the master index." };
  if (row.type === "automation" && !entry.schedule) return { ...base, status: "capture-needed", label: "Schedule not captured", reason: "Capture the Zo task RRULE and enabled state in its workflow record." };
  const rrule = (value: string) => value.replace(/\\n/g, "\n").trim();
  const differences = [
    normalise(row.name) !== normalise(entry.name) ? "Name differs" : "",
    row.owner !== entry.owner ? "Owner differs" : "",
    normalise(row.runsVia || "Not recorded") !== normalise(entry.runsVia) ? "Runs via differs" : "",
    row.type === "automation" && entry.schedule && rrule(row.trigger || "") !== rrule(entry.schedule.rrule) ? "Schedule differs" : "",
    row.type === "automation" && entry.schedule && (row.status === "enabled") !== entry.schedule.enabled ? "Enabled state differs" : ""
  ].filter(Boolean);
  return differences.length
    ? { ...base, status: "out-of-sync", label: "Out of sync", reason: differences.join("; ") + ". Update the zo-workflows index after confirming the change.", indexed: entry }
    : { ...base, status: "in-sync", label: "In sync", reason: "Workflow identity and trigger metadata match the index, including captured schedule/enabled state for Zo tasks.", indexed: entry };
}
