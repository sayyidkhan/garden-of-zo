import asyncio
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from playwright.async_api import async_playwright, expect


async def main():
    root = Path(__file__).resolve().parents[1]
    fixture = subprocess.Popen(['bun', '-e', '''
import {createHandler} from './server.ts';
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createHandler(process.cwd()+'/../zo-router/private.routes.json')});
console.log('http://127.0.0.1:'+server.port);
'''], cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    url = fixture.stdout.readline().strip()
    now = datetime.now(timezone.utc).timestamp()
    row = {'id': 'database:/fixture/data.sqlite', 'path': '/fixture/data.sqlite', 'name': 'data.sqlite',
           'owner': 'app:fixture', 'engine': 'SQLite', 'category': 'application', 'bytes': 1024,
           'backup': {'status': 'snapshot found', 'lastAt': now, 'path': '/fixture/copy.sqlite', 'verification': 'SHA-256 checked'},
           'backupCopies': [{'id': 'database:/fixture/copy.sqlite', 'path': '/fixture/copy.sqlite', 'bytes': 1024, 'retentionKind': 'ordinary'},
                            {'id': 'database:/fixture/recovery.sqlite', 'path': '/fixture/recovery.sqlite', 'bytes': 1024, 'retentionKind': 'retained'}],
           'cloudBackup': {'matched': True, 'status': 'verified', 'verifiedAt': now,
                           'copies': [{'id': 'fixture_cloud_id', 'name': '2026_12_03_000000_utc.sqlite', 'bytes': 1024}]}}
    data = {'observedAt': datetime.now(timezone.utc).isoformat(), 'stale': False, 'databases': [row],
            'apps': [{'id': 'app:fixture', 'name': 'Fixture'}], 'agents': [], 'services': [], 'workflows': [], 'issues': [],
            'coverage': {'databases': {'complete': True}, 'automations': {'status': 'snapshot'}},
            'backupSchedule': {'enabled': True, 'time': '04:30', 'keepCopies': 1},
            'cloudBackup': {'enabled': True, 'account': 'backup@example.test'}}
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True)
            page = await browser.new_page()
            errors = []; writes = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('request', lambda req: writes.append(req.url) if req.method == 'POST' else None)
            await page.route('**/operations/api/inventory*', lambda route: route.fulfill(json=data))
            for width in [1440, 390, 320]:
                await page.set_viewport_size({'width': width, 'height': 900})
                await page.goto(url + '/#list?tab=databases')
                await expect(page.locator('#rows .backup-location-tag')).to_have_text('Local + Cloud')
                await expect(page.locator('#rows [data-field="backupCount"] [data-local-copy-count]')).to_have_text('1')
                await expect(page.locator('#rows [data-field="backupCount"] [data-cloud-copy-count]')).to_have_text('1')
                await expect(page.locator('#rows [data-retained-copy-count]')).to_contain_text('1 retained recovery copy')
                assert await page.locator('#rows [data-field="backupOverview"] .backup-location-tag').count() == 0
                await page.get_by_role('button', name='View local and cloud copies for data.sqlite', exact=True).click()
                dialog = page.locator('#backup-dialog')
                await expect(dialog.locator('.backup-location-tag')).to_have_text('Local + Cloud')
                await expect(dialog.locator('.database-copy-list')).to_contain_text('Retained recovery copy')
                await expect(dialog.get_by_role('link', name='2026_12_03_000000_utc.sqlite', exact=True)).to_have_attribute('href', 'https://drive.google.com/file/d/fixture_cloud_id/view')
                assert await dialog.evaluate('(e)=>e.scrollWidth<=e.clientWidth+1')
                await dialog.screenshot(path=root / '_scratch' / ('cloud-backup-details-' + str(width) + '.png'))
                await page.keyboard.press('Escape')
                await page.get_by_role("button", name="Backup options", exact=True).click()
                await page.get_by_role('button', name='Backup policy', exact=True).click()
                await expect(page.locator('#backup-policy-storage')).to_have_text('Local + Google Drive')
                await expect(page.locator('#backup-policy-cloud')).to_contain_text('garden_of_zo/database_backups')
                assert await page.locator('#backup-policy-dialog').evaluate('(e)=>e.scrollWidth<=e.clientWidth+1')
                await page.keyboard.press('Escape')
            row['cloudBackup'].update(matched=False, status='failed', error='Drive upload needs a retry')
            await page.reload()
            await expect(page.locator('#rows .backup-location-tag')).to_have_text('Local only')
            await expect(page.locator('#rows [data-cloud-copy-count]')).to_have_text('1')
            assert not writes and not errors, (writes, errors)
            await browser.close()
            print(json.dumps({'checks': ['Matching copies tagged Local + Cloud', 'Failed upload tagged Local only',
                'Private cloud file link', 'Shared policy settings', '1440/390/320px layout', 'No writes'], 'pageErrors': errors}))
    finally:
        fixture.terminate()
        fixture.wait(timeout=10)


asyncio.run(main())
