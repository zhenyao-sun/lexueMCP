import { COURSE_LIST, LEXUE_ORIGIN, isLoginPage, requireSite, visit } from './browser.js'
import { LexueError } from './errors.js'
import { action, command, field, normalize, openCourse, setDate, setRadio, setText } from './ui.js'

const COURSE_PATH = /^\/course\/(\d+)\/content\/?$/
const COURSE_ROLE_LABEL = /^课程角色$/
const MEMBER_COUNTS = /本班级总共有\s*(\d+)\s*位\s*教师\s*(\d+)\s*名\s*学生/
const courseFields = {
  name: '课程名称',
  courseCode: '课程代码',
  subjectCode: '教务科目代码',
  description: '课程说明',
  credits: '学分',
  startsOn: '课程开始日期',
  endsOn: '课程结束日期',
}
const courseTypeLabels = { general: '一般课程', template: '样板课程', test: '测试课程' }

function listMarker(page) {
  return page.getByText(COURSE_ROLE_LABEL).filter({ visible: true }).first()
}

export async function showLogin(page) {
  try {
    await visit(page, COURSE_LIST, listMarker(page))
    await page.bringToFront()
    return { state: 'ready', message: '专用 Chrome 已登录新乐学。' }
  } catch (error) {
    if (error.code !== 'LOGIN_REQUIRED' && !isLoginPage(page.url())) throw error
    await page.bringToFront()
    return { state: 'login_required', message: '请在专用 Chrome 的北理工登录页完成验证，待进入课程列表后重试原操作。' }
  }
}

async function readCourseCards(page) {
  return page.evaluate(() => {
    const pattern = /^\/course\/(\d+)\/content\/?$/
    const clean = value => value.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim()
    const anchors = Array.from(document.querySelectorAll('a[href]')).filter(a => a.getClientRects().length)
    const result = new Map()
    for (const link of anchors) {
      const course = new URL(link.href)
      const match = course.origin === location.origin && course.pathname.match(pattern)
      const name = clean(link.innerText)
      if (!match || !name || result.has(match[1])) continue
      const courseId = match[1]
      let card = link.parentElement
      let cardText = name
      for (let i = 0; i < 8 && card && card !== document.body; i += 1, card = card.parentElement) {
        const linkedCourses = new Set(Array.from(card.querySelectorAll('a[href]'))
          .map(a => new URL(a.href).pathname.match(pattern)?.[1]).filter(Boolean))
        if (linkedCourses.size > 1) break
        if (card.innerText?.includes('课程代码')) cardText = card.innerText
        if (cardText.includes('课程代码') && /开始授课|授课教师/.test(cardText)) break
      }
      result.set(courseId, {
        courseId, name, url: course.href,
        term: cardText.match(/\d{4}-\d{4}\s*[12]\s*(?:季|学期|季学期)*/)?.[0] || null,
        courseCode: cardText.match(/课程代码[：:]\s*([^\s]+)/)?.[1] || null,
        startsOn: cardText.match(/开课[：:]\s*(\d{4}-\d{2}-\d{2})/)?.[1] || null,
        endsOn: cardText.match(/课程结束日期[：:]\s*(\d{4}-\d{2}-\d{2})/)?.[1] || null,
        hasTeachingEntry: /开始授课/.test(cardText),
        text: cardText.split(/\n+/).map(clean).filter(Boolean).join('\n'),
      })
    }
    return Array.from(result.values())
  })
}

export async function listCourses(page, { name, courseCode, term, pageNumber, teachingOnly }) {
  await visit(page, `${COURSE_LIST}#/?pageIndex=${pageNumber}`, listMarker(page))
  const empty = page.getByText(/^(暂无课程|未找到符合条件的课程|没有符合条件的课程)[。！!]?$/).filter({ visible: true })
  const cardsReady = page.locator('a[href*="/course/"][href$="/content"]').filter({ visible: true })
  await cardsReady.or(empty).first().waitFor({ state: 'visible', timeout: 10000 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error
  })
  await requireSite(page)
  const cards = await readCourseCards(page)
  const needle = normalize(name).toLowerCase()
  const courses = cards.filter(course =>
    (!teachingOnly || course.hasTeachingEntry) &&
    (!needle || course.name.toLowerCase().includes(needle)) &&
    (!courseCode || course.courseCode === courseCode) &&
    (!term || course.term?.includes(term)))
  const state = cards.length ? 'items' : await empty.count() ? 'empty' : 'unclassified'
  return { courses, state, pageNumber, loadedCount: cards.length, matches: courses.length, filteredLocally: true }
}

