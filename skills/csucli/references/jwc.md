# 教务系统命令手册（jwc）

`--json` 放在 `jwc` 或 `auth` 前面。学年学期格式为 `YYYY-YYYY-N`（例如 `2025-2026-1`），可在 `jwc terms` 中查看可选值。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 查本人课表或指定教学周 | `csucli --json jwc timetable [--term TERM] [--week N]`，读 `data.term`、`data.week`、`data.courses`。要从某天查到教学周，先看 `jwc calendar`，不要直接拿自然周代替。 |
| 查「计算机 2506」等行政班课表 | `jwc classes --keyword 计算机` 找唯一匹配的班级，取 `data.classes` 中该班 `id`，再用 `jwc class-timetable CLASS_ID`。返回的 `class_name` 和 `courses` 用来确认查对了班；查不到不换成个人学号查询。 |
| 查成绩、考试安排 | `grades --term TERM` / `exams --term TERM`；成绩保持原分数或等级，考试区分课程、具体时间和考场。`terms` 可确认学期，未指定时注意两种查询的默认范围不同。 |
| 补选、退选、缓考、重修 | 先用对应 `list` / `records` 定位轮次和课程。选课用 `course_id`，退选用 `drop_id`，缓考用课程编号，重修用 `index`；不要串用 ID。预览后执行并查对应记录，区分提交和审核结果。 |

## 执行与核验

用 `csucli --json self commands jwc` 查看本机参数与写入性质。

- 教务系统通过中南大学统一身份认证登录：从学校正式登记的 HTTP 回调 `http://csujwc.its.csu.edu.cn/sso.jsp` 发起 CAS，登录后落到 `/jsxsd/framework/xsMain.jsp`。优先使用 `csucli jwc login`，也可使用 `csucli auth login --platform jwc`；凭据来源与 `auth` 全局规则一致（环境变量 > macOS 钥匙串 > 交互终端）。
- 会话独立保存在 `<数据目录>/sessions/jwc.json`，只包含 `csujwc.its.csu.edu.cn` 的站点 Cookie（如 `JSESSIONID`）。不要输出、提交或跨平台复用该文件。
- 遇到 `CAPTCHA_REQUIRED`，请用户在交互终端运行 `csucli jwc login` 或 `csucli auth login --platform jwc`（不要加 `--json`），由本人查看 `captcha/` 下的图片并输入，不要自动识别或代填。
- 遇到 `AUTH_BROWSER_REQUIRED`，把 `error.action_url` 的学校统一身份认证入口给用户完成手机验证；网页会话不会自动导入 CLI。
- `jwc profile` 返回本人姓名和学号；`jwc terms` 返回成绩查询可选的学年学期列表。
- `jwc card` 返回学籍卡片的全部字段（院系、专业、学制、班级、学号、姓名、性别、出生日期、联系方式、生源地、入学日期等，按页面实际字段输出）。
- `jwc grades` 默认查全部学期成绩；`--term` 限定某学期。输出包含初修学期、获得学期、课程编号、课程名、成绩、学分、课程属性、课程性质、获得方式。成绩保留平台返回的字符串（如 `良`、`94`）。
- `jwc grade-summary [--term TERM]` 统计返回的成绩记录与记录学分，只将带正学分的百分制成绩计入学分加权均分。不将等级成绩换算为分数，不处理重修替换或毕业学分认定；均分不是学校官方 GPA。
- `jwc courses` 查询本人选课结果（默认当前学期，`--term` 可指定）；输出课程编码、课程名称、授课教师、教学班名称、上课时间地点、校区、选课性质。
- `jwc timetable` 默认当前学期课表；`--week N` 按课表周次表达式（如 `1-16(单周)`、`1-16(双周)`、`1-5,7-16(周)`）筛选该周有课的条目。输出星期、节次、课程、教师、周次、教室。
- `jwc classes` 查询各行政班级列表（可按 `--keyword` 过滤班级名称，返回 `id` 与班级名）；`jwc class-timetable CLASS` 查询**其他班级**的课表，`CLASS` 可填班级名称（如 `样例班01`）或 `classes` 返回的 32 位班级 ID，`--week` 同样支持单双周过滤。输出星期、节次、课程、教师、教学班、选课人数、周次/单双周、教室、课程性质。
- `jwc calendar` 查看教学周历（默认当前学期，`--term` 可指定），输出每周周一至周日的日期和备注。
- `jwc exams` 默认当前学期考试安排；`--stage` 支持 `期初`、`期中`、`期末`（或 `1/2/3`）。输出考试阶段、场次、课程编号/名称、考试时间、考场、座位号、准考证号、备注。指定 `--ics ./exams.ics` 可把时间完整的考试导出到本地新文件，按北京时间换算到 UTC，不覆盖旧文件，文件不含座位号或准考证号；同时在 `calendar.skipped` 列出时间无法识别的记录。
- `jwc notices` 列出教务公告（`--limit` 1-200，`--start` 翻页）；`jwc notice GGID` 查看公告正文、发布信息、有效期与正文链接。
- `jwc program` 解析本人培养方案：培养方案名称、最低毕业学分、学分要求说明与课程列表（`--category` 可按课程类别/编号/名称筛选）。
- `jwc selections` 查看选课轮次；`jwc evaluations` 查看学生评教任务；`jwc thesis` 查看毕业设计选题、已选课题与论文成绩；`jwc warnings` 查看学籍预警；`jwc records` 查看学籍异动；`jwc exchange` 查看国外交流项目；`jwc research` 查看课外科研训练申报年度与开放项目。以上均为只读查询。
- `jwc gxh` 是个性化选课（补选/退选）：`list` 查询可选课程（`--kind` 1/2/4，默认 4 表示初修退选课），返回每门课的 `course_id`；`drop-list` 查询可退选课程并返回 `drop_id`；`records` 查看申请处理情况；`apply/cancel/drop/cancel-drop` 为写操作。`gxh list` 的 `--keyword` 与 `--teacher` 传给平台筛选。
- `jwc defer` 是缓考申请：`list` 显示可申请课程和已申请记录（`apply_available`/`cancel_available`）；`apply` 需要课程编号、理由（从平台提供的选项里选，如 `因伤病`、`因事假离校等`、`考试冲突`、`因参赛实习离校等`、`疫情未返校`）、不超过 500 字的说明、11 位手机号，以及 `png/jpg/jpeg` 图片证明（不超过 10 MiB）；`cancel` 撤销已提交的缓考申请。
- `jwc retake` 是重修报名选课：`list` 显示课程与 `index`；`apply INDEX` 报名、`drop INDEX` 退课。已缴费的课程平台不允许退课，CLI 会在发请求前直接拒绝。
- 所有写操作都先 `--dry-run` 或交互确认；非交互/`--json` 模式必须显式 `--yes`。写请求不自动重试；返回 `JWC_ACTION_REJECTED` 表示平台明确拒绝，请按错误信息或到官方教务系统核对。**写接口仅通过模拟 HTTP 测试，尚未在真实账号上执行过真实提交**；正式提交前请用 `--dry-run` 核对参数，并自行承担操作结果。
- 教务 CLI 不包含学籍异动申请、辅修/微专业报名、学生证缴费、科研申报等写操作。遇到 `AUTH_EXPIRED` 请重新登录；遇到 `NOT_FOUND` 请核对 `--term` 或页面是否已调整。
- 仅用于本人或获授权账号，遵守学校教务系统使用规则；不要高频轮询或批量抓取。

