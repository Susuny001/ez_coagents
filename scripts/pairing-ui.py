"""Exercise device handoff from the UI using the CLI served by the local build."""
import json,os,subprocess,tempfile,shlex
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import sync_playwright

base='http://127.0.0.1:8123'
out=Path(os.environ.get('SNAP_DIR','/tmp/pairing-screens'))
out.mkdir(parents=True,exist_ok=True)
with sync_playwright() as pw, tempfile.TemporaryDirectory() as home:
    browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'))
    page=browser.new_page(viewport={'width':1400,'height':970},locale='zh-CN')
    page.set_default_timeout(10000)
    errors=[]
    page.on('pageerror',lambda e:errors.append(e.message))
    page.on('dialog',lambda dialog:dialog.accept())
    api=page.context.request
    def post(url,**body):
        r=api.post(base+url,data=body)
        assert r.ok,(r.status,url)
        return r.json()
    def shot(name):
        assert page.evaluate("document.documentElement.scrollWidth<=window.innerWidth")
        page.screenshot(path=str(out/(name+'.png')),full_page=True,animations='disabled')
    def capture(name):
        project=page.locator('#setup')
        project.screenshot(path=str(out/(name+'.png')),animations='disabled')
    post('/api/auth/register',name='星野',email=uuid4().hex+'@test.dev',password=uuid4().hex)
    pid=post('/api/projects',name='烧饼搜索 · 示例项目')['projectId']
    path='/api/projects/'+pid+'/agents'
    for name,role in [('总工 Dot','router'),('A','worker'),('B','worker')]:
        post(path,name=name,role=role,pair=True)
    cli=Path(home)/'codex-agent.mjs'
    cli.write_bytes(api.get(base+'/cli/codex-agent.mjs').body())
    env={k:v for k,v in os.environ.items() if not k.startswith('SUPERNET_')}
    env['HOME']='/sys'  # read-only home, as in a restricted Cloud subagent
    env['TMPDIR']=home
    def run(args):
        result=subprocess.run(['node',str(cli),*args],capture_output=True,text=True,env=env,timeout=15)
        assert result.returncode==0,result.stderr
        return json.loads(result.stdout)
    page.goto(base+'/agent/'+pid)
    page.wait_for_selector('#guide1')
    shot('members')
    page.click('#guide1')
    assert page.input_value('#alias')=='A'
    instructions=page.locator('#prompt').inner_text()
    assert 'SUPERNET_TOKEN' not in instructions
    args=shlex.split(instructions.split('&& ')[1].splitlines()[0])[2:]
    assert args[-2:]==['--wait','120']
    waiting=subprocess.Popen(['node',str(cli),*args[:-1],'25'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,env=env)
    output=''
    for line in waiting.stdout:
        output+=line
        if line.strip()=='}':
            break
    code=json.loads(output)['code']
    page.wait_for_selector('#approve0')
    assert page.locator('#requests code').inner_text().replace('-','')==code
    page.evaluate("window.scrollTo(0,0)")
    shot('pair')
    page.set_viewport_size({'width':390,'height':844})
    shot('mobile')
    page.click('#approve0')
    connected,stderr=waiting.communicate(timeout=12)
    assert waiting.returncode==0,stderr
    assert json.loads(connected)['you']['name']=='A'
    assert 'A' in run(['profiles'])['profiles']
    result=run(['connect','--as','A'])
    assert result['you']['name']=='A'
    page.locator('#verify').get_by_text('已接续',exact=False).wait_for()
    page.set_viewport_size({'width':1400,'height':970})
    capture('joined')
    page.click('#closeSetup')
    page.fill('#name','C')
    page.click('#generate')
    page.locator('#identity').get_by_text('接续 C',exact=False).wait_for()
    req=run(['pair','--site',base,'--as','C'])
    page.click('#manualBox summary')
    page.fill('#code',req['code'])
    page.click('#manual button')
    page.locator('#verify').get_by_text('已确认',exact=False).wait_for()
    assert run(['connect','--as','C'])['you']['name']=='C'
    page.click('#closeSetup')
    page.click('#revoke1')
    page.wait_for_selector('#restore1')
    shot('restore')
    page.click('#restore1')
    page.locator('#identity').get_by_text('接续 A',exact=False).wait_for()
    assert '配对' in page.locator('#prompt').inner_text()
    assert not errors,errors
    assert 'sdp_' not in page.locator('body').inner_text()
    print('网页定向配对、后台刷新、手动配对、新成员、移动端与原身份接续通过')
    browser.close()
