import { constants } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { LEXUE_ORIGIN, requireSite, visit } from './browser.js'
import { LexueError } from './errors.js'
import {
  action, checkedFiles, command, curriculumText, fillEditor, labelPattern, normalize, one, openCourse,
  setDate, setText, uploadFiles, verifyItemPath,
} from './ui.js'

const modules = {
  assignments: { toolbar: ['新增', '新增作业'], empty: /该课程还没有任何作业|暂无(?:任何)?作业/, path: 'homework' },
  courseware: { toolbar: ['新增'], empty: /未找到符合条件的课件|暂无(?:任何)?课件/, path: 'courseware' },
  announcements: { toolbar: ['我要发公告', '新增公告', '发布公告'], empty: /暂无(?:任何)?公告|没有(?:任何)?公告/, path: 'bulletin' },
}

function visibleActions(page, titles) {
  return titles.map(title => command(page, 'button', title).or(command(page, 'link', title)))
    .reduce((all, next) => all.or(next))
}

async function moduleView(page, section, courseId) {
  const module = modules[section]
  const info = await page.evaluate(({ root, section }) => {
    const clean = value => value.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim()
    const visible = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden'
    const region = document.querySelector('main, [role="main"]') || document.body
    const fullText = region.innerText || ''
    const menu = /(?:^|\n)\s*学习分析\s*\n/.exec(fullText)
    const fromMenu = menu ? fullText.slice(menu.index + menu[0].length) : fullText
    const contentText = fromMenu.split(/Copyright\s*©/)[0].trim()
    const items = []
    const seen = new Set()

    function addItem(element, name, url = null) {
      if (!name || seen.has(url || name)) return
      seen.add(url || name)
      const recordText = element.innerText?.trim() || name
      const status = recordText.match(/未发布|已发布|定时发布|已关闭|已结束/)?.[0] || null
      const fieldNumber = label => {
        const result = recordText.match(new RegExp(`(?:${label})\\s*[：:]?\\s*(\\d+)`))
          || recordText.match(new RegExp(`(\\d+)\\s*(?:${label})`))
        return result ? Number(result[1]) : null
      }
      items.push({ title: name, url, status, text: recordText,
        ...(section === 'assignments' ? {
          submitted: fieldNumber('已提交|已交'),
          missing: fieldNumber('未提交|未交'),
          pendingReview: fieldNumber('待批改|未批改'),
        } : {}),
      })
    }

    for (const link of region.querySelectorAll('a[href]')) {
      if (!visible(link)) continue
      const url = new URL(link.href)
      if (url.origin !== location.origin) continue
      if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) continue
      if (url.pathname === root && !/\d/.test(`${url.search}${url.hash}`)) continue
      const title = clean(link.innerText || link.getAttribute('aria-label') || '')
      if (!title || /^(新增|编辑|删除|发布|查看|批改|下载)(?:作业|课件|公告)?$/.test(title)) continue
      const card = link.closest('tr, li, article, [role="row"], [data-activity-id]') || link.parentElement
      addItem(card, title, url.href)
    }
    if (section === 'announcements' && !items.length) {
      for (const card of region.querySelectorAll('article, [data-bulletin-id], [data-announcement-id]')) {
        if (!visible(card)) continue
        const title = card.querySelector('h2, h3, h4, [role="heading"]')
        if (title) addItem(card, clean(title.innerText))
      }
    }
    return { items, contentText }
  }, { root: `/course/${courseId}/${module.path}`, section })
  const empty = module.empty.test(info.contentText)
  return { section, courseId, state: empty ? 'empty' : info.items.length ? 'items' : 'unclassified', ...info }
}

async function openModule(page, courseId, section) {
  const module = modules[section]
  await openCourse(page, courseId, section)
  const empty = page.getByText(module.empty).filter({ visible: true })
  if (section !== 'announcements') {
    await visibleActions(page, module.toolbar).or(empty).first().waitFor({ state: 'visible', timeout: 25000 })
  } else {
    const toolbar = visibleActions(page, module.toolbar)
    const add = command(page, 'button', '公告')
    await toolbar.or(add).or(empty).first().waitFor({ state: 'visible', timeout: 20000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error
      // Some deployments render announcements directly inside the course area without an empty label.
    })
  }
  await requireSite(page)
}

