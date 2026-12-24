# 校园卡命令手册（ecard）

`--json` 放在 `ecard` 或 `auth` 前面。平台为中南大学校园卡（慧新 e 校 / 新中新），登录入口是学校统一身份认证，会话令牌只在 `ecard.csu.edu.cn` 使用。

## 按任务操作

| 任务 | 命令与结果 |
| --- | --- |
| 查余额、流水或收支 | `csucli --json ecard cards` 区分卡账户和电子账户。流水用 `bills`，用 `--from` / `--to`、`--type`、`--limit` 限范围；区间合计用 `stats`，不把一页流水相加当区间总额。 |
| 充值并让本人扫码 | 核对充值金额和 `cards` 返回的到账账户，先 `recharge --amount YUAN --pay wechat --dry-run`。创建订单不等于充值完成；付款由用户本人操作。用 `orders` 中同一 `order_id` 核对（`status: 1` 已支付，`0` 未支付）；查不到订单不判成功或失败。 |
| 订单创建了但没出码 | 如果 `ECARD_PAYMENT_ERROR` 等报错明确写有「订单 … 已创建」，报告为「已创建、未拿到支付入口」，不是「下单失败」。保留订单号；若确认订单仍可支付，经授权可对原订单用 `pay ORDER_ID --method wechat`。不重复运行 `recharge`。 |
| 取消订单或退交易款 | `cancel-order` 用 `orders` 的未支付订单 `order_id`；`refund` 用 `bills` 的交易 `order_id`。不是同一类记录。先预览；取消后查订单，退款后查 `refunds`，区分申请和到账。 |

`payment_url`、`web_url`、`qr_code_url` 及二维码内容可能包含登录令牌或支付凭证。使用本机终端让用户查看和扫码，不把原始输出送进聊天、工具记录或日志；不能安全展示时，只报告订单号，给本人本机操作的命令。支付服务时段、过期或超时以网关实际提示为准。

用 `csucli --json self commands ecard` 查看本机参数与写入性质。

## 登录与会话

- `csucli ecard login` 通过学校 CAS 获取独立校园卡会话。会话保存在 `<数据目录>/sessions/ecard.json`，不要读取或转发该文件。
- 遇到 `CAPTCHA_REQUIRED`，请用户在交互终端运行 `csucli ecard login` 或 `csucli auth login --platform ecard`（不要加 `--json`），由本人查看 `captcha/` 下的图片并输入，不自动识别或代填。
- 遇到 `AUTH_BROWSER_REQUIRED`，把 `error.action_url` 的学校统一身份认证入口给用户完成手机验证；网页会话不会自动导入 CLI。
- 遇到 `AUTH_EXPIRED` 请重新登录；遇到 `ECARD_KEYBOARD_UNREADABLE` 说明学校的安全键盘图片版本已变化，CLI 不会提交密码，需要更新映射后才能执行需要查询密码的写操作。

## 只读查询

- `ecard profile` 返回姓名、学号、卡账户、身份、院系/班级、手机（掩码）和邮箱。
- `ecard cards` 返回校园卡列表：卡账户、卡类型、状态（`active`/`lost`）、到期日、卡账户余额（`balance`）、电子账户余额（`electronic_balance`）、转账设置（`auto_transfer`）、支付限额（`limits`）以及电子账户明细（`accounts`）。接口以“分”返回金额，CLI 统一换算为元。
- `ecard bills` 查询账单流水（`/berserker-search/search/personal/turnover`）。`--type expense` 只看支出/消费，`--type income` 只看充值/收入，缺省为全部；`--from`/`--to` 为日期区间 `YYYY-MM-DD`；`--info` 为关键词；`--limit` 1-100（默认 20），`--page` 从 1 开始。输出每条账单的时间、±金额、类型、余额、摘要与 `order_id`（退款/标签会用到）。
- `ecard stats` 统计区间收入、支出合计与支出/收入分类；`ecard daily` 按月查看每日金额（默认本月、`expense`），只展示非零日期。
- `ecard transfer-accounts` 查看卡内互转可用的卡账户（`CARD`）与电子账户（`ACCOUNT`，`pay_account` 形如 `123456-000`）。`ecard types` 列出平台交易类型；`ecard refunds` 查看退款申请记录；`ecard labels` 查看账单标签。
- `ecard orders` 查看最近充值/缴费订单（`/charge/order/personal_data`，最多 10 条）：订单号、金额、状态、创建时间、支付时间与支付方式 ID。

