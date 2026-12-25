# csucli

面向中南大学校园平台的非官方命令行工具。使用 Node.js 22+、CommonJS、Commander，只用于本人或获授权的账号和数据。

## 快速开始

```sh
git clone https://github.com/qichen-sbgh/csucli-public.git
cd csucli-public
npm ci
npm link

csucli auth login --save-credentials
csucli --json tronclass homework list
```

`npm link` 后可在任意目录使用 `csucli`。macOS 的 `--save-credentials` 会先把验证通过的 CAS 凭据保存到钥匙串；Linux 和 Windows 的凭据配置见[登录流程与凭据配置](docs/authentication.md)。

## 平台能力

| 平台 | 命令 | 主要能力 |
| --- | --- | --- |
| 统一身份认证 | `auth` | CAS 验证、凭据管理 |
| 畅课 | `tronclass` | 课程、作业、考试、课堂测验、点名 |
| 报告 | `report` | 通过外部 CSU Report Skill 生成报告、补填封面 |
| 就业信息网 | `career` | 公开岗位、宣讲会和招聘会查询 |
| 教务 | `jwc` | 课表、成绩、考试、选课与培养方案 |
| 酷学途 | `kxt` | 当天课表、打卡记录与补签申请 |
| 校园卡 | `ecard` | 余额、流水、订单与充值 |
| 图书馆 | `library` | 座位预约、馆藏检索与借阅 |
| 邮箱 | `mail` | 收发邮件、个人通讯录 |
| 学工号及公开资讯 | `txl`、`news` | 通讯录、学工号资讯与公开公告 |
| 宿舍水电 | `utility` | 用量、缴费记录与电费充值 |

实际参数和副作用以本机版本为准：

```sh
csucli tronclass homework list --help
csucli --json self commands ecard recharge
```

## 登录与安全

`csucli auth login` 只验证学校 CAS；`csucli <平台> login` 建立该平台的独立会话。配置凭据后，CAS 平台在会话失效时可自动重新登录；酷学途走 Classroom 独立登录，宿舍水电使用微信 OAuth 扫码登录。验证码或手机验证必须由本人完成，不要转发会话、支付链接或二维码。

写操作先查询定位并使用 `--dry-run` 预览；只有当前请求明确授权时才加 `--yes` 执行一次，再查询核验。超时或部分成功不自动重试。

## Codex Skill

仓库的 `skills/csucli/` 提供标准 Codex Skill：`SKILL.md` 负责任务路由和通用边界，`agents/openai.yaml` 提供界面元数据，`references/<平台>.md` 按需加载的具体任务手册。同步到本机：

```sh
csucli self skill status
csucli self skill sync --dry-run
csucli self skill sync --yes
```

## 开发与文档

- [开发架构](docs/architecture.md)：模块边界、认证和平台适配结构
- [开发与合入规范](docs/development.md)：分支、PR、保护分支、测试与隐私要求
- [登录流程与凭据配置](docs/authentication.md)：跨平台凭据和会话规则
- [CI 与发版](docs/releasing.md)：检查、打包与 GitHub Release

本地验证使用 `npm ci && npm test`。测试只使用模拟请求和合成数据，不访问真实学校接口。
