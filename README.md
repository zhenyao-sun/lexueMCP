# lexueMCP

`lexueMCP` 把北理工新乐学教师端的信息和操作提供为本地 MCP 工具。它使用专用 Google Chrome 配置，由教师在学校页面登录。当前为面向 macOS 上 Codex 的公开开发版，能力和真实验收进度见 [能力目录](CAPABILITIES.md)。

项目需求见 [用户需求](docs/REQUIREMENTS.md)。

## 在本机接入 Codex

需要 macOS、Node.js 22 或更高版本、Google Chrome、Codex 桌面端和可登录的新乐学教师账号。

在 `lexueMCP` 项目目录执行：

```sh
npm ci
codex mcp add lexuemcp -- "$(command -v node)" "$PWD/src/main.js"
```

在 Codex 桌面端新建对话或重启桌面应用以加载配置。也可以从设置里的 MCP 服务器添加 STDIO 服务，以 Node 的绝对路径为命令，`src/main.js` 的绝对路径为参数。若系统默认工具超时不足，可为这一个服务器将 `tool_timeout_sec` 调到 `120`。

若终端里的 `codex` 提示现有配置不兼容，可用桌面 MCP 设置，或把命令里的 `codex` 换成桌面安装包内的 CLI。ChatGPT 默认安装路径下为 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`。

在对话里让 Codex 调用 `lexue_open_login`。如果专用 Chrome 显示北理工登录页，请在页面完成登录。之后可以调用 `lexue_list_courses`、`lexue_get_course` 等。专用 Chrome 窗口可以保持打开。

可以先让 Codex 查找课程并列出学期与课程编号，再读取指定学期的作业。`lexue_capabilities` 可随时查询工具的验收状态。

浏览器登录配置默认在 `~/Library/Application Support/lexueMCP/chrome`。可用 `LEXUE_PROFILE_DIR` 指定独立位置。Chrome 配置不能放在源码目录内，也不共用日常 Chrome 的数据目录。一个配置目录同一时间由一个服务进程使用。若提示 `PROFILE_IN_USE`，结束上一个使用该配置的 Codex 会话后重试。

本地文件上传工具接收用户指定的绝对路径。新建作业和课件默认以保存为目的，把 `publish` 设为 `true` 才选择发布。课程公告的保存可能直接发布。删除工具需要确定课程、模块、精确标题和用户确认。若收到 `WRITE_OUTCOME_UNKNOWN`，先查看页面结果，再决定是否重试。

批量同步课件前，先按学期和课程代码核对 `courseId`，再调用 `lexue_list_courseware` 检查已有标题。`lexue_get_activity` 可按精确标题回查参考资料及其附件全名。上传结果为 `title_and_files_visible` 时，表示已重新打开条目并核对指定附件。遇到 `WRITE_OUTCOME_UNKNOWN` 时，可根据返回的 `stage` 判断先核对哪里。`attachment_upload` 对应个人资源库和附件选择阶段，`activity_save` 对应课程条目保存阶段。

## 验证

```sh
npm test
```

测试覆盖真实 MCP STDIO 握手和用模拟页面运行浏览器适配。模拟测试不连接学校账号、不访问真实学生数据。真实平台结果以 [能力目录](CAPABILITIES.md) 为准。

## 许可证

源码以 [MIT 许可证](LICENSE) 公开。

## 技术参考

- [Playwright 持久浏览器配置](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)
- [Codex MCP 配置](https://learn.chatgpt.com/docs/extend/mcp)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
