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
            report = page.locator(".workflow-record").filter(has_text="Beta project").locator('td[data-label="Last run evidence"]')
            await expect(report).to_contain_text("Succeeded")
            await expect(report).to_contain_text("SGT")
            missing = page.locator(".workflow-record").filter(has_text="Zulu project").locator('td[data-label="Last run evidence"]')
            await expect(missing).to_contain_text("History unavailable")
            await expect(missing).to_contain_text("Zo does not expose")
            assert "Unknown" not in await missing.inner_text()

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
                    assert await heading.evaluate("e => getComputedStyle(e).borderTopWidth") == "2px"
                    assert await heading.evaluate("e => getComputedStyle(e).padding") == "8px 12px 12px"
                    assert await alpha.locator(".workflow-owner").evaluate("e => getComputedStyle(e).fontSize") == "17px"
                    assert await alpha.locator(".database-group-count").evaluate("e => getComputedStyle(e).borderTopWidth") == "1px"
                    owner_box = await alpha.locator(".workflow-owner").bounding_box()
                    collapse_box = await alpha.locator("[data-workflow-group-toggle]").bounding_box()
                    legend_box = await alpha.locator(".database-ownership").bounding_box()
                    count_box = await alpha.locator(".database-group-count").bounding_box()
                    assert abs(owner_box["y"] - collapse_box["y"]) < 2
                    assert legend_box["y"] >= owner_box["y"] + owner_box["height"]
                    assert count_box["y"] >= legend_box["y"] + legend_box["height"]
            await page.locator("#workflow-order").select_option("all")
            assert "wfOrder=all" in page.url
            await page.reload()
            await expect(page.locator("#workflow-order")).to_have_value("all")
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
            await page.locator("#search").fill("no matching workflow")
            await expect(groups).to_have_count(0)
            await expect(page.locator("#workflow-groups-toggle")).to_be_disabled()
            await expect(page.locator("#rows")).to_contain_text("No matching records")
            await page.goto(url + "/#list?tab=workflows&wfOrder=all")
            await expect(page.locator('.workflow-record td[data-label="Status"] .badge').filter(has_text=re.compile("^Not active$"))).to_have_count(2)
            await expect(page.locator('.workflow-record td[data-label="Status"] .badge').filter(has_text=re.compile("^Active$"))).to_have_count(3)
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
            for old_status, count in [("enabled", 3), ("active", 3), ("registered-not-active", 2), ("paused", 2)]:
                saved = quote(json.dumps({"filters": {"status": [old_status]}}))
                await page.goto(url + "/#list?tab=workflows&wfOrder=all&columns=" + saved)
                await expect(records).to_have_count(count)
            durik = {"id": "workflow:security-review", "name": "Security Review", "owner": "agent:durik",
                     "type": "registered", "trigger": "on demand", "status": "on-demand",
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
            await expect(manual.locator('td[data-label="Last run evidence"]')).to_contain_text("History unavailable")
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
            assert not errors, errors
            await browser.close()
            print(json.dumps({"checks": ["owner groups and counts", "individual and all collapse",
                "search/filter integration", "refresh and view-switch state", "global sorting",
                "URL reload", "320/390/1440px layouts", "empty results", "standard Active/Not active table/details/filter labels", "legacy status filter migration"], "pageErrors": errors}))
    finally:
        fixture.terminate()
        fixture.wait(timeout=10)


asyncio.run(main())
