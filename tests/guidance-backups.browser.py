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
    row.update(archiveName='fixture-backup.zip', fileNames=['AGENTS.md', 'agent-runtime/README.md'],
               cloudVerifiedAt=now, folderId='fixture_folder_id')
    row['records'] = [{'name': name, 'savedAt': now - index * 2 * 86400, 'bytes': 15360, 'files': 2,
                       'localStatus': 'Verified', 'cloudStatus': 'Previously verified' if index else 'Verified',
                       'cloudVerifiedAt': now - index * 27 * 3600, 'cloudId': None if index else 'fixture_guidance_' + str(index),
                       'items': [{'path': 'AGENTS.md', 'bytes': 1024}, {'path': 'agent-runtime/README.md', 'bytes': 256}]}
                      for index, name in enumerate(['fixture-backup.zip', 'older-backup.zip'])]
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
            for width in [1440, 837, 390, 320]:
                await page.set_viewport_size({'width': width, 'height': 900})
                await page.goto(url + '/#list?tab=fileBackups')
                await expect(page.locator('#rows')).to_contain_text('Workspace guidance backup')
                await expect(page.locator('#rows')).to_contain_text('Checked — no changes')
                await expect(page.locator('#rows')).to_contain_text('Saved to Drive')
                options = page.get_by_role('button', name='Backup options', exact=True)
                await expect(page.locator('#backup-files-now')).to_be_hidden()
                await options.click()
                await expect(page.locator('#backup-files-now')).to_be_enabled()
                bounds = await page.locator('#backup-options').bounding_box()
                assert abs(bounds['height'] - 104) < 1
                refresh_box, options_box = await page.locator('#refresh').bounding_box(), await options.bounding_box()
                assert abs(refresh_box['y'] - options_box['y']) < 1
                policy_button = page.get_by_role('button', name='Backup policy', exact=True)
                await policy_button.click()
                policy = page.get_by_role('dialog', name='File backup policy', exact=True)
                await expect(policy).to_be_visible()
                await expect(policy).to_contain_text('Daily 04:45 SGT')
                await expect(policy).to_contain_text('30 changed versions')
                await expect(policy.locator('form')).to_have_count(0)
                await policy.get_by_text('Storage and retention', exact=True).click()
                await expect(policy).to_contain_text('garden_of_zo/file_backups/workspace_guidance/')
                assert await policy.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
                await page.keyboard.press('Escape')
                await expect(options).to_be_focused()
                assert not calls, calls

                await expect(page.locator('#rows [data-label="Schedule"]')).to_have_text(row['schedule'])
                await expect(page.locator('#rows [data-label="Size"]')).to_contain_text('15 KB')
                await expect(page.locator('#rows [data-label="Size"] span')).to_have_attribute('title', '15,360 bytes')
                if width == 1440:
                    await page.get_by_role('button', name='Sort and filter Size', exact=True).click()
                    await expect(page.locator('#column-menu')).to_contain_text('15 KB')
                    await page.keyboard.press('Escape')
                await expect(page.locator('#rows [data-label="Backup"]')).not_to_contain_text('Daily at')
                await expect(page.locator('#rows [data-label="Backup"] .guidance-actions .copy-row')).to_have_count(3)
                await expect(page.locator('.guidance-actions svg')).to_have_count(3)
                await page.get_by_role('link', name='Open ZIP in Drive').focus()
                await expect(page.get_by_role('tooltip')).to_have_text('Open ZIP in Drive')
                await expect(page.locator('#rows [data-label="Actions"]')).to_have_count(0)
                await expect(page.get_by_role('link', name='Open ZIP in Drive')).to_have_attribute('href', 'https://drive.google.com/file/d/fixture_guidance_id/view')
                await page.get_by_role('button', name='View backup records', exact=True).click()
                dialog = page.locator('#guidance-info-dialog')
                await expect(dialog).to_be_visible()
                await expect(dialog).to_contain_text('fixture-backup.zip')
                await expect(dialog.locator('[data-backup-record]')).to_have_count(2)
                await expect(dialog).to_contain_text('older-backup.zip')
                await expect(dialog.get_by_role('link', name='Open ZIP in Drive', exact=True)).to_have_count(1)
                await expect(dialog.locator('[data-backup-record]').nth(1)).to_contain_text('Previously verified')
                await expect(dialog.locator('[data-backup-record]').nth(1)).to_contain_text('Last checked')
                assert 'needs recheck' not in await dialog.inner_text()
                await expect(dialog.get_by_role('link', name='Open backup folder in Drive')).to_have_attribute('href', 'https://drive.google.com/drive/folders/fixture_folder_id')
                await dialog.get_by_role('button', name='View files', exact=False).first.click()
                await expect(dialog.locator('.guidance-file-records').first.locator('tbody tr')).to_have_count(2)
                await expect(dialog.locator('.guidance-file-records').first).to_contain_text('agent-runtime/README.md')
                await expect(dialog.locator('.guidance-file-records').first).to_contain_text('256 B')
                panel = dialog.locator('.guidance-expanded:not([hidden])')
                assert await panel.locator('.guidance-files-panel').evaluate('(e) => e.clientWidth > e.closest("dialog").clientWidth * .75')
                await expect(dialog.get_by_role('button', name='Hide files', exact=False)).to_have_attribute('aria-expanded', 'true')
                await dialog.get_by_role('button', name='Hide files', exact=False).click()
                await expect(panel).to_have_count(0)
                assert await dialog.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
                await page.keyboard.press('Escape')
                await expect(page.get_by_role('button', name='View backup records', exact=True)).to_be_focused()
                assert not calls, calls
                assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                await page.screenshot(path=root / '_scratch' / ('guidance-backups-' + str(width) + '.png'), full_page=True)
            await options.click()
            await page.get_by_role('button', name='Back up now', exact=True).click()
            await expect(page.locator('#backup-files-now')).to_be_disabled()
            await expect(page.get_by_role('button', name='Check backup now', exact=True)).to_be_disabled()
            await expect(page.locator('[data-guidance-feedback]')).to_contain_text('saved to Google Drive', timeout=10000)
            assert calls == ['POST', 'GET'], calls
            await expect(page.locator('#backup-files-now')).to_be_enabled()
            await page.get_by_role('button', name='Check backup now', exact=True).click()
            await expect(page.locator('[data-guidance-feedback]')).to_contain_text('saved to Google Drive', timeout=10000)
            assert calls == ['POST', 'GET', 'POST', 'GET'], calls
            await page.goto(url + '/#list?tab=databases')
            await expect(page.locator('#backup-files-now')).to_be_hidden()
            await page.goto(url + '/#list?tab=fileBackups')
            row.update(status='Needs attention', error='Google Drive copy needs a retry. Your verified local ZIP is kept.', cloudId=None)
            await page.reload()
            await expect(page.locator('#rows')).to_contain_text('Needs attention')
            await expect(page.locator('#rows')).to_contain_text('local ZIP is kept')
            await expect(page.get_by_role('link', name='Open ZIP in Drive')).to_have_count(0)
            await page.route('**/operations/api/guidance-backup', lambda route: route.fulfill(status=405, content_type='text/plain', body='Method not allowed'))
            await options.click()
            await page.get_by_role('button', name='Back up now', exact=True).click()
            await expect(page.locator('[data-guidance-feedback]')).to_contain_text('HTTP 405')
            await expect(page.locator('[data-guidance-feedback]')).not_to_contain_text('Unexpected token')
            await expect(page.locator('#backup-files-now')).to_be_enabled()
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
