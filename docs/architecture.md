# 开发架构

```text
src/main.js                      npm bin 与进程退出
src/cli/                         Commander 注册、提示、确认、序列化
src/auth/csu-cas.js              CSU CAS 登录编排、挑战与结果校验
src/auth/cas-form.js             密码表单、原始服务回调与加密
src/auth/cas-flow.js             登录跳转和站点 Cookie 隔离
src/auth/cas-session.js          可选的 CLI CAS 登录态缓存
src/core/                        HTTP、错误、用户数据读写
src/platforms/career/            就业网公开搜索、活动列表与详情，不使用会话
src/integrations/report.js       外部 CSU Report 命令适配与 v1 JSON 桥接
src/platforms/tronclass/
  index.js / state.js            平台认证适配、本地配置和会话
  client.js                      限定站点的 HTTP 客户端
  catalogue.js                   课程、作业、考试及点名查询
  submission.js                  作业上传/提交和点名签到
  assessment.js / paper.js       考试状态、人工作答与载荷转换
src/platforms/mail/
  index.js / session.js          邮箱认证适配和独立 Cookie 会话
  login.js                       学校 CAS -> Coremail SSO 回跳与验证
  client.js                      Coremail XT5 文件夹、邮件、附件与发信
src/platforms/jwc/
  index.js / session.js          教务系统认证适配和独立会话
  login.js                       学校 CAS -> 强智教务 SSO 回跳与验证
  client.js                      强智教务学籍卡片、成绩、选课、课表、考试、公告、培养方案等只读页面解析
src/platforms/ecard/
  index.js / session.js          校园卡认证适配和独立令牌会话
  login.js                       学校 CAS -> 校园卡 SSO 回跳与令牌验证
  client.js                      校园卡余额、账单、统计、转账账户、退款、标签与写操作接口
  password.js                    查询密码安全键盘映射（服务端乱序键盘编码）
src/platforms/kxt/               本人课表、共享课表导入、本人打卡结果
src/platforms/library/
  index.js / session.js          图书馆（座位预约 + OPAC）认证适配和独立会话
  login.js                       CAS -> 座位系统票据换令牌；CAS -> 超星统一认证 -> OPAC jwt
  libzw.js                       座位图书馆、区域、座位、预约、签到/暂离/签离与 AES 请求加密
  opac.js                        OPAC 统一检索、书目详情、当前借阅、借阅历史与续借
src/platforms/wxxy/
  session.js / client.js / login.js 学工号 CAS 登录、共享会话和请求封装
src/platforms/txl/
  index.js                       通讯录平台适配（复用 wxxy 共享会话）
  login.js                       学校 CAS -> wxxy 回跳与通讯录验证
  client.js                      通讯录统一搜索（同年级 + 同专业）、去重与客户端分页
src/platforms/news/
  index.js                       资讯平台适配（复用 wxxy 共享会话）
  login.js                       学校 CAS -> wxxy 回跳与资讯验证
  client.js                      资讯来源、首页流、关键词搜索和正文（含 HTML 清理）
src/platforms/utility/
  index.js / session.js          宿舍水电认证适配和独立令牌会话
  login.js                       微信 OAuth 二维码 -> 回调 code -> 一码通 -> 水电令牌
  client.js                      房间、余额、用量、热水账户、缴费记录和电费充值接口
test/                            node:test + 模拟 fetch
skills/csucli/                   Skill：SKILL.md、agents/openai.yaml、references/<平台>.md
```

入口负责组装，将 `fetch`、时钟和终端接口注入；平台代码不解析 argv，不决定输出流。CLI 转换参数和显示结果；作业内核接收确认回调；考试内核接收逐题作答回调，不从环境变量或文件读取答案。

`csucli auth login` 只验证学校 CAS 本身；`csucli <platform> login` 获取并验证该平台的会话。CAS 是共享的登录流程，不是可跨平台转发的会话。新站点应指定受信任的访问入口，独立验证回跳、服务会话和凭据范围。业务层保持 `csucli <platform> <group> <action>`，不让新站点引用畅课的数据模型。详见[登录流程与凭据配置](authentication.md)。

