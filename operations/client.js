const { createColumnControls } = await import(document.querySelector("[data-column-client]").dataset.columnClient);
const root = document.querySelector("#inventory");
const controls = document.querySelector(".catalogue__filters");
const $ = selector => root.querySelector(selector) || controls.querySelector(selector);
const { searchableSelect } = await import(document.querySelector("script[data-atlas-client]").src);
const viewerTableSelect = searchableSelect($("#database-view-table"));
const catalogue = JSON.parse(document.querySelector("#atlas-data").textContent).realms;
const cardTemplates = new Map([...document.querySelector("#directory-card-templates").content.querySelectorAll("[data-realm-id]")].map(card => [card.dataset.realmId, card]));
function catalogueCard(row, realm) {
  const card = cardTemplates.get(realm.id).cloneNode(true);
  card.classList.add("inventory-realm");
  card.querySelector("h3").innerHTML = link(row.id);
  const actions = card.querySelector(".realm-row__actions");
  actions.insertAdjacentHTML("beforeend", '<button class="realm-row__link realm-row__link--detail" data-entity="' + escape(row.id) + '" aria-label="Details for ' + escape(row.name) + '">Details <span aria-hidden="true">→</span></button>');
  card.querySelector(".realm-row__details").insertAdjacentHTML("beforeend", '<div class="realm-row__observation">' + status(row.status) + (current === "apps" ? 'HTTP check ' + escape(row.httpStatus || "Unknown") : escape(row.runtime || "Runtime unknown")) + '</div>');
  return '<tr><td colspan="4" class="realm-cell">' + card.outerHTML + '</td></tr>';
}

const sections = { apps: "Apps", agents: "Agents", services: "Services", workflows: "Workflows", databases: "Databases", fileBackups: "File backups", issues: "Needs attention" };
const glyphs = {
  fileBackups: '<path d="M3 7h18v14H3zM2 3h20v4H2zM9 11h6"/>',
  apps: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  agents: '<path d="m12 3 3 6 6 3-6 3-3 6-3-6-6-3 6-3Z"/>',
  services: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6h2M7 17h2"/>',
  workflows: '<circle cx="5" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="M5 7v9a3 3 0 0 0 3 3h9M5 11h11a3 3 0 0 0 3-3V3"/>',
  databases: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 4 18 4 18 0V5M3 12c0 4 18 4 18 0"/>',
  issues: '<path d="m12 3 10 18H2Z M12 9v5M12 17v1"/>'
};
const glyph = section => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + glyphs[section] + '</svg>';
let snapshot, current = "apps", busy = false;
let staleRetries = 0;
const collapsedDatabaseGroups = new Set();
const collapsedWorkflowGroups = new Set();
let workflowOrder = "grouped";
let serviceOrder = "all";
const collapsedServiceGroups = new Set();
const expandedDatabaseText = new Set();
let databaseOrder = "grouped";
const databaseQuickButtons = [...root.querySelectorAll("[data-db-quick]")];
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const sortChoices = {
  fileBackups: [["name_asc", "Name A–Z"], ["status", "Status"]],
  apps: [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["access", "Access"], ["status", "Process state"]],
  agents: [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["status", "Process state"], ["runtime", "Runtime"]],
  services: [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["status", "Process state"], ["repository", "Git repository"]],
  workflows: [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["last_desc", "Last run: newest"], ["last_asc", "Last run: oldest"], ["status", "Status"]],
  databases: [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["size_desc", "Size: largest"], ["size_asc", "Size: smallest"], ["owner", "Owner A–Z"]],
  issues: [["severity", "Severity"], ["name_asc", "Finding A–Z"], ["name_desc", "Finding Z–A"]]
};
const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = value => value ? new Date(typeof value === "number" ? value * 1000 : value).toLocaleString("en-SG", { timeZone: "Asia/Singapore", dateStyle: "medium", timeStyle: "short" }) : "Unknown";
const shortBackupDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Singapore", day: "numeric", month: "short" });
const bytes = value => value >= 1073741824 ? (value / 1073741824).toFixed(2) + " GB" : value >= 1048576 ? (value / 1048576).toFixed(1) + " MB" : Math.round(value / 1024) + " KB";
const all = () => Object.keys(sections).filter(k => k !== "issues").flatMap(k => snapshot?.[k] || []);
const entity = id => all().find(row => row.id === id);
const rowOwnership = row => row.ownership || row.systemOwnership || entity(row.owner || row.entity)?.ownership;
function matchesOwnership(row) {
  const category = document.querySelector('[data-ownership-category]').value;
  const role = document.querySelector('[data-ownership-role]').value;
  const ownership = rowOwnership(row);
  const filters = current === "issues" ? columnControls.state.filters : {};
  return (Object.hasOwn(filters, "category") ? filters.category.includes(ownership?.category) : !category || ownership?.category === category) &&
    (Object.hasOwn(filters, "subcategory") ? filters.subcategory.includes(ownership?.subcategory) : !role || ownership?.subcategory === role);
}
const visible = () => location.hash.split("?")[0] === "#list" && !document.hidden;
const observing = () => !document.hidden && (visible() || !document.querySelector(".hero").hidden);
function updateHome(error = false) {
  for (const count of document.querySelectorAll("[data-home-count]")) {
    count.textContent = snapshot ? snapshot[count.dataset.homeCount].length : "—";
  }
  const freshness = document.querySelector("[data-home-freshness]");
  freshness.dataset.state = error ? "error" : snapshot?.stale ? "stale" : "ready";
  freshness.textContent = snapshot
    ? "Last observed " + when(snapshot.observedAt) + " SGT" + (error ? " · Refresh failed; showing previous observation" : snapshot.stale ? " · Stale observation" : "") +
      (snapshot.coverage.automations.status === "stale snapshot" ? " · Zo Scheduled Tasks: saved list is over 24 hours old" : "")
    : "Inventory unavailable · Open List to retry";
}
let selectedId;
const databaseExtraFields = ["component", "size", "engine", "backupOverview", "backupCount", "backupStatus", "remarks"];
const databasePresets = { overview: [...databaseExtraFields], backups: ["backupOverview", "backupCount", "backupStatus"] };
let databaseExtraColumns = [...databasePresets.overview];
let databaseView = "overview";
const params = () => new URLSearchParams(location.hash.split("?")[1] || "");
function writeLocation() {
  const state = new URLSearchParams();
  if (current !== "apps") state.set("tab", current);
  if (databaseOrder === "all") state.set("dbOrder", "all");
  if (workflowOrder !== "grouped") state.set("wfOrder", workflowOrder);
  if (serviceOrder === "category") state.set("svcOrder", "category");
  if ($("#search").value) state.set("q", $("#search").value);
  if ($("#filter").value) state.set("filter", $("#filter").value);
  if (current === "databases" && $("#owner").value) state.set("owner", $("#owner").value);
  if ($("#sort").value !== sortChoices[current][0][0]) state.set("sort", $("#sort").value);
  const columns = columnControls.serialize();
  if (columns) state.set("columns", columns);
  if (selectedId) state.set("entity", selectedId);
  for (const key of ["db", "table"]) if (params().has(key)) state.set(key, params().get(key));
  state.set("dbColumns", databaseExtraColumns.join(","));
  state.set("dbLayout", "8");

  history.replaceState(null, "", location.pathname + location.search + "#list" + (state.size ? "?" + state : ""));
}
const destination = row => catalogue.find(r => (r.kind === "agent" ? "agent:" : "app:") + r.id === row.id)?.href || row.href;
const openLink = row => { const href = destination(row); return href && /^(https:\/\/|\/(?!\/))/.test(href) ? '<a class="open-link" href="' + escape(href) + '">Open realm ↗</a>' : ""; };
const displayName = row => row.displayName || row.name;
const databaseUsedBy = row => row.component || ({ application: "App", "agent runtime": "Agent Runtime", "host runtime": "Host System", development: "Development / Testing" }[row.category]) || "Not confirmed";
const name = id => { const row = entity(id); return row ? displayName(row) : id || "Unmapped"; };
const ownerKey = row => row.owner || (row.systemOwnership ? "__system__" : row.backupOnly ? "__retained__" : "__unmapped__");
const ownerName = row => row.owner ? name(row.owner) : row.systemOwnership?.name || (row.backupOnly ? "Retained backups" : "Unmapped");
const ownerOption = id => ({ __system__: "SYSTEM", __retained__: "Retained backups", __unmapped__: "Unmapped owner" })[id] || name(id);
const link = (id, title) => id ? '<button class="entity" data-entity="' + escape(id) + '">' + escape(title || name(id)) + "</button>" : "Unmapped";
const workflowStatusLabel = value => ({
  active: "Active", enabled: "Active", "on-demand": "On demand",
  "registered-not-active": "Not active", paused: "Not active", disabled: "Not active", inactive: "Not active"
})[value] || value || "Unknown";
const workflowRunsVia = row => row.runsVia || "Not recorded";
const workflowIndexSyncLabel = row => row.indexSync?.label === "Index in sync" ? "In sync" : row.indexSync?.label || "Unable to check";
const workflowIndexSyncNote = row => [row.indexSync?.reason || "No index comparison is available.", row.indexSync?.scope].filter(Boolean).join(" ");
const workflowRunsViaNote = row => ({
  Zo: "Zo Scheduled Tasks starts this automation.",
  "On demand": "Started when you or an authorised agent requests it.",
  "Not configured": "This registered workflow has no active execution trigger connected."
})[workflowRunsVia(row)] || "The trigger source has not been recorded.";
const workflowStatus = value => {
  const label = workflowStatusLabel(value);
  const tone = { Active: "active", "Not active": "inactive", "On demand": "on-demand" }[label] || "unknown";
  return '<span class="workflow-status" data-workflow-status="' + tone + '">' + escape(label) + '</span>';
};
const workflowRunEvidence = row => {
  const run = row.lastRun || {};
  const value = typeof run.lastAt === "number" ? run.lastAt * 1000 : Date.parse(run.lastAt || "");
  const date = Number.isFinite(new Date(value).getTime()) && value > 0 ? value : null;
  return { text: date ? when(run.lastAt) + " SGT" : "No history", date };
};
const workflowRunText = row => workflowRunEvidence(row).text;
const status = value => {
  const tone = ["fatal", "error", "backoff", "exited", "degraded"].includes(value) ? "bad" : value === "running" ? "good" : ["unknown", "unmapped", "warning", "old snapshot"].includes(value) ? "warn" : "";
  return '<span class="badge ' + tone + '">' + escape(value || "unknown") + "</span>";
};
const projectLabel = row => '<span class="project-label">' + escape(row.ownershipLabel || "Ownership pending") + '</span>';
const reviewCopyStatuses = {
  "outdated": "Outdated",
  "no-backup": "No backup recorded",
  "not-verified": "Not verified",
  "source-unconfirmed": "Source unconfirmed",
};
const backupStatus = row => {
  const state = row.backup?.status || "unknown";
  if (row.backupOnly) return { key: "source-unconfirmed", label: reviewCopyStatuses["source-unconfirmed"], tone: "is-old" };
  if (!row.backupCopies?.length) return { key: "no-backup", label: reviewCopyStatuses["no-backup"], tone: "" };
  if (state === "old snapshot") return { key: "outdated", label: reviewCopyStatuses.outdated, tone: "is-old" };
  if (state === "snapshot found" && row.backup?.verification?.startsWith("SHA-256 checked")) return { key: "verified", label: "Verified", tone: "is-found" };
  return { key: "not-verified", label: reviewCopyStatuses["not-verified"], tone: "" };
};
const databaseStatusOptions = ["Backed up", "Outdated", "Not assigned", "Exclude from backups"];
const databaseQuickFilters = {
  verified: ["Backed up"],
  outdated: ["Outdated"],
  review: ["Not assigned", "Needs review"],
  excluded: ["Exclude from backups"],
};
function databaseStatusLabel(row) {
  if (row.backupExcluded) return "Exclude from backups";
  const copy = backupStatus(row);
  if (copy.key === "verified") return "Backed up";
  if (copy.key === "outdated") return "Outdated";
  if (copy.key === "no-backup" && databaseBackupPreference(row) === "not-assigned") return "Not assigned";
  return "Needs review";
}
function databaseQuickStatus(row) {
  const label = databaseStatusLabel(row);
  return Object.keys(databaseQuickFilters).find(key => databaseQuickFilters[key].includes(label));
}
const hideMissingCopyStatus = row => row.backupExcluded && !row.backupCopies?.length;
const databasePurpose = row => (row.remarks || "").replace(/^Created by Hermes framework\.\s*/, "").replace(/\s*Keep the original filename\.$/, "");
function databaseBackupLabel(row) {
  const count = (row.backupCopies || []).length;
  if (!count) return "No copies recorded";
  return (row.backedUpBy || "Not confirmed").replace(/ backup tool/g, "") + " · " + count + (count === 1 ? " copy" : " copies");
}
function databaseScheduleLabel(row) {
  const schedule = row.backupSchedule;
  const own = row.gardenBackupSchedule;
  if (own?.configured && row.canScheduleBackup) {
    if (own.unavailable) return "Garden schedule unavailable";
    return "Garden of Zo · " + (own.enabled ? "Daily at " + own.time + " SGT" : "Schedule off") + " · via " + row.nativeBackupOwner;
  }
  if (!schedule) return row.nativeBackupOwner ? row.nativeBackupOwner + " · No schedule reported" : "";
  if (schedule.source === "garden") {
    if (row.backupExcluded) return "Excluded from Garden schedule";
    const settings = snapshot?.backupSchedule;
    if (!settings || settings.unavailable) return "Garden schedule unavailable";
    return settings.enabled ? "Garden of Zo · Daily at " + settings.time + " SGT" : "Garden of Zo · Schedule off";
  }
  if (schedule.source === "unsupported") return "Outside Garden backup scope";
  if (schedule.source === "unavailable") return "Backup owner reports unavailable";
  if (!schedule.status) return schedule.manager + " · No schedule reported";
  if (schedule.status === "manual") return schedule.manager + " · Manual only";
  return schedule.manager + " · " + (schedule.status === "paused" ? "Paused · " : "") + schedule.schedule;
}
function databaseScheduleRun(row) {
  const schedule = row.backupSchedule;
  if (!schedule?.lastAt) return "";
  return "Last run " + when(schedule.lastAt) + " SGT" + (schedule.lastResult ? " · " + schedule.lastResult : "");
}
function databaseBackupOverview(row) {
  const lastAt = row.backupCopies?.length && row.backup?.lastAt;
  const timestamp = new Date(typeof lastAt === "number" ? lastAt * 1000 : lastAt);
  const date = lastAt && Number.isFinite(timestamp.getTime()) ? shortBackupDate.format(timestamp) : "";
  const schedule = !row.backupExcluded || row.nativeBackupOwner ? databaseScheduleLabel(row) : "";
  if (!date && !schedule && !row.cloudBackup) return "—";
  return '<div class="database-backup-overview">' +
    (date ? '<dl class="database-backup-dates"><dt>Copy saved</dt><dd><time datetime="' +
      timestamp.toISOString() + '" title="' + escape(when(lastAt) + ' SGT') + '">' +
      escape(date) + '</time></dd></dl>' : '') +
    (schedule ? row.canScheduleBackup
      ? '<button type="button" class="database-backup-schedule database-schedule-link" data-owner-backup-schedule="' + escape(row.id) +
        '" aria-label="Schedule backup for ' + escape(displayName(row)) + '">' + escape(schedule) + '</button>'
      : '<span class="database-backup-schedule">' + escape(schedule) + '</span>' : '') +
    (tableKeys.databases.includes("backupCount") ? '' : backupLocationTag(row)) + '</div>';
}
function databaseCopyCounts(row) {
  const retained = (row.backupCopies || []).filter(copy => copy.retentionKind === "retained").length;
  const local = (row.backupCopies || []).length - retained;
  if (!row.cloudBackup || row.backupOnly) return '<strong title="Local copies recorded in Garden">' + local + '</strong>' + (retained ? '<small>' + retained + ' retained recovery copies · outside limit</small>' : '');
  const cloud = row.cloudBackup.copies?.length || 0;
  return '<button type="button" class="database-copy-counts" data-backup-details="' + escape(row.id) +
    '" aria-label="View local and cloud copies for ' + escape(displayName(row)) + '" title="View local and cloud copies"><span class="database-copy-destinations">' +
    '<span><small>Local</small><strong data-local-copy-count>' + local + '</strong></span>' +
    '<span><small>Cloud</small><strong data-cloud-copy-count>' + cloud + '</strong></span></span>' +
    (retained ? '<small data-retained-copy-count>' + retained + ' retained recovery ' + (retained === 1 ? 'copy' : 'copies') + ' · outside limit</small>' : '') +
    backupLocationTag(row) + '</button>';
}
function backupLocationTag(row) {
  if (!row.cloudBackup || row.backupOnly) return "";
  const local = row.backup?.path && ["snapshot found", "old snapshot"].includes(row.backup?.status);
  const both = local && row.cloudBackup.matched;
  const label = both ? "Local + Cloud" : local ? "Local only" : row.cloudBackup.available ? "Cloud only" : "No verified backup";
  const detail = both ? "Local copy matches the checksum-verified Drive copy. Last checked " + when(row.cloudBackup.verifiedAt) + " SGT." :
    row.cloudBackup.error || (local ? "Drive copy is pending, unavailable or needs verification." : row.cloudBackup.available ? "A verified Drive copy is recorded; no verified local copy is available." : "No verified local copy is recorded.");
  return '<span class="backup-location-tag' + (both ? ' complete' : '') + '" title="' + escape(detail) + '">' + label + '</span>';
}
function databaseStatusBadge(row) {
  return '<span class="backup-evidence ' + backupStatus(row).tone + '">' + databaseStatusLabel(row) + '</span>';
}
const backupPreferenceLabels = { "back-up": "Include in backups", "do-not-back-up": "Exclude from backups", "not-assigned": "Use default" };
const databaseBackupPreference = row => row.backupOnly ? "not-assigned" :
  row.backupPreference || (row.backupExcluded ? "do-not-back-up" : "not-assigned");