## 学生评教

1. `jwc evaluations` 获取有 `id` 的可进入批次，再用 `jwc evaluation courses BATCH_ID` 核对课程、教师与 `evaluated` / `submitted` 状态。两者不同，已填写不一定已最终提交。
2. `jwc evaluation show BATCH_ID COURSE_ID` 读取问卷。由学生本人逐项选择，用当前 `questions[].field` 和 `choices[].value` 写本地 JSON，例如 `{"answers":{"示例题目字段":"示例选项值"}}`（示意，须替换为实际字段和值）。支持时才传可选 `comment`。不代编评分、评语，不用默认或批量满分。
3. `jwc evaluation answer BATCH_ID COURSE_ID --answers ./answers.json --dry-run` 先预览实际所选，再经本人明确确认去掉 `--dry-run` 执行；必要时显式 `--yes`。答案和评语不放到命令参数、仓库或共享日志里。
4. 批次内各课程均确认已评价后，用 `jwc evaluation submit BATCH_ID --dry-run` 列出待提交课程，再单独确认最终提交。只有读回提交状态才算确认成功。遇到 `JWC_EVALUATION_UNCONFIRMED` 先去官网核对，不直接重试。

写操作只使用现有教务会话。仅支持能识别课程教师、状态、官方表单动作和单选控件的问卷；批次多页、状态不明、已有评价需修改或表单不兼容时转官方页面。评教写入仅通过合成表单与模拟请求验证，未在真实账号执行。