CAS 查询通过 `action.casQuery` 显式接入 `runCasQuery`，先执行业务查询，仅在会话缺失、失效或格式无效时使用现有凭据调用该平台登录适配器；验证和保存后重新创建客户端并重查一次。认证阶段不弹交互提示，保留学校的验证错误与官方验证入口。状态命令、远端写入、酷学途和水电不使用这层。命令索引标注可能更新本地会话。

KXT 直接访问酷学途，不经自建后端。优先复用独立的本人会话；仅在缺少会话或明确失效时，使用已提供的学校登录凭据或官方授权码换发。新会话验证后才落盘，不跟随跳转。只有固定的学校登录入口可用 HTTP：显式 `--allow-http-login` 会直接使用 HTTP；否则先尝试 HTTPS，仅在确认连接无法建立且使用 CLI 生成的默认密码、没有验证码时回退一次，`--https-only` 可禁用。证书校验失败、收到服务端响应或请求送达情况不明时不回退。业务请求仍只走 HTTPS，共享课表只在本地读取。

KXT 补签申请从本人周课表读取平台标记的可补签课次和补签中状态。提交前用当前已缓存会话按日期、课程 ID、起始节次重新定位并核对资格；预览不刷新或保存会话。确认后对学生端补签接口只提交一次，本人身份取自同一个会话，不自动重放，不直接修改考勤状态。

宿舍水电直接访问 `znu-hip.csu.edu.cn` 的一码通平台，不经过学校 CAS。登录使用平台自己的微信 OAuth：交互终端显示二维码或授权链接，本人授权后粘贴微信回调链接或一次性 `code`，CLI 换取一码通会话并进入水电系统，最后用 `/getInfo` 验证水电令牌后才写入 `sessions/utility.json`。会话只保存水电令牌和内部用户 ID，不保存 `openid`、`saas_wap_token` 或授权 `code`。只读接口覆盖房间绑定、电/水余额与昨日用量、热水账户、房间用量、电费缴费记录、热水充值和消费记录；写操作只覆盖房间电费充值下单并返回支付链接/二维码（由平台收银台决定最终支付方式，CLI 不代为付款），支持 `--dry-run` 和确认，单个请求不自动重试。未在官方页面确认独立参数的水费/热水充值不臆造参数。

各站点只共享凭据和登录协议实现，不共享 Cookie、Token 或服务票据。畅课的 `--remember-cas` 缓存仅供本平台续期；只保存认证中心在已验证流程中签发的、仅适用于该主机的 `Secure`/`HttpOnly` Cookie，只向学校认证中心发送。缓存没有独立时钟上限，遵循学校下发的过期属性并通过服务端响应核验。不使用浏览器 Cookie，不把学校凭据发给业务站点。

