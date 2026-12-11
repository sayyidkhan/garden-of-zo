import asyncio
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from playwright.async_api import async_playwright, expect


async def main():
    root = Path(__file__).resolve().parents[1]
    scratch = root / "_scratch"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="retention-ui-", dir=scratch) as folder:
        env = dict(os.environ, RETENTION_TEST_FILE=str(Path(folder) / "schedule.json"))
        fixture = subprocess.Popen(["bun", "-e", '''
import {createHandler} from "./server.ts";
import {loadConfig} from "./config.ts";
import {createOperationsHandler} from "./operations/handler.ts";
import {createBackupSchedule} from "./operations/backup-schedule.ts";
const routes=process.cwd()+"/../zo-router/private.routes.json";
const schedule=createBackupSchedule(()=>null,process.env.RETENTION_TEST_FILE);
await schedule.save({enabled:true,time:"04:30"});
const operations=createOperationsHandler(loadConfig(routes),[],false,undefined,{start:()=>{throw new Error("No backups in fixture")},status:()=>({running:false})},undefined,schedule);
const page=createHandler(routes);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:req=>new URL(req.url).pathname==="/operations/api/backups/schedule"?operations(req):page(req)});
console.log("http://127.0.0.1:"+server.port);
'''], cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        url = fixture.stdout.readline().strip()
        assert url.startswith("http://"), url
        now = datetime.now(timezone.utc).isoformat()
        data = {"observedAt": now, "stale": False, "databases": [], "issues": [], "apps": [], "agents": [],
                "services": [], "workflows": [], "coverage": {"automations": {"status": "snapshot", "observedAt": now}}}
        try:
            async with async_playwright() as p:
                browser = await p.chromium.launch(headless=True)
                page = await browser.new_page()
                errors = []; backup_posts = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.on("request", lambda r: backup_posts.append(r.url) if r.method == "POST" and "/backups/update" in r.url else None)
                async def inventory(route):
                    response = await page.request.get(url + "/operations/api/backups/schedule")
                    await route.fulfill(json={**data, "backupSchedule": await response.json()})
                await page.route("**/operations/api/inventory*", inventory)
                async def settings():
                    return await (await page.request.get(url + "/operations/api/backups/schedule")).json()
                async def open_policy(width):
                    await page.set_viewport_size({"width": width, "height": 900})
                    await page.goto(url + "/#list?tab=databases")
                    await page.get_by_role("button", name="Backup options", exact=True).click()
                    await page.get_by_role("button", name="Backup policy", exact=True).click()
                    await expect(page.locator("#backup-policy-dialog")).to_be_visible()
                for width, limit in [(1440, 3), (390, 5), (320, 1)]:
                    await open_policy(width)
                    select = page.get_by_role("combobox", name="Copies kept", exact=True)
                    await expect(page.get_by_role("button", name="Save copy limit", exact=True)).to_be_hidden()
                    await select.select_option(str(limit))
                    await page.get_by_role("button", name="Save copy limit", exact=True).click()
                    await expect(page.locator("#backup-limit-feedback")).to_contain_text("Limit saved")
                    await expect(select).to_have_value(str(limit))
                    value = await settings()
                    assert value["enabled"] and value["time"] == "04:30" and value["keepCopies"] == limit, value
                    assert (Path(folder) / "schedule.json").stat().st_mode & 0o777 == 0o600
                    assert await page.locator("#backup-policy-dialog").evaluate("e => e.scrollWidth <= e.clientWidth + 1")
                    await page.locator("#backup-limit-form").screenshot(path=scratch / ("backup-limit-" + str(width) + ".png"))
                    await page.keyboard.press("Escape")
                    await open_policy(width)
                    await expect(select).to_have_value(str(limit))
                    await expect(page.locator("#backup-limit-count")).to_be_hidden()
                    await page.keyboard.press("Escape")
                await open_policy(390)
                await select.select_option("custom")
                await page.get_by_role("spinbutton", name="Copies to keep", exact=True).fill("37")
                await page.get_by_role("button", name="Save copy limit", exact=True).click()
                await expect(page.locator("#backup-limit-feedback")).to_contain_text("Limit saved")
                assert (await settings())["keepCopies"] == 37
                await page.keyboard.press("Escape")
                await open_policy(390)
                await expect(select).to_have_value("37")
                await expect(page.locator("#backup-limit-count")).to_be_hidden()
                await select.select_option("1")
                await page.get_by_role("button", name="Save copy limit", exact=True).click()
                await expect(page.locator("#backup-limit-feedback")).to_contain_text("Limit saved")
                await page.keyboard.press("Escape")
                await page.get_by_role("button", name="Backup options", exact=True).click()
                await page.get_by_role("button", name="Backup schedule", exact=True).click()
                await page.locator("#backup-schedule-time").fill("05:15")
                await page.get_by_role("button", name="Save schedule", exact=True).click()
                await expect(page.locator("#backup-schedule-feedback")).to_have_text("Schedule saved.")
                assert (await settings())["keepCopies"] == 1
                await page.keyboard.press("Escape")
                await open_policy(390)
                await select.select_option("all")
                await expect(page.locator("#backup-limit-count")).to_be_disabled()
                await page.get_by_role("button", name="Save copy limit", exact=True).click()
                await expect(page.locator("#backup-limit-feedback")).to_contain_text("Limit saved")
                value = await settings()
                assert value["keepCopies"] is None and value["time"] == "05:15", value
                await expect(select).to_have_value("all")
                async def fail_save(route):
                    if route.request.method == "POST": await route.fulfill(status=409, json={"error": "Backup is running; try again after it finishes."})
                    else: await route.continue_()
                await page.route("**/operations/api/backups/schedule", fail_save)
                await select.select_option("3")
                await page.get_by_role("button", name="Save copy limit", exact=True).click()
                await expect(page.locator("#backup-limit-feedback")).to_contain_text("Backup is running")
                assert (await settings())["keepCopies"] is None
                assert not errors, errors
                assert not backup_posts, backup_posts
                await browser.close()
                print(json.dumps({"checks": ["Limit persistence at 1440/390/320px", "Keep all disables cleanup", "Limit changes preserve schedule time", "Schedule changes preserve limit", "Private atomic metadata", "Busy save preserves prior limit", "No backup or deletion on save"], "pageErrors": errors}))
        finally:
            fixture.terminate()
            fixture.wait(timeout=10)


asyncio.run(main())
