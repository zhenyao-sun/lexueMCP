import { mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { LexueError } from './errors.js'

export const LEXUE_ORIGIN = 'https://zy-eclass.bit.edu.cn'
export const COURSE_LIST = '/user/courses'
const AUTH_HOSTS = new Set(['sso.bit.edu.cn', 'zy-identity.bit.edu.cn'])
const PROJECT_DIR = fileURLToPath(new URL('../', import.meta.url))
const TIMEOUT = 40000

function within(parent, child) {
  const suffix = relative(parent, child)
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !suffix.startsWith(sep))
}

function checkProfile(directory) {
  const personalChrome = join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
  if (within(personalChrome, directory) || within(PROJECT_DIR, directory) || within(directory, personalChrome)) {
    throw new LexueError('INVALID_PROFILE', '请选择仓库外、独立于日常 Chrome 的数据目录。')
  }
}

export function isLoginPage(value) {
  const url = new URL(value)
  return AUTH_HOSTS.has(url.hostname) || (
    url.origin === LEXUE_ORIGIN && /^\/(?:user\/)?(?:login|signin)(?:\/|$)/i.test(url.pathname)
  )
}

function isLexuePage(value) {
  return new URL(value).origin === LEXUE_ORIGIN
}

export async function requireSite(page) {
  if (isLoginPage(page.url())) {
    await page.bringToFront().catch(() => {})
    throw new LexueError('LOGIN_REQUIRED', '请在 lexueMCP 专用 Chrome 中完成北理工登录，返回课程页后重试。')
  }
  if (!isLexuePage(page.url())) {
    throw new LexueError('UNEXPECTED_PAGE', '专用 Chrome 未停在新乐学页面。请检查浏览器中的跳转结果。')
  }
}

export async function visit(page, route, ready = undefined) {
  const url = new URL(route, LEXUE_ORIGIN)
  if (url.origin !== LEXUE_ORIGIN) throw new LexueError('UNEXPECTED_PAGE', '只能打开新乐学站内页面。')

  if (!isLoginPage(page.url())) {
    const response = await page.goto(url.href, { waitUntil: 'commit', timeout: TIMEOUT })
    if ([401, 403].includes(response?.status())) {
      throw new LexueError('FORBIDDEN', '当前账号没有权限访问该页面。')
    }
    if (response?.status() >= 400) throw new LexueError('SITE_ERROR', '新乐学未能加载该页面。', { status: response.status() })
  }
  await requireSite(page)
  if (!ready) return

  const forbidden = page.getByText(/^(您没有权限(?:访问此页面)?|无权访问|没有访问权限|403 Forbidden)[。！!]?$/).first()
  try {
    const outcome = await Promise.any([
      ready.waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => 'ready'),
      page.waitForURL(isLoginPage, { waitUntil: 'commit', timeout: TIMEOUT }).then(() => 'login'),
      forbidden.waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => 'forbidden'),
    ])
    await requireSite(page)
    if (outcome === 'forbidden') throw new LexueError('FORBIDDEN', '当前账号没有权限访问该页面。')
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error
    await requireSite(page)
    throw new LexueError('PAGE_NOT_READY', '页面未显示预期的新乐学控件。请检查专用 Chrome 中的页面。')
  }
}

export class ChromeSession {
  #context
  #page
  #queue = Promise.resolve()
  #closed = false

  constructor({ profile = process.env.LEXUE_PROFILE_DIR, headless = false } = {}) {
    this.profile = resolve(profile || join(homedir(), 'Library', 'Application Support', 'lexueMCP', 'chrome'))
    this.headless = headless
    checkProfile(this.profile)
  }

  async #getPage() {
    if (this.#closed) throw new LexueError('SESSION_CLOSED', 'lexueMCP 已关闭。')
    if (!this.#context) {
      await mkdir(dirname(this.profile), { recursive: true, mode: 0o700 })
      checkProfile(join(await realpath(dirname(this.profile)), this.profile.split(sep).at(-1)))
      await mkdir(this.profile, { mode: 0o700, recursive: true })
      checkProfile(await realpath(this.profile))
      try {
        this.#context = await chromium.launchPersistentContext(this.profile, {
          channel: 'chrome',
          headless: this.headless,
          chromiumSandbox: true,
          ignoreDefaultArgs: ['--disable-client-side-phishing-detection', '--unsafely-disable-devtools-self-xss-warnings'],
          args: ['--disable-extensions'],
          viewport: null,
          acceptDownloads: true,
          timeout: 20000,
        })
      } catch (error) {
        if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(error.message)) {
          throw new LexueError('PROFILE_IN_USE', '另一个 lexueMCP 进程正在使用专用 Chrome。请关闭该会话后重试。')
        }
        throw new LexueError('CHROME_START_FAILED', '无法启动专用 Chrome。请确认已安装 Google Chrome 且可写入专用配置目录。')
      }
      this.#context.on('close', () => {
        this.#context = undefined
        this.#page = undefined
      })
      this.#context.setDefaultTimeout(8000)
      if (this.#closed) {
        await this.#context.close()
        throw new LexueError('SESSION_CLOSED', 'lexueMCP 已关闭。')
      }
    }
    if (!this.#page || this.#page.isClosed()) {
      this.#page = this.#context.pages().find(page => isLexuePage(page.url()) || isLoginPage(page.url()))
        ?? this.#context.pages().find(page => page.url() === 'about:blank')
        ?? await this.#context.newPage()
    }
    return this.#page
  }

  run(task) {
    const next = this.#queue.then(async () => task(await this.#getPage()))
    this.#queue = next.catch(() => {})
    return next
  }

  async close() {
    this.#closed = true
    await this.#context?.close()
  }
}
