import asyncio
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

from playwright.async_api import async_playwright, expect

async def main():
    root = Path(__file__).resolve().parents[1]
    fixture = None
    private = os.environ.get("GARDEN_PRIVATE_TEST_URL")
    if not private:
        fixture = subprocess.Popen(["bun", "-e", '''
import { createHandler } from "./server.ts";
const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:createHandler(process.cwd()+"/../zo-router/private.routes.json")});
console.log("http://127.0.0.1:"+server.port);
'''], cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        private = fixture.stdout.readline().strip()
    now = datetime.now(timezone.utc).isoformat()
    label = {"category": "GOZ", "subcategory": "APP"}
    text = "Stores synthetic records for layout testing. " * 12 + "<script>unsafe()</script>"
    def row(key, owner, size, status, verification="", viewable=False):
        return {
            "id": "database:" + key, "name": key + ".sqlite", "path": "/synthetic/" + key + ".sqlite",
            "owner": "app:" + owner, "ownership": label, "ownershipLabel": "GOZ | APP",
            "category": "application", "engine": "SQLite", "bytes": size, "walBytes": 0,
            "remarks": text, "component": "App", "viewer": {"available": viewable, "reason": "Synthetic fixture"},
            "backup": {"status": status, "lastAt": now if status != "unknown" else None, "verification": verification},
            "backedUpBy": "Synthetic app",
            "backupCopies": [] if status == "unknown" else [{"id": key + "-copy", "path": "/synthetic/copies/" + key, "bytes": size}],
        }
    records = [
        row("a-small", "alpha", 100, "snapshot found", "SHA-256 checked against app backup manifest; restore not tested by Garden", True),
        row("b-large", "beta", 900, "old snapshot", "SHA-256 checked"),
        row("c-medium", "alpha", 500, "unknown", viewable=True),
        row("d-retained", "beta", 300, "old snapshot", "SHA-256 checked"),
        row("e-unchecked", "beta", 200, "snapshot found", "checksum manifest present; restore not tested by oversight"),
    ]
    records[1]["remarks"] = "W" * 70
    records[2]["remarks"] = "Short text."
    records[4]["remarks"] = "i" * 100
    records[3]["backupOnly"] = True
    records[4]["backupPreference"] = "back-up"
    records[0]["nativeBackupOwner"] = "Orin"
    records[0]["backupSchedule"] = {"source": "hermes", "manager": "Orin via Hermes",
        "status": "scheduled", "schedule": "Daily at 03:00 SGT", "lastAt": now, "lastResult": "succeeded"}
    records[1]["backupSchedule"] = {"source": "garden", "manager": "Garden of Zo"}
    data = {
        "observedAt": now, "stale": False, "databases": records, "issues": [],
        "backupSchedule": {"enabled": True, "time": "04:30", "nextAt": now, "running": False},
        "apps": [{"id": "app:" + key, "name": key.title(), "ownership": label} for key in ("alpha", "beta")],
        "agents": [], "services": [], "workflows": [],
        "coverage": {"automations": {"status": "snapshot", "observedAt": now}},
    }
    checks = []
    try:
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(headless=True, args=["--no-sandbox"])
            page = await browser.new_page(viewport={"width": 1440, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            await page.route("**/operations/api/inventory*", lambda route: route.fulfill(json=data))
            def backup_details(name):
                return page.get_by_role("button", name="View backup details for " + name, exact=True)
            async def ids():
                return await page.locator("[data-database-row]").evaluate_all("nodes => nodes.map(n => n.dataset.databaseRow)")
            async def quick(value):
                await page.locator('[data-db-quick="' + value + '"]').click()
            async def clear_filters():
                await page.locator("[data-columns-open]:visible").click()
                await page.locator("#column-menu [data-columns-reset]").click()
            async def quick_counts():
                counts = await page.locator("[data-db-quick]").evaluate_all(
                    "buttons => Object.fromEntries(buttons.map(button => [button.dataset.dbQuick, Number(button.querySelector('span').textContent)]))"
                )
                assert counts[""] == sum(count for key, count in counts.items() if key)
                return counts
            await page.goto(private + "/#list?tab=databases")
            await page.wait_for_selector("[data-database-row]")
            assert await page.locator("[data-database-group]").count() == 2
            expected = ["Verified", "Outdated", "No backup recorded", "Source unconfirmed", "Not verified"]
            visible_statuses = ["Backed up", "Outdated", "Not assigned", "Needs review", "Needs review"]
            for item, status, visible_status in zip(records, expected, visible_statuses):
                record = page.locator('[data-database-row="' + item["id"] + '"]')
                row_choice = record.get_by_role("combobox", name="Backup status for " + item["name"], exact=True)
                assert await record.locator('[data-field="backupOverview"] button').count() == 0
                if item.get("backupOnly"):
                    await expect(record.locator('[data-field="backupStatus"] .backup-evidence')).to_have_text(visible_status)
                else:
                    await expect(row_choice.locator("option:checked")).to_have_text(visible_status)
                    assert await row_choice.locator("option:not([disabled])").count() == 3
                    await expect(row_choice.locator("optgroup option").filter(has_text="(current)")).to_have_attribute(
                        "value", item.get("backupPreference", "not-assigned"))
                assert await record.locator("[data-backup-details]").count() == 1
                await backup_details(item["name"]).click()
                dialog = page.locator("#backup-dialog")
                await expect(dialog.locator(".backup-evidence")).to_have_text(status)
                choice = dialog.get_by_role("combobox", name="Garden backup setting")
                if item.get("backupOnly"):
                    assert await choice.count() == 0
                    assert await row_choice.count() == 0
                else:
                    await expect(choice).to_have_value(item.get("backupPreference", "not-assigned"))
                    await expect(row_choice).to_have_value("")
                await page.locator("#backup-dialog").get_by_role("button", name="Close").click()
                assert await record.locator(".database-actions button").count() == 4
            checks.append("Backup Status matches the recorded evidence, including a verified copy on the default setting")
            async def filter_status(label):
                await page.locator("[data-columns-open]:visible").click()
                await page.locator('#column-menu [data-field="backupStatus"]').click()
                values = page.get_by_role("group", name="Backup Status values").get_by_role("checkbox")
                assert set(await values.evaluate_all("boxes => boxes.map(box => box.value)")) >= {
                    "Backed up", "Outdated", "Not assigned", "Exclude from backups",
                }
                await page.get_by_role("button", name="Only " + label, exact=True).click()
                await page.locator("#column-menu [data-apply]").click()
            for value, key in [("Backed up", "a-small"), ("Outdated", "b-large"), ("Not assigned", "c-medium")]:
                await filter_status(value)
                assert await ids() == ["database:" + key]
            await filter_status("Exclude from backups")
            assert await page.locator("#rows .empty").is_visible()
            legacy_unassigned = urlencode({"columns": json.dumps({"filters": {"backupEnabled": ["Not assigned"]}})})
            await page.goto(private + "/#list?tab=databases&" + legacy_unassigned)
            assert await ids() == ["database:c-medium"]
            await clear_filters()
            short = page.locator('[data-database-row="database:c-medium"] td[data-field=remarks] details')
            fitting = page.locator('[data-database-row="database:e-unchecked"] td[data-field=remarks] details')
            wide_letters = page.locator('[data-database-row="database:b-large"] td[data-field=purpose] details')
            await page.wait_for_function("document.querySelector('[data-database-row=\"database:b-large\"] td[data-field=purpose] details').classList.contains('is-truncated')")
            assert not await short.locator(".database-text-toggle").is_visible()
            assert not await fitting.locator(".database-text-toggle").is_visible()
            assert await short.locator("summary").get_attribute("tabindex") == "-1"
            await short.locator("summary").click()
            assert await short.get_attribute("open") is None
            assert await wide_letters.locator(".database-text-toggle").is_visible()
            await fitting.evaluate("e => e.style.width = '45px'")
            await fitting.locator(".database-text-toggle").wait_for(state="visible")
            await fitting.locator("summary").click()
            assert await fitting.get_attribute("open") is not None
            await fitting.evaluate("e => e.style.removeProperty('width')")
            await fitting.locator(".database-text-toggle").wait_for(state="hidden")
            assert await fitting.locator(".database-remarks").inner_text() == "i" * 100
            checks.append("Expansion depends on rendered overflow, including short wide text, long fitting text and resizing while expanded")
            record = page.locator('[data-database-row="database:a-small"]')
            detail = record.locator("td[data-field=purpose] details")
            preview = detail.locator(".database-purpose")
            closed = await preview.evaluate("e => e.clientHeight")
            assert await preview.evaluate("e => getComputedStyle(e).webkitLineClamp") == "2"
            await detail.locator("summary").click()
            await page.wait_for_timeout(100)
            assert await preview.evaluate("e => e.clientHeight") > closed
            assert await preview.inner_text() == text
            await page.locator("#refresh").click()
            await page.wait_for_function("!document.querySelector('#refresh').disabled")
            assert await record.locator("td[data-field=purpose] details").get_attribute("open") is not None
            assert await page.locator("#rows script").count() == 0
            await record.locator("td[data-field=purpose] summary").click()
            remarks = record.locator("td[data-field=remarks] details")
            await remarks.locator("summary").focus()
            await page.keyboard.press("Enter")
            assert await remarks.get_attribute("open") is not None
            assert await remarks.locator(".database-remarks").inner_text() == text
            await page.keyboard.press("Enter")
            assert await remarks.get_attribute("open") is None
            checks.append("Long Purpose and Remarks retain escaped full text; Show more/less works and expansion survives refresh")
            outdated = page.get_by_role("button", name="Outdated 1", exact=True)
            await quick("outdated")
            assert await ids() == ["database:b-large"]
            await expect(outdated).to_have_attribute("aria-pressed", "true")
            await page.reload()
            await page.wait_for_selector("[data-database-row]")
            await expect(outdated).to_have_attribute("aria-pressed", "true")
            assert await ids() == ["database:b-large"]
            await filter_status("Outdated")
            assert await ids() == ["database:b-large"]
            await expect(outdated).to_have_attribute("aria-pressed", "true")
            await quick("review")
            review = page.locator('[data-db-quick="review"]')
            needs_review = {"database:c-medium", "database:d-retained", "database:e-unchecked"}
            assert set(await ids()) == needs_review
            assert await quick_counts() == {"": 5, "verified": 1, "outdated": 1, "review": 3, "excluded": 0}
            await expect(page.locator("#inventory [data-columns-summary]")).to_be_hidden()
            await page.locator("[data-columns-open]:visible").click()
            await expect(page.locator('#column-menu [data-column-remove="backupStatus"]')).to_have_text("Backup Status: Not assigned, Needs review×")
            await page.keyboard.press("Escape")
            await page.locator("#search").fill("Beta")
            assert set(await ids()) == needs_review - {"database:c-medium"}
            assert await quick_counts() == {"": 3, "verified": 0, "outdated": 1, "review": 2, "excluded": 0}
            await page.locator("#search").fill("no match")
            assert await page.locator("#rows .empty").is_visible()
            await page.locator("#search").fill("")
            await page.reload()
            await page.wait_for_selector("[data-database-row]")
            assert set(await ids()) == needs_review
            await expect(review).to_have_attribute("aria-pressed", "true")
            for key, row_id in [("outdated", "b-large"), ("no-backup", "c-medium"), ("not-verified", "e-unchecked"), ("source-unconfirmed", "d-retained")]:
                await page.goto(private + "/#list?tab=databases&dbQuick=" + key)
                assert await ids() == ["database:" + row_id]
                active = outdated if key == "outdated" else review
                await expect(active).to_have_attribute("aria-pressed", "true")
                assert "dbQuick=" not in page.url
            await page.reload()
            await page.wait_for_selector("[data-database-row]")
            assert await ids() == ["database:d-retained"]
            await clear_filters()
            await quick("verified")
            assert await ids() == ["database:a-small"]
            await expect(page.get_by_role("button", name="Backed up 1", exact=True)).to_have_attribute("aria-pressed", "true")
            await filter_status("Not assigned")
            assert await ids() == ["database:c-medium"]
            assert await quick_counts() == {"": 5, "verified": 1, "outdated": 1, "review": 3, "excluded": 0}
            await page.reload()
            await page.wait_for_selector("[data-database-row]")
            assert await ids() == ["database:c-medium"]
            await quick("")
            assert len(await ids()) == 5
            await quick("review")
            await page.locator('#head [data-column-key="engine"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu [data-apply]").click()
            assert await page.locator("#rows .empty").is_visible()
            assert await review.locator("span").inner_text() == "0"
            assert (await quick_counts())[""] == 0
            await clear_filters()
            assert len(await ids()) == 5
            assert await page.locator('[data-db-quick=""]').get_attribute("aria-pressed") == "true"
            checks.append("Quick filters intersect search and column selections, handle empty results, persist on reload and clear together")
            await page.locator("#database-order").select_option("all")
            for direction, expected_ids in [
                ("desc", ["b-large", "c-medium", "d-retained", "e-unchecked", "a-small"]),
                ("asc", ["a-small", "e-unchecked", "d-retained", "c-medium", "b-large"]),
            ]:
                await page.locator('#head [data-column-key="size"]').click()
                await page.locator('#column-menu [data-sort="' + direction + '"]').click()
                await page.locator("#column-menu [data-apply]").click()
                assert await ids() == ["database:" + key for key in expected_ids]
                assert await page.locator("[data-database-group]").count() == 0
                assert not await page.locator("#database-group-controls").is_visible()
                assert await page.locator(".database-row-owner").count() == 5
                await page.reload()
                await page.wait_for_selector("[data-database-row]")
                assert await ids() == ["database:" + key for key in expected_ids]
            await page.locator("#database-order").select_option("grouped")
            assert await page.locator("[data-database-group]").count() == 2
            await page.locator("#database-groups-toggle").click()
            assert await page.locator("[data-database-row]:visible").count() == 0
            await page.locator("#database-order").select_option("all")
            assert await page.locator("[data-database-row]:visible").count() == 5
            await page.locator("#database-order").select_option("grouped")
            assert await page.locator("[data-database-row]:visible").count() == 0
            await page.locator("#database-groups-toggle").click()
            checks.append("Global numeric sorting covers all owners in both directions, survives reload and preserves grouping/collapse state")
            for width in (320, 390, 1440):
                await page.set_viewport_size({"width": width, "height": 900})
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
                assert await page.locator("#database-order").is_visible()
                if width < 600:
                    assert (await page.locator("[data-columns-open]:visible").bounding_box())["height"] >= 44
                    for button in await page.locator("[data-db-quick]").all():
                        assert (await button.bounding_box())["height"] >= 44
                await page.screenshot(path=root / "_scratch" / ("database-tab-" + str(width) + ".png"), full_page=True)
                await page.locator("#database-order").select_option("all")
                assert await page.locator(".database-row-owner").count() == 5
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
                await page.screenshot(path=root / "_scratch" / ("database-tab-all-" + str(width) + ".png"), full_page=True)
                await page.locator("#database-order").select_option("grouped")

            await page.set_viewport_size({"width": 390, "height": 900})
            requests = []
            selected_ids = []
            mode = "success"
            async def backup_action(route):
                nonlocal selected_ids
                request = route.request
                requests.append({"method": request.method, "url": request.url, "headers": request.headers})
                scope = parse_qs(urlsplit(request.url).query).get("database", [])
                if scope == ["selection"]:
                    selected_ids = request.post_data_json["databaseIds"]
                job = {"databaseIds": selected_ids} if selected_ids and scope in (["selection"], []) else {"databaseId": scope[0]} if scope else {}
                if mode == "error":
                    await route.fulfill(status=503, json={"error": "Backup unavailable. Existing copies kept."})
                elif request.method == "POST":
                    await route.fulfill(json={"running": True, **job})
                else:
                    if scope == ["database:b-large"]:
                        records[1]["backup"]["status"] = "snapshot found"
                    await route.fulfill(json={"running": False, **job, "result": {
                        "verifiedDatabases": 1,
                        "skipped": [],
                        "failures": []}})
            await page.route("**/operations/api/backups/update*", backup_action)
            backup_dialog = page.locator("#backup-dialog")
            backup = backup_dialog.get_by_role("button", name="Back up now for b-large.sqlite", exact=True)
            bulk = page.get_by_role("button", name="Back up databases", exact=True)
            await expect(bulk).to_be_hidden()
            row_backup = page.locator("#rows").get_by_role("button", name="Back up now for b-large.sqlite", exact=True)
            assert await page.locator("#rows [data-refresh-backup]").count() == 1
            assert await page.get_by_text("Orin via Hermes · Daily at 03:00 SGT", exact=True).is_visible()
            assert await page.get_by_text("Garden of Zo · Daily at 04:30 SGT", exact=True).is_visible()
            orin_details = backup_details("a-small.sqlite")
            await orin_details.click()
            await expect(backup_dialog.get_by_text("Last run", exact=False)).to_contain_text("succeeded")
            assert await backup_dialog.locator("[data-refresh-backup]").count() == 0
            await backup_dialog.get_by_role("button", name="Close").click()
            await expect(orin_details).to_be_focused()
            async def schedule_action(route):
                assert route.request.post_data_json == {"enabled": True, "time": "05:15"}
                assert route.request.headers["x-garden-action"] == "set-backup-schedule"
                data["backupSchedule"]["time"] = "05:15"
                await route.fulfill(json=data["backupSchedule"])
            await page.route("**/operations/api/backups/schedule", schedule_action)
            await page.get_by_role("button", name="Backup options", exact=True).click()
            await page.get_by_role("button", name="Backup schedule", exact=True).click()
            dialog = page.get_by_role("dialog", name="Garden backup schedule")
            await expect(dialog.get_by_label("Time (SGT)")).to_have_value("04:30")
            await dialog.get_by_label("Time (SGT)").fill("05:15")
            await dialog.get_by_role("button", name="Save schedule").click()
            await expect(dialog.get_by_text("Schedule saved.")).to_be_visible()
            await dialog.get_by_role("button", name="Close").click()
            await expect(page.get_by_text("Garden of Zo · Daily at 05:15 SGT", exact=True)).to_be_visible()
            checks.append("Backup schedule shows its owner and live timing and saves settings on mobile")
            options = page.get_by_role("button", name="Backup options", exact=True)
            await expect(options).to_be_focused()
            for width in [320, 390, 760, 1440]:
                await page.set_viewport_size({"width": width, "height": 900})
                await options.scroll_into_view_if_needed()
                await options.focus()
                await page.keyboard.press("ArrowDown")
                await expect(bulk).to_be_focused()
                await page.keyboard.press("ArrowDown")
                await expect(page.locator("#open-backup-schedule")).to_be_focused()
                await expect(options).to_have_attribute("aria-expanded", "true")
                menu = page.locator("#backup-options")
                bounds = await menu.bounding_box()
                assert 146 <= bounds["height"] <= 154, bounds
                refresh_box = await page.locator("#refresh").bounding_box()
                options_box = await options.bounding_box()
                assert abs(refresh_box["y"] - options_box["y"]) < 1
                assert options_box["x"] >= refresh_box["x"] + refresh_box["width"]
                assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= width
                assert bounds["y"] >= 0 and bounds["y"] + bounds["height"] <= 900
                await page.keyboard.press("ArrowDown")
                await expect(page.locator("#open-backup-policy")).to_be_focused()
                await page.keyboard.press("Enter")
                await expect(page.locator("#backup-policy-dialog")).to_be_visible()
                await expect(menu).to_be_hidden()
                await page.keyboard.press("Escape")
                await expect(options).to_be_focused()
                await options.click()
                await page.keyboard.press("Tab")
                await page.keyboard.press("Escape")
                await expect(menu).to_be_hidden()
                await expect(options).to_have_attribute("aria-expanded", "false")
                await options.click()
                await page.locator("#section-title").click()
                await expect(menu).to_be_hidden()
            checks.append("Backup options support keyboard access, viewport bounds, dismissal and dialog focus return")
            await page.set_viewport_size({"width": 390, "height": 900})

            await options.click()
            assert (await bulk.bounding_box())["height"] >= 44
            await page.keyboard.press("Escape")
            row_choice = page.get_by_role("combobox", name="Backup status for b-large.sqlite", exact=True)
            medium_details = backup_details("b-large.sqlite")
            assert (await medium_details.bounding_box())["height"] >= 44
            await page.set_viewport_size({"width": 1440, "height": 1000})
            cell_bounds = await row_choice.bounding_box()
            action_bounds = await row_backup.bounding_box()
            assert abs(action_bounds["y"] - cell_bounds["y"]) <= 2
            assert action_bounds["x"] >= cell_bounds["x"] + cell_bounds["width"]
            await page.set_viewport_size({"width": 390, "height": 900})
            assert (await row_backup.bounding_box())["height"] >= 44
            await row_backup.focus()
            await page.keyboard.press("Enter")
            await expect(row_backup).to_have_attribute("aria-busy", "true")
            assert "Backing up" in await row_backup.inner_text()
            await expect(backup_dialog).to_be_hidden()
            await expect(row_choice.locator("option:checked")).to_have_text("Backed up")
            await expect(row_backup).to_have_count(1)
            await expect(row_backup).to_be_focused()
            assert len(requests) == 2
            assert requests[0]["method"] == "POST" and requests[1]["method"] == "GET"
            assert "database=database%3Ab-large" in requests[0]["url"]
            assert requests[0]["headers"]["x-garden-action"] == "update-backups"
            await expect(row_backup).to_have_attribute("aria-disabled", "false")
            await row_backup.click()
            await expect(row_backup).to_have_attribute("aria-busy", "true")
            await expect(row_backup).to_have_attribute("aria-disabled", "false")
            assert len(requests) == 4
            assert "database=database%3Ab-large" in requests[2]["url"]
            await medium_details.click()
            assert (await backup.bounding_box())["height"] >= 44
            await expect(backup_dialog.locator(".backup-evidence")).to_have_text("Verified")
            await backup_dialog.get_by_role("button", name="Close").click()
            await expect(medium_details).to_be_focused()
            await quick("review")
            await options.click()
            await bulk.click()
            picker = page.get_by_role("dialog", name="Choose databases to backup")
            await expect(picker.get_by_role("checkbox")).to_have_count(1)
            candidate = picker.get_by_role("checkbox", name="c-medium.sqlite Alpha · No backup recorded")
            await expect(candidate).not_to_be_checked()
            await expect(picker.get_by_role("button", name="Back up selected")).to_be_disabled()
            await page.keyboard.press("Escape")
            await expect(options).to_be_focused()
            assert len(requests) == 4
            records[1]["backup"]["status"] = "old snapshot"
            await page.locator("#refresh").click()
            await page.wait_for_function("!document.querySelector('#refresh').disabled")
            await options.click()
            await bulk.click()
            await expect(picker.get_by_role("checkbox")).to_have_count(2)
            old = picker.get_by_role("checkbox", name="b-large.sqlite Beta · Outdated")
            await picker.get_by_role("button", name="Select all", exact=True).click()
            await expect(old).to_be_checked()
            await expect(candidate).to_be_checked()
            await old.uncheck()
            await picker.get_by_role("button", name="Select all", exact=True).click()
            await expect(old).to_be_checked()
            await picker.get_by_role("button", name="Clear selection", exact=True).click()
            await expect(old).not_to_be_checked()
            await expect(candidate).not_to_be_checked()
            await expect(picker.get_by_role("button", name="Back up selected", exact=True)).to_be_disabled()
            await picker.get_by_role("button", name="Select all", exact=True).click()
            await expect(picker.get_by_role("button", name="Back up selected (2)", exact=True)).to_be_enabled()
            await old.uncheck()
            await picker.get_by_role("button", name="Back up selected (1)", exact=True).click()
            await expect(page.locator("[data-backup-feedback]")).to_have_text("Created 1 verified local copy.")
            assert parse_qs(urlsplit(requests[-2]["url"]).query) == {"database": ["selection"]}
            assert selected_ids == ["database:c-medium"]
            mode = "error"
            await backup_details("c-medium.sqlite").click()
            await page.get_by_role("button", name="Back up now for c-medium.sqlite", exact=True).click()
            await expect(page.locator('[data-database-backup-feedback="database:c-medium"]')).to_contain_text("Existing copies kept.")
            assert "database=database%3Ac-medium" in requests[-1]["url"]
            await backup_dialog.get_by_role("button", name="Close").click()
            await quick("")
            records[1]["backup"]["status"] = "old snapshot"
            await page.locator("#refresh").click()
            await page.wait_for_function("!document.querySelector('#refresh').disabled")
            checks.append("Databases has bulk and per-row manual backup actions, including missing and verified copies. Progress, success, error, native ownership, keyboard and phone targets work.")

            await page.set_viewport_size({"width": 1440, "height": 1000})
            saved = []
            preference_failure = False
            async def preference_action(route):
                body = route.request.post_data_json
                saved.append(body)
                assert route.request.headers["x-garden-action"] == "set-backup-preference"
                if preference_failure:
                    await route.fulfill(status=409, json={"error": "Preference was not saved."})
                    return
                excluded = body["preference"] == "do-not-back-up"
                next(item for item in records if item["id"] == body["databaseId"]).update(
                    backupPreference=body["preference"], backupExcluded=excluded)
                await route.fulfill(json={**body, "excluded": excluded})
            await page.route("**/operations/api/backups/preference", preference_action)
            choice = backup_dialog.get_by_role("combobox", name="Garden backup setting")
            excluded_row = page.locator('[data-database-row="database:b-large"]')
            row_choice = excluded_row.get_by_role("combobox", name="Backup status for b-large.sqlite", exact=True)
            await row_choice.focus()
            await row_choice.select_option("do-not-back-up")
            await expect(row_choice).to_have_attribute("aria-disabled", "false")
            await expect(row_choice.locator("option:checked")).to_have_text("Exclude from backups")
            await expect(row_choice).to_be_focused()
            await backup_details("b-large.sqlite").click()
            await expect(choice).to_have_value("do-not-back-up")
            assert records[1]["backupExcluded"] is True
            assert await excluded_row.locator('.database-backup-schedule').count() == 0
            await expect(backup_dialog.locator(".backup-evidence")).to_have_text("Outdated")
            assert await backup.count() == 0
            await backup_dialog.get_by_role("button", name="Close").click()
            await quick("review")
            assert set(await ids()) == needs_review
            await quick("excluded")
            assert await ids() == ["database:b-large"]
            counts = await quick_counts()
            assert counts["excluded"] == 1
            assert counts["outdated"] == 0
            assert counts["review"] == 3
            await page.locator("#search").fill("no match")
            assert await page.locator("#rows .empty").is_visible()
            assert await page.locator('[data-db-quick="excluded"] span').inner_text() == "0"
            await page.locator("#search").fill("")
            await page.reload()
            await page.wait_for_selector("[data-database-row]")
            assert await ids() == ["database:b-large"]
            assert await page.locator('[data-db-quick="excluded"]').get_attribute("aria-pressed") == "true"
            await expect(row_choice.locator("option:checked")).to_have_text("Exclude from backups")
            await page.set_viewport_size({"width": 320, "height": 900})
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
            assert (await page.locator('[data-db-quick="excluded"]').bounding_box())["height"] >= 44
            assert (await row_choice.bounding_box())["height"] >= 44
            assert await row_choice.evaluate("select => select.getBoundingClientRect().right <= select.closest('td').getBoundingClientRect().right")
            assert (await row_choice.bounding_box())["width"] >= 112
            await row_choice.click(position={"x": 12, "y": 22})
            assert await row_choice.evaluate("select => select.matches(':open')")
            await page.keyboard.press("Escape")
            assert not await row_choice.evaluate("select => select.matches(':open')")
            await page.screenshot(path=root / "_scratch" / "database-tab-excluded-320.png", full_page=True)
            await row_choice.select_option("back-up")
            await page.wait_for_function("document.querySelector('#rows .empty') && !document.querySelector('#refresh').disabled")
            assert records[1]["backupExcluded"] is False
            assert await page.locator("#rows .empty").is_visible()
            assert await page.locator('[data-db-quick="excluded"] span').inner_text() == "0"
            await clear_filters()
            assert await page.locator('[data-db-quick=""]').get_attribute("aria-pressed") == "true"
            await backup_details("b-large.sqlite").click()
            await expect(choice).to_have_value("back-up")
            await choice.select_option("not-assigned")
            await expect(choice).to_have_value("not-assigned")
            await expect(choice).to_have_attribute("aria-disabled", "false")
            assert await backup.count() == 1
            await backup_dialog.get_by_role("button", name="Close").click()
            preference_failure = True
            await row_choice.select_option("do-not-back-up")
            await expect(row_choice).to_have_attribute("aria-disabled", "false")
            await expect(row_choice.locator("option:checked")).to_have_text("Outdated")
            await expect(excluded_row.locator('[data-backup-preference-feedback="database:b-large"]')).to_contain_text("not saved")
            assert [item["preference"] for item in saved] == ["do-not-back-up", "back-up", "not-assigned", "do-not-back-up"]
            assert await page.locator('[data-database-row="database:d-retained"]').get_by_role("combobox").count() == 0
            await page.set_viewport_size({"width": 320, "height": 900})
            assert (await row_choice.bounding_box())["height"] >= 44
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
            checks.append("Three backup preferences filter and save, survive reload and handle failed saves; old copies remain visible when Garden skips backups")
            assert not errors, errors
            preference_failure = False
            await quick("review")
            await backup_details("c-medium.sqlite").click()
            await choice.select_option("do-not-back-up")
            await expect(review.locator("span")).to_have_text("2")
            assert set(await ids()) == needs_review - {"database:c-medium"}
            await backup_dialog.get_by_role("button", name="Close").click()
            await filter_status("Exclude from backups")
            assert await ids() == ["database:c-medium"]
            await expect(page.get_by_role("button", name="Exclude from backups 1", exact=True)).to_have_attribute("aria-pressed", "true")
            excluded_row = page.locator('[data-database-row="database:c-medium"]')
            await expect(excluded_row.locator('[data-field="backupOverview"]')).to_have_text("—")
            await expect(excluded_row.locator('[data-field="backupCount"]')).to_have_text("0")
            await backup_details("c-medium.sqlite").click()
            await expect(backup_dialog).to_contain_text("Garden skips this database.")
            assert await backup.count() == 0
            await backup_dialog.get_by_role("button", name="Close").click()
            await quick("")
            for field in ["backupStatus", "backupEnabled"]:
                old_label = urlencode({"columns": json.dumps({"filters": {field: ["Do not back up"]}})})
                await page.goto(private + "/#list?tab=databases&" + old_label)
                assert await ids() == ["database:c-medium"]
            legacy_filter = urlencode({"columns": json.dumps({"filters": {"backupState": ["Excluded"]}})})
            await page.goto(private + "/#list?tab=databases&" + legacy_filter)
            assert await ids() == ["database:c-medium"]
            records[0].update(backupPreference="do-not-back-up", backupExcluded=True)
            await page.reload()
            native = page.locator('[data-database-row="database:a-small"] [data-field="backupOverview"]')
            await expect(native).to_contain_text("Orin via Hermes · Daily at 03:00 SGT")
            checks.append("Exclude from backups is shown in the preference and quick filter; copy status stays separate and legacy Excluded links still select the same rows")
            source = records[1]
            source.update(nativeBackupOwner="Runa", nativeBackupAvailable=True, canScheduleBackup=True,
                gardenBackupSchedule={"configured": False, "enabled": False, "time": "04:30", "nextAt": None, "running": False},
                backupSchedule={"source": "unreported", "manager": "Runa"})
            await page.goto(private + "/#list?tab=databases")
            await page.reload()
            async def owner_schedule_action(route):
                assert parse_qs(urlsplit(route.request.url).query) == {"database": [source["id"]]}
                settings = route.request.post_data_json
                source["gardenBackupSchedule"] = {**settings, "configured": True, "running": False, "nextAt": now if settings["enabled"] else None}
                await route.fulfill(json=source["gardenBackupSchedule"])
            await page.unroute("**/operations/api/backups/schedule", schedule_action)
            await page.route("**/operations/api/backups/schedule*", owner_schedule_action)
            for width in (1440, 390):
                await page.set_viewport_size({"width": width, "height": 900})
                schedule_link = page.get_by_role("button", name="Schedule backup for b-large.sqlite", exact=True)
                await schedule_link.click()
                dialog = page.get_by_role("dialog", name="b-large.sqlite backup schedule")
                await expect(dialog).to_contain_text("Runa’s backup tool")
                await dialog.get_by_label("Daily backups").check()
                await dialog.get_by_label("Time (SGT)").fill("05:45")
                await dialog.get_by_role("button", name="Save schedule", exact=True).click()
                await expect(dialog.get_by_text("Schedule saved.", exact=True)).to_be_visible()
                await dialog.get_by_role("button", name="Close", exact=True).click()
                await expect(schedule_link).to_contain_text("Garden of Zo · Daily at 05:45 SGT · via Runa")
                await page.reload()
                await expect(schedule_link).to_contain_text("Daily at 05:45 SGT")
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
            await schedule_link.click()
            await dialog.get_by_label("Daily backups").uncheck()
            await dialog.get_by_role("button", name="Save schedule", exact=True).click()
            await expect(dialog.get_by_text("Schedule saved.", exact=True)).to_be_visible()
            await dialog.get_by_role("button", name="Close", exact=True).click()
            await expect(schedule_link).to_contain_text("Schedule off")
            checks.append("Unreported app backups can be scheduled and paused per database through Garden with saved ownership and Singapore time on desktop/mobile")
            await browser.close()
            checks.append("Desktop and 320/390px phone controls fit; action icons unchanged; no browser exceptions")
        print(json.dumps({"checks": checks, "pageErrors": errors}, indent=2))
    finally:
        if fixture:
            fixture.terminate()
            fixture.wait(timeout=10)

asyncio.run(main())