- **不做 AI 验证码识别或代填。** 交互登录将图片保存到用户数据目录的 `captcha/`，由本人查看并在终端输入。非交互调用遇到图片验证码时返回 `CAPTCHA_REQUIRED`，不下载图片、不提交密码；用户完成验证后，可继续使用已建立的平台会话。
- 按需读取配置与会话；帮助和版本不访问网络。
- CAS 认证中心始终用 HTTPS。畅课在票据回跳后用固定资料接口验证会话。
- 邮箱从 `https://mail.csu.edu.cn/coremail/cmcu_addon/sso.jsp` 发起学校 CAS 登录；票据回跳后只保存 `mail.csu.edu.cn` 的站点 Cookie，并用 `user:getAttrs` 验证会话可用后再落盘。邮箱 API 使用同一站点的 Coremail XT5 接口，不发学校凭据给业务站点，也不复用其他平台会话。
- 教务系统使用学校正式登记的 HTTP 回调 `http://csujwc.its.csu.edu.cn/sso.jsp` 发起 CAS 登录（不擅自升级为 HTTPS）；票据回跳后只保存 `csujwc.its.csu.edu.cn` 的 `JSESSIONID` 等站点 Cookie，并用学生主页 `xsMain.jsp` 验证登录姓名和学号后再落盘。业务数据通过解析强智教务 HTML 页面/表格获得；写操作只覆盖个性化选课（补选/退选）、缓考申请和重修报名，均要求 `--dry-run` 预览或确认后执行，单个请求不自动重试，不包含评教提交、学籍异动申请、辅修/微专业报名、学生证缴费、科研申报等写操作。
- 校园卡从 `https://ecard.csu.edu.cn/berserker-auth/cas/login/wisedu` 发起学校 CAS 登录，回跳页取 `synjones-auth` 令牌，并用 `/berserker-base/user` 校验后才落盘；会话只包含该站点的 bearer 令牌，保存在 `sessions/ecard.json`。只读接口覆盖余额、账单、统计、互转账户、退款记录、充值订单与标签；写操作覆盖充值下单（按 PC 网页端表单签名调用 `/charge/order/thirdOrder`，可继续调用 `/blade-pay/pay` 发起微信/支付宝支付并用 `qrcode-terminal` 在终端渲染二维码，最终付款仍由用户扫码完成，不代为支付）、取消订单、挂失/解挂、支付限额、自动转账、卡内互转、查询密码修改/找回、订单退款与标签，均要求 `--dry-run` 预览或确认后执行，单个请求不自动重试。需要查询密码的接口按平台的安全键盘协议编码后提交。
- 图书馆覆盖两套同域不同主机的系统：座位预约（`libzw.csu.edu.cn`）通过 `/v4/login/cas` 走学校 CAS 后回跳 `#/cas/?cas=...`，用 `/v4/login/user` 换令牌；OPAC（`opac.lib.csu.edu.cn`）通过 `/csu_sso/login_auth/init` 走 CAS，再经超星统一认证（`unified-auth.chaoxing.com`）回跳取 `jwt` 与动态请求头名 `jwtHeader` 及 `SESSION` 等 Cookie，`groupCode` 取自 jwt 载荷。两者合并保存在 `sessions/library.json`，接口按站点隔离；座位系统写接口按其网页端协议用当天派生密钥做 AES-128-CBC 加密（`aesjson`），读接口为 JSON。写操作（座位预约/取消/签到/临时离开/签离、续借）均要求 `--dry-run` 预览或确认后执行，单个请求不自动重试；不包含候位、空间预约、储物柜与荐购等写操作。
- 学工号通讯录和资讯（`wxxy.csu.edu.cn`）通过 `/uc/wap/login` 跳到 `/a_csu/api/cas/index` 走学校 CAS，回跳后只保存 `wxxy.csu.edu.cn` 的站点 Cookie，分别验证后写入共享的 `sessions/wxxy.json`；旧的 `sessions/txl.json` 可兼容读取并在下次登录时迁移。通讯录只读接口包括 `/csubook/wap/default/lists` 和 `/csubook/wap/default/users`，`txl search` 查询同年级与同专业、按学工号去重并保留完整人员字段，上游返回全部匹配项，分页在客户端切片。资讯只读接口包括 `/csunews/wap/default/classifies`、`/news-list`、`/search`、`/news-detail`；`news sources` 返回 8 类 56 个来源，`news feed` 读取 `cid=follow` 首页流，`news search` 全局搜索，`news read` 用文章 `id` 和 `cid` 获取正文，默认将 HTML 转为纯文本，附件只列链接。
- 密码表单保留原始 `service`，提交使用认证页面的 `Origin`/`Referer`。重定向不携带这些表单头，也不会重发密码或验证码。畅课 Cookie 和 `X-Session-Id` 不随跨站附件上传发送。
- `--json` 输出一行 `{schema_version, ok, data}` 或 `{schema_version, ok, error}`；参数语法错误也遵守这个契约，显式帮助和 `--version` 仍为文本。
- `self commands` 直接从 Commander 注册树和命令副作用声明生成离线索引；`self skill` 只检查或同步安装包附带的 Skill，不调用平台。
- 写操作分别规划、确认和执行，不自动重试；网络中断可能发生在写入到达服务器之后，请先在官方平台核对状态。

整个工具使用一个 npm 包。新增模块优先放在平台目录；只有第二个平台确有复用需求时才继续拆公共库。

无需 CSU 会话的本地工具可单独接入。例如 `report` 只解析参数、调用外部仓库的 `report_cli.py` 并适配 v1 JSON，不进 `auth` provider，也不向子进程传递学校凭据。不在 npm 包内附带外部仓库、模板或依赖；未配置时只影响对应命令。

平台开发分支、稳定版验收和 PR 流程见[开发与合入规范](development.md)。
