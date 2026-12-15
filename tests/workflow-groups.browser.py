import asyncio
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import quote

from playwright.async_api import async_playwright, expect


async def main():
    root = Path(__file__).resolve().parents[1]
    fixture = subprocess.Popen(
        ["bun", "-e", """
import {createHandler} from './server.ts';
const server = Bun.serve({hostname:'127.0.0.1', port:0,
  fetch:createHandler(process.cwd()+'/../zo-router/private.routes.json')});
console.log('http://127.0.0.1:'+server.port);
"""],
        cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    url = fixture.stdout.readline().strip()
    ownership = {"category": "PAL", "subcategory": "WORKFLOW", "status": "confirmed"}
    rows = [
        {"id": "workflow:beta", "name": "Beta project", "owner": "agent:alpha"},
        {"id": "workflow:zulu", "name": "Zulu project", "owner": "agent:alpha"},
        {"id": "workflow:alpha", "name": "Alpha project", "owner": "agent:beta"},
        {"id": "automation:guidance", "name": "Guidance review", "owner": "Zo Agent"},
        {"id": "automation:pending", "name": "Unassigned task", "owner": None},
    ]
    for row in rows:
        row.update(type="registered", trigger="on demand", status="active",
                   ownership=ownership, lastRun={"status": "unknown", "lastAt": None})
    for row, via in zip(rows, ["On demand", "Zo", "Not configured", "Zo", "Not recorded"]):
        row["runsVia"] = via
    for row, status, label in zip(rows, ["in-sync", "out-of-sync", "not-indexed", "stale-source", "unavailable"],
            ["In sync", "Out of sync", "Not indexed", "Update task list", "Unable to check"]):
        row["indexSync"] = {"status": status, "label": label, "reason": "Index comparison reason.",
                            "scope": "Name, owner and Runs via only. Recipe backups and GitHub publication are not verified."}
    rows[1]["status"] = "enabled"
    rows[2]["status"] = "registered-not-active"
    rows[3]["status"] = "paused"
    rows[0]["lastRun"] = {"status": "Succeeded", "lastAt": "2026-12-07T01:00:00Z",
                          "limitation": "Latest saved job update."}
    rows[1]["lastRun"] = {"status": "History unavailable", "lastAt": None,
                          "limitation": "Zo does not expose scheduled-task run history."}
    rows[2]["lastRun"] = {"status": "Not active", "lastAt": None,
                          "limitation": "No run history is connected for this workflow."}
    data = {
        "observedAt": "2026-12-07T05:00:00Z", "apps": [], "services": [], "databases": [],
        "fileBackups": [], "dependencies": [], "issues": [], "workflows": rows,
        "agents": [{"id": "agent:" + key, "name": key.title() + " owner", "ownership": ownership}
                   for key in ["alpha", "beta"]],
        "coverage": {"automations": {"status": "snapshot"}},
    }
    data["services"] = [
        {"id": "service:" + key, "name": label, "status": "running", "pid": 123,
         "workdir": "/private/" + key, "startedAt": "2026-12-07T04:00:00Z",
         "codeLocalAt": 1796601600, "codeGitAt": 1796601600,
         **({"ownership": {"category": category, "subcategory": "PLATFORM"}} if category else {}),
         "repository": {"name": "example/" + key, "url": "https://github.com/example/" + key}}
        for key, label, category in [("zulu", "Zulu service", "PAL"), ("alpha", "Alpha service", "PAL"),
                                     ("garden", "Garden service", "GOZ"), ("unknown", "Unmapped service", None)]
    ]
    try:
        async with async_playwright() as pw:
            browser = await pw.chromium.launch()
            page = await browser.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            await page.route("**/operations/api/inventory*", lambda route: route.fulfill(json=data))
            await page.goto(url + "/#list?tab=workflows")
            groups = page.locator("[data-workflow-group]")
            records = page.locator(".workflow-record")
            await expect(groups).to_have_count(4)
            await expect(records).to_have_count(5)
            assert await page.locator('#head [data-column-key]').evaluate_all("nodes => nodes.map(n => n.dataset.columnKey)") == ["name", "category", "subcategory", "runsVia", "trigger", "status", "indexSync", "lastRun"]
            await expect(records.first.locator('td')).to_have_count(8)
            await expect(records.first.locator('td').first).to_have_attribute("data-label", "Projects")
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(0)
            await expect(groups.first.locator('th')).to_have_attribute("colspan", "8")
            report = page.locator(".workflow-record").filter(has_text="Beta project").locator('td[data-label="Last run evidence"]')
            await expect(report).to_have_text("7 Dec 2026, 9:00 am SGT")
            await expect(report).to_contain_text("SGT")
            missing = page.locator(".workflow-record").filter(has_text="Zulu project").locator('td[data-label="Last run evidence"]')
            await expect(missing).to_have_text("No history")
            assert "Unknown" not in await missing.inner_text()
            inactive = page.locator(".workflow-record").filter(has_text="Alpha project").locator('td[data-label="Last run evidence"]')
            await expect(inactive).to_have_text("No history")
            await expect(report.locator("span")).to_have_attribute("title", "Succeeded · Latest saved job update.")

            await expect(page.locator('.workflow-record td[data-label="Runs via"]')).to_have_count(5)
            await expect(page.locator('.workflow-record').filter(has_text="Beta project").locator('td[data-label="Runs via"]')).to_have_text("On demand")
            await page.locator('#head [data-column-key="runsVia"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="Zo", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(records).to_have_count(2)
            await page.reload()
            await expect(records).to_have_count(2)
            assert set(await page.locator('.workflow-record td[data-label="Runs via"]').all_text_contents()) == {"Zo"}
            await page.goto(url + "/#list?tab=workflows")
            await expect(records).to_have_count(5)
            await expect(page.locator("#workflow-sync-summary")).to_contain_text("1 of 5 workflows")
            await expect(page.locator('.workflow-record td[data-label="zo-workflows sync"]')).to_have_count(5)
            await page.locator('#head [data-column-key="indexSync"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="Out of sync", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(records).to_have_count(1)
            await page.reload()
            await expect(records).to_have_count(1)
            await expect(page.locator('.workflow-record td[data-label="zo-workflows sync"]')).to_have_text("Out of sync")
            await expect(page.locator("#workflow-sync-summary")).to_contain_text("1 of 5 workflows")
            await page.locator('[data-index-sync="out-of-sync"]').click()
            await expect(page.locator("#detail")).to_contain_text("Index comparison reason.")
            await expect(page.locator("#detail")).to_contain_text("Recipe backups and GitHub publication are not verified.")
            await page.locator("#detail").evaluate("e => e.close()")
            await page.goto(url + "/#list?tab=databases")
            await expect(page.locator("#workflow-index-note")).to_be_hidden()
            await page.goto(url + "/#list?tab=workflows")
            await expect(records).to_have_count(5)
            await expect(page.locator("#workflow-index-note")).to_be_visible()
            alpha = page.locator('[data-workflow-group="agent:alpha"]')
            await expect(alpha).to_contain_text("2 workflows")
            await expect(alpha.locator(".database-ownership")).to_have_text("PAL / WORKFLOW")
            await expect(alpha.locator(".database-group-summary")).to_have_count(1)
            await alpha.locator("[data-workflow-group-toggle]").click()
            await expect(alpha.locator("button[data-workflow-group-toggle]")).to_have_attribute("aria-expanded", "false")
            await expect(page.locator(".workflow-record:visible")).to_have_count(3)
            await page.locator("#refresh").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(3)

            await page.locator("#search").fill("Beta project")
            await expect(groups).to_have_count(1)
            await expect(page.locator(".workflow-record:visible")).to_have_count(0)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(1)
            await page.locator("#search").fill("")
            await alpha.locator("[data-workflow-group-toggle]").click()

            await page.locator("#workflow-order").select_option("all")
            await expect(groups).to_have_count(0)
            assert await page.locator('#head [data-column-key]').evaluate_all("nodes => nodes.map(n => n.dataset.columnKey)") == ["name", "category", "subcategory", "owner", "runsVia", "trigger", "status", "indexSync", "lastRun"]
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(5)
            await expect(records.first.locator('td')).to_have_count(9)
            await expect(page.locator(".workflow-record:visible")).to_have_count(5)
            await expect(page.locator("#workflow-groups-toggle")).to_be_hidden()
            names = await page.locator('.workflow-record td[data-label="Projects"] button').all_text_contents()
            assert names == sorted(names), names
            await page.locator("#workflow-order").select_option("grouped")
            await expect(page.locator(".workflow-record:visible")).to_have_count(3)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(5)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(0)
            await page.locator("#workflow-groups-toggle").click()

            for width in [320, 390, 1440]:
                await page.set_viewport_size({"width": width, "height": 1000})
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                await expect(records.first.locator('td').first).to_have_attribute("data-label", "Projects")
                await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(0)
                await expect(page.locator("#workflow-order")).to_be_visible()
                await expect(page.locator("#workflow-groups-toggle")).to_be_visible()
                select_style = await page.locator("#workflow-order").evaluate("""element => {
                    const style = getComputedStyle(element);
                    return {appearance: style.appearance, arrow: style.backgroundImage,
                        padding: style.paddingRight, width: element.getBoundingClientRect().width,
                        requiredWidth: (() => {
                            const context = document.createElement('canvas').getContext('2d');
                            context.font = style.font;
                            return context.measureText(element.selectedOptions[0].textContent).width +
                                parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 2;
                        })()};
                }""")
                assert select_style["appearance"] == "none"
                assert "data:image/svg+xml" in select_style["arrow"]
                assert select_style["padding"] == "36px"
                assert select_style["width"] >= select_style["requiredWidth"] - 1
                if width < 600:
                    assert (await alpha.locator("[data-workflow-group-toggle]").bounding_box())["height"] >= 44
                    heading = alpha.locator("th")
                    assert await heading.evaluate("e => getComputedStyle(e).borderTopWidth") == "1px"
                    assert await heading.evaluate("e => getComputedStyle(e).padding") == "10px 12px"
                    assert await alpha.locator(".workflow-owner").evaluate("e => getComputedStyle(e).fontSize") == "17px"
                    assert await alpha.locator(".database-group-count").evaluate("e => getComputedStyle(e).borderTopWidth") == "1px"
                    assert await alpha.locator(".database-group-total").evaluate("e => getComputedStyle(e).flexDirection") == "row"
                    owner_box = await alpha.locator(".workflow-owner").bounding_box()
                    collapse_box = await alpha.locator("[data-workflow-group-toggle]").bounding_box()
                    legend_box = await alpha.locator(".database-ownership").bounding_box()
                    count_box = await alpha.locator(".database-group-count").bounding_box()
                    assert abs(owner_box["x"] - legend_box["x"]) < 2
                    assert legend_box["y"] >= owner_box["y"] + owner_box["height"]
                    assert owner_box["x"] + owner_box["width"] <= count_box["x"]
                    assert abs(count_box["y"] + count_box["height"] / 2 - collapse_box["y"] - collapse_box["height"] / 2) < 2
                    assert count_box["x"] + count_box["width"] <= collapse_box["x"]
                    assert collapse_box["width"] == 44
                    assert (await heading.bounding_box())["height"] <= 95
                    await expect(alpha.locator("[data-workflow-group-toggle]")).to_have_attribute("aria-label", "Collapse Alpha owner workflows")
            await page.locator("#workflow-order").select_option("all")
            assert "wfOrder=all" in page.url
            await page.reload()
            await expect(page.locator("#workflow-order")).to_have_value("all")
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(5)
            await expect(page.locator(".workflow-record:visible")).to_have_count(5)
            await page.locator("#tabs [data-tab=databases]").click()
            await expect(page.locator("#workflow-tools")).to_be_hidden()
            await page.locator("#tabs [data-tab=workflows]").click()
            await expect(page.locator("#workflow-order")).to_have_value("all")

            await page.locator('#head [data-column-key="owner"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="Alpha owner", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(records).to_have_count(2)
            await page.locator("#workflow-order").select_option("grouped")
            await expect(groups).to_have_count(1)
            await expect(page.locator('#head [data-column-key="owner"]')).to_have_count(0)
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(0)
            await page.locator("#search").fill("no matching workflow")
            await expect(groups).to_have_count(0)
            await expect(page.locator("#workflow-groups-toggle")).to_be_disabled()
            await expect(page.locator("#rows")).to_contain_text("No matching records")
            await page.goto(url + "/#list?tab=workflows&wfOrder=all")
            await expect(page.locator('.workflow-record td[data-label="Status"] .workflow-status').filter(has_text=re.compile("^Not active$"))).to_have_count(2)
            await expect(page.locator('.workflow-record td[data-label="Status"] .workflow-status').filter(has_text=re.compile("^Active$"))).to_have_count(3)
            zulu = page.locator(".workflow-record").filter(has_text="Zulu project")
            await zulu.locator('[data-label="Projects"] button').click()
            await expect(page.locator("#detail")).to_contain_text("Active")
            assert await page.locator("#detail").get_by_text("enabled", exact=True).count() == 0
            await page.locator("#detail").evaluate("e => e.close()")
            await page.locator('#head [data-column-key="status"]').click()
            await expect(page.locator("#column-menu").get_by_role("checkbox")).to_have_count(2)
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="Not active", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(records).to_have_count(2)
            await page.reload()
            await expect(records).to_have_count(2)
            saved_sync = quote(json.dumps({"filters": {"indexSync": ["Index in sync"]}}))
            await page.goto(url + "/#list?tab=workflows&columns=" + saved_sync)
            await expect(records).to_have_count(1)
            await expect(page.locator('.workflow-record td[data-label="zo-workflows sync"]')).to_have_text("In sync")
            for old_status, count in [("enabled", 3), ("active", 3), ("registered-not-active", 2), ("paused", 2)]:
                saved = quote(json.dumps({"filters": {"status": [old_status]}}))
                await page.goto(url + "/#list?tab=workflows&wfOrder=all&columns=" + saved)
                await expect(records).to_have_count(count)
            rows[3]["ownership"] = {"category": "SYSTEM", "subcategory": "RUNTIME", "status": "confirmed"}
            rows[4].pop("ownership")
            await page.goto(url + "/#list?tab=workflows&wfOrder=category")
            await page.reload()
            await expect(page.locator("#workflow-order")).to_have_value("category")
            await expect(groups).to_have_count(3)
            assert await groups.locator(".workflow-owner").all_text_contents() == ["Ownership pending", "PAL", "SYSTEM"]
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(5)
            await expect(groups.first.locator("th")).to_have_attribute("colspan", "9")
            pal = page.locator('[data-workflow-group="category:PAL"]')
            await expect(pal).to_contain_text("3 workflows")
            await expect(pal.locator(".database-ownership")).to_have_count(0)
            await pal.locator("[data-workflow-group-toggle]").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(2)
            await page.locator("#refresh").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(2)
            await page.locator("#workflow-order").select_option("grouped")
            await expect(page.locator('.workflow-record td[data-label="Owner"]')).to_have_count(0)
            await page.locator("#workflow-order").select_option("category")
            await expect(page.locator(".workflow-record:visible")).to_have_count(2)
            await page.locator("#search").fill("Zulu project")
            await expect(groups).to_have_count(1)
            await expect(pal).to_contain_text("1 workflow")
            await expect(page.locator(".workflow-record:visible")).to_have_count(0)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(1)
            assert "wfOrder=category" in page.url
            await page.reload()
            await expect(page.locator("#workflow-order")).to_have_value("category")
            await expect(page.locator("#search")).to_have_value("Zulu project")
            await expect(records).to_have_count(1)
            await page.locator("#search").fill("")
            await expect(records).to_have_count(5)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(0)
            await page.locator("#workflow-groups-toggle").click()
            await expect(page.locator(".workflow-record:visible")).to_have_count(5)
            await page.locator('#head [data-column-key="owner"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="Alpha owner", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(groups).to_have_count(1)
            await expect(pal).to_contain_text("2 workflows")
            await page.goto(url + "/#list?tab=workflows&wfOrder=category")
            await expect(groups).to_have_count(3)
            for width in [320, 390, 1440]:
                await page.set_viewport_size({"width": width, "height": 1000})
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                await expect(page.locator("#workflow-order")).to_be_visible()
                assert (await pal.locator("[data-workflow-group-toggle]").bounding_box())["height"] >= 44
                if width < 600:
                    for group in await groups.all():
                        boxes = [await group.locator(selector).bounding_box() for selector in
                                 [".workflow-owner", ".database-group-count", "[data-workflow-group-toggle]"]]
                        centers = [box["y"] + box["height"] / 2 for box in boxes]
                        assert max(centers) - min(centers) < 2
                await page.screenshot(path=str(root / "_scratch" / f"workflow-category-{width}.png"), full_page=True)
            await page.locator("#search").fill("no matching workflow")
            await expect(groups).to_have_count(0)
            await expect(page.locator("#workflow-groups-toggle")).to_be_disabled()
            await expect(page.locator("#rows")).to_contain_text("No matching records")
            rows[3]["ownership"] = ownership
            rows[4]["ownership"] = ownership
            durik = {"id": "workflow:security-review", "name": "Security Review", "owner": "agent:durik",
                     "type": "registered", "trigger": "on demand", "status": "on-demand", "runsVia": "On demand",
                     "declaredStatus": "registered-not-active", "ownership": ownership,
                     "lastRun": {"status": "History unavailable", "lastAt": None,
                                 "limitation": "No run history is connected for this workflow."}}
            data["workflows"].append(durik)
            data["agents"].append({"id": "agent:durik", "name": "Durik", "ownership": ownership})
            await page.goto(url + "/#list?tab=workflows&wfOrder=all")
            await page.reload()
            await expect(page.locator('#head [data-column-key="status"]')).to_contain_text("Status")
            manual = page.locator(".workflow-record").filter(has_text="Security Review")
            await expect(manual.locator('td[data-label="Status"]')).to_have_text("On demand")
            for width in [320, 390, 1440]:
                await page.set_viewport_size({"width": width, "height": 1000})
                status_styles = await page.locator('.workflow-status').evaluate_all("""nodes => nodes.map(node => {
                    const style = getComputedStyle(node), dot = getComputedStyle(node, '::before');
                    return {label:node.textContent, font:style.fontSize, weight:style.fontWeight,
                        border:style.borderWidth, padding:style.padding, color:style.color,
                        dot:dot.width, dotColor:dot.backgroundColor, wrap:style.whiteSpace,
                        fits:node.getBoundingClientRect().width <= node.parentElement.getBoundingClientRect().width};
                })""")
                assert {item['label'] for item in status_styles} == {'Active', 'Not active', 'On demand'}
                assert len({item['color'] for item in status_styles}) == 3
                for item in status_styles:
                    assert (item['font'], item['weight'], item['border'], item['padding'], item['dot'], item['wrap']) == ('12px', '500', '0px', '0px', '6px', 'nowrap'), item
                    assert item['color'] == item['dotColor'] and item['fits'], item
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await expect(manual.locator('td[data-label="Last run evidence"]')).to_have_text("No history")
            await manual.locator('[data-label="Projects"] button').click()
            await expect(page.locator("#detail")).to_contain_text("On demand")
            await page.locator("#detail").evaluate("e => e.close()")
            await page.locator('#head [data-column-key="status"]').click()
            await expect(page.locator("#column-menu").get_by_role("checkbox")).to_have_count(3)
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="On demand", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(records).to_have_count(1)
            await page.reload()
            await expect(records).to_have_count(1)
            await expect(page.locator('.workflow-record td[data-label="Status"]')).to_have_text("On demand")
            # Every source uses only a date or No history, with source results retained in details.
            cases = ["Review recorded", "Learning candidate recorded", "Health check recorded",
                     "Check completed", "Completed", "saved output", "Failed", "Source unavailable",
                     "No learning records", "No saved reviews", "No job reports", "no saved outputs"]
            data["workflows"] = [dict(durik, id="workflow:case-" + str(i), name="Evidence case " + str(i),
                lastRun={"status": source, "lastAt": "2026-12-07T01:00:00Z" if i < 8 else None,
                         "limitation": "Saved activity can include manual runs."})
                for i, source in enumerate(cases)]
            data["workflows"].append(dict(durik, id="workflow:bad-date", name="Invalid date",
                lastRun={"status": "Succeeded", "lastAt": "invalid"}))
            await page.goto(url + "/#list?tab=workflows&wfOrder=all")
            await page.reload()
            for i, source in enumerate(cases):
                record = page.locator(".workflow-record").filter(has=page.get_by_role("button", name="Evidence case " + str(i), exact=True))
                cell = record.locator('td[data-label="Last run evidence"]')
                await expect(cell).to_have_text("7 Dec 2026, 9:00 am SGT" if i < 8 else "No history")
                await expect(cell.locator("small")).to_have_count(0)
                await record.locator('[data-label="Projects"] button').click()
                await expect(page.locator("#detail")).to_contain_text(source)
                await expect(page.locator("#detail")).to_contain_text("Saved activity can include manual runs.")
                await page.locator("#detail").evaluate("e => e.close()")
            invalid = page.locator(".workflow-record").filter(has_text="Invalid date").locator('td[data-label="Last run evidence"]')
            await expect(invalid).to_have_text("No history")
            for width in [320, 390, 1440]:
                await page.set_viewport_size({"width": width, "height": 1000})
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            await page.goto(url + "/#list?tab=services")
            service_groups = page.locator("[data-service-group]")
            service_records = page.locator(".service-record")
            await expect(page.locator("#service-order")).to_have_value("all")
            await expect(service_records).to_have_count(4)
            await expect(service_groups).to_have_count(0)
            await expect(page.locator("#service-groups-toggle")).to_be_hidden()
            await page.locator("#service-order").select_option("category")
            await expect(service_groups).to_have_count(3)
            assert await service_groups.locator(".workflow-owner").all_text_contents() == ["GOZ", "Ownership pending", "PAL"]
            await expect(service_records.first.locator("td")).to_have_count(9)
            await expect(service_groups.first.locator("th")).to_have_attribute("colspan", "9")
            service_pal = page.locator('[data-service-group="PAL"]')
            await expect(service_pal).to_contain_text("2 services")
            assert await service_records.locator('td[data-label="Service"] button').all_text_contents() == [
                "Garden service", "Unmapped service", "Alpha service", "Zulu service"]
            assert await service_records.locator('td[data-label="Git repository"] a').count() == 4
            await service_pal.locator("[data-service-group-toggle]").click()
            await expect(page.locator(".service-record:visible")).to_have_count(2)
            await page.locator("#refresh").click()
            await expect(page.locator(".service-record:visible")).to_have_count(2)
            await page.locator("#service-order").select_option("all")
            await expect(page.locator(".service-record:visible")).to_have_count(4)
            await page.locator("#service-order").select_option("category")
            await expect(page.locator(".service-record:visible")).to_have_count(2)
            await page.locator("#search").fill("Zulu service")
            await expect(service_groups).to_have_count(1)
            await expect(service_pal).to_contain_text("1 service")
            await page.locator("#service-groups-toggle").click()
            await expect(page.locator(".service-record:visible")).to_have_count(1)
            await page.reload()
            await expect(page.locator("#service-order")).to_have_value("category")
            await expect(page.locator("#search")).to_have_value("Zulu service")
            await page.locator("#search").fill("")
            await page.locator("#service-groups-toggle").click()
            await expect(page.locator(".service-record:visible")).to_have_count(0)
            await page.locator("#service-groups-toggle").click()
            await expect(page.locator(".service-record:visible")).to_have_count(4)
            await page.locator('#head [data-column-key="category"]').click()
            await page.locator("#column-menu [data-none]").click()
            await page.locator("#column-menu").get_by_role("checkbox", name="PAL", exact=False).check()
            await page.locator("#column-menu [data-apply]").click()
            await expect(service_groups).to_have_count(1)
            await expect(service_records).to_have_count(2)
            await page.goto(url + "/#list?tab=services&svcOrder=category")
            await expect(service_groups).to_have_count(3)
            for width in [320, 390, 1440]:
                await page.set_viewport_size({"width": width, "height": 1000})
                assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                if width < 600:
                    for group in await service_groups.all():
                        boxes = [await group.locator(selector).bounding_box() for selector in
                                 [".workflow-owner", ".database-group-count", "[data-service-group-toggle]"]]
                        centers = [box["y"] + box["height"] / 2 for box in boxes]
                        assert max(centers) - min(centers) < 2
                        assert boxes[-1]["height"] >= 44
                await page.screenshot(path=str(root / "_scratch" / f"service-category-{width}.png"), full_page=True)
            await page.locator("#search").fill("no matching service")
            await expect(service_groups).to_have_count(0)
            await expect(page.locator("#service-groups-toggle")).to_be_disabled()
            await page.locator("#tabs [data-tab=workflows]").click()
            await expect(page.locator("#service-tools")).to_be_hidden()
            await page.locator("#tabs [data-tab=services]").click()
            await expect(page.locator("#service-order")).to_have_value("category")
            assert not errors, errors
            await browser.close()
            print(json.dumps({"checks": ["index sync column, filter reload, summary and reasons", "owner groups and counts", "individual and all collapse",
                "search/filter integration", "refresh and view-switch state", "global sorting",
                "URL reload", "320/390/1440px layouts", "empty results", "standard Active/Not active table/details/filter labels", "legacy status filter migration"], "pageErrors": errors}))
    finally:
        fixture.terminate()
        fixture.wait(timeout=10)


asyncio.run(main())
