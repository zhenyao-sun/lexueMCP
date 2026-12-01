import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { ChromeSession } from './browser.js'
import { errorResult } from './errors.js'
import { buildServer } from './server.js'

try {
  const session = new ChromeSession()
  const server = buildServer({ session })
  const transport = new StdioServerTransport()
  const stop = async () => {
    await session.close().catch(() => {})
    await server.close().catch(() => {})
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdin.once('end', stop)
  await server.connect(transport)
} catch (error) {
  process.stderr.write(`${errorResult(error).message}\n`)
  process.exitCode = 1
}
