export class LexueError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.code = code
    this.details = details
  }
}

export function errorResult(error) {
  if (error instanceof LexueError) {
    return { code: error.code, message: error.message, ...error.details }
  }
  if (error?.name === 'TimeoutError') {
    return { code: 'PAGE_NOT_READY', message: '等待新乐学页面超时。请检查专用 Chrome 中的页面状态。' }
  }
  return { code: 'UNEXPECTED_ERROR', message: '未能完成操作。请检查专用 Chrome 中的页面状态。' }
}