export async function listActivity(page, { courseId, section }) {
  await openModule(page, courseId, section)
  const module = modules[section]
  await page.waitForFunction(({ root, empty }) => {
    if (new RegExp(empty).test(document.body.innerText)) return true
    return Array.from(document.querySelectorAll('a[href], article h2, article h3')).some(element => {
      if (!element.getClientRects().length) return false
      if (!element.href) return true
      const url = new URL(element.href)
      return url.origin === location.origin && (
        url.pathname.startsWith(`${root}/`) || (url.pathname === root && /\d/.test(url.hash))
      )
    })
  }, { root: `/course/${courseId}/${module.path}`, empty: module.empty.source }, { timeout: 10000 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error
  })
  await requireSite(page)
  return moduleView(page, section, courseId)
}

export async function readCourseSection(page, { courseId, section }) {
  await openCourse(page, courseId, section)
  const content = await page.waitForFunction(curriculumText, undefined, { timeout: 18000 })
  try {
    await requireSite(page)
    return { courseId, section, url: page.url(), text: await content.jsonValue() }
  } finally {
    await content.dispose()
  }
}

async function anchoredItem(page, section, courseId, title) {
  const data = await moduleView(page, section, courseId)
  const matches = data.items.filter(item => item.title === title)
  if (matches.length > 1) throw new LexueError('AMBIGUOUS_ITEM', '有多个同名条目，不能确定目标。', { title })
  const item = matches[0]
  if (item?.url) {
    const link = await one(page.locator('a[href]').and(page.getByRole('link', { name: labelPattern(title) }))
      .filter({ visible: true }), title)
    if (await link.evaluate(element => element.href) !== item.url) {
      throw new LexueError('ITEM_CHANGED', '页面中的条目链接已变化，请重新查询。', { title })
    }
    return link
  }
  return one(page.getByText(title, { exact: true }).filter({ visible: true }), title)
}

async function itemAction(page, { section, courseId, title }, label) {
  const item = await anchoredItem(page, section, courseId, title)
  const otherTitles = (await moduleView(page, section, courseId)).items.filter(record => record.title !== title).map(record => record.title)
  let parent = item.locator('..')
  for (let depth = 0; depth < 5; depth += 1, parent = parent.locator('..')) {
    const outsideItem = await parent.evaluate((element, others) => {
      if (element.matches('main, [role="main"], body, html')) return true
      const lines = new Set(element.innerText.split(/\n+/).map(line => line.trim()))
      return others.some(other => lines.has(other))
    }, otherTitles)
    if (outsideItem) break
    const controls = visibleActions(parent, [label])
    if (await controls.count()) return one(controls, label)
  }
  throw new LexueError('CONTROL_NOT_FOUND', `未在「${title}」条目中找到可确定的「${label}」操作。`)
}

async function firstAction(page, labels) {
  for (const label of labels) {
    if (await visibleActions(page, [label]).count()) return action(page, label)
  }
  throw new LexueError('CONTROL_NOT_FOUND', `没有显示预期的操作（${labels.join('、')}）。`)
}

export async function getActivity(page, { courseId, section, title }) {
  await openModule(page, courseId, section)
  const item = await anchoredItem(page, section, courseId, title)
  const href = await item.getAttribute('href')
  if (href && !href.startsWith('javascript:') && href !== '#') {
    await visit(page, verifyItemPath(new URL(href, page.url()), courseId, section), page.getByText(title, { exact: true }).first())
  } else {
    await item.click()
    await requireSite(page)
  }
  verifyItemPath(page.url(), courseId, section)
  return { title, ...await moduleView(page, section, courseId) }
}

async function fillAssignment(page, args, markWrite) {
  const titleInput = command(page, 'textbox', '作业标题').or(page.getByLabel(labelPattern('作业标题')))
  await titleInput.first().waitFor({ state: 'visible', timeout: 20000 })
  if (args.title !== undefined) await setText(page, '作业标题', args.title)
  if (args.description !== undefined) await fillEditor(page, '作业说明', args.description)
  if (args.startsAt !== undefined) await setDate(page, '开始时间', args.startsAt)
  if (args.dueAt !== undefined) await setDate(page, '结束时间', args.dueAt)
  if (args.files?.length) return uploadFiles(page, args.files, markWrite)
  return []
}

