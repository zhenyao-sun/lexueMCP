import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { LexueError } from './errors.js'
import { LEXUE_ORIGIN, requireSite, visit } from './browser.js'

const ICONS = '[\\s\\uE000-\\uF8FF]*'
const MODULES = {
  content: { path: 'content', label: '章节' },
  settings: { path: 'edit', label: '课程设置' },
  members: { path: 'enrollments', label: '班级成员' },
  assignments: { path: 'homework', label: '作业' },
  courseware: { path: 'courseware', label: '课件' },
  announcements: { path: 'bulletin', label: '公告' },
  exams: { path: 'exam', label: '测试' },
  discussions: { path: 'forum', label: '讨论' },
  questionnaires: { path: 'questionnaire', label: '问卷' },
  questionBank: { path: 'subject-lib', label: '课程题库' },
  rollCall: { path: 'rollcall', label: '点名记录' },
  groups: { path: 'group-set', label: '分组学习' },
  grades: { path: 'score', label: '成绩' },
  analytics: { path: 'stat', label: '学习分析' },
}

export function labelPattern(text) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${ICONS}\\*?\\s*${escaped}\\s*\\*?${ICONS}$`)
}

export function normalize(value) {
  return value?.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim() || ''
}

export function command(scope, role, label) {
  const pattern = labelPattern(label)
  const semantic = scope.getByRole(role, { name: pattern })
  const locator = role === 'link'
    ? semantic.or(scope.locator('a:not([href])').filter({ hasText: pattern }))
    : semantic
  return locator.filter({ visible: true })
}

export function courseNav(page, section) {
  return command(page, 'link', MODULES[section].label)
}

export async function openCourse(page, id, section, readiness) {
  const path = `/course/${id}/${MODULES[section].path}`
  await visit(page, path, courseNav(page, 'content').first())
  if (new URL(page.url()).pathname.replace(/\/$/, '') !== path) {
    throw new LexueError('UNEXPECTED_PAGE', '新乐学未显示指定课程模块。', { courseId: id, section })
  }
  if (!await courseNav(page, 'settings').count()) {
    throw new LexueError('FORBIDDEN', '该课程没有显示教师课程设置入口。', { courseId: id })
  }
  if (readiness) await readiness.waitFor({ state: 'visible', timeout: 20000 })
  return path
}

export async function one(locator, label) {
  const found = await locator.count()
  if (found === 1) return locator
  throw new LexueError(found ? 'AMBIGUOUS_CONTROL' : 'CONTROL_NOT_FOUND',
    found ? `页面有多个「${label}」控件，无法确定目标。` : `页面没有显示「${label}」控件。`)
}

export async function action(scope, label) {
  const button = command(scope, 'button', label)
  if (await button.count()) return one(button, label)
  return one(command(scope, 'link', label), label)
}

export async function field(scope, label) {
  const textbox = command(scope, 'textbox', label)
  if (await textbox.count()) return one(textbox, label)
  const labeled = scope.getByLabel(labelPattern(label)).filter({ visible: true })
  if (await labeled.count()) return one(labeled, label)
  const placeholder = scope.getByPlaceholder(label, { exact: true }).filter({ visible: true })
  if (await placeholder.count()) return one(placeholder, label)
  const text = scope.getByText(labelPattern(label)).filter({ visible: true })
  if (await text.count() === 1) {
    let parent = text.locator('..')
    for (let depth = 0; depth < 3; depth += 1, parent = parent.locator('..')) {
      const inputs = parent.locator('input:not([type="hidden"], [type="radio"], [type="checkbox"]), textarea').filter({ visible: true })
      if (await inputs.count()) return one(inputs, label)
    }
  }
  throw new LexueError('CONTROL_NOT_FOUND', `页面没有显示「${label}」输入框。`)
}

export function curriculumText() {
  const stripped = document.body.innerText.split(/Copyright\s*©/)[0]
  const menu = /(?:^|\n)\s*学习分析\s*\n/.exec(stripped)
  return (menu ? stripped.slice(menu.index + menu[0].length) : stripped).trim()
}

export async function setText(scope, label, value) {
  const textbox = await field(scope, label)
  await textbox.fill(value)
  await textbox.blur()
  if (await textbox.inputValue() !== value) {
    throw new LexueError('FIELD_NOT_SET', `「${label}」没有接受指定值。`)
  }
}

export async function setRadio(scope, label) {
  const radio = await one(command(scope, 'radio', label), label)
  if (!await radio.isChecked()) await radio.check()
}

export async function setDate(scope, label, value) {
  const input = await field(scope, label)
  if (!await input.isEditable()) {
    throw new LexueError('FIELD_NOT_EDITABLE', `「${label}」使用了暂未支持的日期选择器。`)
  }
  const type = await input.getAttribute('type')
  const entered = type === 'datetime-local' ? value.replace(' ', 'T') : value
  await input.fill(entered)
  await input.blur()
  if (!(await input.inputValue()).replace('T', ' ').startsWith(value.replace('T', ' '))) {
    throw new LexueError('FIELD_NOT_SET', `「${label}」没有接受指定日期。`)
  }
}

export async function fillEditor(scope, label, value) {
  let editor = command(scope, 'textbox', label)
  if (await editor.count() === 1 && await editor.evaluate(el => el.matches('input, textarea, [contenteditable="true"]'))) {
    await editor.fill(value)
    await editor.blur()
    return
  }
  const frames = scope.locator('iframe').filter({ visible: true })
  if (await frames.count() === 1) {
    editor = frames.contentFrame().locator('[contenteditable="true"]').filter({ visible: true })
  } else {
    editor = scope.locator('[contenteditable="true"]').filter({ visible: true })
  }
  await (await one(editor, label)).fill(value)
  await editor.blur()
}

export async function checkedFiles(paths) {
  for (const path of paths) {
    try {
      if (!isAbsolute(path) || !(await stat(path)).isFile()) throw new Error('not a file')
      await access(path, constants.R_OK)
    } catch {
      throw new LexueError('FILE_NOT_READABLE', '请提供所在 Mac 上可读取的本地文件绝对路径。', { file: basename(path) })
    }
  }
  const names = paths.map(path => basename(path))
  if (new Set(names).size !== names.length) {
    throw new LexueError('AMBIGUOUS_FILE', '请为同一次上传的文件使用不同的文件名。')
  }
  return names
}

function fileNameMetadata(scope, name) {
  // The resource picker splits the visible stem and extension. The tooltip keeps the full name.
  const quoted = name.replace(/["\\\u0000-\u001f\u007f]/g, char => '\\' + char.codePointAt(0).toString(16) + ' ')
  return scope.locator([
    '.file-name[original-title="' + quoted + '"]',
    '.file-name[tipsy-literal="' + quoted + '"]',
    '.file-name [original-title="' + quoted + '"]',
  ].join(', ')).filter({ visible: true })
}

export function displayedFile(scope, name) {
  return fileNameMetadata(scope, name).or(scope.getByText(name, { exact: true }).filter({ visible: true }))
}

export async function uploadFiles(page, paths, markWrite) {
  const names = await checkedFiles(paths)
  await requireSite(page)
  await (await action(page, '添加文件')).click()
  const local = command(page, 'link', '本地上传')
  await local.waitFor({ state: 'visible' })
  const picker = await one(page.locator('dialog, [role="dialog"], .file-select.popup-area')
    .filter({ has: local, visible: true }), '选择附件')
  await local.click()
  const upload = command(picker, 'link', '上传').or(command(picker, 'button', '上传'))
  await upload.first().waitFor({ state: 'visible' })
  const uploadButton = await one(upload, '上传')
  const uploadFile = picker.getByText(labelPattern('上传文件')).filter({ visible: true })
  const selection = page.waitForEvent('filechooser', { timeout: 15000 })
  const [chooser] = await Promise.all([selection, (async () => {
    await uploadButton.click()
    const menuOpened = await Promise.race([
      selection.then(() => false),
      uploadFile.first().waitFor({ state: 'visible', timeout: 15000 }).then(() => true),
    ])
    if (menuOpened) await (await one(uploadFile, '上传文件')).click()
  })()])
  await requireSite(page)
  markWrite('attachment_upload')
  await chooser.setFiles(paths)
  const nativePicker = await picker.evaluate(el => el.matches('.file-select.popup-area'))
  const selected = picker.locator('label.file-list-item:has(input:checked:enabled)').filter({ visible: true })
  await Promise.all(names.map(name => {
    const receipt = nativePicker ? fileNameMetadata(selected, name) : displayedFile(picker, name)
    return receipt.first().waitFor({ timeout: 30000 })
  }))
  if (nativePicker && await selected.count() !== names.length) {
    throw new LexueError('AMBIGUOUS_FILE', '附件选择器中的已选文件与本次上传不一致。')
  }
  const confirm = await action(picker, '确认')
  await confirm.click({ timeout: 30000 })
  await picker.waitFor({ state: 'hidden' })
  await Promise.all(names.map(name => displayedFile(page, name).first().waitFor({ timeout: 10000 })))
  return names
}

export function verifyItemPath(href, courseId, module) {
  const url = new URL(href, LEXUE_ORIGIN)
  const root = `/course/${courseId}/${MODULES[module].path}`
  if (url.origin !== LEXUE_ORIGIN || (url.pathname !== root && !url.pathname.startsWith(`${root}/`))) {
    throw new LexueError('UNEXPECTED_PAGE', '条目链接超出当前课程模块。')
  }
  return `${url.pathname}${url.search}${url.hash}`
}
