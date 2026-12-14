"""Verify that owners can read the very same instructions the CLI receives."""
import os
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

base = 'http://127.0.0.1:8123'
out = Path(os.environ.get('SNAP_DIR', '/tmp/instructions-ui'))
out.mkdir(parents=True, exist_ok=True)
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'))
    page = browser.new_page(viewport={'width':1440,'height':1000},locale='zh-CN')
    page.set_default_timeout(8500)
    errors = []
    page.on('pageerror', lambda err: errors.append(err.message))
    api = page.context.request
    def post(path, **body):
        response = api.post(base+path, data=body)
        assert response.ok, (response.status,path)
        return response.json()
    post('/api/auth/register', name='林青',email=uuid4().hex+'@test.dev',password=uuid4().hex)
    pid = post('/api/projects', name='算法实验室 · 示例项目')['projectId']
    for name,role in [('Dot','router'),('Nova','worker'),('Finn','observer')]:
        post('/api/projects/'+pid+'/agents', name=name,role=role,pair=True)
    page.goto(base+'/app/'+pid+'?tab=team')
    page.fill('textarea[name="observerPrompt"]','单独标出本轮缺少对照证据的任务。')
    with page.expect_response(lambda res: res.url.endswith('/superagent') and res.request.method=='POST') as save:
        page.click('#rules button')
    assert save.value.ok
    page.wait_for_selector('textarea[name="observerPrompt"]:not(:empty)')
    page.click('#guidePreview summary')
    text = page.locator('#guideText')
    def snapshot(name):
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        assert page.locator('#copyGuide').is_enabled()
        page.locator('#roleGuide').screenshot(path=str(out/(name+'.png')), animations='disabled')
    for role,needle in [('router','reviewQueue'),('worker','获授权组长'),('observer','只读职责')]:
        page.select_option('#guideTarget',value='role='+role)
        expect(text).to_contain_text(needle)
        expect(text).to_contain_text('【每次接续】')
        snapshot(role)
    page.select_option('#guideTarget',value='member=Finn')
    expect(text).to_contain_text('「Finn」')
    expect(text).to_contain_text('单独标出本轮缺少对照证据的任务。')
    page.set_viewport_size({'width':390,'height':844})
    snapshot('mobile')
    assert not errors,errors
    print('三角色预览、成员提示、保存观察员要求与手机布局通过')
    browser.close()
