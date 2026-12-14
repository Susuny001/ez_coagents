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
    pid=post('/api/projects',name='烧饼搜索 · 演示')['projectId']
    headers['X-Project-Id']=pid
    tokens={name:post('/api/projects/'+pid+'/agents',name=name,role='router' if name in ['Atlas','Dot'] else 'worker')['token']
            for name in ['Atlas','Dot','Nova','Mia','Orion','小满','Finn']}
    for name in tokens:
        agent(name,'heartbeat',session='started')
    def web(path,**kw):
        return post('/__dsh_a2a/'+path,**kw)
    def make(title,**kw):
        return agent('Dot','ticket-create',title=title,requestId=uuid4().hex,**kw)
    def operate(t,key):
        page.click('[data-operate="'+t+'"]')
        page.click('[data-op="'+key+'"]')
    def apply():
        page.click('#twForm .primary')
        page.wait_for_selector('#dispatch',state='hidden')
    def issue(member,title,parentId,progress,summary,evidence=None):
        ticket=make(title,member=member,parentId=parentId,scope='记录方法、分支和回归测试结果，提交总工核验。')
        agent(member,'ack',assignmentId=ticket['assignmentId'])
        tid=ticket['ticketId']
        agent(member,'report',ticketId=tid,state='progress',progress=progress,summary=summary,evidence=evidence)
        return tid
    url=BASE+'/app/'+pid+'?tab=tickets'
    page.goto(url)
    page.click('[data-request]')
    page.select_option('#targetRouter','Dot')
    page.fill('#goalTitle','第四问 · 十局全清，每局平均耗时不超过 400 秒/枚')
    page.fill('#goal','先验证覆盖率和搜索路线，再逐步压低耗时。总工负责汇总最优版本，提供完整测试记录。')
    shot('create')
    page.click('#request .primary')
    page.wait_for_selector('.tw-line.goal')
    root=page.locator('[data-check]').first.get_attribute('data-check')
    assert not page.locator('.tw-line.goal .tw-owner').inner_text().endswith('Atlas')
    operate(root,'add')
    page.fill('#twForm input[name=title]','十局全清 · 每局 ≤ 500 秒/枚')
    page.fill('#twForm textarea','先以稳定全清为前提，复核固定十局的耗时。')
    apply()
    page.wait_for_selector('.tw-line.milestone')
    first=page.locator('.milestone [data-check]').get_attribute('data-check')
    for target in [450,400]:
        make(f'十局全清 · 每局 ≤ {target} 秒/枚',kind='milestone',scope='前一阶段通过后再优化路径和动态规划。',parentId=root)
    proof=dict(method='分区贪心 + 两点交换，优先缩短站点间的往返路段。',test='同一组 10 局本地回归，10 局全清，仍有 2 局超过阶段上限。',evidence='示例记录 · reports/route-comparison.json',before=538.2,after=493.7,unit='秒/枚',direction='lower',next='分析最慢两局的重复折返，再送交正式黑盒复测。')
    alg=issue('Nova','路线规划 · 减少站点间的重复折返',first,65,'本地十局均值下降 44.5 秒，仍有两局超时。',proof)
    issue('Mia','比较两种邻域搜索策略',alg,70,'已定位边界站点的重复访问，正在回放慢局。')
    test=issue('Orion','核对站点覆盖率',alg,95,'固定样例通过，等待复核。')
    agent('Orion','report',ticketId=test,state='ready',summary='全部 32 个覆盖率样例通过。',evidence=dict(method='边界采样',test='32 个用例通过',evidence='tests/coverage',next='合入复测'))
    at=api.get(BASE+'/api/v1/agent/ticket/'+test,headers={'Authorization':'Bearer '+tokens['Dot']}).json()['ticket']['latest_report']['at']
    agent('Dot','assess',ticketId=test,action='approve',reportAt=at,reason='已复验')
    issue('Finn','复查取件顺序与漏点',first,40,'已复核四个样例，暂无漏点。')
    issue('小满','独立验证十局回放与耗时',first,20,'比对每次搜索的开始及结束时间。')
    agent('Dot','goal-report',ticketId=root,evidence=dict(method='分区搜索',untested='等待提交',next='送审'),summary='正在验证 500 秒阶段。局部测试有提升，尚未通过十局验收。')
    page.reload()
    page.wait_for_selector('.tw-line.milestone')
    page.click('[data-collapse]')
    assert page.locator('.tw-line:visible').count()==1
    page.click('[data-expand]')
    assert page.locator('.tw-line:visible').count()==9
    page.mouse.move(5,5)
    page.wait_for_timeout(700)
    shot('tree')
    operate(alg,'edit')
    apply()
    agent('Nova','report',ticketId=alg,state='progress',progress=65,summary='本地十局均值下降 44.5 秒，仍有两局超时。',evidence=proof)
    page.reload()
    page.click('.tw-line:has([data-operate="'+alg+'"]) a')
    page.wait_for_selector('.tw-report')
    shot('report')
    page.click('#pastReports summary')
    page.wait_for_selector('#reportList .tw-report')
    page.click('#return')
    page.wait_for_selector('.tw-line.goal')
    page.set_viewport_size({'width':390,'height':850})
    page.wait_for_timeout(350)
    shot('mobile')
    page.set_viewport_size({'width':1540,'height':930})
    one,two=[make(label,scope='由总工负责整个任务，保留原始上下文。',member='Finn')['ticketId'] for label in ['第三问 · 搜索路径与全局校验','旧工单 · 收回误派']]
    page.reload()
    page.click('[data-operate="'+one+'"]')
    shot('operations')
    page.click('[data-op="goal"]')
    apply()
    page.wait_for_selector('.goal [data-operate="'+one+'"]')
    operate(two,'move')
    page.select_option('#twForm [name=parentId]',one)
    apply()
    page.wait_for_selector('.tw-branch:has(>.goal [data-operate="'+one+'"]) .tw-subs [data-operate="'+two+'"]')
    for tid in [one,two]:
        page.check('[data-check="'+tid+'"]')
    page.click('[data-batch=trash]')
    apply()
    page.wait_for_selector('[data-check="'+one+'"]',state='hidden')
    page.click('[data-bin]')
    page.click('[data-restore="'+one+'"]')
    page.wait_for_selector('[data-check="'+two+'"]')
    page.goto(BASE+'/app/'+pid+'?tab=timeline')
    page.wait_for_selector('.tl-scroll')
    agent('Dot','state',blob='已复验覆盖率，下一步对比搜索策略。')
    agent('Dot','exit',confirm=True,note='示例会话交班')
    page.goto(BASE+'/app/'+pid+'?tab=team')
    page.get_by_text('总工连接诊断').click()
    assert 'Invalid Date' not in page.locator('#content').inner_text()
    assert 'doctor' in page.locator('#content').inner_text()
    page.wait_for_timeout(350)
    page.locator('section.team').first.screenshot(path=str(out/'connection.png'),animations='disabled')
    assert not errors,errors
    print('工单树、定向交给总工、进度证据、手机端、转换、移动、回收与时间轴通过')
    browser.close()