const databaseBackupPreferenceLabel = row => databaseBackupPreference(row) === "not-assigned" ? "Not assigned" : backupPreferenceLabels[databaseBackupPreference(row)];
function databaseBackupPreferenceControl(row, inline = false) {
  if (row.backupOnly) return inline ? databaseStatusBadge(row) : "";
  const preference = databaseBackupPreference(row);
  const description = "Garden’s default includes eligible databases. Apps manage their own schedules.";
  const options = Object.entries(backupPreferenceLabels).map(([key, label]) =>
    '<option value="' + key + '"' + (!inline && key === preference ? ' selected' : '') + '>' +
    label + (inline && key === preference ? ' (current)' : '') + '</option>'
  ).join("");
  const attributes = ' aria-description="' + description + '" data-backup-preference="' + escape(row.id) + '" data-saved-preference="' + preference + '"';
  const feedback = '<p class="database-backup-feedback" data-backup-preference-feedback="' + escape(row.id) + '" role="status"></p>';
  if (inline) {
    const tone = row.backupExcluded ? "" : backupStatus(row).tone;
    return '<select class="database-backup-choice database-backup-status ' + tone + '" aria-label="Backup status for ' + escape(displayName(row)) + '"' +
      attributes + ' data-display-status title="Change Garden backup setting">' +
      '<option value="" selected disabled hidden>' + databaseStatusLabel(row) + '</option>' +
      '<optgroup label="Garden backup setting">' + options + '</optgroup></select>' + feedback;
  }
  return '<div class="backup-section"><label class="backup-setting">Garden backup setting <select class="database-backup-choice"' +
    attributes + ' title="' + description + '">' + options + '</select></label>' + feedback + '</div>';
}
function databaseText(row, field, text) {
  const content = '<span class="database-' + field + '">' + escape(text || "—").replace(/^Created by Hermes framework\./, '<strong>Created by Hermes framework.</strong>') + '</span>';
  if (!text) return content;
  const key = row.id + ":" + field;
  return '<details class="database-text" data-database-text="' + escape(key) + '"' + (expandedDatabaseText.has(key) ? ' open' : '') + '><summary>' + content +
    '<span class="database-text-toggle"><span class="database-text-more">Show more</span><span class="database-text-less">Show less</span></span></summary></details>';
}
const databaseTextWidths = new WeakMap();
const databaseTextObserver = new ResizeObserver(entries => {
  for (const { target } of entries) {
    const text = target.querySelector(".database-purpose,.database-remarks");
    const width = text.getBoundingClientRect().width;
    if (!width || databaseTextWidths.get(target) === width) continue;
    databaseTextWidths.set(target, width);
    const probe = text.cloneNode(true);
    Object.assign(probe.style, { position: "absolute", visibility: "hidden", pointerEvents: "none", width: width + "px", display: "-webkit-box", webkitLineClamp: "2", webkitBoxOrient: "vertical", overflow: "hidden" });
    target.querySelector("summary").append(probe);
    const truncated = probe.scrollHeight > probe.clientHeight + 1;
    probe.remove();
    target.classList.toggle("is-truncated", truncated);
    const summary = target.querySelector("summary");
    if (truncated) {
      summary.removeAttribute("tabindex");
      summary.removeAttribute("role");
    } else {
      summary.tabIndex = -1;
      summary.setAttribute("role", "generic");
    }
  }
});
function databaseSummary(row) {
  const copies = row.backupCopies || [];
  const provider = (row.backedUpBy || "Not confirmed").replace(/ backup tool/g, "");
  const evidence = backupStatus(row);
  return '<div class="database-backup-summary"><span>' + escape(provider) + ' · ' + copies.length + (copies.length === 1 ? ' copy' : ' copies') + '</span><span class="backup-evidence ' + evidence.tone + '">' + escape(evidence.label) + '</span></div>';
}
const databaseNextStep = row => !(row.backupCopies || []).length
  ? "Check where this database is backed up and record the location and latest successful backup."
  : row.backupOnly ? "Confirm which database these copies belong to before relying on them for recovery."
  : row.backup?.status === "old snapshot" ? "Check for a newer backup and confirm the saved copy can be restored."
  : row.cloudBackup?.matched ? "Confirm the saved database copy can be restored, including any required attachments and configuration."
  : "Confirm the saved copy can be restored and whether a separate off-host copy exists.";
function databaseCopyDetails(row) {
  const copies = row.backupCopies || [];
  return copies.length ? '<ol class="database-copy-list">' + copies.map((copy, i) =>
    '<li><div class="database-copy-heading"><strong>' + (copy.retentionKind === "retained" ? 'Retained recovery copy ' : 'Copy ') + (i + 1) + ' · ' + bytes((copy.bytes || 0) + (copy.walBytes || 0)) + '</strong>' +
    (copy.deletion?.available ? '<button type="button" class="button backup-delete-button" data-delete-backup-copy="' + escape(copy.id) + '" data-delete-copy-source="' + escape(row.id) + '" aria-label="Delete copy ' + (i + 1) + '" aria-haspopup="dialog" aria-controls="backup-copy-delete-dialog">Delete copy</button>' :
      copy.deletion ? '<span class="backup-copy-protected" title="' + escape(copy.deletion.reason || "Protected copy") + '">Protected copy</span>' : '') + '</div>' +
    '<p>Created by: ' + escape(copy.createdBy || "Not confirmed") + '</p>' +
    backupPath(copy.path, 'backup ' + (i + 1)) +
    '<p>' + escape(copy.association || "Association not confirmed") + '</p>' +
    '<p>Modified: ' + escape(copy.modifiedAt ? when(copy.modifiedAt) + ' SGT' : "Not recorded") + '</p></li>'
  ).join('') + '</ol>' : 'No backup location recorded; this does not confirm that backups are missing.';
}
function backupDetailsButton(row) {
  return '<button type="button" class="copy-row backup-copies-icon" data-backup-details="' + escape(row.id) + '" aria-haspopup="dialog" aria-controls="backup-dialog" aria-label="View backup details for ' + escape(displayName(row)) + '" data-tooltip="View backup details"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h18V3H3zM5 8v13h14V8M10 12h4"/></svg><span class="copy-row-label">View backup details</span></button>';
}
let backupReturnId;
let deletingBackupCopy = false;
let copyDeletePreview;
let copyDeleteRequest = 0;
let copyDeleteReturnId;
const copyDeleteMessages = new Map();
function openBackupDetails(id) {
  const row = snapshot?.databases.find(item => item.id === id);
  if (!row) return;
  backupReturnId = id;

  renderBackupDetails(row);
  $("#backup-dialog").showModal();
  $("#backup-dialog").scrollTop = 0;
  backupUpdateControls();

}
async function openCopyDeletion(databaseId, copyId) {
  if (deletingBackupCopy || updatingBackups || savingBackupPreference) return;
  const row = snapshot?.databases.find(item => item.id === databaseId);
  const copy = row?.backupCopies?.find(item => item.id === copyId);
  if (!copy?.deletion?.available) return;
  const request = ++copyDeleteRequest;
  copyDeletePreview = undefined;
  copyDeleteReturnId = copyId;
  $("#backup-copy-delete-context").textContent = "";
  $("#backup-copy-delete-path").textContent = copy.path;
  $("#backup-copy-delete-warning").textContent = "";
  $("#backup-copy-delete-feedback").textContent = "Checking this copy…";
  $("#backup-copy-delete-submit").disabled = true;
  $("#backup-copy-delete-dialog").showModal();
  try {
    const query = new URLSearchParams({ database: databaseId, copy: copyId });
    const response = await fetch("/operations/api/backups/delete?" + query, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(35000) });
    const result = await response.json();
    if (request !== copyDeleteRequest || !$("#backup-copy-delete-dialog").open) return;
    if (!response.ok) throw new Error(result.error || "This copy could not be checked.");
    copyDeletePreview = { databaseId, copyId, token: result.token };
    $("#backup-copy-delete-context").innerHTML = [["Database", result.sourceName], ["Saved copy", result.modifiedAt ? when(result.modifiedAt) + " SGT" : "Date not recorded"], ["Size", bytes(result.bytes)]].map(([label, value]) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join("");
    $("#backup-copy-delete-path").textContent = result.path;
    $("#backup-copy-delete-warning").textContent = result.remainingCopies === 0
      ? "This is the last recorded copy. Deleting it leaves no recorded backup until another is created."
      : result.remainingCopies + (result.remainingCopies === 1 ? " other recorded copy will remain." : " other recorded copies will remain.");
    $("#backup-copy-delete-feedback").textContent = "";
    $("#backup-copy-delete-submit").disabled = false;
  } catch (error) {
    if (request === copyDeleteRequest) $("#backup-copy-delete-feedback").textContent = error.message;
  }
}
$("#backup-copy-delete-cancel").addEventListener("click", () => $("#backup-copy-delete-dialog").close());
$("#backup-copy-delete-dialog").addEventListener("cancel", event => { if (deletingBackupCopy) event.preventDefault(); });
$("#backup-copy-delete-dialog").addEventListener("close", () => {
  ++copyDeleteRequest;
  copyDeletePreview = undefined;
  const button = [...root.querySelectorAll("[data-delete-backup-copy]")].find(item => item.dataset.deleteBackupCopy === copyDeleteReturnId);
  (button || $("#close-backup"))?.focus({ preventScroll: true });
});
$("#backup-copy-delete-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!copyDeletePreview || deletingBackupCopy || updatingBackups) return;
  const selected = copyDeletePreview;
  copyDeletePreview = undefined;
  deletingBackupCopy = true;
  const submit = $("#backup-copy-delete-submit");
  submit.disabled = true;
  submit.textContent = "Deleting…";
  $("#backup-copy-delete-cancel").disabled = true;
  $("#backup-copy-delete-feedback").textContent = "Deleting this saved copy…";
  backupUpdateControls();
  try {
    const response = await fetch("/operations/api/backups/delete", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Garden-Action": "delete-backup-copy" }, body: JSON.stringify(selected), signal: AbortSignal.timeout(35000) });
    const result = await response.json();
    if (!response.ok || !result.deleted) throw new Error(result.error || "The deletion could not be confirmed. Refresh Garden.");
    copyDeleteMessages.set(selected.databaseId, result.warning || "Backup copy deleted.");
    $("#backup-copy-delete-dialog").close();
  } catch (error) { $("#backup-copy-delete-feedback").textContent = error.message; }
  finally {
    while (busy) await new Promise(resolve => setTimeout(resolve, 100));
    await refresh(true);
    const row = snapshot?.databases.find(item => item.id === selected.databaseId);
    if (row && $("#backup-dialog").open) renderBackupDetails(row);
    deletingBackupCopy = false;
    submit.textContent = "Delete copy";
    $("#backup-copy-delete-cancel").disabled = false;
    backupUpdateControls();
    if (!$("#backup-copy-delete-dialog").open) $("#close-backup").focus({ preventScroll: true });
  }
});
const canGardenBackUp = row => !row.backupOnly && !row.backupExcluded &&
  row.backupSchedule?.source !== "unavailable" && row.engine === "SQLite" &&
  (row.nativeBackupOwner ? row.nativeBackupAvailable : ["application", "agent runtime"].includes(row.category));
const databaseBackupButton = row => '<button type="button" class="button database-backup-refresh" data-refresh-backup="' +
  escape(row.id) + '" aria-label="Back up now for ' + escape(displayName(row)) + '">Back up now</button>';
const databaseBackupFeedback = row => '<p class="database-backup-feedback" data-database-backup-feedback="' + escape(row.id) + '" role="status"></p>';
function databaseBackupStatusCell(row) {
  const setting = databaseBackupPreferenceControl(row, true);
  if (!["Outdated", "Backed up"].includes(databaseStatusLabel(row)) || !canGardenBackUp(row)) return setting;
  return '<div class="database-backup-status-actions">' + setting + databaseBackupButton(row) + '</div>' + databaseBackupFeedback(row);
}
function renderBackupDetails(row) {
  const settingFocused = document.activeElement?.dataset.backupPreference === row.id;
  const schedule = databaseScheduleLabel(row);
  const ownerNext = row.canScheduleBackup && row.gardenBackupSchedule?.configured ? row.gardenBackupSchedule.nextAt : row.backupSchedule?.nextAt;
  const facts = [
    ["Last recorded copy", row.backup?.lastAt ? when(row.backup.lastAt) + " SGT" : "No copy recorded"],
    ["Schedule", schedule || "No schedule reported"]
  ];
  const evidence = [
    "Observed: " + when(snapshot.observedAt) + " SGT",
    row.backup?.checkedAt ? "Last verified check: " + when(row.backup.checkedAt) + " SGT" : "",
    databaseScheduleRun(row),
    ownerNext ? "Next backup: " + when(ownerNext) + " SGT" : ""
  ].filter(Boolean);
  const setting = databaseBackupPreferenceControl(row);
  const actions = (canGardenBackUp(row) ? databaseBackupButton(row) : "") +
    (row.canScheduleBackup ? '<button type="button" class="button" data-owner-backup-schedule="' + escape(row.id) + '">Backup schedule</button>' : '');
  $("#backup-title").textContent = displayName(row) + " — Backups";
  $("#backup-body").innerHTML = '<div class="backup-overview">' + databaseSummary(row) + '</div>' +
    backupLocationTag(row) + '<dl class="backup-facts">' + facts.map(([label, value]) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join('') + '</dl>' +
    (setting || actions ? '<section class="backup-controls">' + setting + '<div class="backup-control-actions">' + actions + '</div>' +
      (row.backupExcluded ? '<p class="backup-note">Garden skips this database.</p>' : '') +
      databaseBackupFeedback(row) + '</section>' : '') +
    '<p class="backup-copy-delete-feedback" role="status">' + escape(copyDeleteMessages.get(row.id) || '') + '</p>' +
    '<details class="backup-verification"><summary>Verification details</summary>' +
      '<p class="backup-explanation">' + escape(row.backupOnly ? "Original source unconfirmed" : row.backup?.verification || "Not verified") + '</p>' +
      evidence.map(line => '<p class="backup-note">' + escape(line) + '</p>').join('') + '</details>' +
    '<section class="backup-section"><h3>Saved copies</h3>' + databaseCopyDetails(row) + '</section>' +
    (hideMissingCopyStatus(row) ? '' : '<section class="backup-next"><h3>What to check</h3><p>' + escape(databaseNextStep(row)) + '</p></section>') +
    (row.cloudBackup?.copies?.length ? '<section class="backup-section"><h3>Cloud copies · ' + row.cloudBackup.copies.length + '</h3><p class="backup-note">Private Google Drive</p><ul class="cloud-copy-list">' + row.cloudBackup.copies.map(copy => '<li><a href="https://drive.google.com/file/d/' + encodeURIComponent(copy.id) + '/view" target="_blank" rel="noopener noreferrer">' + escape(copy.name) + '</a> · ' + bytes(copy.bytes) + '</li>').join('') + '</ul></section>' : '') +
    '<p class="backup-limits">Database copies do not include attachments, logins or full application recovery.</p>';
  if (settingFocused) $("#backup-body [data-backup-preference]")?.focus({ preventScroll: true });
}

function databaseViewerButton(row) {
  const available = row.viewer?.available === true;
  const reason = row.viewer?.reason || "Database viewing is unavailable.";
  return '<button type="button" class="copy-row database-view-icon" data-view-database="' + escape(row.id) + '" aria-label="' + escape(available ? "View records for " + displayName(row) : reason) + '" aria-haspopup="dialog" aria-controls="database-view-dialog" aria-disabled="' + !available + '" data-tooltip="' + escape(reason) + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg><span class="copy-row-label">View records</span></button>';
}
let viewerId;
function writeViewerLocation(key, table) {
  const state = params();
  state.delete("db");
  state.delete("table");
  if (key) {
    state.set("db", key);
    if (table) state.set("table", table);
  }
  history.replaceState(null, "", location.pathname + location.search + "#list" + (state.size ? "?" + state : ""));
}
function syncDatabaseViewer() {
  const key = params().get("db");
  if (!visible() || current !== "databases" || !key) {
    if ($("#database-view-dialog").open) $("#database-view-dialog").close();
    return;
  }
  if (!snapshot) return;
  const matches = snapshot.databases.filter(row => row.viewerKey === key);
  const row = matches.length === 1 ? matches[0] : undefined;
  if (!row?.viewer?.available) {
    if ($("#database-view-dialog").open) $("#database-view-dialog").close();
    writeViewerLocation();
    $("#copy-feedback").textContent = row ? "Cannot reopen database: " + row.viewer.reason : "This database is no longer in Garden’s inventory. Choose another database.";
    return;
  }
  if (viewerId === row.id && $("#database-view-dialog").open) {
    const table = params().get("table");
    const select = $("#database-view-table");
    if (table && !select.disabled && select.value !== table && [...select.options].some(option => option.value === table)) {
      select.value = table;
      select.dispatchEvent(new Event("change"));
    }
    return;
  }
  openDatabaseViewer(row.id, params().get("table"));
}
let viewerOffset = 0;
let viewerRequest = 0;
let viewerAbort;
let viewerSearch = "";
let viewerFilters = [];
let viewerSort = null;
let viewerColumns = [];
let viewerFilterColumn = "";
let viewerFilterTrigger;
let viewerGridScroll = 0;
let viewerValueMode = "notIn";
let viewerValueSelection = new Set();
let viewerValues = [];
let viewerValuesAbort;
let viewerValuesTimer;
function isValueFilter(filter) { return ["in", "notIn"].includes(filter.operator); }
function renderViewerValues() {
  $("#database-values-list").replaceChildren();
  for (const value of viewerValues) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = viewerValueMode === "in" ? viewerValueSelection.has(value) : !viewerValueSelection.has(value);
    input.addEventListener("change", () => {
      if (input.checked === (viewerValueMode === "in")) viewerValueSelection.add(value);
      else viewerValueSelection.delete(value);
      if (viewerValueSelection.size > 500 || JSON.stringify([...viewerValueSelection]).length > 16000) {
        viewerValueSelection.delete(value);
        input.checked = !input.checked;
        $("#database-values-status").textContent = "Selection limit reached. Use a condition to narrow these values.";
      }
    });
    const text = document.createElement("span");
    text.textContent = value === null ? "(NULL)" : value === "" ? "(Empty text)" : value;
    label.append(input, text);
    $("#database-values-list").append(label);
  }
}
async function loadViewerValues(more = false) {
  viewerValuesAbort?.abort();
  const controller = viewerValuesAbort = new AbortController();
  if (!more) viewerValues = [];
  $("#database-values-more").hidden = true;
  $("#database-values-status").textContent = "Loading distinct values…";
  if (!more) renderViewerValues();
  const query = new URLSearchParams({ id: viewerId, table: $("#database-view-table").value, distinct: viewerFilterColumn, offset: String(viewerValues.length), valueSearch: $("#database-value-search").value });
  try {
    const response = await fetch("/operations/api/database-viewer?" + query, { headers: { Accept: "application/json" }, cache: "no-store", signal: controller.signal });
    const data = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(data.error || "Could not load values. Try again.");
    viewerValues = [...new Set([...viewerValues, ...data.values])];
    renderViewerValues();
    $("#database-values-more").hidden = !data.hasMore;
    $("#database-values-status").textContent = viewerValues.length + " distinct values" + (data.hasMore ? " shown · Search or load more" : "");
  } catch (error) {
    if (!controller.signal.aborted) $("#database-values-status").textContent = error.message;
  }
}
function resetViewerFilters() {
  viewerSearch = "";
  viewerFilters = [];
  viewerSort = null;
  viewerColumns = [];
  $("#database-view-search").value = "";
  $("#database-view-filter-rows").replaceChildren();
  $("#database-view-add-filter").disabled = false;
  $("#database-filter-dialog").close();
  $("#database-view-active-filters").replaceChildren();
  $("#database-view-active-filters").hidden = true;
  viewerFilterColumn = "";
  viewerGridScroll = 0;
  $("#database-view-grid").scrollLeft = 0;
  $("#database-view-summary").textContent = "";
  $("#database-view-page").textContent = "";
}
const viewerFilterOperators = { contains: "Contains", equals: "Equals", notEquals: "Does not equal", empty: "Is empty", notEmpty: "Is not empty" };
function updateViewerFilterLimit() {
  const limited = $("#database-view-filter-rows").children.length + viewerFilters.filter(filter => filter.column !== viewerFilterColumn).length >= 8;
  $("#database-view-add-filter").disabled = limited;
  $("#database-filter-limit").hidden = !limited;
}
function openViewerColumnFilter(button) {
  viewerFilterColumn = button.dataset.viewerColumn;
  viewerFilterTrigger = button;
  $("#database-view-sort").value = viewerSort?.column === viewerFilterColumn ? viewerSort.direction : "default";
  $("#database-filter-title").textContent = viewerFilterColumn;
  $("#database-view-filter-rows").replaceChildren();
  viewerFilters.filter(filter => filter.column === viewerFilterColumn && !isValueFilter(filter)).forEach(addViewerFilter);
  const valueFilter = viewerFilters.find(filter => filter.column === viewerFilterColumn && isValueFilter(filter));
  viewerValueMode = valueFilter?.operator || "notIn";
  viewerValueSelection = new Set(valueFilter ? JSON.parse(valueFilter.value) : []);
  $("#database-value-search").value = "";
  void loadViewerValues();
  if (!$("#database-view-filter-rows").children.length) addViewerFilter();
  $("#database-filter-conditions").open = viewerFilters.some(filter => filter.column === viewerFilterColumn && !isValueFilter(filter));
  updateViewerFilterLimit();
  button.setAttribute("aria-expanded", "true");
  const dialog = $("#database-filter-dialog");
  dialog.showModal();
  const rect = button.getBoundingClientRect();
  dialog.style.setProperty("--filter-left", Math.max(8, Math.min(rect.left, innerWidth - dialog.offsetWidth - 8)) + "px");
  dialog.style.setProperty("--filter-top", Math.max(8, Math.min(rect.bottom + 4, innerHeight - dialog.offsetHeight - 8)) + "px");
}
function focusViewerColumn(column) {
  const button = [...document.querySelectorAll("[data-viewer-column]")].find(button => button.dataset.viewerColumn === column);
  button?.focus({ preventScroll: true });
}
function renderViewerFilterSummary() {
  const summary = $("#database-view-active-filters");
  summary.hidden = !viewerFilters.length && !viewerSort;
  summary.innerHTML = viewerFilters.map((filter, index) => {
    const text = isValueFilter(filter) ? filter.column + (filter.operator === "in" ? " · Selected " : " · Excluded ") + JSON.parse(filter.value).length + " values" : filter.column + " " + viewerFilterOperators[filter.operator].toLowerCase() + (["empty", "notEmpty"].includes(filter.operator) ? "" : ' “' + filter.value + '”');
    return '<button type="button" class="database-filter-chip" data-remove-viewer-filter="' + index + '" aria-label="Remove filter: ' + escape(text) + '" title="' + escape(text) + '"><span>' + escape(text) + '</span><span aria-hidden="true">×</span></button>';
  }).join("");
  if (viewerSort) {
    const text = viewerSort.column + (viewerSort.direction === "asc" ? " ↑ Ascending" : " ↓ Descending");
    summary.insertAdjacentHTML("beforeend", '<button type="button" class="database-filter-chip" data-clear-viewer-sort aria-label="Remove sort: ' + escape(text) + '" title="' + escape(text) + '"><span>' + escape(text) + '</span><span aria-hidden="true">×</span></button>');
  }
}
function addViewerFilter(filter) {
  const container = $("#database-view-filter-rows");
  if (!viewerColumns.includes(viewerFilterColumn) || container.children.length + viewerFilters.filter(filter => filter.column !== viewerFilterColumn).length >= 8) return;
  const row = document.createElement("div");
  row.className = "database-filter-row";
  row.innerHTML = '<label><span>Condition</span><select aria-label="Filter condition">' + Object.entries(viewerFilterOperators).map(([value, label]) => '<option value="' + value + '">' + label + '</option>').join("") + '</select></label>' +
    '<label class="database-filter-value"><span>Value</span><input aria-label="Filter value" placeholder="Enter a value…" maxlength="200" autocomplete="off"></label><button type="button" class="button database-filter-remove" aria-label="Remove condition" title="Remove condition">×</button>';
  const condition = row.querySelector('[aria-label="Filter condition"]');
  const value = row.querySelector("input");
  if (filter) { condition.value = filter.operator; value.value = filter.value; }
  const syncCondition = () => {
    value.disabled = ["empty", "notEmpty"].includes(condition.value);
    value.placeholder = value.disabled ? "No value needed" : "Enter a value…";
  };
  condition.addEventListener("change", syncCondition);
  syncCondition();
  row.lastElementChild.addEventListener("click", () => {
    row.remove();
    updateViewerFilterLimit();
    ($("#database-view-filter-rows").querySelector("select") || $("#database-view-add-filter")).focus();
  });
  container.append(row);
  updateViewerFilterLimit();
}
function applyViewerSearch() {
  if (!$("#database-view-table").value) return;
  viewerSearch = $("#database-view-search").value.trim();
  void loadDatabaseViewer($("#database-view-table").value);
}