async function saveActivity(page, details, label, markWrite) {
  const save = await firstAction(page, Array.isArray(label) ? label : [label])
  markWrite()
  await save.click()
  await save.waitFor({ state: 'hidden', timeout: 15000 })
  await page.getByText(details.title, { exact: true }).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 20000 })
  await requireSite(page)
  const view = await moduleView(page, details.section, details.courseId)
  const platformState = view.items.find(item => item.title === details.title)?.status ?? null
  if (details.files?.length) {
    const detail = await getActivity(page, details)
    if (!details.files.every(filename => detail.contentText.includes(filename))) {
      throw new LexueError('ATTACHMENT_NOT_VERIFIED', '平台保存后未能逐一核对附件。', { files: details.files })
    }
  }
  return { ...details, platformState, verified: details.files?.length ? 'title_and_files_visible' : 'title_visible' }
}

async function ensureUniqueTitle(page, title) {
  if (await page.getByText(title, { exact: true }).filter({ visible: true }).count()) {
    throw new LexueError('DUPLICATE_TITLE', '当前页面已有同名条目，请使用独立标题以核验创建结果。')
  }
}

export async function createAssignment(page, args, markWrite) {
  if (args.files?.length) await checkedFiles(args.files)
  await openModule(page, args.courseId, 'assignments')
  await ensureUniqueTitle(page, args.title)
  await (await firstAction(page, ['新增作业', '新增'])).click()
  const files = await fillAssignment(page, args, markWrite)
  return saveActivity(page, {
    courseId: args.courseId, section: 'assignments', title: args.title, files,
  }, args.publish ? '保存并发布' : '保存', markWrite)
}

export async function updateAssignment(page, { courseId, title, changes }, markWrite) {
  if (changes.files?.length) await checkedFiles(changes.files)
  await openModule(page, courseId, 'assignments')
  if (changes.title && changes.title !== title) await ensureUniqueTitle(page, changes.title)
  await (await itemAction(page, { courseId, title, section: 'assignments' }, '编辑')).click()
  const files = await fillAssignment(page, changes, markWrite)
  return saveActivity(page, {
    courseId, section: 'assignments', title: changes.title ?? title, files,
  }, changes.publish ? '保存并发布' : '保存', markWrite)
}

export async function listSubmissions(page, { courseId, title }) {
  await openModule(page, courseId, 'assignments')
  const grade = await itemAction(page, { courseId, section: 'assignments', title }, '批改')
    .catch(error => {
      if (error.code !== 'CONTROL_NOT_FOUND') throw error
      return itemAction(page, { courseId, section: 'assignments', title }, '批改作业')
    })
  await grade.click()
  const marker = page.getByText(/^(学生姓名|学生学号|姓名|学号|提交记录|暂无提交|暂无学生提交记录)$/).filter({ visible: true }).first()
  await marker.waitFor({ state: 'visible', timeout: 20000 })
  await requireSite(page)
  const view = await moduleView(page, 'assignments', courseId)
  return { courseId, title, submissionsText: view.contentText }
}

export async function uploadCourseware(page, args, markWrite) {
  await checkedFiles(args.files)
  await openModule(page, args.courseId, 'courseware')
  await ensureUniqueTitle(page, args.title)
  const add = await action(page, '新增')
  const choices = visibleActions(page, ['参考资料', '参考文件'])
  await add.hover()
  if (!(await choices.count())) await add.click()
  await choices.first().waitFor({ state: 'visible' })
  await (await one(choices, '参考资料')).click()
  const detail = page.getByText(/^\s*\*?\s*(标题|课件标题|参考资料标题)\s*\*?\s*$/).filter({ visible: true }).first()
  await detail.waitFor({ state: 'visible' })
  const titleLabel = normalize(await detail.innerText()).replace(/^(\*\s*)|\s*\*$/g, '')
  await setText(page, titleLabel, args.title)
  if (args.description !== undefined) await fillEditor(page, '说明', args.description)
  const files = await uploadFiles(page, args.files, markWrite)
  return saveActivity(page, { courseId: args.courseId, section: 'courseware', title: args.title, files },
    args.publish ? '保存并发布' : '保存', markWrite)
}

