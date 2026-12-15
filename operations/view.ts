import { readFileSync } from "node:fs";

const databaseQuickFilters = [
  ["", "All"],
  ["verified", "Backed up"],
  ["outdated", "Outdated"],
  ["review", "Needs review"],
  ["excluded", "Exclude from backups"],
];

export function renderInventorySearch() {
  return `<div class="directory-search"><label for="search">Search</label><div class="directory-search__input"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg><input id="search" type="search" placeholder="Search your garden…" autocomplete="off"></div></div>`;
}

export function renderInventoryFilters() {
  return `<div class="inventory-filter-field inventory-owner-field" id="owner-field" hidden><label for="owner">Owner</label><select id="owner" aria-label="Filter by owner"><option value="">All owners</option></select></div>
    <div class="inventory-filter-field"><label for="filter">Records</label><select id="filter" aria-label="Filter by state or type"><option value="">All records</option></select></div>
    <div class="inventory-filter-field"><label for="sort">Sort by</label><select id="sort" aria-label="Sort records"></select></div>`;
}

function renderGroupingControls(kind: "database" | "workflow" | "service") {
  const database = kind === "database";
  const toggle = `<button type="button" class="database-group-link" id="${kind}-groups-toggle"${database ? ' data-database-groups-action="collapse"' : ""}>Collapse all</button>`;
  return `<div class="inventory-grouping${database ? ' database-view-actions' : ''}"${database ? '' : ` id="${kind}-tools" hidden`}>
      <label class="inventory-grouping-label"><select id="${kind}-order" aria-label="${database ? 'Database' : kind === "service" ? 'Service' : 'Workflow'} grouping">${kind === "service" ? "" : '<option value="grouped">Group by owner</option>'}${database ? "" : '<option value="category">Group by category</option>'}<option value="all">Across projects</option></select></label>
      ${database ? `<div id="database-group-controls" aria-label="Database groups" hidden>${toggle}</div>` : toggle}
    </div>`;
}

