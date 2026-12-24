# 图书馆命令手册（library）

`--json` 放在 `library` 或 `auth` 前面。平台覆盖中南大学图书馆的两套系统：座位预约（`libzw.csu.edu.cn`）和 OPAC 馆藏检索/借阅（`opac.lib.csu.edu.cn`）。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 查新校区空位 | `csucli --json library areas --library 潇湘校区馆 --date YYYY-MM-DD`。按楼层显示 `data.areas` 的 `free` / `total`，区分楼层同名区域。需要具体座位时，用区域 `id` 跑 `seats --area AREA_ID --date YYYY-MM-DD --available`。只是查空位不预约。 |
| 预约或取消座位 | 预约用 `seats` 返回的座位 `id` / `no`，核对校区、区域、日期和时段再预览。取消先查 `reservations`，用匹配的预约记录 `id` 运行 `cancel RECORD_ID --dry-run`；不要填座位 ID。授权执行后重新查 `reservations` 的同一 `id` 和 `status_name`。有多个候选时先问，不重复取消。 |
| 搜索《战争与和平》 | `csucli --json library search "战争与和平" --field title --limit 10`。用 `data.num_found` 和 `data.search_result` 区分总数与当前页，按作者、出版信息辨别版本；用 `record_id` 跑 `book RECORD_ID`。查到书目不代表当前有可借馆藏。 |
| 查看借阅、续借 | `loans` 查在借，`history` 查历史；`renew` 用 `loans` 返回的 `loan_id`。先预览，执行后检查 `success` / `fail`，再查应还日期，不把部分失败说成全部续借成功。 |

当日座位通常须在预约后 60 分钟内按馆方规则进馆签到；次日座位须注意次日签到和取消时限。按实际记录和馆方提示说明，不把「预约成功」当成「已签到」：查 `sign_in_at` / `signed_in`。

用 `csucli --json self commands library` 查看本机参数与写入性质。

## 登录与会话

- `csucli library login` 依次登录座位系统和 OPAC。两套会话独立验证，保存在 `<数据目录>/sessions/library.json`；不要读取或转发该文件。
- 座位系统令牌有效期较短（约 1.5 小时），过期后运行 `csucli library login` 重新登录（OPAC 会话约 24 小时）。遇到 `CAPTCHA_REQUIRED` 请在交互终端运行登录命令（不要加 `--json`）；遇到 `AUTH_BROWSER_REQUIRED` 按 `error.action_url` 在浏览器完成手机验证。
- `library status --verify` 同时核对座位系统和 OPAC。

## 座位预约（只读）

- `library libraries [--date]` 列出可预约图书馆、空闲/总座位数与可选日期。
- `library areas --library <id|name>` 列出某图书馆的各区域。`--library` 可填 ID 或名称（如 `潇湘校区馆`）；`--start-time` / `--end-time` 可按时段过滤空闲数。
- `library seats --area <id|name> [--date] [--available]` 列出区域座位。优先用区域 ID；按名称查询时用 `--library` 缩小范围。每条含 `id`、`no`（座位号）、`status`、`status_name`。
- `library reservations [--type] [--page] [--limit]` 查看本人预约：类型 `1` 普通座位（默认）、`3` 研习座位、`4` 考研座位。`library violations [--type]` 查看违约记录。

## 座位预约（写操作，需确认）

所有写操作支持 `--dry-run`；非交互或 `--json` 模式真实执行需显式 `--yes`，不自动重试。

- `library reserve --area --seat --date [--segment]` 预约座位。普通座位默认取第一个可用时段，`--segment` 可指定官方时段 ID；研习和考研座位按开放期处理。`--seat` 可填查询所得的座位 ID 或座位号，非空闲座位会被拒绝。
- `library cancel <record-id>` 取消预约，会按预约类型处理；已确认是研习或考研座位时可用 `--study`。
- `library signin <record-id>` 签到、`library leave <record-id>` 暂离、`library checkout <record-id>` 签离。三者是不同的写操作；遵守现场签到规则，不能用远程操作代替进馆。
- 座位规则提醒：预约当日座位后须在 60 分钟内刷卡进馆签到，否则记未签到违约；次日座位须次日 8:30 前刷卡进馆；任一违约满 3 次暂停选座 3 天。离开请签离或临时离开，否则闭馆时记未签离违约。

## 馆藏检索与借阅

- `library search` 通过 OPAC 检索，`--match` 默认 `01`；`library book` 展示题名、作者、出版、ISBN、主题和 MARC 字段。
- `library loans` 展示在借条目及 `quota`，`library history` 展示历史记录。`library renew` 可接收多个借阅 ID，返回成功/失败数量与失败原因。

## 边界

- 仅用于本人或获授权账号，遵守图书馆和学校的使用规则；不要高频轮询、批量抓取或代他人占座。
- 不包含候位、空间/研讨间预约、储物柜、自助文印、活动报名、图书荐购、委托借阅等写操作。
- 校园卡/图书馆系统维护或非服务时间可能返回 `LIBRARY_ERROR`、`LIBRARY_OPAC_ERROR`；`AUTH_EXPIRED` 表示需要重新登录。