export async function createCourse(page, { name }, markWrite) {
  const input = page.getByPlaceholder('输入您的课程名称', { exact: true })
  await visit(page, '/course/add', input)
  await setText(page, '输入您的课程名称', name)
  const submit = await action(page, '开课')
  markWrite()
  await submit.click()
  await page.waitForURL(url => url.origin === LEXUE_ORIGIN && COURSE_PATH.test(url.pathname), { timeout: 30000 })
  const url = new URL(page.url())
  const courseId = url.pathname.match(COURSE_PATH)[1]
  await page.getByText(name, { exact: true }).first().waitFor({ timeout: 30000 })
  return { courseId, name, url: url.href, created: true }
}

async function readBasicSettings(page, id) {
  const result = { courseType: null }
  for (const [key, label] of Object.entries(courseFields)) {
    try {
      const input = await field(page, label)
      result[key] = await input.inputValue()
    } catch (error) {
      if (error.code !== 'CONTROL_NOT_FOUND') throw error
      result[key] = null
    }
  }
  if (result.name === null) throw new LexueError('PAGE_NOT_READY', '课程设置没有加载课程名称。')
  for (const [value, label] of Object.entries(courseTypeLabels)) {
    const radio = command(page, 'radio', label)
    if (await radio.count() === 1 && await radio.isChecked()) result.courseType = value
  }
  await requireSite(page)
  return { courseId: id, ...result }
}

async function openSettings(page, id) {
  await openCourse(page, id, 'settings', command(page, 'link', '基本信息'))
  const name = command(page, 'textbox', '课程名称').or(page.getByLabel('课程名称', { exact: false }))
  const input = await name.first().elementHandle()
  try {
    await page.waitForFunction(element => element.value?.trim(), input, { timeout: 12000 })
  } finally {
    await input.dispose()
  }
}

export async function getCourse(page, { courseId }) {
  await openSettings(page, courseId)
  return readBasicSettings(page, courseId)
}

export async function updateCourse(page, { courseId, changes }, markWrite) {
  await openSettings(page, courseId)
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'courseType') {
      await setRadio(page, courseTypeLabels[value])
    } else if (key === 'startsOn' || key === 'endsOn') {
      await setDate(page, courseFields[key], value)
    } else {
      await setText(page, courseFields[key], value)
    }
  }
  const save = await action(page, '保存')
  const result = page.waitForResponse(response => {
    const url = new URL(response.url())
    return ['POST', 'PUT', 'PATCH'].includes(response.request().method()) &&
      url.origin === LEXUE_ORIGIN && url.pathname.split('/').includes(courseId)
  }, { timeout: 6000 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error
    return null
  })
  markWrite()
  const [acknowledgment] = await Promise.all([result, save.click()])
  if (acknowledgment && !acknowledgment.ok()) throw new LexueError('SAVE_REJECTED', '新乐学返回保存失败。')
  await openSettings(page, courseId)
  const saved = await readBasicSettings(page, courseId)
  for (const [key, value] of Object.entries(changes)) {
    const actual = saved[key]
    const same = key === 'credits' && actual !== null ? Number(actual) === Number(value) : actual === value
    if (!same) throw new LexueError('VALUE_NOT_VERIFIED', '重新打开设置后未读到指定值。', { field: key })
  }
  return { ...saved, updated: Object.keys(changes) }
}

export async function listMembers(page, { courseId }) {
  const marker = page.getByText(/本班级总共有/).first()
  await openCourse(page, courseId, 'members', marker)
  await page.waitForFunction(pattern => new RegExp(pattern).test(document.body.innerText), MEMBER_COUNTS.source, { timeout: 8000 })
    .catch(error => {
      if (error.name !== 'TimeoutError') throw error
    })
  await requireSite(page)
  const visibleText = await page.locator('body').innerText()
  const start = visibleText.indexOf('本班级总共有')
  const end = visibleText.indexOf('Copyright', start)
  const membersText = visibleText.slice(start, end === -1 ? undefined : end).trim()
  const counts = membersText.match(MEMBER_COUNTS)
  return {
    courseId,
    teacherCount: counts ? Number(counts[1]) : null,
    studentCount: counts ? Number(counts[2]) : null,
    membersText,
  }
}