export function renderInventory(cards = "") {
  const style = readFileSync(new URL("./list.css", import.meta.url), "utf8");
  return `<div id="inventory">
    <style>${style}</style>
    <template id="directory-card-templates">${cards}</template>
    <div id="summary" hidden></div>
    <nav class="directory-tabs tabs" id="tabs" aria-label="Inventory sections"></nav>
    <div class="directory-results">
      <div class="inventory-result-heading">
        <div class="inventory-title-block"><div><h3 class="directory-title" id="section-title">Apps</h3><p class="directory-count" id="caption" aria-live="polite"></p></div><div class="inventory-observation-actions"><span class="badge" id="inventory-stale" role="status" hidden>Older data</span><button class="button" id="refresh" type="button" aria-label="Refresh" title="Refresh inventory"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1.01 6.74 2.76L21 8"/><path d="M21 3v5h-5"/></svg><span>Refresh</span></button><button class="button" type="button" id="open-backup-options" aria-label="Backup options" aria-expanded="false" aria-controls="backup-options" popovertarget="backup-options" title="Backup options" hidden><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg></button></div></div>
      </div>
      <div id="backup-options" popover="auto" aria-label="Backup options"><button class="button" type="button" id="backup-files-now" data-guidance-backup hidden>Back up now</button><button class="button" type="button" id="open-backup-selection" aria-label="Back up databases" data-update-backups aria-haspopup="dialog" aria-controls="backup-selection-dialog" hidden>Back up databases</button><button class="button" type="button" id="open-backup-schedule" aria-label="Backup schedule" aria-haspopup="dialog" aria-controls="backup-schedule-dialog" hidden>Backup schedule</button><button class="button" type="button" id="open-backup-policy" aria-label="Backup policy" aria-haspopup="dialog" aria-controls="backup-policy-dialog" hidden>Backup policy</button></div>
      <div class="directory-options" hidden>${renderInventoryFilters()}</div>
    </div>
    <p data-backup-feedback role="status" aria-live="polite"></p>
    <p data-guidance-feedback role="status" aria-live="polite" hidden></p>
    <div class="directory-refine">${renderInventorySearch()}
    <div class="column-toolbar" data-columns-toolbar aria-label="Sort and filter record fields"></div></div>
    <div id="database-tools" hidden>
      <div class="database-quick-filters" role="group" aria-label="Quick database filters">${databaseQuickFilters.map(([key, label]) =>
        `<button type="button" data-db-quick="${key}" aria-pressed="${!key}">${label} <span></span></button>`).join("")}</div>
      ${renderGroupingControls("database")}
    </div>
    ${renderGroupingControls("workflow")}
    ${renderGroupingControls("service")}
    <p id="workflow-index-note" hidden><strong id="workflow-sync-summary" role="status" aria-live="polite"></strong><br>Compare workflow identity, triggers and captured schedules with the local <a href="https://github.com/sayyidkhan/zo-workflows/blob/main/index.yaml" target="_blank" rel="noopener noreferrer">zo-workflows index</a>. Prompts and schedules are captured; provider restore checks are still pending.</p>
    <div class="column-summary" data-columns-summary hidden role="status"></div>
    <div class="table-wrap"><table aria-label="Inventory records"><thead id="head"></thead><tbody id="rows"></tbody></table></div>
    <div id="notice" class="alert" hidden role="status"></div>
    <p data-task-feedback role="status" aria-live="polite"></p>
    <p id="evidence-caption"></p>
    <p id="copy-feedback" class="copy-feedback" role="status" aria-live="polite"></p>
    <dialog id="backup-schedule-dialog" aria-labelledby="backup-schedule-title">
      <div class="dialog-head"><h2 id="backup-schedule-title">Garden backup schedule</h2><button type="button" class="button" id="close-backup-schedule">Close</button></div>
      <form id="backup-schedule-form">
        <p id="backup-schedule-description">Garden checks its eligible databases daily and saves a verified local copy when data changes.</p>
        <div class="backup-schedule-settings">
          <label><input id="backup-schedule-enabled" type="checkbox"> Daily backups</label>
          <label for="backup-schedule-time">Time (SGT)</label><input id="backup-schedule-time" type="time" required>
          <button class="button" type="submit">Save schedule</button>
        </div>
        <p id="backup-schedule-status" role="status"></p>
        <ul id="backup-schedule-failures" hidden></ul>
        <p id="backup-schedule-feedback" role="status"></p>
      </form>
    </dialog>
    <dialog id="backup-policy-dialog" aria-labelledby="backup-policy-title">
      <div class="dialog-head"><h2 id="backup-policy-title">Backup policy</h2><button type="button" class="button" id="close-backup-policy" autofocus>Close</button></div>
      <div class="backup-policy-content">
        <dl class="backup-policy-summary" aria-label="Current backup policy">
          <div><dt>Schedule</dt><dd id="backup-policy-schedule"></dd></div>
          <div><dt>Copies kept</dt><dd><form id="backup-limit-form"><select id="backup-policy-retention" aria-label="Copies kept" title="Maximum saved copies per database"><option value="all">All copies</option><option value="unavailable" disabled hidden>Unavailable</option><option value="1">1 copy</option><option value="2">2 copies</option><option value="3">3 copies</option><option value="4">4 copies</option><option value="5">5 copies</option><option value="6">6 copies</option><option value="7">7 copies</option><option value="8">8 copies</option><option value="9">9 copies</option><option value="10">10 copies</option><option value="20">20 copies</option><option value="30">30 copies</option><option value="50">50 copies</option><option value="100">100 copies</option><option value="custom">Custom…</option></select><input type="number" id="backup-limit-count" aria-label="Copies to keep" min="1" max="1000" step="1" value="3" required disabled hidden><button type="submit" class="button" id="backup-limit-save" aria-label="Save copy limit" title="Save copy limit" disabled hidden>✓</button></form><p id="backup-limit-feedback" role="status" aria-live="polite"></p></dd></div>
          <div><dt>Storage</dt><dd id="backup-policy-storage">Local only</dd></div>
        </dl>
        <p id="backup-policy-cloud" class="backup-policy-note" hidden>Private Google Drive<br>garden_of_zo/database_backups<br>Same databases, schedules and copy limit as local backups. Matching copies stay unchanged. Failed uploads retry automatically; old Drive copies move to Trash only after the kept copy is verified.</p>
        <section class="backup-policy-rotation"><h3>After every successful backup check</h3>
          <ol class="backup-policy-steps"><li><span aria-hidden="true">1</span>Save or reuse a copy</li><li><span aria-hidden="true">2</span>Verify it</li><li><span aria-hidden="true">3</span>Remove oldest copies beyond the limit</li></ol>
          <p class="backup-policy-note">Keep the newest copies up to your limit, even when data is unchanged. Failed checks keep existing copies. Protected recovery copies are separate.</p>
        </section>
        <div class="backup-policy-details">
          <details><summary>Choosing databases</summary><ul>
            <li><strong>Choose databases to backup…</strong> lists databases with no verified copy or an overdue check. Select the ones you want, then <strong>Back up selected</strong>.</li>
            <li><strong>Back up now</strong> on a row can also back up a current copy.</li>
            <li><strong>Exclude from backups</strong> makes Garden skip that database.</li>
          </ul></details>
          <details><summary>Schedules and app-owned backups</summary><ul>
            <li>Orin uses Garden’s daily schedule. Other apps use their own schedule, or a separate Garden schedule where configured.</li>
            <li>The copy limit applies to manual and scheduled backups started by Garden, including supported app-owned dated copies.</li>
            <li>Orin’s Karma and Hermes workspaces already keep one rolling copy each.</li>
            <li>Backups run independently by an app keep that app’s rules.</li>
          </ul></details>
          <details><summary>Dates and verification</summary><ul>
            <li><strong>Copy saved</strong> is when the file was saved. An unchanged copy can keep its old date after a successful check.</li>
            <li><strong>View backup details</strong> shows the last verified check and the evidence for that copy.</li>
            <li><strong>Outdated</strong> means the copy or check is over 24 hours old, with up to one extra hour after a verified check. It does not prove the data changed.</li>
            <li>Garden checks integrity and tests restoring its new copies. App-owned backups use their own checks, shown in their evidence.</li>
          </ul></details>
          <details><summary>Protection and exceptions</summary><ul>
            <li>These are <strong>database-only</strong> copies. Attachments, credentials and complete app recovery are not included.</li>
            <li>Local copies stay on this server. A verified Google Drive copy adds protection if this server is lost.</li>
            <li>Protected migration and rollback archives, unrelated databases and unconfirmed sources are kept.</li>
          </ul></details>
        </div>
      </div>
    </dialog>
    <dialog id="file-backup-policy-dialog" class="file-backup-policy-dialog" aria-labelledby="file-backup-policy-title">
      <div class="dialog-head"><h2 id="file-backup-policy-title">File backup policy</h2><button type="button" class="button" id="close-file-backup-policy" autofocus>Close</button></div>
      <div class="backup-policy-content">
        <dl class="backup-policy-summary" aria-label="Current file backup policy">
          <div><dt>Schedule</dt><dd>Daily 04:45 SGT<span>Save only changes</span></dd></div>
          <div><dt>Versions kept</dt><dd id="file-backup-policy-retention">30 changed versions<span>In each location</span></dd></div>
          <div><dt>Storage</dt><dd>Local + Google Drive<span>Configured destinations</span></dd></div>
        </dl>
        <section><h3>When files change</h3>
          <ol class="backup-policy-steps"><li><span aria-hidden="true">1</span>Save and verify ZIP</li><li><span aria-hidden="true">2</span>Upload and verify Drive copy</li><li><span aria-hidden="true">3</span>Remove versions beyond the limit</li></ol>
          <p>Use <strong>Back up now</strong> to run a manual backup at any time. Unchanged files keep the same ZIP and saved date. Failed checks or uploads keep existing copies and retry after ten minutes.</p>
        </section>
        <div class="backup-policy-details">
          <details><summary>Files included</summary><ul><li>Workspace instructions: <code>AGENTS.md</code></li><li>Runtime documentation: Markdown files under <code>agent-runtime/</code></li><li>Work history: README and dated Markdown notes under <code>Reports/workspace-history/</code></li></ul></details>
          <details><summary>Storage and retention</summary><ul><li>Local: <code>Data/workspace_guidance_backups/</code></li><li>Google Drive: <code>garden_of_zo/file_backups/workspace_guidance/</code></li><li>Keep the newest changed versions in each location. Older local ZIPs are removed and older Drive ZIPs move to Trash only after the replacement verifies in both locations.</li><li>The file schedule and version limit are currently fixed. Database backup settings apply separately.</li></ul></details>
          <details><summary>Verification and recovery</summary><ul><li>Each ZIP is checked for integrity and restored into a temporary folder to verify its file checksums before upload. Drive checks confirm the uploaded ZIP matches.</li><li><strong>Backup records → View files</strong> lists the files and sizes saved in each ZIP.</li><li>Daily Drive checks cover the latest ZIP. Older versions show their previous verification date.</li><li>This covers workspace guidance. Application code, databases, private agent state and credentials follow their own backup policies.</li></ul></details>
        </div>
      </div>
    </dialog>
    <dialog id="backup-selection-dialog" aria-labelledby="backup-selection-title" aria-describedby="backup-selection-description">
      <div class="dialog-head"><h2 id="backup-selection-title">Choose databases to backup</h2><button type="button" class="button" id="close-backup-selection">Cancel</button></div>
      <form id="backup-selection-form">
        <p id="backup-selection-description"></p>
        <div id="backup-selection-options" role="group" aria-label="Databases available to back up"></div>
        <div class="backup-selection-actions">
          <button class="button" type="button" id="backup-selection-all" disabled>Select all</button>
          <button class="button" type="submit" id="backup-selection-submit" disabled>Back up selected</button>
        </div>
      </form>
    </dialog>
    <dialog id="backup-dialog" aria-labelledby="backup-title"><div class="dialog-head"><h2 id="backup-title">Backup details</h2><button type="button" class="button" id="close-backup">Close</button></div><div id="backup-body"></div></dialog>
    <dialog id="guidance-info-dialog" aria-labelledby="guidance-info-title"><div class="dialog-head"><h2 id="guidance-info-title">Backup records</h2><button type="button" class="button" id="close-guidance-info" autofocus>Close</button></div><div id="guidance-info-body"></div></dialog>
    <dialog id="backup-copy-delete-dialog" aria-labelledby="backup-copy-delete-title" aria-describedby="backup-copy-delete-description">
      <div class="dialog-head"><h2 id="backup-copy-delete-title">Delete backup copy?</h2></div>
      <p id="backup-copy-delete-description">This permanently deletes the selected saved copy. The live database stays unchanged.</p>
      <dl id="backup-copy-delete-context"></dl>
      <code id="backup-copy-delete-path"></code>
      <p id="backup-copy-delete-warning" role="status"></p>
      <form id="backup-copy-delete-form"><div class="backup-selection-actions"><button class="button" type="button" id="backup-copy-delete-cancel" autofocus>Cancel</button><button class="button backup-delete-button" type="submit" id="backup-copy-delete-submit" disabled>Delete copy</button></div></form>
      <p id="backup-copy-delete-feedback" role="status" aria-live="polite"></p>
    </dialog>
    <dialog id="database-view-dialog" aria-labelledby="database-view-title">
      <div class="dialog-head"><div><h2 id="database-view-title">Database records</h2><p class="inventory-label">Read-only</p><dl id="database-view-context" aria-label="Database ownership"></dl></div><button type="button" class="button database-toolbar-icon" id="close-database-view" aria-label="Close database viewer" title="Close database viewer"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>
      <form id="database-view-search-form" class="database-view-toolbar" role="search">
        <label class="database-table-field" for="database-view-table"><span class="sr-only">Table</span><select id="database-view-table" aria-label="Database table" data-search-placeholder="Search tables…" disabled></select></label>
        <label class="database-search-field" for="database-view-search"><span class="sr-only">Search records</span><input type="search" id="database-view-search" placeholder="Search across all columns…" maxlength="200" autocomplete="off" disabled></label>
        <button type="submit" class="button database-toolbar-icon" id="database-view-search-button" aria-label="Search records" title="Search records" disabled><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg></button>
        <button type="button" class="button database-toolbar-icon" id="database-view-clear" aria-label="Clear all" title="Clear all" disabled><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 4-6 6a2 2 0 0 0 0 3l6 6h5l7-7a2 2 0 0 0 0-3l-5-5a2 2 0 0 0-3 0Z"/><path d="m7 7 10 10M9 19h12"/></svg></button>
      </form>
      <div id="database-view-active-filters" aria-label="Active column filters" hidden></div>
      <div id="database-view-grid" tabindex="0" role="region" aria-label="Scrollable database records"></div>
      <div class="database-view-pages"><div class="database-view-results"><p id="database-view-status" role="status" aria-live="polite"></p><span id="database-view-summary"></span></div><p class="database-view-note">Read-only · Long values are shortened. Results may shift as data changes.</p><span id="database-view-page"></span><button type="button" class="button" id="database-view-prev" disabled>Previous</button><button type="button" class="button" id="database-view-next" disabled>Next</button></div>
    </dialog>
    <dialog id="database-filter-dialog" aria-labelledby="database-filter-title">
      <form id="database-view-filters">
        <header class="database-filter-header"><h2 id="database-filter-title">Column</h2></header>
        <div class="database-filter-body"><label class="database-sort-field" for="database-view-sort"><span>Sort</span><select id="database-view-sort"><option value="default">Default</option><option value="asc">Ascending ↑</option><option value="desc">Descending ↓</option></select></label><section class="database-values" aria-label="Filter by values"><label for="database-value-search"><input id="database-value-search" aria-label="Search values" type="search" placeholder="Search all values…" maxlength="200" autocomplete="off"></label><div class="database-value-actions"><button type="button" class="button" id="database-values-all" aria-label="Select all values">All</button><button type="button" class="button" id="database-values-none" aria-label="Select no values">None</button><p id="database-values-status" role="status"></p></div><div id="database-values-list"></div><button type="button" class="button" id="database-values-more" hidden>Load more values</button></section><details id="database-filter-conditions"><summary>Condition filters</summary><div id="database-view-filter-rows"></div><button type="button" class="button" id="database-view-add-filter">+ Add condition</button><p id="database-filter-limit" role="status" hidden>Maximum of 8 conditions reached.</p></details></div>
        <footer class="database-filter-actions"><button type="button" class="button" id="database-view-reset-filters" title="Clear this column’s filters">Clear</button><button type="button" class="button" id="database-view-cancel-filters" autofocus>Cancel</button><button type="submit" class="button database-filter-apply">Apply</button></footer>
      </form>
    </dialog>
    <dialog id="copy-row-dialog" aria-labelledby="copy-row-title"><div class="dialog-head"><h2 id="copy-row-title">Copy row</h2><button type="button" class="button" id="close-copy-row">Close</button></div><p id="copy-row-help">Clipboard access is blocked. Select and copy this text, then paste it into your chat.</p><textarea id="copy-row-text" readonly aria-label="Row context to copy" aria-describedby="copy-row-help"></textarea></dialog>
    <dialog id="detail" aria-labelledby="detail-title"><div class="dialog-head"><div><p class="inventory-label">In your garden</p><h2 id="detail-title"></h2></div><button class="button" id="close" aria-label="Close details">Close</button></div><div id="detail-body"></div></dialog>
  </div>`;
}