## 写操作

所有写操作都先规划、再确认、后执行，不自动重试：先 `--dry-run` 可以看到将提交的内容；交互终端会再次确认；非交互/`--json` 模式必须显式 `--yes`。

- `ecard lost` 挂失校园卡。是否附带查询密码取决于平台 `frontInfo` 的 `lockFlag`（学校当前配置不要求）。参数 `--account` 默认取当前校园卡账户。
- `ecard unlost` 解挂校园卡。学校当前配置要求查询密码（`unlockFlag` 缺失时与网页一致，按需要密码处理）：CLI 会交互提示输入 6 位查询密码（不显示），或读取 `CSUCLI_ECARD_PASSWORD`。
- `ecard limits set` 修改电子账户支付限额：`--account` 填电子账户（默认第一个电子账户），`--daily`/`--single`/`--nonpwd` 为元；未指定的项沿用 `ecard cards` 里的当前值（取不到时按 0）。
- `ecard autotransfer set` 修改卡账户转账标识：`--flag 0` 禁止转账、`1` 只允许自助转账、`2` 自助及自动转账；`flag` 为 1 或 2 时需 `--amount`，为 2 时还需 `--limit`。
- `ecard transfer` 卡内互转（卡账户 ↔ 电子账户）：`--from`/`--to` 可填 `CARD`、`ACCOUNT`、卡号或 `pay_account`，默认 `CARD` → `ACCOUNT`；金额单位为元。是否附带查询密码由 `frontInfo` 的 `transferFlag` 决定（学校当前未开启）。
- `ecard password change` 修改查询密码：旧密码、新密码、确认新密码均在交互终端输入（不回显），分别用当时取得的安全键盘编码后提交；如设置 `CSUCLI_ECARD_PASSWORD` / `CSUCLI_ECARD_NEW_PASSWORD` 则不提示。
- `ecard password send-code` 向绑定手机号发送找回密码验证码，返回 `verification_id`；`ecard password reset --code CODE --id ID` 用短信验证码重置查询密码。
- `ecard refund ORDER_ID --amount YUAN --reason REASON [--explain TEXT]` 对指定订单申请退款；`ecard label add/remove` 保存或删除账单标签与备注。
- `ecard recharge --amount YUAN [--target TARGET]` 创建订单，返回 `order_id` 与 `payment_url`。`--target` 默认当前校园卡主账户，可从 `cards` 查到账户；已挂失账户会被拒绝。CLI 不完成付款。
- `--pay wechat|alipay|bank` 在下单后尝试取得支付入口；付款仍需本人扫码或在支付页确认。`ecard pay ORDER_ID --method wechat|alipay|bank` 用于已有未支付订单，不新建订单。支付网关可能因服务时段拒绝出码。
- `error.details.stage: start_payment` 且 `order_created: true` 表示订单已建，但未拿到支付信息。按 `error.details.order_id` 查 `ecard orders`，只有确认仍可支付且用户授权后，才对原单发起支付，不重下单。
- `ecard cancel-order ORDER_ID` 取消未支付订单；订单不存在或已失效时可能返回 `ECARD_ERROR`。先核对原订单，不自动补建。
- 查询密码需要本人从终端输入或由本机凭据预先注入。若返回 `ECARD_KEYBOARD_UNREADABLE`，改用官方平台，不反复提交密码。
- 校园卡 CLI 不代为完成支付扣款（无论是否发起支付，最终付款都要用户在微信/支付宝/银行卡页面或扫码确认）、不包含绑定银行卡/解绑、绑定用户/解绑卡、意见反馈等依赖支付或短信验证码的写操作。
- 仅用于本人或获授权账号，遵守学校校园卡使用规则；不要高频轮询或批量抓取。
