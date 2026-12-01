import { readFile } from 'node:fs/promises'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod/v4'
import { ChromeSession } from './browser.js'
import { errorResult, LexueError } from './errors.js'
import { createCourse, getCourse, listCourses, listMembers, showLogin, updateCourse } from './courses.js'
import {
  createAssignment, deleteActivity, downloadAttachment, getActivity, listActivity, listSubmissions,
  readCourseSection, saveAnnouncement, updateAssignment, uploadCourseware,
} from './activities.js'

const courseId = z.string().regex(/^\d{1,15}$/).describe('新乐学课程编号，例如 lexue_list_courses 返回的 courseId')
const title = z.string().trim().min(1).max(200)
const body = z.string().max(30000)
const path = z.string().min(1).max(4096).describe('用户已指定的本地绝对路径')
const files = z.array(path).min(1).max(20)
const date = z.iso.date().describe('新乐学页面显示的本地日期 YYYY-MM-DD')
const localDateTime = z.iso.datetime({ local: true })
const dateTime = z.string().regex(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?$/)
  .refine(value => localDateTime.safeParse(value.replace(' ', 'T')).success, '需要有效的本地日期和时间')
  .describe('新乐学页面显示的本地时间 YYYY-MM-DD HH:mm')
const section = z.enum(['assignments', 'courseware', 'announcements'])
const courseSection = z.enum(['content', 'exams', 'discussions', 'questionnaires', 'questionBank', 'rollCall', 'groups', 'grades', 'analytics'])
const target = { courseId, title, section }
const courseChanges = z.strictObject({
  name: title.optional(),
  courseCode: z.string().max(200).optional(),
  subjectCode: z.string().max(200).optional(),
  description: body.optional(),
  credits: z.string().regex(/^\d+(?:\.\d+)?$/).optional(),
  startsOn: date.optional(),
  endsOn: date.optional(),
  courseType: z.enum(['general', 'template', 'test']).optional(),
}).refine(changes => Object.keys(changes).length > 0, '至少提供一个需要修改的字段')
const assignmentFields = {
  description: body.optional(),
  startsAt: dateTime.optional(),
  dueAt: dateTime.optional(),
  files: files.optional(),
  publish: z.boolean().optional().describe('只有用户明确要求发布时才设为 true'),
}
const assignmentChanges = z.strictObject({ title: title.optional(), ...assignmentFields })
  .refine(changes => Object.keys(changes).length > 0, '至少提供一个需要修改的字段')

