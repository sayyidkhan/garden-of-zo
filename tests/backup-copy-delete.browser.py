import asyncio
import hashlib
import json
import os
import sqlite3
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from playwright.async_api import async_playwright, expect


async def main():
    root = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix='copy-delete-ui-', dir=root / '_scratch') as directory:
        folder = Path(directory)
        source = folder / 'live.sqlite'
        with sqlite3.connect(source) as db: db.execute('CREATE TABLE example (id INTEGER)')
        original = source.read_bytes()
        copies = []
        key = hashlib.sha256(str(source).encode()).hexdigest()[:16]
        for number in [1, 2]:
            copy = folder / 'backups' / f'2026010{number}T000000Z' / key / source.name
            copy.parent.mkdir(parents=True)
            copy.write_bytes(original)
            copies.append(copy)
        evidence = {str(source): {'path': str(copies[-1]), 'lastAt': copies[-1].stat().st_mtime,
            'sha256': hashlib.sha256(original).hexdigest(), 'verification': 'SHA-256 checked'}}
        (folder / 'evidence.json').write_text(json.dumps(evidence))
        record = {'id': 'database:' + str(source), 'name': source.name, 'path': str(source), 'engine': 'SQLite',
            'category': 'application', 'owner': 'app:fixture', 'bytes': len(original), 'walBytes': 0,
            'ownership': {'category': 'GOZ', 'subcategory': 'APP'}, 'backupCopies': [
                {'id': 'database:' + str(path), 'path': str(path), 'bytes': len(original), 'modifiedAt': path.stat().st_mtime,
                 'deletion': {'available': True}, 'createdBy': 'Garden', 'association': 'Recorded source'} for path in copies]}
        now = datetime.now(timezone.utc).isoformat()
        data = {'observedAt': now, 'stale': False, 'databases': [record], 'issues': [],
            'services': [], 'agents': [], 'workflows': [], 'apps': [{'id': 'app:fixture', 'name': 'Fixture'}],
            'coverage': {'databases': {'complete': True}, 'automations': {'status': 'snapshot', 'observedAt': now}},
            'backupSchedule': {'enabled': False, 'time': '04:30', 'keepCopies': 1}}
        (folder / 'fixture.json').write_text(json.dumps(data))
        env = dict(os.environ, COPY_DELETE_TEST_ROOT=str(folder))
        fixture = subprocess.Popen(['bun', '-e', '''
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createHandler} from './server.ts';
import {loadConfig} from './config.ts';
import {createOperationsHandler} from './operations/handler.ts';
import {createBackupCopyDelete,BackupCopyDeleteError} from './operations/backup-copy-delete.ts';
import {createBackupSchedule} from './operations/backup-schedule.ts';
const root=process.env.COPY_DELETE_TEST_ROOT;
const template=JSON.parse(await readFile(root+'/fixture.json','utf8'));
async function collect(){
 const data=structuredClone(template);
 for(const row of data.databases){
  row.backupCopies=(await Promise.all(row.backupCopies.map(async copy=>await Bun.file(copy.path).exists()?{...copy,modifiedAt:(await Bun.file(copy.path).stat()).mtimeMs/1000}:null))).filter(Boolean);
  const evidence=JSON.parse(await readFile(root+'/evidence.json','utf8'));
  const entry=evidence[row.path];row.backup=entry&&await Bun.file(entry.path).exists()?{status:'snapshot found',...entry}:{status:'unknown'};
 }
 return data;
}
async function execute(inventory,databaseId,copyId,fingerprint){
 const input=root+'/request-'+randomUUID()+'.json';await writeFile(input,JSON.stringify(inventory),{mode:0o600});
 const code="import backup_copy_delete as d; from pathlib import Path; import os; r=Path(os.environ['COPY_DELETE_TEST_ROOT']); d.backups.BACKUPS=r/'backups'; d.backups.EVIDENCE=r/'evidence.json'; d.main()";
 const args=['python3','-c',code,'--inventory',input,'--database',databaseId,'--copy',copyId];if(fingerprint)args.push('--fingerprint',fingerprint);
 try{const child=Bun.spawn(args,{env:{PATH:'/usr/local/bin:/usr/bin:/bin',PYTHONPATH:process.cwd()+'/operations',PYTHONDONTWRITEBYTECODE:'1',COPY_DELETE_TEST_ROOT:root},stdout:'pipe',stderr:'pipe'});const [text,status]=await Promise.all([new Response(child.stdout).text(),child.exited]);const result=JSON.parse(text);if(status!==0||result.error)throw new BackupCopyDeleteError(result.error||'Delete failed');return result;}
 finally{await unlink(input).catch(()=>{});}
}
const manager=createBackupCopyDelete(collect,execute,Date.now,()=>({available:true}));
const routes=process.cwd()+'/../zo-router/private.routes.json';
const operations=createOperationsHandler(loadConfig(routes),[],false,undefined,{start:()=>{throw new Error('No backup work in deletion fixture')},status:()=>({running:false})},undefined,createBackupSchedule(()=>null,root+'/schedule.json'),manager);
const page=createHandler(routes);
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async request=>{
 const path=new URL(request.url).pathname;
 if(path==='/operations/api/inventory')return Response.json(await collect());
 return path==='/operations/api/backups/delete'?operations(request):page(request);
}});
console.log('http://127.0.0.1:'+server.port);
'''], cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        url = fixture.stdout.readline().strip()
        assert url.startswith('http://'), url
        try:
            async with async_playwright() as p:
                browser = await p.chromium.launch(headless=True)
                page = await browser.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                await page.goto(url + '/#list?tab=databases')
                await page.get_by_role('button', name='View backup details for live.sqlite', exact=True).click()
                details = page.locator('#backup-dialog')
                confirm = page.locator('#backup-copy-delete-dialog')
                async def preview_first():
                    await details.get_by_role('button', name='Delete copy 1', exact=True).click()
                    await expect(confirm.get_by_role('button', name='Delete copy', exact=True)).to_be_enabled()
                await preview_first()
                await expect(confirm).to_contain_text('1 other recorded copy will remain.')
                await confirm.get_by_role('button', name='Cancel', exact=True).click()
                assert all(copy.exists() for copy in copies)
                await preview_first()
                os.utime(copies[0], (copies[0].stat().st_atime, copies[0].stat().st_mtime + 2))
                await confirm.get_by_role('button', name='Delete copy', exact=True).click()
                await expect(page.locator('#backup-copy-delete-feedback')).to_contain_text('saved copies changed')
                assert copies[0].exists()
                await confirm.get_by_role('button', name='Cancel', exact=True).click()
                await preview_first()
                await confirm.get_by_role('button', name='Delete copy', exact=True).click()
                await expect(confirm).to_be_hidden()
                await expect(details.locator('.database-copy-list > li')).to_have_count(1)
                await expect(page.locator('#rows [data-field=backupCount]')).to_have_text('1')
                assert not copies[0].exists() and copies[1].exists()
                assert source.read_bytes() == original
                await preview_first()
                await expect(confirm).to_contain_text('last recorded copy')
                for width in [1440, 390, 320]:
                    await page.set_viewport_size({'width': width, 'height': 900})
                    assert await confirm.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
                    for name in ['Cancel', 'Delete copy']:
                        assert (await confirm.get_by_role('button', name=name, exact=True).bounding_box())['height'] >= 44
                    await confirm.screenshot(path=root / '_scratch' / ('backup-copy-delete-' + str(width) + '.png'))
                await confirm.get_by_role('button', name='Delete copy', exact=True).click()
                await expect(confirm).to_be_hidden()
                await expect(details.locator('.database-copy-list > li')).to_have_count(0)
                await expect(page.locator('#rows [data-field=backupCount]')).to_have_text('0')
                assert not copies[1].exists()
                assert source.read_bytes() == original
                assert not json.loads((folder / 'evidence.json').read_text())
                assert not errors, errors
                await browser.close()
                print(json.dumps({'checks': ['Cancel preserves copies', 'Changed confirmation rejected', 'Old copy deleted; live and newest preserved', 'Modal and table counts refresh', 'Last-copy warning and explicit deletion', 'No live-database changes', '1440/390/320px layout'], 'pageErrors': errors}))
        finally:
            fixture.terminate()
            fixture.wait(timeout=10)


asyncio.run(main())
