import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { chromium } from 'playwright-core'
import {
  createAssignment, deleteActivity, downloadAttachment, getActivity, listActivity, listSubmissions, readCourseSection,
  saveAnnouncement, uploadCourseware,
} from '../src/activities.js'
import { LEXUE_ORIGIN } from '../src/browser.js'
import { createCourse, getCourse, listCourses, listMembers, showLogin, updateCourse } from '../src/courses.js'

test('local stdio initializes and exposes the lexueMCP catalog and tool schemas', async () => {
  const client = new Client({ name: 'lexue-test', version: '1.0.0' })
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/main.js'] })
  await client.connect(transport)
  try {
    const { tools } = await client.listTools()
    const deletion = tools.find(tool => tool.name === 'lexue_delete_activity')
    assert.equal(deletion.annotations.destructiveHint, true)
    assert.ok(deletion.inputSchema.required.includes('confirmed'))
    assert.equal(tools.find(tool => tool.name === 'lexue_list_courses').annotations.readOnlyHint, true)
    const response = await client.callTool({ name: 'lexue_capabilities', arguments: {} })
    assert.match(response.structuredContent.markdown, /lexueMCP 能力目录/)
    assert.match(response.content[0].text, /lexue_upload_courseware/)
  } finally {
    await client.close()
  }
})

const navigation = id => `<nav>
  <a href="/course/${id}/content">章节</a><a href="/course/${id}/edit">课程设置</a>
  <a href="/course/${id}/enrollments">班级成员</a><a href="/course/${id}/homework">作业</a>
  <a href="/course/${id}/courseware">课件</a><a href="/course/${id}/bulletin">公告</a>
  <a href="/course/${id}/stat">学习分析</a>
</nav>`

const titleInput = label => `<div><span aria-hidden="true">*</span><label>${label}<input name="title" required></label></div>`

function activityForm(section, saveField) {
  const title = { homework: '作业标题', courseware: '标题', bulletin: '公告标题' }[section]
  const description = { homework: '作业说明', courseware: '说明', bulletin: '公告内容' }[section]
  const native = section === 'courseware'
  return `<form id="editor" hidden>
    ${titleInput(title)}<label>${description}<textarea name="body"></textarea></label>
    ${section === 'homework' ? '<label>结束时间 * <input type="datetime-local" name="due"></label>' : ''}
    <section id="attachments"></section><button type="button" id="add-file">添加文件</button>
    <button name="status" value="未发布">保存</button><button name="status" value="已发布">保存并发布</button>
  </form>
  <dialog id="picker" class="${native ? 'file-select popup-area' : ''}"><a href="#local" id="local">本地上传</a>
    <button id="upload" hidden>上传</button><input type="file" id="choose-file" hidden multiple>
    ${native ? '<div id="upload-menu" hidden><span id="upload-file">上传文件</span><span>上传文件夹</span></div>' : ''}
    <div id="names"></div><button id="confirm" disabled>确认</button>
  </dialog>
  <script>
    const editor = document.getElementById('editor'), picker = document.getElementById('picker');
    const selector = document.getElementById('choose-file');
    const upload = document.getElementById('upload'), confirm = document.getElementById('confirm');
    const native = ${native};
    let attached = [];
    function savedName(name) {
      const span = document.createElement('span');
      span.className = 'file-name';
      span.setAttribute('original-title', name);
      span.textContent = name.slice(0, name.lastIndexOf('.'));
      return span;
    }
    function resource(name) {
      const label = document.createElement('label');
      label.className = 'file-list-item';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      const display = Object.assign(document.createElement('span'), { className: 'file-name' });
      display.append(savedName(name), ' ', name.slice(name.lastIndexOf('.')));
      label.append(checkbox, display);
      return label;
    }
    const plainName = name => Object.assign(document.createElement('p'), { textContent: name });
    document.getElementById('add-file').onclick = () => picker.showModal();
    document.getElementById('local').onclick = event => { event.preventDefault(); upload.hidden = false; };
    upload.onclick = () => {
      if (native) document.getElementById('upload-menu').hidden = false;
      else selector.click();
    };
    if (native) document.getElementById('upload-file').onclick = () => selector.click();
    selector.onchange = () => {
      attached = [...selector.files].map(file => file.name);
      document.getElementById('names').replaceChildren(...attached.map(native ? resource : plainName));
      if (native && editor.elements.namedItem('title').value === '模拟附件多选') {
        document.getElementById('names').append(resource('额外附件.pdf'));
      }
      confirm.disabled = !attached.length;
    };
    confirm.onclick = () => {
      document.getElementById('attachments').replaceChildren(...attached.map(native ? savedName : plainName));
      picker.close();
    };
    editor.onsubmit = async event => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(editor));
      const status = ${JSON.stringify(section)} === 'bulletin' ? '已发布' : event.submitter.value;
      await fetch(${JSON.stringify(saveField)}, {method:'POST', body:JSON.stringify({...data, attached, status})});
      location.reload();
    };
  </script>`
}