const tools = [
  ['lexue_open_login', '登录新乐学', '打开专用 Chrome 的新乐学登录或课程列表。需要验证时由用户在北理工登录页完成。', {}, showLogin, 'local'],
  ['lexue_list_courses', '列出我的课程', '读取课程列表的一页，返回课程编号、学期和代码。可在这一页筛选名称、代码和学期。', {
    name: title.optional(), courseCode: z.string().min(1).max(200).optional(), term: z.string().min(1).max(60).optional(),
    pageNumber: z.number().int().positive().max(1000).default(1),
    teachingOnly: z.boolean().default(false).describe('为 true 时仅保留页面显示开始授课入口的课程，部分测试课不显示该入口。'),
  }, listCourses],
  ['lexue_get_course', '读取课程基本设置', '读取指定课程的基本设置及课程类型。', { courseId }, getCourse],
  ['lexue_create_course', '新建课程', '按用户给出的名称新建课程。平台预设为一般课程。返回新课程编号。', { name: title }, createCourse, 'write'],
  ['lexue_update_course', '修改课程基本设置', '修改指定课程的基本设置，重新打开设置页核对。', {
    courseId, changes: courseChanges,
  }, updateCourse, 'write'],
  ['lexue_list_members', '读取班级成员', '读取指定课程的教师、学生人数及成员页可见业务信息。', { courseId }, listMembers],
  ['lexue_read_course_section', '读取课程其他模块', '读取课程章节、测试、讨论、问卷、题库、点名、分组、成绩或学习分析的可见文字。', { courseId, section: courseSection }, readCourseSection],
  ['lexue_list_assignments', '列出作业', '读取指定课程的作业列表及其显示的提交、待批改状态。', { courseId }, (page, args) => listActivity(page, { ...args, section: 'assignments' })],
  ['lexue_list_courseware', '列出课件', '读取指定课程课件列表及页面显示的状态。', { courseId }, (page, args) => listActivity(page, { ...args, section: 'courseware' })],
  ['lexue_list_announcements', '列出课程公告', '读取指定课程公告列表。', { courseId }, (page, args) => listActivity(page, { ...args, section: 'announcements' })],
  ['lexue_get_activity', '读取课程条目', '按精确标题查看作业、课件或公告。发现同名条目时返回歧义，便于核对。', target, getActivity],
  ['lexue_create_assignment', '新建作业', '新建作业并保存。可上传用户指定的本地附件，只有 publish=true 时才发布。', {
    courseId, title, ...assignmentFields,
  }, createAssignment, 'write'],
  ['lexue_update_assignment', '编辑或发布作业', '按精确标题定位作业，编辑字段或附件。发布需要明确提供 publish=true。', {
    courseId, title, changes: assignmentChanges,
  }, updateAssignment, 'write'],
  ['lexue_list_submissions', '读取作业提交', '进入指定作业的提交或批改页面，返回平台显示的学生提交业务信息。', { courseId, title }, listSubmissions],
  ['lexue_upload_courseware', '上传参考资料课件', '把用户指定的本地文件添加到指定课程的参考资料。只有 publish=true 时才发布。', {
    courseId, title, description: body.optional(), files, publish: z.boolean().default(false),
  }, uploadCourseware, 'write'],
  ['lexue_save_announcement', '发布或编辑课程公告', '保存课程公告的标题、正文及可选本地附件。平台可能立即发布。编辑时给出现有标题。', {
    courseId, title, body: body.min(1), existingTitle: title.optional(), files: files.optional(),
  }, saveAnnouncement, 'write'],
  ['lexue_delete_activity', '删除课程条目', '按课程、模块和精确标题删除作业、课件或公告。需先由用户确认目标和删除影响。', {
    ...target, confirmed: z.literal(true).describe('用户已明确批准删除这一条目'),
  }, deleteActivity, 'delete'],
  ['lexue_download_attachment', '下载课程附件', '把指定条目的附件下载到已存在的本地目录。保留同名的本地文件。', {
    ...target, fileName: title, directory: path,
  }, downloadAttachment, 'local'],
]

function response(data, isError = false) {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError } : {}) }
}

export function buildServer({ session = new ChromeSession() } = {}) {
  const server = new McpServer({ name: 'lexueMCP', version: '0.1.0' }, {
    instructions: '使用用户当前在独立 Chrome 内登录的北理工教师账号。先查明课程编号和目标。登录失效时先用 lexue_open_login。若写操作返回 WRITE_OUTCOME_UNKNOWN，先读取该条目核对状态再决定下一步。',
  })
  server.registerTool('lexue_capabilities', {
    title: '查看 lexueMCP 能力目录',
    description: '读取能力来源、支持状态和待验收项，无需登录新乐学。',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => response({ markdown: await readFile(new URL('../CAPABILITIES.md', import.meta.url), 'utf8') }))

  for (const [name, title, description, shape, run, impact = 'read'] of tools) {
    server.registerTool(name, {
      title, description, inputSchema: z.strictObject(shape),
      annotations: {
        readOnlyHint: impact === 'read',
        destructiveHint: impact === 'delete' || name === 'lexue_update_course' || name === 'lexue_update_assignment' || name === 'lexue_save_announcement',
        idempotentHint: impact === 'read',
        openWorldHint: true,
      },
    }, async args => {
      let writeStage
      const markWrite = (stage = 'operation') => { writeStage = stage }
      try {
        return response(await session.run(page => run(page, args, markWrite)))
      } catch (error) {
        const result = errorResult(error)
        if (writeStage && !(error instanceof LexueError && error.code === 'FILE_EXISTS')) {
          const message = {
            attachment_upload: '操作停在附件阶段，文件可能已写入个人资源库。先核对资源库和目标条目，再决定是否重试。',
            activity_save: '已尝试保存课程条目。先按课程编号和标题核对条目及附件，再决定是否重试。',
          }[writeStage] ?? '已发出写入操作，但结果未完全核验。先读取新乐学中的当前状态，再决定是否重试。'
          return response({
            code: 'WRITE_OUTCOME_UNKNOWN',
            stage: writeStage,
            message,
            cause: result,
          }, true)
        }
        return response(result, true)
      }
    })
  }
  return server
}
