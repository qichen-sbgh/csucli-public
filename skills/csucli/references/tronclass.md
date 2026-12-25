# 畅课命令手册（tronclass）

`--json` 放在 `auth` 或 `tronclass` 前面。`COURSE_ID`、`ACTIVITY_ID`、`EXAM_ID` 和 `ROLLCALL_ID` 都用实际数字替换。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 查本周未交作业 | `csucli --json tronclass homework list` 返回当前课程的作业数组。按北京时间把 `deadline`（没有则看 `end_time`）筛到本周一至周日，用 `submitted: false` 判未交；缺少截止时间或提交状态的条目先核实，不直接算作未交。保留课程、标题、截止时间、活动 ID，区分已截止和仍可交。 |
| 查具体作业或确认提交状态 | `homework show ACTIVITY_ID --history`，活动 ID 取自 `homework list` 的 `id`，不是课程 ID。读 `data.activity`、`data.submission` 和 `data.history`；草稿不算正式提交。 |
| 提交附件 | 核对活动说明和文件，再用 `homework submit ACTIVITY_ID --file PATH --dry-run`。授权后对同一活动、同一文件执行一次，移除 `--dry-run` 并加 `--yes`；再用 `homework show ACTIVITY_ID --history` 核对正式提交与附件。超时不重新上传。 |
| 撤回已提交作业 | 先用 `homework show ACTIVITY_ID --history` 核对提交记录和状态；老师开启“学生撤回”且尚未评分时，运行 `homework retract ACTIVITY_ID --dry-run` 预览，授权后加 `--yes` 执行一次。撤回会将提交转为草稿、教师不可见；不自动重试，撤回后重新用 `homework show ACTIVITY_ID --history` 核对 `is_draft: true`。 |
| 查考试、课堂测验或点名 | 用 `exams list`、`classroom list`、`rollcall list` 取各自的 ID，不混用。考试行同时返回 `makeup_id`、`makeup_start_time`、`makeup_end_time`、`makeup_is_closed`、`makeup_is_processing`、`makeup_submitted` 等补考字段，没有补考记录时为 `null`。查询不开始作答、不签到；本人需要作答时使用交互终端。 |
| 参加补考 | 先用 `exams list` 或 `exams show EXAM_ID` 确认补考窗口、`makeup_submitted` 和 `makeup_has_temporary_submission`。`exams take EXAM_ID` 在原考试不可用、补考记录 `makeup_is_processing: true` 且尚未提交时自动切换到 `makeup_id`；也可直接传 `makeup_id`。分发、临时答卷、交卷与清理都针对补考 ID。已提交或未开放的补考会被拒绝；已有临时答卷时不覆盖，需官方客户端继续。 |

「本周未交」不是内置筛选参数。若列表和详情的状态不一致，报告差异，不猜。课程报告制作优先交给已安装的 CSU Report Skill，确认成品与目标作业匹配后再处理提交。

## 执行与核验

用 `csucli --json self commands tronclass` 查看本机参数与写入性质。

- `tronclass login` 优先复用已验证的畅课会话；使用 `--force` 跳过复用。重新登录优先读取 `CSUCLI_USERNAME` / `CSUCLI_PASSWORD`；macOS 可以用 `auth credentials set` 将学校凭据录入钥匙串，不发网络请求。`--diagnose` 只输出脱敏阶段信息。`auth login` 只操作 CAS；旧脚本可继续显式用 `auth login --platform tronclass`。
- macOS 上 `tronclass login --remember-cas` 还可让学校用已有 CAS 票据签发畅课会话。票据以学校的有效期和核验结果为准，CLI 不设额外缓存时限。
- `tronclass status` 默认离线，只有 `--verify` 才会联网验证，`session_state` 区分 `missing`、`cached`、`verified`。远端拒绝访问不会触发重新登录。
- 课堂测试也保留 `exams classroom-list`、`exams classroom-show` 和 `exams classroom-take` 入口。列表未指定课程时默认查当前课程，`--all-courses` 包含历史课程。
- 作业可重复传 `--file`。`--dry-run` 读取作业和本地附件元数据，不上传、不提交。支持普通 multipart、七牛及 S3/WRPC 上传；不支持云视频。
- `homework retract` 通过 `PUT /api/submissions/<提交 ID>/retract` 撤回本人已提交的作业。只在该活动允许学生撤回且提交未评分时可用；老师未开启撤回（`allow_retract: false`）或平台标记 `can_retract: false` 时拒绝且不写入。已是草稿或没有提交记录时不发送撤回请求。
- 签到只发送一次经确认的请求。二维码参数接收本人现场取得、**已解码的 JSON 文本**，不是图片；建议用 `--qr-file`，避免码内容进入命令历史。仅在服务端允许时使用自助登记，不实现位置、蓝牙或人脸签到。
- `exams take` 开始作答可能立即计时并占用作答机会。支持单选、多选、判断、填空和简答，以及部分组合题；不支持媒体题完整呈现、附件作答、自动保存、断点续答或限时自动交卷。普通考试不可用而补考记录开放且未提交时会自动使用补考 ID，也可直接传补考 ID；分发、临时答卷、交卷与清理均使用该补考 ID，已提交或未开放的补考不会被重开。已存在临时答卷时请用官方客户端。课堂测试只处理目前开放且未提交的题目。
- 普通写操作在非交互模式必须显式使用 `--yes`。作答即使指定 `--yes` 也必须在交互终端由本人输入，不接受 `--json`，不会跳过监考或客户端约束检查。