async function loadDatabaseViewer(table, offset = 0, preferredTable) {
  if (table !== undefined) writeViewerLocation(snapshot.databases.find(row => row.id === viewerId)?.viewerKey, table);
  const version = ++viewerRequest;
  viewerAbort?.abort();
  viewerAbort = new AbortController();
  viewerOffset = offset;
  $("#database-view-status").textContent = "Loading…";
  if ($("#database-view-grid").children.length) viewerGridScroll = $("#database-view-grid").scrollLeft;
  $("#database-view-grid").replaceChildren();
  $("#database-view-prev").disabled = true;
  $("#database-view-next").disabled = true;
  const params = new URLSearchParams({ id: viewerId, offset: String(offset) });
  if (table !== undefined) params.set("table", table);
  if (table !== undefined) {
    params.set("search", viewerSearch);
    params.set("filters", JSON.stringify(viewerFilters));
    params.set("sort", JSON.stringify(viewerSort));
  }
  $("#database-view-grid").setAttribute("aria-busy", "true");

  try {
    const response = await fetch("/operations/api/database-viewer?" + params, { headers: { Accept: "application/json" }, cache: "no-store", signal: viewerAbort.signal });
    const data = await response.json();
    if (version !== viewerRequest) return;
    if (!response.ok) throw new Error(data.error || "Could not read this database.");
    if (table === undefined) {
      $("#database-view-table").innerHTML = data.tables.map(name => '<option value="' + escape(name) + '">' + escape(name) + '</option>').join("");
      $("#database-view-table").disabled = data.tables.length === 0;
      $("#database-view-status").textContent = data.tables.length ? "Loading records…" : "No supported tables in this database.";
      $("#database-view-table").title = data.tablesLimited ? "Showing the first 500 tables." : data.tables.length + " tables";
      const selectedTable = data.tables.includes(preferredTable) ? preferredTable : data.tables[0];
      if (selectedTable !== undefined) $("#database-view-table").value = selectedTable;
      viewerTableSelect.sync();
      writeViewerLocation(snapshot.databases.find(row => row.id === viewerId)?.viewerKey, selectedTable);
      if (data.tables.length) void loadDatabaseViewer(selectedTable);
      return;
    }
    viewerColumns = data.columns;
    for (const selector of ["#database-view-search", "#database-view-search-button", "#database-view-clear"]) $(selector).disabled = false;
    const filtered = Boolean(viewerSearch || viewerFilters.length);
    $("#database-view-status").textContent = data.rows.length ? (filtered ? "Matching records " : "Records ") + (offset + 1) + "–" + (offset + data.rows.length) : filtered ? "No matching records. Try a different search or clear your filters." : "No records in this table.";
    $("#database-view-summary").textContent = data.columns.length + " columns · " + (filtered ? "Search and filters cover the entire table" : "50 records per page");
    $("#database-view-page").textContent = "Page " + (Math.floor(offset / 50) + 1);
    $("#database-view-grid").innerHTML = '<table aria-label="Database records preview"><thead><tr>' + data.columns.map(name => {
      const count = viewerFilters.filter(filter => filter.column === name).length;
      const direction = viewerSort?.column === name ? viewerSort.direction : "";
      return '<th scope="col" aria-sort="' + (direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none") + '"><button type="button" class="database-column-filter' + (count || direction ? ' is-filtered' : '') + '" data-viewer-column="' + escape(name) + '" aria-label="Filter column: ' + escape(name) + (count ? ' (' + count + ' active)' : '') + (direction ? ' — ' + (direction === 'asc' ? 'Ascending' : 'Descending') : '') + '" title="Filter and sort ' + escape(name) + '" aria-haspopup="dialog" aria-controls="database-filter-dialog" aria-expanded="false"><span>' + escape(name) + '</span>' + (direction ? '<span class="database-column-direction" aria-hidden="true">' + (direction === 'asc' ? '↑' : '↓') + '</span>' : '') + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 4h16l-6 7v7l-4 2v-9z"/></svg>' + (count ? '<span class="database-column-count">' + count + '</span>' : '') + '</button></th>';
    }).join("") + '</tr></thead><tbody>' + data.rows.map(row => '<tr>' + row.map(value => '<td>' + (value === null ? '<span class="database-null">NULL</span>' : escape(String(value))) + '</td>').join("") + '</tr>').join("") + '</tbody></table>';
    $("#database-view-grid").scrollLeft = viewerGridScroll;
    $("#database-view-prev").disabled = offset === 0;
    $("#database-view-next").disabled = !data.hasMore;
  } catch (error) {
    if (version === viewerRequest && error.name !== "AbortError") {
      $("#database-view-status").textContent = error.message || "Database viewer unavailable. Try again.";
      $("#database-view-summary").textContent = "";
      $("#database-view-page").textContent = "";
    }
  } finally {
    if (version === viewerRequest) $("#database-view-grid").setAttribute("aria-busy", "false");
  }
}
function openDatabaseViewer(id, preferredTable) {
  const row = snapshot?.databases.find(item => item.id === id);
  if (!row?.viewer?.available) return;
  viewerId = id;
  resetViewerFilters();
  for (const selector of ["#database-view-search", "#database-view-search-button", "#database-view-clear"]) $(selector).disabled = true;

  $("#database-view-title").textContent = displayName(row) + " — Records";
  const owner = entity(row.owner);
  const ownership = rowOwnership(row);
  const projects = [...new Set((snapshot.apps || []).filter(app => app.service === row.owner).map(app => app.name))];
  const project = owner?.project || projects.join(", ") || owner?.name || row.systemOwnership?.name || "Not confirmed";
  const pending = ownership?.status === "proposed" ? " (proposed)" : "";
  $("#database-view-context").innerHTML = [
    ["Project", project],
    ["Database", row.name],
    ["Owner", row.owner ? ownerName(row) : row.systemOwnership?.name || "Ownership pending"],
    ["Category", ownership?.category ? ownership.category + pending : "Ownership pending"],
    ["Sub-category", ownership?.subcategory ? ownership.subcategory + pending : "Ownership pending"]
  ].map(([label, value]) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join("");

  $("#database-view-table").innerHTML = '<option value="">Loading tables…</option>';
  $("#database-view-table").disabled = true;
  viewerTableSelect.sync();
  if (!$("#database-view-dialog").open) $("#database-view-dialog").showModal();
  writeViewerLocation(row.viewerKey, preferredTable);
  void loadDatabaseViewer(undefined, 0, preferredTable);
}
function databaseRow(row) {
  const open = selectedId === row.id;
  const fields = tableKeys.databases.slice(1);
  return '<tr class="database-record' + (open ? ' is-selected' : '') + '" data-database-row="' + escape(row.id) + '"><td data-label="Database"><div class="database-heading">' +
    '<div class="database-title"><span class="database-name database-friendly-name" data-entity="' + escape(row.id) + '">' + escape(displayName(row)) + '</span>' + (displayName(row) !== row.name ? '<span class="database-filename">' + escape(row.name) + '</span>' : '') + '</div><div class="database-actions">' + databaseViewerButton(row) + copyRowButton(row) + copyPathButton(row.path, row.backupOnly ? "representative backup, original source unconfirmed" : "source database") + backupDetailsButton(row) + '</div>' +
    '</div>' +
    (databaseOrder === "all" ? '<div class="database-row-owner">' + escape(ownerName(row)) + '<span>' + escape((rowOwnership(row)?.category || "Ownership pending") + " | " + (rowOwnership(row)?.subcategory || "Ownership pending")) + '</span></div>' : '') +
    (row.backupOnly ? '<span class="database-filename">Retained backups · source unconfirmed</span>' : '') + '</td>' +
    fields.map((key, index) => {
      const column = columnDefinitions.databases.find(item => item.key === key);
      const value = key === "component" ? '<span class="database-component">' + (row.componentEntity ? link(row.componentEntity, databaseUsedBy(row)) : escape(databaseUsedBy(row))) + '</span>'
        : key === "size" ? '<strong>' + bytes(row.bytes + row.walBytes) + '</strong><span class="database-wal-size">WAL ' + bytes(row.walBytes || 0) + '</span>'
        : key === "purpose" ? databaseText(row, "purpose", databasePurpose(row))
        : key === "remarks" ? databaseText(row, "remarks", row.remarks)
        : key === "backupOverview" ? databaseBackupOverview(row)
        : key === "backupCount" ? databaseCopyCounts(row)
        : key === "backupStatus" ? databaseBackupStatusCell(row)
        : escape(row[key] || "Not confirmed");
      const layout = '--mobile-order:' + index + ';--mobile-span:3';
      return '<td data-field="' + key + '" data-label="' + escape(column.label) + '" style="' + layout + '"' + '>' + value + '</td>';
    }).join("") + '</tr>';
}
function databaseGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const ownership = rowOwnership(row) || row.systemOwnership;
    const key = JSON.stringify([ownerKey(row), ownerName(row), ownership?.category, ownership?.subcategory]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].map(([key, group]) => {
    const row = group[0];
    const ownership = rowOwnership(row) || row.systemOwnership;
    const totalSize = group.reduce((sum, item) => sum + (item.bytes || 0) + (item.walBytes || 0), 0);
    const totalWal = group.reduce((sum, item) => sum + (item.walBytes || 0), 0);
    return '<tr class="database-group" data-database-group="' + escape(key) + '"><th colspan="' + tableKeys.databases.length + '" scope="rowgroup"><div class="database-group-heading"><div class="database-group-summary"><span class="database-owner">' + (row.owner ? link(row.owner) : escape(ownerName(row))) +
      '</span><span class="database-ownership">' + escape(ownership?.category || "Ownership pending") + ' / ' + escape(ownership?.subcategory || "Ownership pending") +
      '</span><span class="database-group-count"><span class="database-group-total"><span class="database-stat-value">' + group.length + '</span> <span class="database-stat-label">' + (group.length === 1 ? 'database' : 'databases') + '</span></span><span class="database-group-size"><span class="database-stat-label">Size + WAL</span> <span class="database-stat-value">' + bytes(totalSize) + '</span></span><span class="database-group-wal"><span class="database-stat-label">WAL only</span> <span class="database-stat-value">' + bytes(totalWal) + '</span></span></span></div><button type="button" class="database-group-link database-group-toggle" data-database-group-toggle aria-expanded="true" aria-label="Collapse ' + escape(ownerName(row)) + ' databases"><span data-group-action>Collapse</span></button></div></th></tr>' + group.map(databaseRow).join("");
  }).join("");
}
function updateDatabaseGroups() {
  const groups = [...root.querySelectorAll("[data-database-group]")];
  for (const group of groups) {
    const collapsed = collapsedDatabaseGroups.has(group.dataset.databaseGroup);
    const button = group.querySelector("[data-database-group-toggle]");
    button.setAttribute("aria-expanded", String(!collapsed));
    const action = collapsed ? "Expand" : "Collapse";
    button.querySelector("[data-group-action]").textContent = action;
    button.setAttribute("aria-label", action + " " + group.querySelector(".database-owner").textContent + " databases");
    for (let row = group.nextElementSibling; row?.matches(".database-record"); row = row.nextElementSibling) row.hidden = collapsed;
  }
  $("#database-group-controls").hidden = current !== "databases" || databaseOrder === "all";
  const toggle = $("#database-groups-toggle");
  const hasCollapsed = groups.some(group => collapsedDatabaseGroups.has(group.dataset.databaseGroup));
  toggle.dataset.databaseGroupsAction = hasCollapsed ? "expand" : "collapse";
  toggle.textContent = hasCollapsed ? "Expand all" : "Collapse all";
  toggle.setAttribute("aria-label", toggle.textContent + " database groups");
  toggle.disabled = groups.length === 0;
}
function workflowRow(row) {
  const evidence = workflowRunEvidence(row);
  const cells = {
    name: link(row.id) + "<small>" + escape(row.type) + "</small>",
    category: escape(categoryValue(row)), subcategory: escape(roleValue(row)),
    owner: entity(row.owner) ? link(row.owner, ownerName(row)) : row.owner ? "<strong>" + escape(ownerName(row)) + "</strong>" : escape(ownerName(row)),
    runsVia: '<span title="' + escape(workflowRunsViaNote(row)) + '">' + escape(workflowRunsVia(row)) + '</span>',
    indexSync: '<button type="button" class="workflow-sync" data-index-sync="' + escape(row.indexSync?.status || "unavailable") + '" data-entity="' + escape(row.id) + '" title="' + escape(workflowIndexSyncNote(row)) + '">' + escape(workflowIndexSyncLabel(row)) + '</button>',
    trigger: "<small>" + escape(row.trigger) + "</small>", status: workflowStatus(row.status),
    lastRun: '<span title="' + escape([row.lastRun?.status, row.lastRun?.limitation].filter(value => value && value !== "unknown").join(" · ")) + '">' + escape(evidence.text) + '</span>'
  };
  return '<tr class="workflow-record">' + tableKeys.workflows.map(key =>
    '<td data-label="' + escape(columnDefinitions.workflows.find(column => column.key === key).label) + '">' + cells[key] + '</td>').join("") + '</tr>';
}
function serviceRow(row) {
  const cells = [link(row.id) + "<small>" + (row.pid ? "PID " + row.pid : "No observed PID") + "</small>", escape(categoryValue(row)), escape(roleValue(row)), status(row.status),
    '<span title="Time running at the latest observation; resets after restart">' + escape(serviceUptime(row)) + '</span>',
    '<span title="Latest modification time of eligible tracked and non-ignored project files; copies and checkouts can change file times">' + escape(serviceCodeDate(row.codeLocalAt)) + '</span>',
    '<span title="Latest commit on the local checkout’s HEAD; GitHub publication and deployed code are not verified">' + escape(serviceCodeDate(row.codeGitAt)) + '</span>',
    "<small>" + escape(row.workdir) + "</small>", row.repository ? '<a href="' + escape(row.repository.url) + '" target="_blank" rel="noopener noreferrer">' + escape(row.repository.name) + ' ↗</a>' : "—"];
  return '<tr class="service-record' + (serviceOrder === "category" ? ' workflow-record' : '') + '">' + cells.map((cell, i) =>
    '<td data-label="' + escape(definitions.services[i]) + '">' + cell + '</td>').join("") + '</tr>';
}
function serviceGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = categoryValue(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].sort((a, b) => collator.compare(a[0], b[0])).map(([key, group]) =>
    '<tr class="workflow-group" data-service-group="' + escape(key) + '"><th colspan="' + tableKeys.services.length + '" scope="rowgroup">' +
    '<div class="database-group-heading workflow-group-heading"><div class="database-group-summary">' +
    '<span class="database-owner workflow-owner">' + escape(key) + '</span>' +
    '<span class="database-group-count"><span class="database-group-total"><span class="database-stat-value">' + group.length +
    '</span> <span class="database-stat-label">' + (group.length === 1 ? 'service' : 'services') + '</span></span></span></div>' +
    '<button type="button" class="database-group-link database-group-toggle" data-service-group-toggle aria-expanded="true">Collapse</button></div></th></tr>' +
    group.map(serviceRow).join("")
  ).join("");
}
function updateServiceGroups() {
  const groups = [...root.querySelectorAll("[data-service-group]")];
  for (const group of groups) {
    const collapsed = collapsedServiceGroups.has(group.dataset.serviceGroup);
    const button = group.querySelector("[data-service-group-toggle]");
    const action = collapsed ? "Expand" : "Collapse";
    button.textContent = action;
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", action + " " + group.dataset.serviceGroup + " services");
    for (let row = group.nextElementSibling; row?.matches(".service-record"); row = row.nextElementSibling) row.hidden = collapsed;
  }
  $("#service-tools").hidden = current !== "services";
  $("#service-order").value = serviceOrder;
  const toggle = $("#service-groups-toggle");
  toggle.hidden = serviceOrder !== "category";
  toggle.textContent = groups.some(group => collapsedServiceGroups.has(group.dataset.serviceGroup)) ? "Expand all" : "Collapse all";
  toggle.setAttribute("aria-label", toggle.textContent + " service groups");
  toggle.disabled = groups.length === 0;
}
function workflowGroups(rows) {
  const byCategory = workflowOrder === "category";
  const groupLabel = row => byCategory ? categoryValue(row) : ownerName(row);
  const groups = new Map();
  for (const row of rows) {
    const key = byCategory ? "category:" + categoryValue(row) : ownerKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].sort((a, b) => collator.compare(groupLabel(a[1][0]), groupLabel(b[1][0]))).map(([key, group]) => {
    const row = group[0];
    const heading = byCategory ? escape(groupLabel(row)) : entity(row.owner) ? link(row.owner, ownerName(row)) : escape(ownerName(row));
    const ownership = entity(row.owner)?.ownership || rowOwnership(row);
    const legend = ownership ? ownership.category + " / " + ownership.subcategory : "Ownership pending";
    return '<tr class="workflow-group" data-workflow-group="' + escape(key) + '"><th colspan="' + tableKeys.workflows.length + '" scope="rowgroup">' +
      '<div class="database-group-heading workflow-group-heading"><div class="database-group-summary">' +
      '<span class="database-owner workflow-owner">' + heading + '</span>' + (byCategory ? "" : '<span class="database-ownership">' + escape(legend) + '</span>') +
      '<span class="database-group-count"><span class="database-group-total"><span class="database-stat-value">' + group.length +
      '</span> <span class="database-stat-label">' + (group.length === 1 ? 'workflow' : 'workflows') + '</span></span></span></div>' +
      '<button type="button" class="database-group-link database-group-toggle" data-workflow-group-toggle aria-expanded="true">Collapse</button></div></th></tr>' +
      group.map(workflowRow).join("");
  }).join("");
}
function updateWorkflowGroups() {
  const groups = [...root.querySelectorAll("[data-workflow-group]")];
  for (const group of groups) {
    const collapsed = collapsedWorkflowGroups.has(group.dataset.workflowGroup);
    const button = group.querySelector("[data-workflow-group-toggle]");
    const action = collapsed ? "Expand" : "Collapse";
    button.textContent = action;
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", action + " " + group.querySelector(".workflow-owner").textContent + " workflows");
    for (let row = group.nextElementSibling; row?.matches(".workflow-record"); row = row.nextElementSibling) row.hidden = collapsed;
  }
  $("#workflow-tools").hidden = current !== "workflows";
  $("#workflow-index-note").hidden = current !== "workflows";
  const workflows = snapshot.workflows;
  const matching = workflows.filter(row => row.indexSync?.status === "in-sync").length;
  const extra = snapshot.coverage.workflowIndex?.extraEntries || 0;
  const summary = $("#workflow-sync-summary");
  summary.textContent = matching + " of " + workflows.length + " workflows in sync" +
    (extra ? " · " + extra + " extra " + (extra === 1 ? "entry" : "entries") + " in the index" : "");
  summary.title = snapshot.coverage.workflowIndex?.checkedAt ? "Checked " + when(snapshot.coverage.workflowIndex.checkedAt) + " SGT. Refresh to recheck the local index." : "Refresh to check the local index.";
  $("#workflow-order").value = workflowOrder;
  const toggle = $("#workflow-groups-toggle");
  toggle.hidden = workflowOrder === "all";
  toggle.textContent = groups.some(group => collapsedWorkflowGroups.has(group.dataset.workflowGroup)) ? "Expand all" : "Collapse all";
  toggle.setAttribute("aria-label", toggle.textContent + " workflow groups");
  toggle.disabled = groups.length === 0;
}
function highlightDatabase() {
  for (const record of root.querySelectorAll("[data-database-row]")) record.classList.toggle("is-selected", record.dataset.databaseRow === selectedId);
}
function databaseContext(row) {
  const ownership = rowOwnership(row) || row.systemOwnership;
  const copies = row.backupCopies || [];
  const lines = [
    "Garden of Zo — Database",
    "Observed: " + when(snapshot.observedAt) + " SGT" + (snapshot.stale ? " (older observation)" : ""),
    ...(snapshot.collectionError ? ["Collection warning: " + snapshot.collectionError] : []),
    "Database: " + displayName(row),
    "Filename: " + row.name,
    (row.backupOnly ? "Representative backup path: " : "Source path: ") + row.path,
    "Owner: " + ownerName(row),
    "Used by: " + databaseUsedBy(row),
    "Category: " + (ownership?.category || "Ownership pending"),
    "Sub-category: " + (ownership?.subcategory || "Ownership pending"),
    "Engine: " + (row.engine || "Unknown"),
    "Remarks: " + (row.remarks || "—"),
    (row.backupOnly ? "Retained copy size + WAL: " : "Size + WAL: ") + bytes(row.bytes + row.walBytes) + " (" + (row.bytes + row.walBytes) + " bytes)",
    "WAL: " + (row.walBytes || 0) + " bytes",
    "Backup evidence: " + backupStatus(row).label,
    ...(!row.backupOnly ? ["Garden backup preference: " + databaseBackupPreferenceLabel(row)] : []),
    "Backed up by: " + (row.backedUpBy || "Not confirmed"),
    ...(!row.backupOnly && databaseScheduleLabel(row) ? ["Backup schedule: " + databaseScheduleLabel(row)] : []),
    ...(databaseScheduleRun(row) ? [databaseScheduleRun(row)] : []),
    ...(row.backupSchedule?.nextAt ? ["Next app backup: " + when(row.backupSchedule.nextAt) + " SGT"] : []),
    ...(row.backup?.checkedAt ? ["Last Garden check: " + when(row.backup.checkedAt) + " SGT"] : []),
    ...(!row.backupOnly && row.backup?.lastAt ? ["Last backup evidence: " + when(row.backup.lastAt) + " SGT"] : []),
    ...(!row.backupOnly && row.backup?.verification ? ["Verification: " + row.backup.verification] : []),
    "Backup copies: " + copies.length
  ];
  if (row.cloudBackup) {
    lines.push("Cloud redundancy: " + (row.cloudBackup.matched ? "Local + Cloud" : "Cloud copy needs confirmation"));
    lines.push("Drive copies: " + (row.cloudBackup.copies?.length || 0));
    if (row.cloudBackup.verifiedAt) lines.push("Cloud verified: " + when(row.cloudBackup.verifiedAt) + " SGT");
  }
  copies.forEach((copy, i) => {
    lines.push("Backup " + (i + 1) + ": " + copy.path);
    lines.push("  Created by: " + (copy.createdBy || "Not confirmed") + " (recorded backup location)");
    if (copy.modifiedAt) lines.push("  File modified: " + when(copy.modifiedAt) + " SGT");
    if (Number.isFinite(copy.bytes)) lines.push("  Size + WAL: " + (copy.bytes + (copy.walBytes || 0)) + " bytes");
    lines.push("  Association: " + (copy.association || "Not recorded"));
  });
  if (!copies.length) lines.push("No backup location recorded; this does not confirm backups are missing.");
  lines.push("Local copies do not establish off-host protection or full application recovery.");
  return lines.join("\n");
}
const copyRowIcon = '<svg class="copy-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4"/></svg>';
const copyRowCheck = '<svg class="copy-row-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
const copyRowButton = row => '<button type="button" class="copy-row" data-copy-row="' + escape(row.id) + '" aria-label="Copy row for ' + escape(row.name) + '" data-tooltip="Copy database details">' + copyRowIcon + copyRowCheck + '<span class="copy-row-label">Copy row</span></button>';
const copyTooltip = document.createElement("div");
copyTooltip.id = "database-action-tooltip";
copyTooltip.className = "database-action-tooltip";
copyTooltip.role = "tooltip";
copyTooltip.hidden = true;
let tooltipTarget;
function hideCopyTooltip() {
  tooltipTarget?.removeAttribute("aria-describedby");
  tooltipTarget = undefined;
  copyTooltip.hidden = true;
}
function showCopyTooltip(button) {
  hideCopyTooltip();
  tooltipTarget = button;
  copyTooltip.textContent = button.dataset.tooltip + (button.dataset.tooltipPath ? "\n" + button.dataset.tooltipPath : "");
  (button.closest("dialog") || root).append(copyTooltip);
  copyTooltip.hidden = false;
  button.setAttribute("aria-describedby", copyTooltip.id);
  const bounds = button.getBoundingClientRect();
  const tip = copyTooltip.getBoundingClientRect();
  copyTooltip.style.left = Math.max(8, Math.min(bounds.left, innerWidth - tip.width - 8)) + "px";
  copyTooltip.style.top = (bounds.bottom + tip.height + 8 < innerHeight ? bounds.bottom + 6 : Math.max(8, bounds.top - tip.height - 6)) + "px";
}
root.addEventListener("pointerover", event => {
  const button = event.target.closest("[data-tooltip]");
  if (button && event.pointerType !== "touch") showCopyTooltip(button);
});
root.addEventListener("pointerout", event => {
  if (tooltipTarget && !tooltipTarget.contains(event.relatedTarget)) hideCopyTooltip();
});
root.addEventListener("focusin", event => {
  const button = event.target.closest("[data-tooltip]");
  if (button) showCopyTooltip(button);
});
root.addEventListener("focusout", hideCopyTooltip);
root.addEventListener("click", hideCopyTooltip);
document.addEventListener("keydown", event => {
  if (event.key === "Escape") hideCopyTooltip();
});
document.addEventListener("scroll", hideCopyTooltip, true);
window.addEventListener("resize", hideCopyTooltip);
window.addEventListener("hashchange", hideCopyTooltip);
let copyReturnFocus;
async function copyDatabaseRow(button) {
  const row = snapshot?.databases.find(item => item.id === button.dataset.copyRow);
  if (!row) return;
  const text = databaseContext(row);
  try {
    await navigator.clipboard.writeText(text);
    button.classList.add("is-copied");
    button.querySelector(".copy-row-label").textContent = "Copied";
    button.dataset.tooltip = "Copied";
    if (tooltipTarget === button) showCopyTooltip(button);
    $("#copy-feedback").textContent = "Copied " + row.name + " with ownership and backup details.";
    clearTimeout(button.copyResetTimer);
    button.copyResetTimer = setTimeout(() => {
      if (!button.isConnected) return;
      button.classList.remove("is-copied");
      button.querySelector(".copy-row-label").textContent = "Copy row";
      button.dataset.tooltip = "Copy database details";
      if (tooltipTarget === button) showCopyTooltip(button);
    }, 2500);
  } catch {
    copyReturnFocus = button;
    $("#copy-row-text").value = text;
    $("#copy-row-dialog").showModal();
    $("#copy-row-text").focus();
    $("#copy-row-text").select();
  }
}
const copyPathIcon = '<svg class="copy-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h5"/></svg>';
const copyPathButton = (path, label) => '<button type="button" class="copy-row copy-path-icon" data-copy-path="' + escape(path) + '" aria-label="Copy ' + escape(label) + ' path" data-tooltip="Copy file path" data-tooltip-path="' + escape(path) + '">' + copyPathIcon + copyRowCheck + '<span class="copy-row-label">Copy path</span></button>';
const backupPath = (path, label) => '<div class="backup-path"><code>' + escape(path) + '</code><button type="button" class="button" data-copy-path="' + escape(path) + '" aria-label="Copy ' + escape(label) + ' path">Copy path</button></div>';
async function copyBackupPath(button) {
  try {
    await navigator.clipboard.writeText(button.dataset.copyPath);
    if (button.classList.contains("copy-path-icon")) {
      button.classList.add("is-copied");
      $("#copy-feedback").textContent = "File path copied.";
      clearTimeout(button.copyResetTimer);
      button.copyResetTimer = setTimeout(() => button.classList.remove("is-copied"), 2500);
    } else button.textContent = "Copied";
  } catch {
    if (button.classList.contains("copy-path-icon")) {
      copyReturnFocus = button;
      $("#copy-row-text").value = button.dataset.copyPath;
      $("#copy-row-dialog").showModal();
      $("#copy-row-text").focus();
      $("#copy-row-text").select();
      return;
    }
    const selection = getSelection();
    const range = document.createRange();
    range.selectNodeContents(button.previousElementSibling);
    selection.removeAllRanges();
    selection.addRange(range);
    button.textContent = "Path selected";
  }
}
const openFindingSections = new Set();
let updatingBackups = false;
let updatingBackupId;
const databaseBackupMessages = new Map();
let savingBackupPreference = false;
let backupUpdateMessage = "";
let savingBackupSchedule = false;
let backupScheduleDatabaseId;
let savingBackupLimit = false;
function selectedBackupLimit() {
  const value = $("#backup-policy-retention").value;
  return value === "all" ? null : Number(value === "custom" ? $("#backup-limit-count").value : value);
}
function renderBackupLimit(loadSettings = false) {
  const schedule = snapshot?.backupSchedule;
  const limit = schedule?.keepCopies ?? null;
  const select = $("#backup-policy-retention");
  if (loadSettings) {
    select.querySelector("[data-current-limit]")?.remove();
    if (limit !== null && ![...select.options].some(option => option.value === String(limit))) {
      const option = new Option(limit + (limit === 1 ? " copy" : " copies"), String(limit));
      option.dataset.currentLimit = "";
      select.add(option, select.querySelector('[value="custom"]'));
    }
    select.value = !schedule || schedule.unavailable ? "unavailable" : limit === null ? "all" : String(limit);
    $("#backup-limit-count").value = limit ?? 3;
  }
  const blocked = savingBackupLimit || !schedule || schedule.unavailable || updatingBackups;
  for (const input of $("#backup-limit-form").elements) input.disabled = blocked;
  const custom = select.value === "custom";
  $("#backup-limit-count").hidden = !custom;
  $("#backup-limit-count").disabled = blocked || !custom;
  $("#backup-limit-save").hidden = blocked || selectedBackupLimit() === limit;
}
for (const selector of ["#backup-policy-retention", "#backup-limit-count"]) {
  $(selector).addEventListener("input", () => {
    $("#backup-limit-feedback").textContent = "";
    renderBackupLimit();
  });
}
$("#backup-limit-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (savingBackupLimit || updatingBackups || !snapshot?.backupSchedule || snapshot.backupSchedule.unavailable) return;
  const keepCopies = selectedBackupLimit();
  const feedback = $("#backup-limit-feedback");
  if (keepCopies !== null && (!Number.isInteger(keepCopies) || keepCopies < 1 || keepCopies > 1000)) {
    feedback.textContent = "Choose a whole number from 1 to 1000.";
    return;
  }
  savingBackupLimit = true;
  renderBackupLimit();
  feedback.textContent = "Saving…";
  try {
    const response = await fetch("/operations/api/backups/schedule", {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Garden-Action": "set-backup-schedule" },
      body: JSON.stringify({ keepCopies }), signal: AbortSignal.timeout(30000)
    });
    const result = await response.json();
    if (!response.ok || result.unavailable) throw new Error(result.error || "Backup limit could not be saved.");
    snapshot.backupSchedule = result;
    renderBackupLimit(true);
    feedback.textContent = "Limit saved. Applies after the next successful backup check, including unchanged data.";
  } catch (error) { feedback.textContent = error.message; }
  finally { savingBackupLimit = false; renderBackupLimit(); }
});
function renderBackupSchedule(loadSettings = false) {
  const row = snapshot?.databases.find(item => item.id === backupScheduleDatabaseId);
  const schedule = backupScheduleDatabaseId ? row?.gardenBackupSchedule : snapshot?.backupSchedule;
  if (!schedule) return;
  $("#backup-schedule-title").textContent = row ? displayName(row) + " backup schedule" : "Garden backup schedule";
  $("#backup-schedule-description").textContent = row
    ? "Garden will run " + row.nativeBackupOwner + "’s backup tool daily for this database."
    : "Garden checks its eligible databases daily and saves a verified local copy when data changes.";
  const form = $("#backup-schedule-form");
  for (const input of form.elements) input.disabled = savingBackupSchedule || schedule.unavailable || schedule.running;
  if (loadSettings) {
    $("#backup-schedule-enabled").checked = schedule.enabled;
    $("#backup-schedule-time").value = schedule.time;
  }
  const last = schedule.last;
  const upcoming = schedule.unavailable ? "Schedule unavailable." : schedule.running ? "Garden backup running…" :
    schedule.enabled ? "Next run " + when(schedule.nextAt) + " SGT." : "Daily backups are off.";
  const details = last ? " Last run " + when(last.finishedAt / 1000) + " SGT. " +
    (last.error || last.copies + " new copies · " + last.unchanged + " unchanged · " + last.failed + " failed.") : "";
  $("#backup-schedule-status").textContent = upcoming + details;
  const failures = $("#backup-schedule-failures");
  failures.replaceChildren(...(last?.failedSources || []).map(path => {
    const row = snapshot.databases.find(item => item.path === path);
    const item = document.createElement("li");
    item.textContent = (row ? displayName(row) + " (" + row.projectName + ")" : path.split("/").at(-1)) + " · Retry with Back up now";
    return item;
  }));
  failures.hidden = !failures.childElementCount;
  for (const path of last?.retentionWarnings || []) {
    const row = snapshot.databases.find(item => item.path === path);
    const item = document.createElement("li");
    item.textContent = (row ? displayName(row) : path.split("/").at(-1)) + " · Backup saved, but old-copy cleanup needs attention. Check backup permissions and verification evidence.";
    failures.append(item);
  }
  failures.hidden = !failures.childElementCount;
}
const backupOptions = $("#backup-options");
const backupOptionsTrigger = $("#open-backup-options");
let backupOptionsDialog;
function closeBackupOptions() { if (backupOptions.matches(":popover-open")) backupOptions.hidePopover(); }
function positionBackupOptions() {
  const rect = backupOptionsTrigger.getBoundingClientRect();
  const width = Math.min(220, innerWidth - 24);
  backupOptions.style.width = width + "px";
  backupOptions.style.left = Math.max(12, Math.min(rect.right - width, innerWidth - width - 12)) + "px";
  const count = backupOptions.querySelectorAll("button:not([hidden])").length;
  const height = Math.min(12 + count * 46, innerHeight - 24);
  backupOptions.style.top = (rect.bottom + height + 20 <= innerHeight ? rect.bottom + 8 : Math.max(12, rect.top - height - 8)) + "px";
}
backupOptions.addEventListener("beforetoggle", event => { if (event.newState === "open") positionBackupOptions(); });
backupOptions.addEventListener("toggle", () => backupOptionsTrigger.setAttribute("aria-expanded", String(backupOptions.matches(":popover-open"))));
backupOptions.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled) return;
  backupOptionsDialog = button.getAttribute("aria-controls");
  closeBackupOptions();
}, true);
backupOptionsTrigger.addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  if (!backupOptions.matches(":popover-open")) backupOptions.showPopover();
  const buttons = [...backupOptions.querySelectorAll("button:not([hidden]):not(:disabled)")];
  buttons[event.key === "ArrowUp" ? buttons.length - 1 : 0]?.focus();
});
backupOptions.addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const buttons = [...backupOptions.querySelectorAll("button:not([hidden]):not(:disabled)")];
  const index = buttons.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
});
for (const id of ["backup-selection-dialog", "backup-policy-dialog", "backup-schedule-dialog", "file-backup-policy-dialog"]) {
  $("#" + id).addEventListener("close", () => {
    if (backupOptionsDialog !== id) return;
    backupOptionsDialog = undefined;
    if (!backupOptionsTrigger.hidden) backupOptionsTrigger.focus({ preventScroll: true });
  });
}
addEventListener("resize", closeBackupOptions);
addEventListener("scroll", () => { if (backupOptions.matches(":popover-open")) positionBackupOptions(); }, true);
$("#open-backup-policy").addEventListener("click", () => {
  if (current === "fileBackups") {
    const row = snapshot?.fileBackups?.[0];
    const limit = row?.keepCopies;
    $("#file-backup-policy-retention").innerHTML = (Number.isSafeInteger(limit) && limit > 0 ? escape(limit) + " changed versions" : "Not recorded") + "<span>In each location</span>";
    const dialog = $("#file-backup-policy-dialog");
    for (const detail of dialog.querySelectorAll("details")) detail.open = false;
    dialog.showModal();
    dialog.scrollTop = 0;
    return;
  }

  renderBackupLimit(true);
  $("#backup-limit-feedback").textContent = "";
  const schedule = snapshot?.backupSchedule;
  $("#backup-policy-schedule").textContent = !schedule || schedule.unavailable
    ? "Schedule unavailable"
    : schedule.enabled
      ? "Daily " + schedule.time + " SGT"
      : "Daily schedule off";
  const cloud = snapshot?.cloudBackup;
  $("#backup-policy-storage").textContent = cloud?.enabled ? "Local + Google Drive" : "Local only";
  $("#backup-policy-cloud").hidden = !cloud?.enabled;
  for (const detail of $("#backup-policy-dialog").querySelectorAll("details")) detail.open = false;
  $("#backup-policy-dialog").showModal();
  $("#backup-policy-dialog").scrollTop = 0;
});
$("#close-file-backup-policy").addEventListener("click", () => $("#file-backup-policy-dialog").close());
$("#close-backup-policy").addEventListener("click", () => $("#backup-policy-dialog").close());
$("#open-backup-schedule").addEventListener("click", () => {
  if (savingBackupSchedule) return;
  backupScheduleDatabaseId = undefined;
  $("#backup-schedule-feedback").textContent = "";
  renderBackupSchedule(true);
  $("#backup-schedule-dialog").showModal();
});
$("#close-backup-schedule").addEventListener("click", () => $("#backup-schedule-dialog").close());
$("#backup-schedule-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (savingBackupSchedule) return;
  const databaseId = backupScheduleDatabaseId;
  const settings = { enabled: $("#backup-schedule-enabled").checked, time: $("#backup-schedule-time").value };
  savingBackupSchedule = true;
  const feedback = $("#backup-schedule-feedback");
  feedback.textContent = "Saving…";
  renderBackupSchedule();
  try {
    const query = databaseId ? "?database=" + encodeURIComponent(databaseId) : "";
    const response = await fetch("/operations/api/backups/schedule" + query, { method: "POST",
      headers: { "Content-Type": "application/json", "X-Garden-Action": "set-backup-schedule", Accept: "application/json" },
      body: JSON.stringify(settings), signal: AbortSignal.timeout(30000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Schedule could not be saved.");
    if (databaseId) {
      const row = snapshot.databases.find(item => item.id === databaseId);
      if (row) row.gardenBackupSchedule = result;
    } else {
      snapshot.backupSchedule = result;
    }
    render();
    feedback.textContent = "Schedule saved.";
  } catch (error) { feedback.textContent = error.message; }
  finally { savingBackupSchedule = false; renderBackupSchedule(); }
});
function backupUpdateControls() {
  for (const button of root.querySelectorAll("[data-delete-backup-copy]")) button.disabled = updatingBackups || savingBackupPreference || deletingBackupCopy;
  for (const button of root.querySelectorAll("[data-backup-preference]")) {
    button.setAttribute("aria-disabled", String(updatingBackups || savingBackupPreference || deletingBackupCopy));
  }
  for (const button of root.querySelectorAll("[data-refresh-backup]")) {
    const active = updatingBackups && button.dataset.refreshBackup === updatingBackupId;
    const busy = updatingBackups || savingBackupPreference || deletingBackupCopy;
    button.setAttribute("aria-disabled", String(busy));
    if (!button.closest(".database-backup-status-actions")) button.disabled = busy;
    button.setAttribute("aria-busy", String(active));
    button.textContent = active ? "Backing up…" : "Back up now";
  }
  for (const feedback of root.querySelectorAll("[data-database-backup-feedback]")) {
    feedback.textContent = databaseBackupMessages.get(feedback.dataset.databaseBackupFeedback) || "";
  }
  for (const feedback of root.querySelectorAll("[data-backup-preference-feedback]")) {
    feedback.textContent = backupPreferenceMessages.get(feedback.dataset.backupPreferenceFeedback) || "";
  }
  for (const button of root.querySelectorAll("[data-update-backups]")) {
    button.disabled = updatingBackups || savingBackupPreference || deletingBackupCopy;
    const busy = updatingBackups && !updatingBackupId;
    const label = busy ? "Backing up…" : "Choose databases to backup…";
    button.textContent = !busy && button.id === "open-backup-selection" ? "Back up databases" : label;
    button.setAttribute("aria-busy", String(busy));
  }
  for (const feedback of root.querySelectorAll("[data-backup-feedback]")) feedback.textContent = backupUpdateMessage;
}
function backupUpdateActions() {
  return '<div class="finding-task-actions"><button class="button" type="button" data-update-backups aria-haspopup="dialog" aria-controls="backup-selection-dialog">Choose databases to backup…</button></div>' +
    '<p>Choose which databases to back up.</p>' +
    '<p data-backup-feedback role="status" aria-live="polite"></p>';
}
function updateBackupSelectionButton() {
  const count = $("#backup-selection-options").querySelectorAll("input:checked").length;
  const total = $("#backup-selection-options").querySelectorAll("input").length;
  const selectAll = $("#backup-selection-all");
  selectAll.disabled = total === 0;
  selectAll.textContent = total > 0 && count === total ? "Clear selection" : "Select all";
  const submit = $("#backup-selection-submit");
  submit.disabled = count === 0;
  submit.textContent = count ? "Back up selected (" + count + ")" : "Back up selected";
}
function openBackupSelection() {
  const rows = snapshot.databases.filter(row => canGardenBackUp(row) && ["unknown", "old snapshot"].includes(row.backup?.status));
  rows.sort((a, b) => collator.compare(ownerName(a), ownerName(b)) || collator.compare(displayName(a), displayName(b)));
  $("#backup-selection-description").textContent = rows.length
    ? "Choose databases with no verified copy or an overdue check. Nothing runs until you select Back up selected."
    : "No supported databases currently need a backup check. Use Back up now on a row to back up a current copy.";
  $("#backup-selection-options").innerHTML = rows.map(row => '<label class="backup-selection-row">' +
    '<input type="checkbox" name="database" value="' + escape(row.id) + '"><span><strong>' +
    escape(displayName(row)) + '</strong><small>' + escape(ownerName(row)) + ' · ' +
    escape(backupStatus(row).label) + '</small></span></label>').join("");
  updateBackupSelectionButton();
  $("#backup-selection-dialog").showModal();
}
$("#backup-selection-options").addEventListener("change", updateBackupSelectionButton);
$("#backup-selection-all").addEventListener("click", () => {
  const boxes = [...$("#backup-selection-options").querySelectorAll("input")];
  const select = boxes.some(box => !box.checked);
  for (const box of boxes) box.checked = select;
  updateBackupSelectionButton();
});
$("#close-backup-selection").addEventListener("click", () => $("#backup-selection-dialog").close());
$("#backup-selection-form").addEventListener("submit", event => {
  event.preventDefault();
  const databaseIds = new FormData(event.currentTarget).getAll("database").sort();
  if (!databaseIds.length) return;
  $("#backup-selection-dialog").close();
  void updateBackups({ databaseIds });
});
const backupPreferenceMessages = new Map();
async function saveBackupPreference(select) {
  const id = select.dataset.backupPreference;
  const preference = select.value;
  const savedPreference = select.dataset.savedPreference;
  select.value = select.hasAttribute("data-display-status") ? "" : savedPreference;

  if (updatingBackups || savingBackupPreference || deletingBackupCopy || preference === savedPreference) return;
  savingBackupPreference = true;
  backupPreferenceMessages.set(id, "Saving…");
  backupUpdateControls();
  try {
    const response = await fetch("/operations/api/backups/preference", {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Garden-Action": "set-backup-preference" },
      body: JSON.stringify({ databaseId: id, preference }), signal: AbortSignal.timeout(45000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Preference was not saved. Try again.");
    const row = snapshot.databases.find(item => item.id === id);
    if (row) {
      row.backupPreference = result.preference;
      row.backupExcluded = result.excluded;
    }
    backupPreferenceMessages.delete(id);
    if (row && $("#backup-dialog").open && backupReturnId === id) renderBackupDetails(row);
    render();
    while (busy) await new Promise(resolve => setTimeout(resolve, 100));
    await refresh(true);
  } catch (error) {
    backupPreferenceMessages.set(id, error.message);
  } finally { savingBackupPreference = false; backupUpdateControls(); }
}
async function updateBackups({ databaseId, databaseIds }) {
  if (updatingBackups || savingBackupPreference || deletingBackupCopy) return;
  updatingBackups = true;
  updatingBackupId = databaseId;
  const selected = snapshot?.databases.find(row => row.id === databaseId);
  const context = selected ? displayName(selected) + ": " : "";
  backupUpdateMessage = context + "Creating and verifying local database backups…";
  if (databaseId) databaseBackupMessages.set(databaseId, "Creating and verifying a local copy…");
  backupUpdateControls();
  try {
    let method = "POST";
    for (;;) {
      const selection = method === "POST" && databaseIds;
      const query = databaseId ? "?database=" + encodeURIComponent(databaseId) : selection ? "?database=selection" : "";
      const response = await fetch("/operations/api/backups/update" + query, {
        method, headers: { Accept: "application/json", "X-Garden-Action": "update-backups", ...(selection ? { "Content-Type": "application/json" } : {}) },
        body: selection ? JSON.stringify({ databaseIds }) : undefined, signal: AbortSignal.timeout(30000)
      });
      if (response.status === 413) throw new Error("Select fewer databases and try again.");
      const state = await response.json();
      if (!response.ok || state.error) throw new Error(state.error || "Backup check unavailable. Try again.");
      if (state.databaseId !== databaseId || JSON.stringify(state.databaseIds) !== JSON.stringify(databaseIds)) {
        throw new Error("Another backup check is in progress. Wait a minute, then try again.");
      }
      if (!state.running) {
        const result = state.result;
        if (!result) throw new Error("No completed backup check was found. Try again.");
        const identify = item => {
          const db = snapshot.databases.find(row => row.path === item.source);
          return db ? (db.ownershipLabel || "Ownership pending") + " | " + (db.projectName || name(db.owner)) + " · " + displayName(db) : item.source;
        };
        const count = result.verifiedDatabases;
        const unchanged = result.unchangedDatabases || 0;
        const skipped = result.skipped.map(item => identify(item) + " — " + item.reason);
        const cloudFeedback = result.cloud?.failed ? " Drive upload needs a retry; local copies are available." :
          result.cloud?.uploaded ? " Drive copy uploaded and verified." : result.cloud?.unchanged ? " Drive copy matches; no upload needed." : "";
        const failures = result.failures.map(item => identify(item) + " — " + item.error);
        const cleanupWarnings = (result.retentionWarnings || []).map(item => identify(item) + " — " + item.error);
        backupUpdateMessage = count === 0 && result.skipped.length === 0 && failures.length === 0
          ? "No eligible databases needed a backup."
          : "Created " + count + " verified local " + (count === 1 ? "copy." : "copies.") +
            (unchanged ? " Checked " + unchanged + " unchanged " + (unchanged === 1 ? "backup." : "backups.") : "") +
            (skipped.length ? "\nSkipped\n" + skipped.join("\n") : "") +
            (failures.length ? "\nStill needs attention\n" + failures.join("\n") : "");
        if (cleanupWarnings.length) backupUpdateMessage += "\nOld-copy cleanup needs attention\n" + cleanupWarnings.join("\n");
        else if (result.prunedCopies) backupUpdateMessage += " Removed " + result.prunedCopies + " older backup copies to meet the limit.";
        backupUpdateMessage += cloudFeedback;

        if (databaseId) {
          const remaining = result.failures.map(item => item.error);
          for (const item of result.skipped) {
            if (item.reason === "app-managed backup") remaining.push("Use the owning app’s backup procedure.");
            else if (item.reason === "excluded by owner") remaining.push("Garden skips this database. Set Garden backup setting to Include in backups to include it.");
            else if (item.reason === "unsupported database") remaining.push("Garden cannot back up this database.");
          }
          const message = remaining.length ? remaining.join(" ") : count ? "Backup created and verified." :
            unchanged ? "Backup checked. Data unchanged; the saved copy date stays the same." : "No new backup was created.";
          const retention = cloudFeedback + (cleanupWarnings.length ? " Backup saved; older-copy cleanup needs attention. Check backup permissions and verification evidence." :
            result.prunedCopies ? " Removed " + result.prunedCopies + " older copies to meet the limit." : "");
          databaseBackupMessages.set(databaseId, message + retention);
          backupUpdateMessage = context + message + retention;
        }
        while (busy) await new Promise(resolve => setTimeout(resolve, 100));
        await refresh(true);
        if (databaseId && $("#backup-dialog").open && backupReturnId === databaseId) {
          const row = snapshot.databases.find(item => item.id === databaseId);
          if (row) renderBackupDetails(row);
        }
        break;
      }
      method = "GET";
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  } catch (error) {
    backupUpdateMessage = context + error.message;
    if (databaseId) databaseBackupMessages.set(databaseId, backupUpdateMessage);
  } finally { updatingBackups = false; updatingBackupId = undefined; backupUpdateControls(); }
}
let updatingTasks = false;
let taskUpdateMessage = "";
function taskUpdateControls() {
  for (const button of root.querySelectorAll("[data-update-tasks]")) {
    button.disabled = updatingTasks;
    button.textContent = updatingTasks ? "Updating task list…" : "Update task list";
  }
  for (const feedback of root.querySelectorAll("[data-task-feedback]")) feedback.textContent = taskUpdateMessage;
}
async function updateTaskList() {
  if (updatingTasks) return;
  updatingTasks = true;
  taskUpdateMessage = "Getting the latest tasks from Zo…";
  taskUpdateControls();
  try {
    const response = await fetch("/operations/api/scheduled-tasks/sync", {
      method: "POST", headers: { Accept: "application/json", "X-Garden-Action": "sync-tasks" },
      signal: AbortSignal.timeout(30000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The task list could not be updated. Try again.");
    taskUpdateMessage = "Updated " + result.count + " scheduled tasks · " + when(result.observedAt) + " SGT. Your schedules are unchanged.";
    while (busy) await new Promise(resolve => setTimeout(resolve, 100));
    await refresh(true);
  } catch (error) {
    taskUpdateMessage = error.name === "TimeoutError"
      ? "The update took too long. Your previous list is still shown; try again."
      : error.message || "Could not connect. Your previous list is still shown; try again.";
  } finally { updatingTasks = false; taskUpdateControls(); }
}
function findingDetails(row) {  if (row.kind === "scheduled-task-list") return '<article class="finding finding-tasks">' +
    '<header class="finding-heading"><div><span class="finding-kicker">Saved list needs attention</span><h4>' + escape(row.message) + '</h4></div></header>' +
    '<p class="finding-context">GOZ | PLATFORM | Garden of Zo · Last updated: ' + (row.observedAt ? when(row.observedAt) + ' SGT' : 'Unknown') + '</p>' +
    '<div class="finding-guide"><section class="finding-meaning"><h5>What this means</h5><p>' + escape(row.reason) + '</p></section>' +
    '<section class="finding-next"><h5>What to do</h5><p>' + escape(row.nextStep) + '</p>' +
    '<div class="finding-task-actions"><button class="button" type="button" data-update-tasks>Update task list</button>' +
    '<a class="button" href="https://sayyidkhan.zo.computer/?t=automations" target="_blank" rel="noopener noreferrer">Open Zo Scheduled Tasks ↗</a></div>' +
    '<p data-task-feedback role="status" aria-live="polite"></p>' +
    '</section></div></article>';

  const heading = '<header class="finding-heading"><span class="finding-indicator" aria-hidden="true">!</span><div><span class="finding-kicker">' + escape(row.severity === "error" ? "Needs attention" : "Evidence to check") + '</span><h4>' + escape(row.message) + '</h4></div>' + status(row.severity === "warning" ? "Needs checking" : row.severity) + '</header>';
  if (!row.affected?.length) return '<article class="finding">' + heading + (row.entity ? '<div class="finding-context">Affected record · ' + link(row.entity) + '</div>' : '') + '</article>';
  const affected = row.affected.map(entity).filter(Boolean).filter(matchesOwnership);
  const groups = new Map();
  for (const db of affected) {
    const label = db.ownershipLabel || "Ownership pending";
    const project = db.projectName || name(db.owner);
    const key = label + " | " + project;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(db);
  }
  const findingKey = row.reason || row.message;
  const disclosure = key => ' data-finding-key="' + escape(key) + '"' + (openFindingSections.has(key) ? ' open' : '');
  const chevron = '<svg class="finding-chevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m7 4 6 6-6 6"/></svg>';
  const breakdown = [...groups].sort(([a], [b]) => collator.compare(a, b)).map(([key, databases]) => {
    const db = databases[0];
    const project = db.projectName || name(db.owner);
    const label = db.ownershipLabel || "Ownership pending";
    return '<details class="finding-project"' + disclosure(findingKey + ":" + key) + '><summary><span class="finding-project-identity"><span class="finding-project-label">' +
      escape(label) + '</span><strong>' + escape(project) + '</strong></span><span class="finding-file-count">' + databases.length +
      (databases.length === 1 ? ' file' : ' files') + '</span>' + chevron + '</summary><ul>' +
      databases.sort((a, b) => collator.compare(a.path, b.path)).map(db =>
        '<li>' + link(db.id, displayName(db)) + '<small class="finding-path">' + escape(db.path) + '</small>' +
        (db.path.startsWith("/root/.openclaw/") || db.path.includes("/migration/openclaw/")
          ? '<small class="finding-retained">Retained OpenClaw file · Review recovery retention</small>' : '') + '</li>').join('') + '</ul></details>';
  }).join('');
  const filtered = affected.length !== row.affected.length;
  const backupFinding = row.message.includes("unconfirmed backup status");
  const checks = backupFinding
    ? '<ol><li><strong>Find the backup</strong><span>Check where each project keeps its copies and when the latest backup succeeded.</span></li><li><strong>Check recovery</strong><span>Confirm whether a saved copy can be restored.</span></li><li><strong>Close the gap</strong><span>Record existing backup evidence in Garden, or arrange backups for data that needs keeping.</span></li></ol>'
    : '<p>' + escape(row.nextStep) + '</p>';
  return '<article class="finding">' +
    '<div class="finding-top">' + heading +
    '<div class="finding-stats"><span><strong>' + affected.length + '</strong><span>database files' + (filtered ? ' matching labels' : '') +
    '</span></span><span><strong>' + groups.size + '</strong><span>project groups</span></span></div></div>' +
    '<div class="finding-guide"><section class="finding-meaning"><h5>What this means</h5><p class="finding-explanation">' + escape(row.reason) + '</p>' +
    (row.scopeNote ? '<p class="finding-scope">' + escape(row.scopeNote) + '</p>' : '') + '</section>' +
    '<section class="finding-next"><h5>What to check</h5>' + checks + (row.kind === "database-backups" ? backupUpdateActions() : '') + '</section></div>' +
    '<details class="finding-breakdown"' + disclosure(findingKey) + '><summary>' + chevron +
    '<span class="finding-disclosure-copy"><strong>Project breakdown</strong><span>Owners, database files and locations</span></span>' +
    '<span class="finding-summary-note"><span class="finding-show">Show</span><span class="finding-hide">Hide</span> breakdown</span></summary>' +
    '<div class="finding-project-grid">' + breakdown + '</div></details></article>';
}
let guidanceMessage = "";
let checkingGuidance = false;
const guidanceFileSize = value => typeof value === "number" && Number.isFinite(value) && value >= 0
  ? value < 1024 ? value + " B" : bytes(value)
  : "Not recorded";
function guidanceCells(row) {
  const drive = typeof row.cloudId === "string" && /^[A-Za-z0-9_-]{5,200}$/.test(row.cloudId)
    ? '<a class="copy-row" href="https://drive.google.com/file/d/' + row.cloudId + '/view" target="_blank" rel="noopener noreferrer" aria-label="Open ZIP in Drive" data-tooltip="Open ZIP in Drive"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg></a>' : '';
  const info = '<button class="copy-row" type="button" data-guidance-info aria-label="View backup records" data-tooltip="View backup records" aria-haspopup="dialog" aria-controls="guidance-info-dialog"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></svg></button>';
  const actions = '<div class="guidance-actions"><button class="copy-row" type="button" data-guidance-backup aria-label="Check backup now" data-tooltip="Check backup now"' + (row.running || checkingGuidance ? ' disabled' : '') + '><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 1l1 5M4 12l1 5a8 8 0 0 0 13 1"/></svg></button>' + drive + info + '</div>';
  return ['<strong>' + escape(row.name) + '</strong><small>Workspace instructions, runtime docs and work logs</small>' + actions,
    '<strong>' + escape(row.running || checkingGuidance ? 'Checking…' : row.status) + '</strong><small>' + escape(row.error || row.lastResult) + '</small>',
    escape(row.schedule || 'Not recorded'),
    escape(row.checkedAt ? when(row.checkedAt) + ' SGT' : 'Not checked yet'),
    escape(row.savedAt ? when(row.savedAt) + ' SGT' : 'No verified ZIP'),
    row.savedAt ? '<span title="' + escape((row.bytes || 0).toLocaleString('en-GB') + ' bytes') + '">' + guidanceFileSize(row.bytes) + '</span><small>Latest ZIP</small>' : 'Not recorded',
    escape(row.copies || 0) + ' local · ' + escape(row.cloudCopies || 0) + ' in Drive<small>Keep ' + escape(row.keepCopies || 30) + ' versions</small>'];
}
function showGuidanceInfo() {
  const row = snapshot?.fileBackups?.[0];
  if (!row) return;
  const driveId = value => typeof value === "string" && /^[A-Za-z0-9_-]{5,200}$/.test(value);
  const records = row.records || [];
  const statusBadge = value => '<span class="guidance-status' + (value === 'Verified' ? ' is-verified' : '') + '">' + escape(value || 'Not verified') + '</span>';
  const rows = records.map((record, index) => {
    const items = record.items || [];
    const id = 'guidance-files-' + index;
    const toggle = items.length ? '<button type="button" class="guidance-files-toggle" data-guidance-files="' + id + '" aria-expanded="false" aria-controls="' + id + '"><span aria-hidden="true">▸</span> <span data-guidance-toggle-label>View files</span></button>' : '<small>File list unavailable</small>';
    const cloud = statusBadge(record.cloudStatus) +
      '<span class="guidance-check-date">' + escape(record.cloudVerifiedAt ? 'Last checked ' + when(record.cloudVerifiedAt) + ' SGT' : 'Check date not recorded') + '</span>' +
      (driveId(record.cloudId) ? '<a class="guidance-drive-link" href="https://drive.google.com/file/d/' + record.cloudId + '/view" target="_blank" rel="noopener noreferrer" aria-label="Open ZIP in Drive">Open ZIP ↗</a>' : '');
    const header = '<tr data-backup-record><td data-label="Backup ZIP"><div class="guidance-zip-name">' + escape(record.name || 'Name not recorded') + (index === 0 ? '<span class="guidance-latest">Latest</span>' : '') + '</div>' + toggle + '</td><td data-label="Saved">' + escape(record.savedAt ? when(record.savedAt) + ' SGT' : 'Not recorded') + '</td><td data-label="Size">' + guidanceFileSize(record.bytes) + '</td><td data-label="Files">' + escape(record.files || 0) + '</td><td data-label="Local">' + statusBadge(record.localStatus) + '</td><td data-label="Google Drive"><div class="guidance-cloud">' + cloud + '</div></td></tr>';
    if (!items.length) return header;
    return header + '<tr class="guidance-expanded" id="' + id + '" hidden><td colspan="6"><section class="guidance-files-panel" aria-label="Files in ' + escape(record.name) + '"><div class="guidance-files-heading"><strong>Files in this backup</strong><span>' + items.length + ' files</span></div><div class="guidance-files-scroll" tabindex="0" role="region" aria-label="Backed-up files"><table class="guidance-file-records" aria-label="Files in ' + escape(record.name) + '"><thead><tr><th>File path</th><th>Size</th></tr></thead><tbody>' + items.map(item => '<tr><td>' + escape(item.path) + '</td><td>' + guidanceFileSize(item.bytes) + '</td></tr>').join('') + '</tbody></table></div></section></td></tr>';
  }).join('');
  $("#guidance-info-body").innerHTML = '<div class="guidance-record-toolbar"><p><strong>' + records.length + ' saved ' + (records.length === 1 ? 'backup' : 'backups') + '</strong><span>Newest first · Select View files to inspect a ZIP</span></p>' +
    (driveId(row.folderId) && records.some(record => driveId(record.cloudId)) ? '<a href="https://drive.google.com/drive/folders/' + row.folderId + '" target="_blank" rel="noopener noreferrer" aria-label="Open backup folder in Drive">Drive folder ↗</a>' : '') + '</div>' +
    '<p class="guidance-record-note">Daily Drive checks cover the latest ZIP. Older versions show their previous verification date; this does not indicate a failed backup.</p>' +
    '<table class="guidance-records" aria-label="Saved backup records"><thead><tr><th>Backup ZIP</th><th>Saved</th><th>Size</th><th>Files</th><th>Local</th><th>Google Drive</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="6">No saved backup records.</td></tr>') + '</tbody></table>';
  $("#guidance-info-dialog").showModal();
}
$("#close-guidance-info").addEventListener("click", () => $("#guidance-info-dialog").close());
$("#guidance-info-dialog").addEventListener("close", () => $("[data-guidance-info]")?.focus({ preventScroll: true }));
async function guidanceBackupResponse(response) {
  let result;
  try { result = await response.json(); }
  catch { throw new Error("Backup service returned an unexpected response (HTTP " + response.status + "). Refresh Garden and try again."); }
  if (!response.ok) throw new Error(result.error || "Backup request could not finish (HTTP " + response.status + "). Try again.");
  return result;
}
async function checkGuidanceBackup() {
  if (checkingGuidance) return;
  checkingGuidance = true;
  guidanceMessage = 'Backing up files locally, then verifying the Google Drive copy…';
  render();
  try {
    let response = await fetch('/operations/api/guidance-backup', { method: 'POST', headers: { Accept: 'application/json', 'X-Garden-Action': 'backup-workspace-guidance' } });
    let result = await guidanceBackupResponse(response);
    for (let attempt = 0; result.running && attempt < 180; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      response = await fetch('/operations/api/guidance-backup', { headers: { Accept: 'application/json' } });
      result = await guidanceBackupResponse(response);
    }
    if (result.running) guidanceMessage = 'Backup is still running. Refresh Garden to see the result.';
    else guidanceMessage = result.error || (result.lastResult + (result.status === 'Saved to Drive' ? ' · saved to Google Drive.' : '.'));
    snapshot.fileBackups = [result];
  } catch (error) { guidanceMessage = error.message; }
  finally { checkingGuidance = false; render(); }
}
const serviceUptimeSeconds = row => {
  const observed = Date.parse(snapshot?.observedAt);
  return row.status === "running" && row.startedAt > 0 && Number.isFinite(observed) && row.startedAt * 1000 <= observed
    ? Math.floor(observed / 1000 - row.startedAt) : null;
};
const serviceUptime = row => {
  const seconds = serviceUptimeSeconds(row);
  if (seconds === null) return "—";
  const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  return days ? days + "d " + hours % 24 + "h" : hours ? hours + "h " + minutes % 60 + "m" : minutes ? minutes + "m" : "<1m";
};
const serviceCodeDate = value => value > 0 && Number.isFinite(value) ? when(value) + " SGT" : "—";
const definitions = {
  fileBackups: ["Backup", "Status", "Schedule", "Last checked", "Last saved", "Size", "Copies"],
  apps: ["App / destination", "Access", "Process state", "Service"],
  agents: ["Agent", "Role / runtime", "Process observation", "Registry state"],
  services: ["Service", "Category", "Sub-category", "Process state", "Service Uptime", "Latest Code Change (Local)", "Latest Code Change (Git)", "Working directory", "Git repository"],
  workflows: ["Projects", "Category", "Sub-category", "Owner", "Runs via", "Trigger", "Status", "zo-workflows sync", "Last run evidence"],
  databases: ["Database", "Purpose", "Size + WAL"],
  issues: ["Severity", "Finding", "Entity"]
};
const field = (key, label, value, extra = {}) => ({ key, label, value, ...extra });
const categoryValue = row => rowOwnership(row)?.category || row.systemOwnership?.category || "Ownership pending";
const roleValue = row => rowOwnership(row)?.subcategory || row.systemOwnership?.subcategory || "Ownership pending";
const nameField = label => field("name", label, row => row.name);
const labelFields = [field("category", "Category", categoryValue), field("subcategory", "Sub-category", roleValue)];
const columnDefinitions = {
  fileBackups: [nameField("Backup"), field("status", "Status", row => row.status), field("schedule", "Schedule", row => row.schedule || "Not recorded"), field("checkedAt", "Last checked", row => when(row.checkedAt)), field("savedAt", "Last saved", row => when(row.savedAt)), field("size", "Size", row => row.savedAt ? row.bytes : null, { numeric: true, format: value => guidanceFileSize(Number(value)) }), field("copies", "Copies", row => row.copies || 0, { numeric: true })],
  apps: [nameField("Name"), ...labelFields, field("access", "Access", row => row.access), field("status", "Process state", row => row.status)],
  agents: [nameField("Name"), ...labelFields, field("runtime", "Runtime", row => row.runtime), field("status", "Process state", row => row.status), field("enabled", "Registry state", row => row.enabled ? "Enabled" : "Disabled")],
  services: [nameField("Service"), ...labelFields, field("status", "Process state", row => row.status), field("uptime", "Service Uptime", serviceUptime, { numeric: true, sortValue: serviceUptimeSeconds }), field("codeLocalAt", "Latest Code Change (Local)", row => serviceCodeDate(row.codeLocalAt), { numeric: true, date: true, sortValue: row => row.codeLocalAt || null }), field("codeGitAt", "Latest Code Change (Git)", row => serviceCodeDate(row.codeGitAt), { numeric: true, date: true, sortValue: row => row.codeGitAt || null }), field("workdir", "Working directory", row => row.workdir), field("repository", "Git repository", row => row.repository?.name || "—")],
  workflows: [nameField("Projects"), ...labelFields, field("owner", "Owner", ownerName), field("runsVia", "Runs via", workflowRunsVia), field("trigger", "Trigger", row => row.trigger), field("status", "Status", row => workflowStatusLabel(row.status)), field("indexSync", "zo-workflows sync", workflowIndexSyncLabel),
    field("lastRun", "Last run evidence", workflowRunText, { numeric: true, date: true, sortValue: row => workflowRunEvidence(row).date })],
  databases: [field("name", "Database", displayName), field("owner", "Owner", ownerName), field("component", "Used by", databaseUsedBy), ...labelFields, field("size", "Size + WAL", row => row.bytes + row.walBytes, { numeric: true, format: value => bytes(Number(value)) }),
    field("remarks", "Remarks", row => row.remarks || "—")],
  issues: [field("severity", "Severity", row => row.severity), field("finding", "Finding", row => row.message), field("entity", "Entity", row => name(row.entity))]
};
const tableKeys = Object.fromEntries(Object.entries(columnDefinitions).map(([key, columns]) => [key, columns.map(column => column.key)]));
tableKeys.databases = ["name", "purpose", "size"];
columnDefinitions.databases.push(field("backupOverview", "Backup Info", databaseBackupLabel));
columnDefinitions.databases.push(field("backupStatus", "Backup Status", databaseStatusLabel, { options: databaseStatusOptions }));
columnDefinitions.databases.push(field("backupEnabled", "Garden backup setting", databaseBackupPreferenceLabel));
columnDefinitions.databases.push(field("backupState", "Backup copy status", row => backupStatus(row).label, {
  values: row => hideMissingCopyStatus(row) ? [] : [backupStatus(row).label]
}));
columnDefinitions.databases.push(field("backupSchedule", "Backup schedule", row => databaseScheduleLabel(row) || "No source confirmed"));
columnDefinitions.databases.push(field("purpose", "Purpose", row => databasePurpose(row) || "—"));
columnDefinitions.databases.push(field("engine", "Engine", row => row.engine || "Unknown"));
columnDefinitions.databases.push(field("lastBackup", "Last backup", row => row.backup?.lastAt ? when(row.backup.lastAt) + " SGT" : "Not recorded", { date: true, numeric: true, sortValue: row => row.backup?.lastAt ? typeof row.backup.lastAt === "number" ? row.backup.lastAt * 1000 : Date.parse(row.backup.lastAt) || null : null }));
columnDefinitions.databases.push(field("backedUpBy", "Backed up by", row => row.backedUpBy || "Not confirmed"));
columnDefinitions.databases.push(field("backupCount", "Backup copies", row => (row.backupCopies || []).filter(copy => copy.retentionKind !== "retained").length, { numeric: true, format: value => value + (Number(value) === 1 ? " copy" : " copies"), relatedKeys: ["backupCount"] }));
columnDefinitions.workflows.push(field("type", "Workflow type", row => row.type));
columnDefinitions.issues.push(...labelFields.map(column => ({
  ...column, values: row => row.affected ? [...new Set(row.affected.map(entity).filter(Boolean).map(column.value))] : [column.value(row)]
})));
const seededLabels = new Set();
function migrateFilters() {
  if (!snapshot) return;
  const state = columnControls.state;
  if (current === "workflows" && state.filters.indexSync) {
    state.filters.indexSync = [...new Set(state.filters.indexSync.map(value => value === "Index in sync" ? "In sync" : value))];
  }
  if (current === "workflows" && state.filters.status) {
    state.filters.status = [...new Set(state.filters.status.map(workflowStatusLabel))];
  }
  for (const [key, aliases] of Object.entries({ category: { "Host system": "SYSTEM" }, subcategory: { Runtime: "RUNTIME", "Temporary files": "TEMPORARY" } })) {
    if (state.filters[key]) state.filters[key] = [...new Set(state.filters[key].map(value => aliases[value] || value))];
  }
  if (current === "databases" && state.filters.component) {
    const labels = { "Agent runtime": "Agent Runtime", "Agent dashboard": "Agent Dashboard" };
    state.filters.component = [...new Set(state.filters.component.map(value => labels[value] || value))];
  }
  if (current === "databases" && state.filters.name) {
    state.filters.name = [...new Set(state.filters.name.flatMap(value => {
      const matches = snapshot.databases.filter(row => row.name === value);
      return matches.length ? matches.map(displayName) : [value];
    }))];
  }
  if (current === "databases" && state.filters.owner) {
    state.filters.owner = [...new Set(state.filters.owner.map(value => value === "orin-hermes-dashboard" ? name("agent:orin") : value))];
  }
  if (current === "databases") {
    for (const key of ["backupStatus", "backupEnabled"]) {
      if (state.filters[key]) state.filters[key] = [...new Set(state.filters[key].map(value =>
        value === "Do not back up" ? "Exclude from backups" : key === "backupEnabled" && value === "Back up" ? "Include in backups" : value))];
    }
  }
  if (current === "databases" && state.filters.backupEnabled) {
    const legacy = { True: ["Include in backups", "Not assigned"], False: ["Exclude from backups"] };
    state.filters.backupEnabled = [...new Set(state.filters.backupEnabled.flatMap(value => legacy[value] || [value]))];
  }
  if (current === "databases" && state.filters.backupState?.includes("Excluded")) {
    const copyStatuses = state.filters.backupState.filter(value => value !== "Excluded");
    if (copyStatuses.length) {
      state.filters.backupState = copyStatuses;
    } else {
      delete state.filters.backupState;
      state.filters.backupEnabled = (state.filters.backupEnabled || [backupPreferenceLabels["do-not-back-up"]])
        .filter(value => value === backupPreferenceLabels["do-not-back-up"]);
    }
  }
  if (current === "databases" && state.filters.backupEnabled?.length === 1) {
    const [label] = state.filters.backupEnabled;
    if (label === "Not assigned" || label === "Exclude from backups") {
      state.filters.backupStatus = (state.filters.backupStatus || [label]).filter(value => value === label);
      delete state.filters.backupEnabled;
    }
  }
  if (!seededLabels.has(current)) {
    seededLabels.add(current);
    const labels = new URLSearchParams(location.search);
    if (!Object.hasOwn(state.filters, "category") && labels.get("category")) state.filters.category = [labels.get("category")];
    if (!Object.hasOwn(state.filters, "subcategory") && labels.get("role")) state.filters.subcategory = [labels.get("role")];
    const access = document.querySelector('[data-filter][aria-pressed="true"]').dataset.filter;
    if (current === "apps" && !Object.hasOwn(state.filters, "access") && access !== "all") state.filters.access = [access];
  }
  const filter = $("#filter").value;
  if (filter) {
    const matches = snapshot[current].filter(row => matchesFilter(row, filter));
    const [legacyKey] = filter.split(":");
    const key = current === "databases" && legacyKey === "category" ? "component" : legacyKey;
    const column = columnDefinitions[current].find(column => column.key === key);
    if (column) state.filters[key] = [...new Set(matches.map(row => String(column.value(row) ?? "")))];
    $("#filter").value = "";
  }
  const owner = $("#owner").value;
  if (current === "databases" && owner) {
    state.filters.owner = [...new Set(snapshot.databases.filter(row => ownerKey(row) === owner).map(ownerName))];
    $("#owner").value = "";
  }
  const order = $("#sort").value;
  if (!state.sort && order && order !== sortChoices[current][0][0] && order !== "column") {
    const key = order.startsWith("name_") ? (current === "issues" ? "finding" : "name") : order.startsWith("size_") ? "size" : order.startsWith("last_") ? "lastRun" : order === "mapping" ? "mapped" : order;
    if (columnDefinitions[current].some(column => column.key === key)) state.sort = { key, direction: order.endsWith("_desc") ? "desc" : "asc" };
  }
}
let columnRows = [];
const columnControls = createColumnControls({
  rows: () => columnRows,
  onChange: ({ sortChanged }) => {
    $("#filter").value = "";
    $("#owner").value = "";
    document.dispatchEvent(new CustomEvent("garden:listlabels", { detail: columnControls.state }));
    options();
    if (sortChanged) $("#sort").value = columnControls.state.sort ? "column" : sortChoices[current][0][0];
    writeLocation();
    render();
  }
});
const option = (value, label) => '<option value="' + escape(value) + '">' + escape(label) + '</option>';
const unique = values => [...new Set(values.filter(v => v !== null && v !== undefined && v !== ""))].sort(collator.compare);
function options() {
  columnControls.activate(current, columnDefinitions[current]);
  const previous = { filter: $("#filter").value, owner: $("#owner").value, sort: $("#sort").value };
  const rows = snapshot?.[current] || [];
  const groups = current === "databases" ? [["category", "Category", rows.map(r => r.category)], ["backup", "Backup", rows.map(r => r.backup?.status)]] :
    current === "workflows" ? [["type", "Type", rows.map(r => r.type)], ["status", "State", rows.map(r => r.status)]] :
    current === "apps" ? [["access", "Access", rows.map(r => r.access)], ["status", "Process", rows.map(r => r.status)]] :
    current === "agents" ? [["status", "Process", rows.map(r => r.status)], ["runtime", "Runtime", rows.map(r => r.runtime)]] :
    current === "services" ? [["status", "Process", rows.map(r => r.status)], ["repository", "Git repository", rows.map(r => r.repository?.name || "—")]] :
    current === "fileBackups" ? [["status", "Status", rows.map(r => r.status)]] :
    [["severity", "Severity", rows.map(r => r.severity)]];
  $("#filter").innerHTML = option("", "All records") + groups.map(([field, label, values]) =>
    '<optgroup label="' + escape(label) + '">' + unique(values).map(v => option(field + ":" + v, label + ": " + (current === "workflows" && field === "status" ? workflowStatusLabel(v) : v))).join("") + "</optgroup>").join("");
  $("#filter").value = previous.filter;
  if (!$("#filter").selectedOptions.length) $("#filter").value = "";
  $("#owner-field").hidden = current !== "databases";
  const owners = current === "databases" ? unique(rows.map(ownerKey)).sort((a, b) => collator.compare(ownerOption(a), ownerOption(b))) : [];
  $("#owner").innerHTML = option("", "All owners") + owners.map(id => option(id, ownerOption(id)));
  $("#owner").value = previous.owner === "service:orin-hermes-dashboard" ? "agent:orin" : previous.owner;
  if (!$("#owner").selectedOptions.length) $("#owner").value = "";
  $("#sort").innerHTML = sortChoices[current].map(([value, label]) => option(value, label)).join("") + (columnControls.state.sort ? option("column", "Column: " + columnDefinitions[current].find(column => column.key === columnControls.state.sort.key).label + (columnControls.state.sort.direction === "asc" ? " ↑" : " ↓")) : "");
  $("#sort").value = columnControls.state.sort ? "column" : previous.sort;
  if (!$("#sort").selectedOptions.length) $("#sort").value = sortChoices[current][0][0];
}
function matchesFilter(row, value) {
  if (!value) return true;
  const cut = value.indexOf(":");
  const field = value.slice(0, cut), expected = value.slice(cut + 1);
  if (field === "mapped") return (row.mapped ? "linked" : "unmapped") === expected;
  if (field === "repository") return (row.repository?.name || "—") === expected;
  return String(field === "backup" ? row.backup?.status : row[field]) === expected;
}
function sortRows(rows) {
  if (columnControls.state.sort) return columnControls.sort(rows);
  const order = $("#sort").value;
  const text = (a, b) => collator.compare(String(a ?? ""), String(b ?? ""));
  const lastAt = row => { const value = row.lastRun?.lastAt; return typeof value === "number" ? value * 1000 : Date.parse(value || "") || 0; };
  return rows.sort((a, b) => {
    let result = 0;
    if (order === "name_desc") result = text(displayName(b) || b.message, displayName(a) || a.message);
    else if (order === "size_desc") result = (b.bytes + b.walBytes) - (a.bytes + a.walBytes);
    else if (order === "size_asc") result = (a.bytes + a.walBytes) - (b.bytes + b.walBytes);
    else if (order === "last_desc" || order === "last_asc") result = !lastAt(a) ? 1 : !lastAt(b) ? -1 : order === "last_desc" ? lastAt(b) - lastAt(a) : lastAt(a) - lastAt(b);
    else if (order === "severity") result = ({ error: 0, warning: 1, info: 2 }[a.severity] ?? 3) - ({ error: 0, warning: 1, info: 2 }[b.severity] ?? 3);
    else if (order === "mapping") result = Number(a.mapped) - Number(b.mapped);
    else if (order === "repository") result = text(a.repository?.name, b.repository?.name);
    else if (order === "owner") result = text(ownerName(a), ownerName(b));
    else if (order === "backup") result = text(a.backup?.status, b.backup?.status);
    else if (order === "access" || order === "status" || order === "runtime") result = text(a[order], b[order]);
    else result = text(displayName(a) || a.message, displayName(b) || b.message);
    return result || text(a.name || a.message, b.name || b.message) || text(a.id, b.id);
  });
}
function select(section) {
  if (!sections[section]) return;
  current = section;
  $("#filter").value = "";
  $("#owner").value = "";
  $("#sort").value = "";
  options();
  writeLocation();
  render();
}
function renderColumnToolbar() {
  const toolbar = $("[data-columns-toolbar]");
  const more = current === "databases" && innerWidth > 760;
  const fields = current === "databases" ? columnDefinitions.databases.filter(({ key }) =>
    !["backupEnabled", "backupState"].includes(key) && (!more || key === "backupStatus" || !tableKeys.databases.includes(key))
  ).map(({ key }) => key) : undefined;
  columnControls.render(toolbar, false, undefined, { label: more ? "More filters" : undefined, fields, summaryInMenu: current === "databases" });
}
function render() {
  if (!snapshot) return;
  const focusedTab = document.activeElement?.closest("#tabs [data-tab]")?.dataset.tab;
  const focusedBackupSetting = document.activeElement?.closest("#rows [data-backup-preference]")?.dataset.backupPreference;
  const focusedBackupAction = document.activeElement?.closest("#rows [data-refresh-backup]")?.dataset.refreshBackup;
  const tabScroll = $("#tabs").scrollLeft;
  $("#summary").innerHTML = ["apps", "agents", "services", "workflows", "databases"].map(k => '<button data-tab="' + k + '"><strong>' + snapshot[k].length + "</strong><span>" + sections[k] + "</span></button>").join("");
  $("#tabs").innerHTML = Object.entries(sections).map(([k,v]) => '<button data-tab="' + k + '" aria-pressed="' + (current === k) + '">' + glyph(k) + '<span>' + v + '</span><span class="tab-count">' + snapshot[k].length + "</span></button>").join("");
  if (focusedTab) $('#tabs [data-tab="' + focusedTab + '"]').focus({ preventScroll: true });
  $("#tabs").scrollLeft = tabScroll;
  $("#section-title").textContent = sections[current];
  $("#open-backup-selection").hidden = current !== "databases";
  $("#open-backup-schedule").hidden = current !== "databases";
  backupOptionsTrigger.hidden = !["databases", "fileBackups"].includes(current);
  if (backupOptionsTrigger.hidden) closeBackupOptions();
  const fileBackupRunning = checkingGuidance || snapshot.fileBackups?.some(row => row.running);
  $("#backup-files-now").hidden = current !== "fileBackups";
  $("#backup-files-now").disabled = Boolean(fileBackupRunning);
  $("#backup-files-now").textContent = fileBackupRunning ? "Backing up…" : "Back up now";

  $("#open-backup-policy").hidden = !["databases", "fileBackups"].includes(current);
  $("#open-backup-policy").setAttribute("aria-controls", current === "fileBackups" ? "file-backup-policy-dialog" : "backup-policy-dialog");
  backupOptions.style.setProperty("--backup-option-count", String(backupOptions.querySelectorAll("button:not([hidden])").length || 3));
  if ($("#backup-schedule-dialog").open) renderBackupSchedule();
  const realms = current === "apps" || current === "agents";
  $("table").classList.toggle("realm-table", realms);
  $("table").classList.toggle("database-table", current === "databases");
  $("table").classList.toggle("workflow-table", current === "workflows" || (current === "services" && serviceOrder === "category"));
  root.classList.toggle("is-database-view", current === "databases");
  root.classList.toggle("has-backup-options", ["databases", "fileBackups"].includes(current));
  root.classList.toggle("has-compact-refresh", ["databases", "workflows", "fileBackups"].includes(current));
  $("#head").hidden = realms || current === "issues";
  $("table").classList.toggle("findings-table", current === "issues");
  $("#notice").hidden = !snapshot.collectionError && (current === "issues" || !snapshot.issues.length);
  const query = $("#search").value.trim().toLowerCase();
  const filter = $("#filter").value;
  const owner = $("#owner").value;
  const access = document.querySelector('[data-filter][aria-pressed="true"]').dataset.filter;
  migrateFilters();
  const searchRows = snapshot[current].filter(row => !query || (JSON.stringify(row) + name(row.owner) + (current === "databases" ? databaseUsedBy(row) : current === "workflows" ? workflowStatusLabel(row.status) + " " + workflowIndexSyncLabel(row) : "")).toLowerCase().includes(query));
  columnRows = searchRows;
  $("#database-tools").hidden = current !== "databases";
  if (current === "databases") {
    const selected = columnControls.state.filters.backupStatus;
    const candidates = columnControls.filter(searchRows, "backupStatus");
    const counts = new Map();
    for (const row of candidates) {
      const key = databaseQuickStatus(row);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const button of databaseQuickButtons) {
      const key = button.dataset.dbQuick;
      const statuses = databaseQuickFilters[key];
      const active = statuses ? selected?.length === statuses.length && statuses.every(status => selected.includes(status)) : !selected;
      button.setAttribute("aria-pressed", String(active));
      button.querySelector("span").textContent = key ? counts.get(key) || 0 : candidates.length;
    }
    $("#database-order").value = databaseOrder;
  }
  const rows = sortRows(columnControls.filter(columnRows));
  tableKeys.databases = ["name", "purpose", ...databaseExtraColumns];
  tableKeys.workflows = ["name", "category", "subcategory", ...(workflowOrder !== "grouped" ? ["owner"] : []), "runsVia", "trigger", "status", "indexSync", "lastRun"];

  $(".table-wrap").classList.toggle("database-scroll", current === "databases");
  $(".table-wrap").classList.toggle("workflow-scroll", current === "workflows" || (current === "services" && serviceOrder === "category"));
  $(".table-wrap").tabIndex = current === "databases" ? 0 : -1;
  $(".table-wrap").setAttribute("aria-label", current === "databases" ? "Database records" : "Inventory table");
  const oldColumns = $("table colgroup");
  if (oldColumns) oldColumns.remove();
  if (current === "databases") {
    const colgroup = document.createElement("colgroup");
    const widths = { size:96, component:136, engine:88, backupOverview:184, backupCount:128, backupStatus:224 };
    const columnWidth = key => widths[key] || (key === "remarks" ? 360 : 160);
    colgroup.innerHTML = '<col class="database-label-col"><col class="database-purpose-col">' + databaseExtraColumns.map(key => '<col style="width:' + columnWidth(key) + 'px">').join("");
    $("table").prepend(colgroup);
    $("table").style.setProperty("--database-table-min", (databaseExtraColumns.reduce((total, key) => total + columnWidth(key), 380)) + "px");
    $("table").classList.toggle("database-locked-only", !databaseExtraColumns.length);
  }
  requestAnimationFrame(() => {
    const cell = $("#head th");
    if (cell) $(".table-wrap").style.setProperty("--database-label-width", cell.getBoundingClientRect().width + "px");
  });
  columnControls.render($("#head"), true, tableKeys[current]);
  renderColumnToolbar();
  const filterSummary = $("[data-columns-summary]");
  if (current === "databases") {
    filterSummary.hidden = true;
    filterSummary.replaceChildren();
  } else {
    columnControls.summary(filterSummary);
  }
  let rowContent;
  if (current === "databases") rowContent = databaseOrder === "all" ? rows.map(databaseRow).join("") : databaseGroups(rows);
  else if (current === "workflows") rowContent = workflowOrder === "all" ? rows.map(workflowRow).join("") : workflowGroups(rows);
  else if (current === "services") rowContent = serviceOrder === "category" ? serviceGroups(rows) : rows.map(serviceRow).join("");
  else rowContent = rows.map(row => {
    if (realms) {
      const realm = catalogue.find(r => (r.kind === "agent" ? "agent:" : "app:") + r.id === row.id);
      if (realm && cardTemplates.has(realm.id)) return catalogueCard(row, realm);
      const art = realm ? '<img src="' + escape(realm.art) + '" alt="" loading="lazy" decoding="async">' : glyph(current);
      const category = realm?.category || (current === "agents" ? row.role : "Private tool");
      const access = current === "apps" ? (row.access === "private" ? "Owner access" : "Public access") : (row.runtime || "Agent");
      const byline = projectLabel(row) + (realm ? 'By <a href="' + escape(realm.author.profileUrl) + '" target="_blank" rel="noreferrer">' + escape(realm.author.name) + '</a> · ' + escape(access) : escape(access));
      const observation = current === "apps" ? '<span class="realm-observation">HTTP check <strong>' + escape(row.httpStatus || "Unknown") + '</strong>' + (row.listed ? '' : ' · Private tool') + '</span>' : '<span class="realm-observation">' + escape(row.runtime || "Runtime unknown") + '</span>';
      return '<tr><td colspan="4" class="realm-cell"><article class="inventory-realm"><div class="inventory-art" aria-hidden="true">' + art + '</div><div class="realm-body"><div class="realm-heading"><span class="realm-category">' + escape(category) + '</span>' + status(row.status) + '</div><h3 class="realm-name">' + link(row.id) + '</h3><p class="realm-description">' + escape(row.description) + '</p><span class="realm-byline">' + byline + '</span></div><div class="realm-foot">' + observation + '<div class="realm-actions"><button class="realm-detail" data-entity="' + escape(row.id) + '" aria-label="Details for ' + escape(row.name) + '">Details <span aria-hidden="true">→</span></button>' + openLink(row) + '</div></div></article></td></tr>';
    }
    let cells;
    if (current === "fileBackups") cells = guidanceCells(row);
    if (current === "issues") return '<tr><td colspan="3" class="finding-cell">' + findingDetails(row) + '</td></tr>';
    return "<tr>" + cells.map((cell, i) => '<td data-label="' + escape(definitions[current][i]) + '">' + cell + "</td>").join("") + "</tr>";
  }).join("");
  $("#rows").innerHTML = rowContent || '<tr><td colspan="' + tableKeys[current].length + '" class="empty">No matching records. Try another search or filter.</td></tr>';
  updateDatabaseGroups();
  updateWorkflowGroups();
  updateServiceGroups();
  if (focusedBackupSetting || focusedBackupAction) {
    const id = CSS.escape(focusedBackupSetting || focusedBackupAction);
    const action = focusedBackupAction && $("#rows [data-refresh-backup=" + id + "]");
    const setting = $("#rows [data-backup-preference=" + id + "]");
    (action || setting || $('[data-db-quick][aria-pressed="true"]') || $("#database-order"))?.focus({ preventScroll: true });
  }
  databaseTextObserver.disconnect();
  root.querySelectorAll("[data-database-text]").forEach(text => databaseTextObserver.observe(text));
  const total = current === "databases" ? " · " + bytes(rows.reduce((sum, r) => sum + r.bytes + r.walBytes, 0)) + " including WAL" : "";
  const scheduleNote = current === "workflows" ? " · Zo Scheduled Tasks: saved list updated " + when(snapshot.coverage.automations.observedAt) + " SGT; local run reports shown where available." : "";
  $("#caption").innerHTML = escape(rows.length + " of " + snapshot[current].length + " records" + total) + (current === "databases" ? '<span class="database-caption-context">' + (databaseOrder === "all" ? " · Sorted across all projects" : " · Grouped by owner; sorted within each group") + '</span>' : "");
  $("#evidence-caption").textContent = (["services", "agents", "apps"].includes(current) ? "Running confirms a process exists; application health is not verified." : "") + scheduleNote;
  taskUpdateControls();
  backupUpdateControls();
  $("[data-guidance-feedback]").hidden = current !== "fileBackups" || !guidanceMessage;
  $("[data-guidance-feedback]").textContent = guidanceMessage;
}
function detail(id) {
  const row = entity(id);
  if (!row) return;
  if (snapshot.databases.some(database => database.id === id)) {
    const changed = selectedId !== id || current !== "databases";
    if ($("#detail").open) $("#detail").close();
    if (current !== "databases") select("databases");
    selectedId = id;
    render();
    writeLocation();
    if (changed) requestAnimationFrame(() => {
      const record = root.querySelector('[data-database-row="' + CSS.escape(id) + '"]');
      record?.scrollIntoView({ block: "nearest" });
    });
    return;
  }
  selectedId = id;
  writeLocation();
  const dialog = $("#detail");

  highlightDatabase();
  $("#detail-title").textContent = displayName(row);
  const fields = Object.entries(row).filter(([key]) => !["id", "displayName", "indexSync"].includes(key) && (key !== "name" || row.displayName)).map(([key, value]) => [key === "name" ? "Filename" : key, key === "status" && snapshot.workflows.includes(row) ? workflowStatusLabel(value) : value]);
  $("#detail-body").innerHTML = "<dl>" + fields.map(([key,value]) => "<dt>" + escape(key.replace(/([A-Z])/g, " $1")) + "</dt><dd>" + (key === "owner" ? (entity(value) ? link(value) : escape(ownerName(row))) : key === "componentEntity" ? link(value, row.component) : key === "href" && /^https:\/\//.test(value) ? '<a target="_blank" rel="noreferrer" href="' + escape(value) + '">Open destination ↗</a>' : escape(typeof value === "object" ? JSON.stringify(value, null, 2) : value)) + "</dd>").join("") + "</dl>";
  if (snapshot.workflows.includes(row)) {
    $("#detail-body").insertAdjacentHTML("afterbegin", '<p class="workflow-sync-detail"><strong>zo-workflows: ' + escape(workflowIndexSyncLabel(row)) + '</strong><br>' + escape(workflowIndexSyncNote(row)) + '</p>');
  }
  for (const [direction, heading] of [["from", "Depends on / uses"], ["to", "Used by / affected consumers"]]) {
    const other = direction === "from" ? "to" : "from";
    const related = snapshot.dependencies.filter(d => d[direction] === id);
    $("#detail-body").insertAdjacentHTML("beforeend", "<h2>" + heading + "</h2><div class='related'>" +
      (related.map(d => '<button class="button" data-entity="' + escape(d[other]) + '" title="' + escape(d.evidence) + '">' + escape(name(d[other])) + "</button>").join("") || "<span class='muted'>No relationship recorded.</span>") + "</div>");
  }
  const realm = catalogue.find(r => (r.kind === "agent" ? "agent:" : "app:") + r.id === id);
  if (realm) {
    const source = realm.repositoryUrl ? '<a target="_blank" rel="noreferrer" href="' + escape(realm.repositoryUrl) + '">View GitHub ↗</a> · ' : "";
    $("#detail-body").insertAdjacentHTML("afterbegin", '<p><a href="' + escape(realm.href) + '">Open destination ↗</a> · ' + source + '<a target="_blank" rel="noreferrer" href="' + escape(realm.author.profileUrl) + '">By ' + escape(realm.author.name) + "</a></p>");
  }
  if (!$("#detail").open) $("#detail").showModal();
}
async function refresh(fresh = false) {
  if (busy) return;
  busy = true;
  $("#refresh").disabled = true;
  $("#refresh span").textContent = "Refreshing…";
  $("#refresh").setAttribute("aria-label", "Refreshing inventory");
  $("#refresh").setAttribute("aria-busy", "true");
  try {
    const response = await fetch("/operations/api/inventory" + (fresh ? "?fresh=1" : ""), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error("Inventory request failed (" + response.status + ").");
    snapshot = await response.json(); snapshot.fileBackups ||= []; updateHome();
    $("#inventory-stale").hidden = !snapshot.stale;
    $("#inventory-stale").title = "Showing data from " + when(snapshot.observedAt) + " SGT";
    $("#notice").hidden = false;
    const failures = snapshot.issues.filter(i => i.severity === "error").length;
    const gaps = snapshot.issues.filter(i => i.severity === "warning").length;
    $("#notice").innerHTML = '<span>' + escape(snapshot.collectionError || failures + (failures === 1 ? ' failure' : ' failures') + ' · ' + gaps + ' evidence gaps in your garden') + '</span><button data-tab="issues">Review findings ↗</button>';
    $("#notice").hidden = !snapshot.collectionError && !failures && !gaps;
    const state = params();
    options();
    $("#filter").value = state.get("filter") || "";
    $("#owner").value = state.get("owner") || "";
    $("#sort").value = state.get("sort") || sortChoices[current][0][0];
    if (!$("#sort").selectedOptions.length) $("#sort").value = sortChoices[current][0][0];
    render();
    if (visible() && params().get("entity")) detail(params().get("entity"));
    syncDatabaseViewer();
    if (snapshot.stale && observing() && staleRetries < 3) {
      staleRetries++;
      setTimeout(() => { if (observing()) void refresh(); }, 2500);
    } else if (!snapshot.stale) staleRetries = 0;
  } catch (error) {
    $("#notice").hidden = false;    updateHome(true);
    $("#notice").textContent = error.message + (snapshot ? " Showing the previous observation." : " No inventory is available yet.");
    $("#inventory-stale").hidden = !snapshot;
  } finally { busy = false; $("#refresh").disabled = false; $("#refresh span").textContent = "Refresh"; $("#refresh").setAttribute("aria-label", "Refresh"); $("#refresh").setAttribute("aria-busy", "false"); }
}
root.addEventListener("toggle", event => {
  const textKey = event.target.dataset?.databaseText;
  if (textKey) {
    if (event.target.open) expandedDatabaseText.add(textKey); else expandedDatabaseText.delete(textKey);
    return;
  }
  const key = event.target.dataset?.findingKey;
  if (!key) return;
  if (event.target.open) openFindingSections.add(key);
  else openFindingSections.delete(key);
}, true);
root.addEventListener("change", event => {
  const backupPreference = event.target.closest("[data-backup-preference]");
  if (backupPreference) void saveBackupPreference(backupPreference);
});
root.addEventListener("click", event => {
  if (event.target.closest("[data-guidance-backup]")) { void checkGuidanceBackup(); return; }
  if (event.target.closest("[data-guidance-info]")) { showGuidanceInfo(); return; }
  const guidanceFiles = event.target.closest("[data-guidance-files]");
  if (guidanceFiles) {
    const panel = document.getElementById(guidanceFiles.dataset.guidanceFiles);
    if (!panel || !$("#guidance-info-body").contains(panel)) return;
    panel.hidden = !panel.hidden;
    guidanceFiles.setAttribute("aria-expanded", String(!panel.hidden));
    guidanceFiles.querySelector("[data-guidance-toggle-label]").textContent = panel.hidden ? "View files" : "Hide files";
    return;
  }
  const deleteCopy = event.target.closest("[data-delete-backup-copy]");
  if (deleteCopy) { void openCopyDeletion(deleteCopy.dataset.deleteCopySource, deleteCopy.dataset.deleteBackupCopy); return; }
  const ownerSchedule = event.target.closest("[data-owner-backup-schedule]");
  if (ownerSchedule) {
    if (savingBackupSchedule) return;
    backupScheduleDatabaseId = ownerSchedule.dataset.ownerBackupSchedule;
    $("#backup-schedule-feedback").textContent = "";
    renderBackupSchedule(true);
    $("#backup-schedule-dialog").showModal();
    return;
  }
  if (event.target.closest(".database-text:not(.is-truncated) summary")) { event.preventDefault(); return; }
  const quick = event.target.closest("[data-db-quick]");
  if (quick) {
    const filters = columnControls.state.filters;
    const statuses = databaseQuickFilters[quick.dataset.dbQuick];
    if (statuses) filters.backupStatus = [...statuses];
    else delete filters.backupStatus;
    writeLocation();
    render();
    quick.focus({ preventScroll: true });
    return;
  }
  const serviceToggle = event.target.closest("[data-service-group-toggle]");
  if (serviceToggle || event.target.closest("#service-groups-toggle")) {
    const groups = serviceToggle ? [serviceToggle.closest("[data-service-group]")] : [...root.querySelectorAll("[data-service-group]")];
    const expand = groups.some(group => collapsedServiceGroups.has(group.dataset.serviceGroup));
    for (const group of groups) {
      if (expand) collapsedServiceGroups.delete(group.dataset.serviceGroup);
      else collapsedServiceGroups.add(group.dataset.serviceGroup);
    }
    updateServiceGroups();
    return;
  }
  const workflowToggle = event.target.closest("[data-workflow-group-toggle]");
  if (workflowToggle) {
    const key = workflowToggle.closest("[data-workflow-group]").dataset.workflowGroup;
    if (collapsedWorkflowGroups.has(key)) collapsedWorkflowGroups.delete(key);
    else collapsedWorkflowGroups.add(key);
    updateWorkflowGroups();
    return;
  }
  if (event.target.closest("#workflow-groups-toggle")) {
    const expand = [...root.querySelectorAll("[data-workflow-group]")].some(group => collapsedWorkflowGroups.has(group.dataset.workflowGroup));
    for (const group of root.querySelectorAll("[data-workflow-group]")) {
      if (expand) collapsedWorkflowGroups.delete(group.dataset.workflowGroup);
      else collapsedWorkflowGroups.add(group.dataset.workflowGroup);
    }
    updateWorkflowGroups();
    return;
  }
  const groupToggle = event.target.closest("[data-database-group-toggle]");
  if (groupToggle) {
    const key = groupToggle.closest("[data-database-group]").dataset.databaseGroup;
    if (collapsedDatabaseGroups.has(key)) collapsedDatabaseGroups.delete(key);
    else collapsedDatabaseGroups.add(key);
    updateDatabaseGroups();
    return;
  }
  const allGroups = event.target.closest("[data-database-groups-action]");
  if (allGroups) {
    for (const group of root.querySelectorAll("[data-database-group]")) {
      if (allGroups.dataset.databaseGroupsAction === "collapse") collapsedDatabaseGroups.add(group.dataset.databaseGroup);
      else collapsedDatabaseGroups.delete(group.dataset.databaseGroup);
    }
    updateDatabaseGroups();
    return;
  }
  const viewDatabase = event.target.closest("[data-view-database]");
  if (viewDatabase) { openDatabaseViewer(viewDatabase.dataset.viewDatabase); return; }
  const backup = event.target.closest("[data-backup-details]");
  if (backup) openBackupDetails(backup.dataset.backupDetails);
  const update = event.target.closest("[data-update-tasks]");
  if (update) void updateTaskList();
  if (event.target.closest("[data-update-backups]")) openBackupSelection();
  const refreshBackup = event.target.closest("[data-refresh-backup]");
  if (refreshBackup) void updateBackups({ databaseId: refreshBackup.dataset.refreshBackup });
  const tab = event.target.closest("[data-tab]");
  if (tab) select(tab.dataset.tab);
  const copyRow = event.target.closest("[data-copy-row]");
  if (copyRow) void copyDatabaseRow(copyRow);
  const copy = event.target.closest("[data-copy-path]");
  if (copy) void copyBackupPath(copy);
  const target = event.target.closest("button[data-entity]");
  if (target) detail(target.dataset.entity);
});
$("#close-database-view").addEventListener("click", () => $("#database-view-dialog").close());
$("#database-view-table").addEventListener("change", event => {
  viewerTableSelect.sync();
  resetViewerFilters();
  if (event.target.value) void loadDatabaseViewer(event.target.value);
});
$("#database-view-search-form").addEventListener("submit", event => { event.preventDefault(); applyViewerSearch(); });
$("#database-view-search").addEventListener("search", applyViewerSearch);
$("#database-view-grid").addEventListener("click", event => {
  const button = event.target.closest("[data-viewer-column]");
  if (button) openViewerColumnFilter(button);
});
$("#database-view-add-filter").addEventListener("click", () => {
  addViewerFilter();
  $("#database-view-filter-rows").lastElementChild?.querySelector("select").focus();
});
$("#database-view-reset-filters").addEventListener("click", () => {
  $("#database-view-filter-rows").replaceChildren();
  viewerValueMode = "notIn";
  viewerValueSelection.clear();
  renderViewerValues();
  updateViewerFilterLimit();
});
$("#database-view-cancel-filters").addEventListener("click", () => $("#database-filter-dialog").close());
$("#database-value-search").addEventListener("input", () => {
  clearTimeout(viewerValuesTimer);
  viewerValuesAbort?.abort();
  viewerValuesTimer = setTimeout(() => void loadViewerValues(), 250);
});
$("#database-value-search").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    clearTimeout(viewerValuesTimer);
    void loadViewerValues();
  }
});
$("#database-values-more").addEventListener("click", () => void loadViewerValues(true));
for (const [id, mode] of [["all", "notIn"], ["none", "in"]]) {
  $("#database-values-" + id).addEventListener("click", () => {
    viewerValueMode = mode;
    viewerValueSelection.clear();
    renderViewerValues();
  });
}
$("#database-filter-dialog").addEventListener("close", () => {
  clearTimeout(viewerValuesTimer);
  viewerValuesAbort?.abort();
  viewerValues = [];
  viewerValueSelection.clear();
  $("#database-values-list").replaceChildren();
  viewerFilterTrigger?.setAttribute("aria-expanded", "false");
  if (viewerFilterTrigger?.isConnected) viewerFilterTrigger.focus({ preventScroll: true });
});
$("#database-filter-dialog").addEventListener("keydown", event => {
  if (event.key !== "Tab") return;
  const fields = [...event.currentTarget.querySelectorAll("input:not(:disabled),select:not(:disabled),button:not(:disabled),summary")].filter(field => field.getClientRects().length);
  const first = fields[0], last = fields.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
$("#database-view-filters").addEventListener("submit", event => {
  event.preventDefault();
  const nextFilters = [...viewerFilters.filter(filter => filter.column !== viewerFilterColumn), ...[...$("#database-view-filter-rows").children].map(row => ({
    column: viewerFilterColumn,
    operator: row.querySelector('[aria-label="Filter condition"]').value,
    value: row.querySelector("input").disabled ? "" : row.querySelector("input").value
  })).filter(filter => filter.operator !== "contains" || filter.value !== "")];
  if (viewerValueMode === "in" || viewerValueSelection.size) nextFilters.push({ column: viewerFilterColumn, operator: viewerValueMode, value: JSON.stringify([...viewerValueSelection]) });
  if (nextFilters.length > 8) {
    $("#database-values-status").textContent = "Maximum of 8 filters. Remove a condition before applying values.";
    return;
  }
  viewerFilters = nextFilters;
  const direction = $("#database-view-sort").value;
  if (direction !== "default") viewerSort = { column: viewerFilterColumn, direction };
  else if (viewerSort?.column === viewerFilterColumn) viewerSort = null;
  renderViewerFilterSummary();
  $("#database-filter-dialog").close();
  void loadDatabaseViewer($("#database-view-table").value).then(() => focusViewerColumn(viewerFilterColumn));
});
$("#database-view-active-filters").addEventListener("click", event => {
  if (event.target.closest("[data-clear-viewer-sort]")) {
    const column = viewerSort.column;
    viewerSort = null;
    renderViewerFilterSummary();
    void loadDatabaseViewer($("#database-view-table").value).then(() => focusViewerColumn(column));
    return;
  }
  const chip = event.target.closest("[data-remove-viewer-filter]");
  if (!chip) return;
  const column = viewerFilters[Number(chip.dataset.removeViewerFilter)].column;
  viewerFilters.splice(Number(chip.dataset.removeViewerFilter), 1);
  renderViewerFilterSummary();
  void loadDatabaseViewer($("#database-view-table").value).then(() => focusViewerColumn(column));
});
$("#database-view-clear").addEventListener("click", () => {
  resetViewerFilters();
  void loadDatabaseViewer($("#database-view-table").value);
});
$("#database-view-prev").addEventListener("click", () => void loadDatabaseViewer($("#database-view-table").value, Math.max(0, viewerOffset - 50)));
$("#database-view-next").addEventListener("click", () => void loadDatabaseViewer($("#database-view-table").value, viewerOffset + 50));
$("#database-view-dialog").addEventListener("close", () => {
  if ($("#database-view-dialog").open) return;
  const closedKey = snapshot?.databases.find(row => row.id === viewerId)?.viewerKey;
  if (visible() && params().get("db") === closedKey) writeViewerLocation();
  viewerRequest++;
  viewerAbort?.abort();
  $("#database-view-grid").replaceChildren();
  resetViewerFilters();
  $("#database-view-table").replaceChildren();
  $("#database-view-table").disabled = true;
  viewerTableSelect.sync();
  $("#database-view-context").replaceChildren();
  [...root.querySelectorAll("[data-view-database]")].find(button => button.dataset.viewDatabase === viewerId)?.focus({ preventScroll: true });
  viewerId = undefined;
});
$("#close-backup").addEventListener("click", () => $("#backup-dialog").close());
$("#backup-dialog").addEventListener("close", () => {
  const trigger = [...root.querySelectorAll("[data-backup-details]")].find(button => button.dataset.backupDetails === backupReturnId);
  (trigger || $("[data-columns-open]"))?.focus({ preventScroll: true });
  backupReturnId = undefined;
});
$("#close-copy-row").addEventListener("click", () => $("#copy-row-dialog").close());
$("#copy-row-dialog").addEventListener("close", () => {
  if (copyReturnFocus?.isConnected) copyReturnFocus.focus();
  copyReturnFocus = undefined;
});
new ResizeObserver(() => {
  $(".table-wrap").style.setProperty("--database-group-width", Math.max(0, $(".table-wrap").clientWidth - 32) + "px");
  const cell = $("#head th");
  if (cell) $(".table-wrap").style.setProperty("--database-label-width", cell.getBoundingClientRect().width + "px");
}).observe($(".table-wrap"));
$("#close").addEventListener("click", () => $("#detail").close());
$("#detail").addEventListener("close", () => {
  if ($("#detail").open) return;
  if (!snapshot?.databases.some(row => row.id === selectedId)) selectedId = undefined;
  highlightDatabase();
  if (visible()) writeLocation();
});
$("#search").addEventListener("input", () => { writeLocation(); render(); });
$("#filter").addEventListener("change", () => { writeLocation(); render(); });
$("#owner").addEventListener("change", () => { writeLocation(); render(); });
$("#sort").addEventListener("change", () => { columnControls.clearSort(); options(); writeLocation(); render(); });
$("#service-order").addEventListener("change", event => {
  serviceOrder = event.target.value === "category" ? "category" : "all";
  writeLocation();
  render();
});
$("#workflow-order").addEventListener("change", event => {
  workflowOrder = ["all", "category"].includes(event.target.value) ? event.target.value : "grouped";
  writeLocation();
  render();
});
$("#database-order").addEventListener("change", event => {
  databaseOrder = event.target.value;
  writeLocation();
  render();
});
$("#refresh").addEventListener("click", () => refresh(true));
function sync() {
  if (!visible()) {
    syncDatabaseViewer();
    if ($("#detail").open) $("#detail").close();
    if (observing() && !snapshot) refresh();
    return;
  }
  const state = params();
  const layout = state.get("dbLayout");
  databaseView = state.get("dbView") === "backups" ? "backups" : "overview";
  const savedQuick = state.get("dbQuick");
  const legacyCopyStatus = Object.hasOwn(reviewCopyStatuses, savedQuick) ? reviewCopyStatuses[savedQuick] : undefined;
  databaseOrder = state.get("dbOrder") === "all" ? "all" : "grouped";
  workflowOrder = ["all", "category"].includes(state.get("wfOrder")) ? state.get("wfOrder") : "grouped";
  serviceOrder = state.get("svcOrder") === "category" ? "category" : "all";
  const savedColumns = [...new Set((state.get("dbColumns") || "").split(",").map(key => key === "backupEnabled" ? "backupStatus" : key === "type" ? "component" : key === "wal" ? "size" : ["backedUpBy", "lastBackup"].includes(key) ? "backupOverview" : key).filter(key => databaseExtraFields.includes(key)))];
  databaseExtraColumns = ["2", "3", "4", "5", "6", "7", "8"].includes(layout) ? savedColumns : [...new Set([...databasePresets[databaseView], ...savedColumns])];
  if (!["3", "4", "5", "6", "7", "8"].includes(layout)) databaseExtraColumns.sort((a, b) => databaseExtraFields.indexOf(a) - databaseExtraFields.indexOf(b));
  if (layout === "3") {
    const sizeIndex = databaseExtraColumns.indexOf("size");
    const componentIndex = databaseExtraColumns.indexOf("component");
    if (sizeIndex >= 0 && componentIndex > sizeIndex) {
      [databaseExtraColumns[sizeIndex], databaseExtraColumns[componentIndex]] = ["component", "size"];
    }
  }
  if (["3", "4"].includes(layout)) {
    const technicalColumns = ["engine"].filter(key => databaseExtraColumns.includes(key));
    databaseExtraColumns = databaseExtraColumns.filter(key => !technicalColumns.includes(key));
    const backupIndex = databaseExtraColumns.findIndex(key => ["backupOverview", "remarks"].includes(key));
    databaseExtraColumns.splice(backupIndex < 0 ? databaseExtraColumns.length : backupIndex, 0, ...technicalColumns);
  }
  const backupIndex = databaseExtraColumns.indexOf("backupOverview");
  if (!["7", "8"].includes(layout) && backupIndex >= 0 && !databaseExtraColumns.includes("backupStatus")) {
    databaseExtraColumns.splice(backupIndex + (databaseExtraColumns[backupIndex + 1] === "backupCount" ? 2 : 1), 0, "backupStatus");
  }
  if (layout !== "8" && backupIndex >= 0 && !databaseExtraColumns.includes("backupCount")) {
    databaseExtraColumns.splice(backupIndex + 1, 0, "backupCount");
  }
  current = sections[state.get("tab")] ? state.get("tab") : "apps";
  columnControls.activate(current, columnDefinitions[current]);
  columnControls.restore(state.get("columns"));
  if (current === "databases" && savedQuick && !Object.hasOwn(columnControls.state.filters, "backupStatus")) {
    const filters = columnControls.state.filters;
    const legacyReview = legacyCopyStatus && savedQuick !== "outdated";
    const statuses = savedQuick === "review"
      ? [...databaseQuickFilters.outdated, ...databaseQuickFilters.review]
      : databaseQuickFilters[legacyReview ? "review" : savedQuick];
    if (Array.isArray(statuses)) filters.backupStatus = [...statuses];
    if (legacyReview) filters.backupState = (filters.backupState || [legacyCopyStatus]).filter(value => value === legacyCopyStatus);
  }
  seededLabels.delete(current);
  options();
  $("#search").value = state.get("q") || "";
  $("#filter").value = state.get("filter") || "";
  $("#owner").value = state.get("owner") || "";
  $("#sort").value = state.get("sort") || sortChoices[current][0][0];
  if (!$("#sort").selectedOptions.length) $("#sort").value = sortChoices[current][0][0];
  selectedId = state.get("entity") || undefined;
  if ((current === "databases" && savedQuick) || (state.has("dbColumns") && layout !== "7")) writeLocation();
  render();
  if (snapshot && selectedId) detail(selectedId);
  else if ($("#detail").open) $("#detail").close();
  syncDatabaseViewer();
  if (!snapshot) refresh();
}
document.addEventListener("garden:viewchange", sync);
document.addEventListener("garden:cataloguefilterchange", render);
document.addEventListener("garden:ownershipchange", () => {
  for (const [key, selector] of [["category", "[data-ownership-category]"], ["subcategory", "[data-ownership-role]"]]) {
    const value = document.querySelector(selector).value;
    if (value) columnControls.state.filters[key] = [value]; else delete columnControls.state.filters[key];
  }
  render();
});
addEventListener("resize", () => {
  if (visible()) renderColumnToolbar();
});
addEventListener("hashchange", sync);
document.addEventListener("visibilitychange", sync);
options();
sync();
setInterval(() => { if (observing()) refresh(); }, 60000);
