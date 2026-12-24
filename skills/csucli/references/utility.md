# 宿舍水电命令手册（utility）

对应 `znu-hip.csu.edu.cn` 的中南大学水电费综合服务（青橄榄一码通，租户 `S10352`）。只用于本人或获授权的账号和数据。

## 登录

- `csucli utility login`：检查并复用已有会话；需要登录时把微信授权二维码保存为数据目录 `qr/` 下的 PNG（仅当前用户可读），输出本地路径，并在交互终端显示二维码和链接。**不能加 `--json`**，也不能在非交互环境完成扫码。
- 登录时把保存的二维码图片发给用户（若在对话中，直接附上本地图片），用户微信授权后粘贴回调链接或 `code`；二维码图片和授权链接不包含用户令牌。
- 在微信中扫码并授权后，点击右上角“···”→“复制链接”，把回调链接粘贴回终端；也可以只粘贴 `code`。授权 `code` 短时有效且只能用一次，输入不回显，CLI 不会把它写入会话或日志。
- `csucli utility login --force`：不复用已有会话，重新扫码。`--diagnose` 在 `stderr` 打印脱敏阶段。
- `csucli utility status [--verify]`、`csucli utility logout`：检查或清除本地水电会话。

水电平台**不走中南大学 CAS**，不会读取 `CSUCLI_USERNAME` / `CSUCLI_PASSWORD` 或复用其他平台 Cookie。会话保存在 `sessions/utility.json`，只包含水电服务令牌和内部用户 ID；不保存微信 `openid`、`saas_wap_token` 或授权 `code`。

## 查询

- `csucli utility rooms`：列出已绑定房间、电/水费余额、昨日用电/用水和更新时间。
- `csucli utility balance [--room <room>]`：查看一个房间的电费余额、水费余额、单价、昨日用量及热水账户。默认第一个绑定房间。
- `csucli utility usage [--room <room>] [--days <n>] [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]`：用房间电/水表用量汇总；默认最近 30 天，单次最多 366 天。返回用电/用水合计、金额和按日读数表。
- `csucli utility records [--kind <kind>] [--room <room>] [--days <n>] [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--limit <n>]`：默认最近 30 天、最多 20 条。`kind`：
  - `electricity`（默认）：房间电费缴费记录；`--room` 只用于此类型。列表显示当前返回记录的合计，区间笔数超过 `--limit` 时可调大限制。
  - `hot-water`：热水充值记录。
  - `hot-water-usage`：热水消费明细（用量、单价、金额、扣费后余额）。

`--room` 可传 `rooms` 返回的 `room_id`、完整地址/房间名或唯一关键词；匹配多个房间时会报错。日期按北京时间解释，`--days` 不能与 `--from` / `--to` 同时使用。

## 电费充值

```sh
csucli utility recharge --amount 20 --dry-run
csucli utility recharge --amount 20 --yes
```

- 为绑定房间创建**电费**充值订单，并返回平台收银台支付链接；终端会渲染支付二维码。
- 先看 `--dry-run` 预览，再按本次授权加 `--yes` 执行一次；非交互执行必须有 `--yes`。创建订单不代付，最终付款由本人完成。
- 未支付不会扣款；支付成功后可用 `csucli utility records --kind electricity` 核对缴费记录。CLI 不自动轮询支付结果。
- 如果下单后平台没有返回支付链接，命令返回 `error.details.order_created: true`（不保证订单号）。此时订单可能已创建，先到官方水电页面核对，**不要重复下单**；网络超时同样先核对原订单。
- 支付链接和二维码可能包含当前登录令牌，不要转发给他人。

当前只暴露已在官方网页确认参数的电费充值；水费/热水充值未找到可验证的独立参数，不猜测 `accountOrderType` 或复用错误的支付口径。
