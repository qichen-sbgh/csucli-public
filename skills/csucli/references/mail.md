# 中南大学邮箱命令手册（mail）

`--json` 放在 `mail` 或 `auth` 前面。邮箱地址、邮件 ID 和文件夹名称用实际值替换；`MID` 来自 `mail list` / `mail search` 输出的 `id`。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 查未读或找邮件 | `csucli --json mail list --folder inbox --unread` 或 `mail search KEYWORD`，只返回用户需要的主题、发件人、日期；有歧义时先用 `folders` 定位文件夹。 |
| 读指定邮件或保存附件 | 用 `list` / `search` 的邮件 `id` 跑 `mail read MID`，默认读纯文本。仅在需要落盘时指定 `--save-attachments DIR`，返回实际保存路径；不默认输出 `--raw` 或执行附件内容。 |
| 写或发送邮件 | 「写」默认只拟稿；明确要求发送时核对收件人、主题、正文，先用 `send --dry-run`。执行后检查 `sent` 与 `saved_sent`；超时先用 `folders` 找已发送文件夹核对，不自动重发。 |
| 查找或维护联系人 | `contacts search KEYWORD` 只查个人通讯录，不是全校目录。删除前要确认唯一联系人 `id`，不能按模糊姓名批量删除；添加或删除后可重新搜索核对。 |

## 执行与核验

用 `csucli --json self commands mail` 查看本机参数与写入性质。

- 邮箱通过中南大学统一身份认证登录（`https://ca.csu.edu.cn/authserver/login`，服务回调固定为 `https://mail.csu.edu.cn/coremail/cmcu_addon/sso.jsp`）。优先使用 `csucli mail login`；也可用 `csucli auth login --platform mail`。登录凭据来源与 `auth` 全局规则一致：显式环境变量 > macOS 钥匙串 > 交互终端输入。
- 邮箱会话单独保存在 `<数据目录>/sessions/mail.json`，只包含 `mail.csu.edu.cn` 的 Cookie。不要输出、提交或跨平台复用该文件；`mail login` 不复用 CLI 的 CAS 缓存。
- 遇到 `CAPTCHA_REQUIRED`，请用户在交互终端运行 `csucli mail login` 或 `csucli auth login --platform mail`（不要加 `--json`），由本人查看 `captcha/` 下的图片并在终端输入。不要自动识别、代填或向用户索取验证码。
- 遇到 `AUTH_BROWSER_REQUIRED`，把 `error.action_url` 对应的学校统一身份认证入口给用户，由用户自行完成手机验证等步骤；网页会话不会自动导入 CLI。
- `folders` 显示文件夹 ID、名称、总数和未读数；`--folder` 接受 `inbox`、文件夹名称（如 `已发送`）或数字 ID。
- `list` 默认 `--limit 20`（范围 1–100），`--start` 支持翻页，`--unread` 只显示未读。输出每条邮件的 `id`、时间、发件人、主题、未读/附件标记，不输出正文摘要以外的敏感内容。
- `search` 使用 Coremail 服务端搜索，返回结构与 `list` 一致；`--json` 下包含 `keyword`、`total` 和 `messages`。
- `read` 默认输出解析后的纯文本正文；`--html` 输出原始 HTML，`--raw` 附带原始 RFC822 邮件。附件只返回元数据（序号、文件名、类型、大小）；`--save-attachments DIR` 将附件落到指定目录并返回路径。不要把他人邮件或附件内容写入仓库。
- `send` 先校验地址、正文大小和参数；`--dry-run` 只输出发送计划，不访问网络。真实发信在非交互模式必须加 `--yes`；交互终端会再确认一次。发送不对网络错误自动重试，失败时可先到官方邮箱核对“已发送”。
- `contacts list` 显示联系人 ID、姓名、主邮箱、手机号和分组名称；`--group` 接受分组名称（如 `朋友`、`重要联系人`）或分组 ID（如 `FRIENDS`、`VIP`）。`contacts groups` 显示所有分组及人数。
- `contacts search` 在姓名、邮箱、手机号、单位、职位和备注中做不区分大小写的包含匹配；数据来自个人通讯录（`pab`），不查询全校组织通讯录（`oab`）。
- `contacts add` 使用 `--email` 作为首选邮箱，可重复 `--group`；`--dry-run` 只输出计划，真实添加需要确认（非交互模式加 `--yes`）。`contacts delete` 支持一次删除多个 ID，同样先预览或确认。重复邮箱按 Coremail 的 `ignore` 策略返回 `added: false`，不会重复创建。
- `AUTH_EXPIRED` 表示邮箱 Cookie 过期，请重新执行 `csucli mail login` 或 `csucli auth login --platform mail`；`NOT_FOUND` 表示邮件 ID 或文件夹不存在。
- 仅用于本人或获授权账号，并遵守学校邮箱规则；不要批量发信、伪造发件人或抓取他人邮件。