function coursewareRows(records, empty) {
  return `<section id="courseware-list" hidden>
    ${records.map((item, index) => {
      const key = 'attachments-' + (index + 1)
      return `<div class="learning-activity list-item">
        <div class="activity-title"><span class="item-status">${item.status}</span><a class="title">${item.title}</a>
        <span class="expand-collapse-attachments" expandable-content-new="${key}" data-collapsed="查看文件"
          onclick="
            if (${index === 0} && !this.dataset.mounted) { this.dataset.mounted = 'true'; return; }
            document.querySelector('.${key}').hidden = false;
            this.textContent = '收起';
          ">查看文件</span></div>
        <div class="attachments ${key}" hidden>
          ${item.attached.map(name => `<div class="attachment-row"><span class="file-name"
            tipsy-literal="${name.replaceAll('"', '&quot;')}">${name.slice(0, name.lastIndexOf('.'))}</span></div>`).join('')}
        </div>
      </div>`
    }).join('') || `<p>${empty}</p>`}
    </section>
    <dialog id="copy-prompt">
      <p>是否从已有的历史课程中快速导入章节和教学活动？</p>
      <button onclick="this.closest('dialog').close()">稍后再试</button>
    </dialog>
    <script>
      document.getElementById('copy-prompt').showModal();
      setTimeout(() => { document.getElementById('courseware-list').hidden = false; }, 180);
    </script>`
}

function activityPage(section, records) {
  const add = section === 'homework' ? '新增作业' : section === 'bulletin' ? '新增公告' : '新增'
  const empty = { homework: '该课程还没有任何作业，请新增作业', courseware: '未找到符合条件的课件', bulletin: '暂无公告' }[section]
  const choices = section === 'courseware' ? '<button id="reference" hidden>参考资料</button>' : ''
  const show = section === 'courseware'
    ? "document.getElementById('reference').hidden = false;"
    : "document.getElementById('editor').hidden = false;"
  return `<button id="add" onclick="${show}">${add}</button>${choices}
    ${section === 'courseware' ? coursewareRows(records, empty) : records.map((item, index) => `<article>
      <a href="/course/101/${section}/${index + 1}">${item.title}</a><p>${item.status}</p>
      <p>已提交 0</p>
      ${section === 'homework' ? `<a href="/course/101/homework/${index + 1}/review">批改</a>` : ''}
      <button id="delete-${index}" onclick="document.getElementById('remove-${index}').showModal()">删除</button>
      <dialog id="remove-${index}"><p>确定要删除此条目？</p>
        <button onclick="fetch('/api/remove/${section}/${index}', {method:'POST'}).then(() => location.reload())">确认</button>
      </dialog>
    </article>`).join('') || `<p>${empty}</p>`}
    ${activityForm(section, `/api/${section}`)}
    <script>if (document.getElementById('reference')) document.getElementById('reference').onclick = () => {document.getElementById('editor').hidden = false;};</script>`
}

