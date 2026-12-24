# 学工号通讯录命令手册（txl）

平台是中南大学学工号通讯录（`wxxy.csu.edu.cn/site/csuPage/txl`），只读查询，通过学校 CAS 登录。`--json` 放在 `txl` 或 `auth` 前面。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 按姓名或学号查学号 | `csucli --json txl search 张三`。一次查询同年级和同专业，按学工号合并去重。读 `data.total`、`data.students`；每条包含 `student_id`、`name`、`sex`、`avatar`、`department`、`mobile`、`initials`、`role`、`role_type`、`detail_url`。姓名可能有重名，结合院系/身份确认，不猜唯一结果。 |
| 翻页 | 上游一次返回全部匹配项，CLI 在本地按 `--page`、`--limit` 切片；`data.total` 是匹配总数，`has_more` 表示还有下一页。单字姓名可能匹配很多同学，先用完整姓名或学号缩小范围。 |

用 `csucli --json self commands txl` 查看本机参数与写入性质。

## 登录与会话

- `csucli txl login` 通过学校 CAS 登录通讯录；`csucli txl status` 默认离线，加 `--verify` 才请求通讯录分类核验会话；`csucli txl logout` 只删除本地会话。
- 通讯录和资讯共用 `<数据目录>/sessions/wxxy.json`，只保存 `wxxy.csu.edu.cn` 的 Cookie。旧版 `sessions/txl.json` 会兼容读取，下一次登录成功后迁移；`txl logout` 会清除共享的学工号会话。不要读取或转发该文件。CAS 密码只发给学校统一身份认证，未登录时重新运行 `csucli txl login` 或 `csucli news login`。
- 遇到 `CAPTCHA_REQUIRED`，请用户在交互终端运行 `csucli txl login`（不要加 `--json`）并本人查看验证码；遇到 `AUTH_BROWSER_REQUIRED`，提供 `error.action_url` 的学校统一身份认证入口完成手机验证。网页会话不会自动导入 CLI。

## 边界

- 仅用于本人或获授权范围，遵守学校个人信息保护要求；这是方便同学交流的校内公开信息，可完整返回搜索结果，但不批量抓取、不导出整份通讯录、不把结果用于骚扰或未授权联系。
- 搜索接口返回的字段会完整输出；`detail_url` 是官方详情入口。通讯录接口返回的数据可能包含同年级或同专业全部同学，页面排序和字段由学校决定，不保证实时同步。
