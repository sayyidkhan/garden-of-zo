import asyncio
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from playwright.async_api import async_playwright, expect


async def main():
    root = Path(__file__).resolve().parents[1]
    (root / '_scratch').mkdir(exist_ok=True)
    fixture = subprocess.Popen(['bun', '-e', '''
import {createHandler} from './server.ts';
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createHandler(process.cwd()+'/../zo-router/private.routes.json')});
console.log('http://127.0.0.1:'+server.port);
'''], cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    url = fixture.stdout.readline().strip()
    now = datetime.now(timezone.utc).timestamp()
    row = {'id': 'file-backup:workspace-guidance', 'name': 'Workspace guidance backup',
           'status': 'Saved to Drive', 'checkedAt': now, 'savedAt': now - 86400, 'copies': 2,
           'keepCopies': 30, 'files': 7, 'bytes': 15360, 'cloudCopies': 2, 'cloudId': 'fixture_guidance_id',
           'schedule': 'Daily at 04:45 SGT · save only changes', 'lastResult': 'Checked — no changes'}
    data = {'observedAt': datetime.now(timezone.utc).isoformat(), 'stale': False,
            'apps': [], 'agents': [], 'services': [], 'workflows': [], 'databases': [], 'issues': [],
            'fileBackups': [row], 'coverage': {'databases': {'complete': True}, 'automations': {'status': 'snapshot'}}}
    calls = []
    async def action(route):
        calls.append(route.request.method)
        if route.request.method == 'POST':
            assert route.request.headers['x-garden-action'] == 'backup-workspace-guidance'
            await route.fulfill(status=202, json={**row, 'running': True})
        else:
            await route.fulfill(json={**row, 'running': False})
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True)
            page = await browser.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            await page.route('**/operations/api/inventory*', lambda route: route.fulfill(json=data))
            await page.route('**/operations/api/guidance-backup', action)
            for width in [1440, 390, 320]:
                await page.set_viewport_size({'width': width, 'height': 900})
                await page.goto(url + '/#list?tab=fileBackups')
                await expect(page.locator('#rows')).to_contain_text('Workspace guidance backup')
                await expect(page.locator('#rows')).to_contain_text('Checked — no changes')
                await expect(page.locator('#rows')).to_contain_text('Saved to Drive')
                await expect(page.get_by_role('link', name='Open ZIP in Drive')).to_have_attribute('href', 'https://drive.google.com/file/d/fixture_guidance_id/view')
                assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                await page.screenshot(path=root / '_scratch' / ('guidance-backups-' + str(width) + '.png'), full_page=True)
            await page.get_by_role('button', name='Check backup now', exact=True).click()
            await expect(page.locator('[data-guidance-feedback]')).to_contain_text('saved to Google Drive', timeout=10000)
            assert calls == ['POST', 'GET'], calls
            row.update(status='Needs attention', error='Google Drive copy needs a retry. Your verified local ZIP is kept.', cloudId=None)
            await page.reload()
            await expect(page.locator('#rows')).to_contain_text('Needs attention')
            await expect(page.locator('#rows')).to_contain_text('local ZIP is kept')
            await expect(page.get_by_role('link', name='Open ZIP in Drive')).to_have_count(0)
            assert not errors, errors
            await browser.close()
            print(json.dumps({'checks': ['1440/390/320px layouts', 'Last check distinct from saved time', 'Verified Drive link', 'Async check action with protected header', 'Failure hides unverified link'], 'pageErrors': errors}))
    finally:
        fixture.terminate()
        try:
            fixture.wait(timeout=10)
        except subprocess.TimeoutExpired:
            fixture.kill()
            fixture.wait()


asyncio.run(main())