test('Chrome fixtures cover login status, course writes, draft and upload verification', { timeout: 90000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true })
  try {
    const page = await browser.newPage()
    const courses = new Map([['101', { name: '模拟授课', type: 'test' }], ['102', { name: '模拟授课', type: 'general' }]])
    const records = { homework: [], courseware: [], bulletin: [] }
    let signedIn = false
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html lang="zh-CN">${body}</html>` })
      if (url.hostname === 'sso.bit.edu.cn') return html('<button>模拟学校登录页</button>')
      if (url.origin !== LEXUE_ORIGIN) return route.abort()
      if (!signedIn) return html('<script>location.replace("https://sso.bit.edu.cn/fixture")</script>')
      if (path === '/user/courses') {
        const list = Array.from(courses, ([id, course]) => `<article><a href="/course/${id}/content">${course.name}</a>
          <p>2026-2027${id === '101' ? '1' : '2'}季学期</p><p>课程代码: COURSE-${id}</p><p>开课: 2026-08-31</p><p>开始授课</p></article>`)
        return html(`<main><p>课程角色</p>${list.join('')}</main>`)
      }
      if (path === '/course/add') {
        return html(`<form onsubmit="event.preventDefault();fetch('/api/courses',{method:'POST',body:this.elements.namedItem('name').value}).then(() => location.href='/course/103/content')">
          <input name="name" placeholder="输入您的课程名称"><button>开课</button></form>`)
      }
      if (path === '/api/courses') {
        courses.set('103', { name: request.postData(), type: 'general' })
        return route.fulfill({ json: { ok: true } })
      }
      const courseSave = path.match(/^\/api\/courses\/(\d+)$/)
      if (courseSave) {
        const values = request.postDataJSON()
        courses.set(courseSave[1], { name: values.name, type: values.type })
        return route.fulfill({ json: { ok: true } })
      }
      const remove = path.match(/^\/api\/remove\/(homework|courseware|bulletin)\/(\d+)$/)
      if (remove) {
        records[remove[1]].splice(Number(remove[2]), 1)
        return route.fulfill({ json: { ok: true } })
      }
      const create = path.match(/^\/api\/(homework|courseware|bulletin)$/)
      if (create) {
        const record = request.postDataJSON()
        if (record.title === '模拟附件缺失') record.attached = record.attached.map(name => name + '.bak')
        records[create[1]].push(record)
        return route.fulfill({ json: { ok: true } })
      }
      if (path.startsWith('/inline-attachment/')) {
        return route.fulfill({
          contentType: 'text/plain',
          headers: { 'content-disposition': 'attachment; filename="simulated-attachment.txt"' },
          body: 'Synthetic text for local lexueMCP verification.\n',
        })
      }
      if (/^\/course\/101\/homework\/\d+\/review$/.test(path)) {
        return html(`${navigation('101')}<main><table><tr><th>学生姓名</th><th>提交状态</th></tr>
          <tr><td>模拟学生</td><td>未提交</td></tr></table></main>`)
      }
      const coursePath = path.match(/^\/course\/(\d+)\/(\w+)(?:\/(\d+))?$/)
      if (!coursePath || !courses.has(coursePath[1])) return route.fulfill({ status: 403, body: 'Forbidden' })
      const [, id, section, recordId] = coursePath
      const course = courses.get(id)
      let content = `<h1>${course.name}</h1>`
      if (section === 'enrollments') content = '<p>本班级总共有 <span>1</span> 位教师 <span>0</span> 名学生</p>'
      if (section === 'edit') {
        const options = [['general', '一般课程'], ['template', '样板课程'], ['test', '测试课程']].map(([type, label]) =>
          `<label><input type="radio" name="type" value="${type}" ${course.type === type ? 'checked' : ''}>${label}</label>`)
        content += `<a href="#/">基本信息</a>
          <form onsubmit="event.preventDefault();fetch('/api/courses/${id}',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(this)))})">
            <label>课程名称 * <input name="name" value="${course.name}"></label>${options.join('')}<button>保存</button></form>`
      }
      if (records[section] && !recordId) content += activityPage(section, records[section])
      if (records[section] && recordId) {
        const record = records[section][Number(recordId) - 1]
        const links = record.attached.map(name => `<a href="/inline-attachment/${encodeURIComponent(name)}">${name}</a>`)
        content += `<article><h2>${record.title}</h2><p>${record.body || ''}</p>${links.join('')}</article>`
      }
      return html(`${navigation(id)}<main>${content}</main>`)
    })

    assert.equal((await showLogin(page)).state, 'login_required')
    signedIn = true
    await page.goto(`${LEXUE_ORIGIN}/user/courses`)
    assert.equal((await showLogin(page)).state, 'ready')
    const list = await listCourses(page, { pageNumber: 1, term: '2026-20272', teachingOnly: true })
    assert.deepEqual(list.courses.map(course => course.courseId), ['102'])
    const created = await createCourse(page, { name: '模拟新课' }, () => {})
    assert.equal(created.courseId, '103')
    await updateCourse(page, { courseId: '103', changes: { name: '模拟已改名', courseType: 'test' } }, () => {})
    assert.equal((await getCourse(page, { courseId: '103' })).courseType, 'test')
    const members = await listMembers(page, { courseId: '103' })
    assert.equal(members.teacherCount, 1)
    assert.equal(members.studentCount, 0)
    assert.match((await readCourseSection(page, { courseId: '103', section: 'content' })).text, /模拟已改名/)

    assert.equal((await listActivity(page, { courseId: '101', section: 'assignments' })).state, 'empty')
    const fixtureDir = await mkdtemp(join(tmpdir(), 'lexuemcp-fixture-'))
    const file = join(fixtureDir, 'simulated-attachment.txt')
    await writeFile(file, 'Synthetic text for local lexueMCP verification.\n')
    const assignment = await createAssignment(page, {
      courseId: '101', title: '模拟作业', description: '模拟文本', dueAt: '2026-12-03 18:00', files: [file],
    }, () => {})
    assert.equal(assignment.platformState, '未发布')
    assert.equal(assignment.verified, 'title_and_files_visible')
    assert.equal((await listActivity(page, { courseId: '101', section: 'assignments' })).items[0].submitted, 0)
    assert.match((await listSubmissions(page, { courseId: '101', title: '模拟作业' })).submissionsText, /模拟学生/)
    const directory = await mkdtemp(join(tmpdir(), 'lexuemcp-download-'))
    const download = {
      courseId: '101', section: 'assignments', title: '模拟作业', fileName: 'simulated-attachment.txt', directory,
    }
    const attachment = await downloadAttachment(page, download, () => {})
    assert.equal(await readFile(attachment.path, 'utf8'), await readFile(file, 'utf8'))
    await assert.rejects(downloadAttachment(page, download, () => {}), { code: 'FILE_EXISTS' })

    const pdf = join(fixtureDir, '模拟讲义 "A".pdf')
    await writeFile(pdf, '%PDF-1.4\n')
    const staged = []
    const coursewareArgs = { courseId: '101', title: '模拟课件', files: [pdf, file] }
    const courseware = await uploadCourseware(page, coursewareArgs, stage => staged.push(stage))
    assert.equal(courseware.platformState, '未发布')
    assert.equal(courseware.verified, 'title_and_files_visible')
    assert.deepEqual(staged, ['attachment_upload', 'activity_save'])
    const coursewareScope = { courseId: '101', section: 'courseware' }
    const listing = await listActivity(page, coursewareScope)
    assert.equal(listing.state, 'items')
    assert.deepEqual(listing.items.map(({ title, url, status }) => ({ title, url, status })), [
      { title: '模拟课件', url: null, status: '未发布' },
    ])
    const activity = await getActivity(page, { ...coursewareScope, title: '模拟课件' })
    assert.deepEqual(activity.attachments, ['模拟讲义 "A".pdf', 'simulated-attachment.txt'])
    await assert.rejects(uploadCourseware(page, coursewareArgs, () => assert.fail('duplicate write')), { code: 'DUPLICATE_TITLE' })
    const partial = []
    await assert.rejects(uploadCourseware(page, { ...coursewareArgs, title: '模拟附件多选' }, stage => partial.push(stage)), { code: 'AMBIGUOUS_FILE' })
    assert.deepEqual(partial, ['attachment_upload'])
    assert.equal(records.courseware.length, 1)
    await assert.rejects(uploadCourseware(page, { ...coursewareArgs, title: '模拟附件缺失' }, () => {}), { code: 'ATTACHMENT_NOT_VERIFIED' })
    const published = await uploadCourseware(page, { ...coursewareArgs, title: '模拟已发布', publish: true }, () => {})
    assert.equal(published.platformState, '已发布')
    records.courseware.push({ ...records.courseware[0] })
    await assert.rejects(getActivity(page, { ...coursewareScope, title: '模拟课件' }), { code: 'AMBIGUOUS_ITEM' })
    const announcement = await saveAnnouncement(page, { courseId: '101', title: '模拟公告', body: '模拟通知', files: [file] }, () => {})
    assert.equal(announcement.platformState, '已发布')
    assert.equal(announcement.verified, 'title_and_files_visible')
    const deleted = await deleteActivity(page, { courseId: '101', section: 'assignments', title: '模拟作业' }, () => {})
    assert.equal(deleted.deleted, true)
    assert.equal((await listActivity(page, { courseId: '101', section: 'assignments' })).state, 'empty')
  } finally {
    await browser.close()
  }
})
