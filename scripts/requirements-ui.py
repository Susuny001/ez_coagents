"""Exercise real local project editing, conflict triage and narrow layouts."""
import os
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

base = "http://127.0.0.1:8123"
out = Path(os.environ.get("SNAP_DIR", "/tmp/requirements-ui"))
out.mkdir(parents=True,exist_ok=True)
with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM","/usr/bin/chromium"))
    page = b.new_page(viewport={"width":1440,"height":1000},locale="zh-CN",timezone_id="Asia/Shanghai")
    page.set_default_timeout(7200)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    api=page.context.request
    def post(path, token=None, **body):
        r=api.post(base+path, data=body, headers={"Authorization":"Bearer "+token} if token else {})
        assert r.ok and r.json().get("ok") is not False, (path,r.status)
        return r.json()
    post('/api/auth/register',name='小北',email=uuid4().hex+'@test.dev',password=uuid4().hex)
    pid=post('/api/projects',name='算法实验室 · 示例项目')['projectId']
    def add(name,role):
        return post('/api/projects/'+pid+'/agents',name=name,role=role)['token']
    router=add("Atlas","router")
    agents=[add(n,'worker') for n in ['星河','小鹿','Nova','海棠']]
    url=base+'/app/'+pid+'?tab=requirements'
    page.goto(url)
    page.locator('[data-rule-add]').click()
    page.fill('#editRequirement textarea','禁止开局确定一组全局必扫点。')
    page.click('#editRequirement button.primary')
    page.locator('[data-rule-edit]').click()
    text='禁止设置固定全局站点。不得在开局预先指定全局必扫点，即使点数、坐标或访问顺序可调，也不能将这套固定站点方案用于全局搜索。'
    page.fill('#editRequirement textarea',text)
    page.click('#editRequirement button.primary')
    expect(page.locator('.req-rule')).to_contain_text(text)
    api_url='/api/v1/agent/'
    post(api_url+'requirements',router,action='annotate',id='R-1',version=2,text='提交时附上决策入口和开局回放，说明下一步如何根据观测决定。')
    for i,(title,member,state,reason) in enumerate([
        ('复核原方案中的固定站点覆盖范围','星河','conflict','原工单要求先布置 12 个必扫点，与 R-1 冲突。请改为按观测动态选点。'),
        ('调整第三问初始搜索路线','小鹿','fix','实现里还保留了预设的起步点集，正在移除。'),
        ('第四问搜索策略回放','Nova','pass','核对 solve 入口和开局回放，下一步只依赖当前观测，未预设必扫点。'),
        ('对比动态规划与贪心算法','海棠',None,'')]):
        work=post(api_url+'ticket-create',router,member=member,title=title,scope=title,requestId=uuid4().hex)
        post(api_url+'ack',agents[i],assignmentId=work['assignmentId'])
        if state:
            post(api_url+'requirement-check',agents[i],ticketId=work['ticketId'],id='R-1',version=3,decision=state,note=reason)
    page.reload()
    def snap(name):
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"),name
        page.screenshot(path=str(out/(name+'.png')),full_page=True,animations="disabled")
    expect(page.locator('.req-row')).to_have_count(4)
    snap('requirements')
    page.locator('.req-row').first.click()
    expect(page.locator('.req-check')).to_contain_text('与 R-1 冲突')
    expect(page.locator('#return')).to_contain_text('返回补充要求')
    snap('conflict')
    page.click('#return')
    expect(page.locator('.req-row')).to_have_count(4)
    page.set_viewport_size({'width':390,'height':844})
    snap('mobile')
    page.locator('a[href*="filter=passed"]').click()
    expect(page.locator('.req-row')).to_have_count(1)
    page.locator('.req-row').first.click()
    expect(page.locator('.req-check')).to_contain_text('开局回放')
    snap('mobile-ticket')
    page.click('#return')
    expect(page.locator('.req-row')).to_have_count(1)
    expect(page.locator('.req-row')).to_contain_text('自查通过')
    page.once("dialog",lambda box:box.accept())
    page.locator('[data-rule-delete]').click()
    expect(page.locator('.req-rule')).to_have_count(0)
    assert not errors,errors
    b.close()
    print('新建、更新、角色补注、冲突自查、返回跳转、手机布局与删除通过')
