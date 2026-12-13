"""Browser regression against an isolated local server. Generates synthetic tool timing examples."""
from pathlib import Path
from uuid import uuid4
import os
from playwright.sync_api import sync_playwright

BASE = 'http://127.0.0.1:8123'
out = Path(os.getenv('SNAP_DIR','/tmp/cowork-screens'))
out.mkdir(parents=True,exist_ok=True)

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'))
    page=browser.new_page(viewport={'width':1540,'height':930},locale='zh-CN')
    page.set_default_timeout(8000)
    errors=[]
    page.on('pageerror',lambda err:errors.append(err.stack))
    api=page.context.request
    headers={}

    def post(path, token=None, **body):
        auth={'Authorization':'Bearer '+token} if token else headers
        r=api.post(BASE+path, data=body,headers=auth)
        assert r.ok and r.json().get('ok',True),(path,r.status,r.json().get('error'))
        return r.json()

    def agent(name,path,**body):
        return post('/api/v1/agent/'+path,tokens[name],**body)

    def shot(name):
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.screenshot(path=str(out/(name+'.png')),full_page=True,animations='disabled')

    post('/api/auth/register',name='林青',email=uuid4().hex+'@test.dev',password=uuid4().hex)
    pid=post('/api/projects',name='轻舟 · 旅行手记')['projectId']
    headers['X-Project-Id']=pid
    tokens={name:post('/api/projects/'+pid+'/agents',name=name,role='router' if name in ['Atlas','Dot'] else 'worker')['token']
            for name in ['Atlas','Dot','Nova','Mia','Orion','小满','Finn']}
    for name,manager,title in [('Nova','Atlas','前端组长'),('Orion','Nova','交互设计'),('Mia','Nova','适配测试'),('小满','Dot','数据分析'),('Finn','Dot','质量验证')]:
        post('/__dsh_a2a/profile',name=name,manager=manager,title=title,prompt='')
    titles=['重构行程编辑器','增加地点拖拽排序','修复窄屏导航遮挡','验证行程导出兼容性','优化目的地查询','完善路线收藏交互','复核相册缓存策略','对比离线地图体积']
    for i,name in enumerate(['Nova','Orion','Mia','Finn','小满','Nova','Finn','小满']):
        parentId=parent if i in [1,2] else None
        t=agent('Nova' if parentId else 'Dot' if name in ['Finn','小满'] else 'Atlas','ticket-create',
                member=name,title=titles[i],scope='完成代码修改，补充单元测试，提交复核。',requestId=str(i),parentId=parentId)
        tid=t['ticketId']
        if not i:
            parent=tid
        agent(name,'ack',assignmentId=t['assignmentId'])
        for j in range(4):
            agent(name,'trace',ticketId=tid,type=('llm' if (i+j)%3==1 else 'tool'),durationMs=30+j*10,
                  failed=i in (2,4) and j==2,summary=['检查组件状态','整理改动范围','运行回归测试','核对执行结果'][j])
        agent(name,'report',ticketId=tid,state='blocked' if i==3 else 'ready' if i in [1,5] else 'progress',
              progress=[40,100,70,35,60,100,50,15][i],summary='等待确认导出约束' if i==3 else '已验证主要路径，正在整理测试记录。')
        if i in [1,5]:
            view=api.get(BASE+'/__dsh_a2a/superagent',headers=headers).json()
            at=next(r['latestReport']['at'] for r in view['tickets'] if r['id']==tid)
            post('/__dsh_a2a/superagent',action='approve',ticket_id=tid,reportAt=at)
    url=BASE+'/app/'+pid+'?tab=timeline'
    page.goto(url)
    page.locator('#timeline[data-ready]').wait_for()
    assert page.locator('.tl-row').count()==16
    shot('timeline')
    page.click('[data-mode=error]')
    page.locator('.inspector').wait_for()
    page.click('[data-section="4"]')
    assert 'trace.tool' in page.locator('.inspector pre').inner_text() or 'trace.llm' in page.locator('.inspector pre').inner_text()
    page.click('[data-section="0"]')
    page.mouse.move(100,90)
    shot('event')
    page.click('[data-mode=close]')
    page.click('[data-mode=all]')
    assert page.locator('.tl-row').count()==6
    page.click('[data-mode=all]')
    page.click('[data-range="15"]')
    page.click('[data-range="0"]')
    page.click('[data-mode=play]')
    page.wait_for_timeout(550)
    assert page.locator('.timeline.playing').count()==1
    assert page.locator('.future').count()>0
    assert int(page.locator('.tl-summary strong').nth(2).inner_text())<8
    page.click('[data-mode=play]')
    page.locator('.tl-name').first.click()
    page.click('.inspector footer a')
    page.click('#return')
    page.wait_for_url(url)
    page.locator('#timeline[data-ready]').wait_for()
    assert page.locator('.tl-row.event').count()>0, 'Expanded events should be restored on return'
    page.click('[data-mode=close]')
    page.set_viewport_size({'width':390,'height':844})
    shot('timeline-mobile')
    page.set_viewport_size({'width':1540,'height':930})
    page.click('a[href*="tab=canvas"]')
    page.locator('#dsh-plan').wait_for()
    page.wait_for_timeout(300)
    shot('organisation')
    page.goto(BASE+'/app/'+pid+'?tab=judge')
    assert page.get_by_text('第三问',exact=True).count()==0
    page.fill('#enableJudge textarea','回归测试通过\n检查导出文件')
    page.click('#enableJudge button')
    page.fill('#submitJob input','a'*40)
    page.click('#submitJob button')
    page.locator('#jobResults .rv-run').wait_for()
    assert '待人工审查' in page.locator('#jobResults').inner_text()
    assert page.locator('[data-deliver]').is_disabled()
    shot('manual-review')
    for _ in range(2):
        page.once('dialog',lambda d:d.accept())
        n=page.locator('[data-pass]').count()
        page.locator('[data-pass]').first.click()
        page.wait_for_function('(n)=>document.querySelectorAll("[data-pass]").length<n',arg=n)
    assert page.locator('[data-deliver]').is_enabled()
    page.once('dialog',lambda d:d.accept())
    page.click('[data-deliver]')
    page.get_by_text('已交付',exact=True).wait_for()
    assert not errors,errors
    print('Timeline, error jump, inspector, collapse, zoom, replay, navigation and mobile layout passed.')
    browser.close()