export async function saveAnnouncement(page, { courseId, title, body, existingTitle, files: paths }, markWrite) {
  if (paths?.length) await checkedFiles(paths)
  const section = 'announcements'
  await openModule(page, courseId, section)
  if (title !== existingTitle) await ensureUniqueTitle(page, title)
  if (existingTitle) {
    await (await itemAction(page, { courseId, section, title: existingTitle }, '编辑')).click()
  } else {
    const add = await firstAction(page, modules.announcements.toolbar).catch(error => {
      if (error.code !== 'CONTROL_NOT_FOUND') throw error
      return one(command(page, 'button', '公告'), '新增公告')
    })
    await add.click()
  }
  const label = page.getByText(/^\s*\*?\s*(公告标题|标题)\s*\*?\s*$/).filter({ visible: true }).first()
  await label.waitFor({ state: 'visible' })
  await setText(page, normalize(await label.innerText()).replace(/^(\*\s*)|\s*\*$/g, ''), title)
  await fillEditor(page, '公告内容', body)
  const files = paths?.length ? await uploadFiles(page, paths, markWrite) : []
  return saveActivity(page, { courseId, section, title, files }, ['保存并发布', '发布', '保存'], markWrite)
}

export async function deleteActivity(page, { courseId, section, title }, markWrite) {
  await openModule(page, courseId, section)
  const item = await anchoredItem(page, section, courseId, title)
  const remove = await itemAction(page, { courseId, section, title }, '删除')
  markWrite()
  await remove.click()
  const confirmation = page.getByText(/确认删除|确定要删除|删除后无法恢复/).filter({ visible: true }).first()
  try {
    await confirmation.waitFor({ state: 'visible', timeout: 3500 })
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'))
      .or(page.locator('.modal-dialog')).filter({ has: confirmation, visible: true })
    await (await firstAction(await one(dialog, '删除确认弹窗'), ['确认', '确定', '删除'])).click()
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error
  }
  await item.waitFor({ state: 'hidden', timeout: 12000 })
  await openModule(page, courseId, section)
  if (await page.getByText(title, { exact: true }).filter({ visible: true }).count()) {
    throw new LexueError('DELETE_NOT_VERIFIED', '重新打开列表后仍能找到该条目。')
  }
  return { courseId, section, title, deleted: true }
}

export async function downloadAttachment(page, args, markWrite) {
  const { courseId, section, title, fileName, directory } = args
  if (!isAbsolute(directory) || !(await stat(directory).catch(() => null))?.isDirectory()) {
    throw new LexueError('INVALID_DIRECTORY', '下载目录必须是本机上已存在的绝对路径。')
  }
  if (basename(fileName) !== fileName || ['.', '..'].includes(fileName)) {
    throw new LexueError('INVALID_FILENAME', '附件名不能包含目录。')
  }
  await getActivity(page, { courseId, section, title })
  const link = await one(command(page, 'link', fileName), fileName)
  const target = await link.getAttribute('href')
  if (target && new URL(target, page.url()).origin !== LEXUE_ORIGIN) {
    throw new LexueError('EXTERNAL_ATTACHMENT', '文件链接不在新乐学站内，暂未自动下载。')
  }
  const destination = join(directory, fileName)
  if (await stat(destination).catch(() => null)) throw new LexueError('FILE_EXISTS', '目标目录中已有同名文件。')
  const started = page.waitForEvent('download', { timeout: 20000 })
  const [download] = await Promise.all([started, link.click()])
  const source = await download.path()
  markWrite()
  try {
    await copyFile(source, destination, constants.COPYFILE_EXCL)
  } catch (error) {
    if (error.code === 'EEXIST') throw new LexueError('FILE_EXISTS', '目标目录中已有同名文件。')
    throw error
  }
  return { courseId, section, title, fileName, path: destination, bytes: (await stat(destination)).size }
}
