# 登录流程与凭据配置

| 目的 | 命令 | 会话范围 |
| --- | --- | --- |
| 验证学校统一身份认证 | `csucli auth login` | 仅 CAS，不登录业务平台 |
| 首次启用查询自动登录（macOS） | `csucli auth login --save-credentials` | 交互验证后把 CAS 凭据保存到钥匙串 |
| 登录畅课 | `csucli tronclass login` | 畅课 |
| 登录教务、邮箱、校园卡、图书馆、学工号 | `csucli jwc login`、`csucli mail login`、`csucli ecard login`、`csucli library login`、`csucli txl login`、`csucli news login` | 对应平台；通讯录和资讯共用同一学工号会话 |
| 登录酷学途 | `csucli kxt login` | Classroom 登录入口签发的独立酷学途会话 |
| 登录宿舍水电 | `csucli utility login` | 水电平台一码通会话（微信 OAuth，不走 CAS） |

## CAS 与平台登录

配置过 CAS 凭据后，不必在每个平台先执行 `login`。直接查询畅课、教务、邮箱、校园卡、图书馆、通讯录或资讯：有效会话直接用，不读钥匙串；缺失或返回会话失效时，CLI 使用现有凭据走对应平台登记的 CAS 服务入口，核验后保存该平台会话，再重查一次。只有当前涉及的平台登录，不会批量登录全部平台，也不会把一个平台的会话发给另一个平台。

自动登录不询问密码，不代填验证码，不自动重试失败的认证。若学校要求验证码或手机验证，请按错误指引本人处理；密码变更时先更新凭据。不希望本次查询自动登录时加 `--no-auto-login`。`status`、帮助、命令索引和远端写操作不会触发这项功能；写操作登录后请先核对原结果，再决定是否重新执行。

`csucli <平台> login` 仍可显式登录并核验业务会话。换账号时更新凭据并对相关平台运行 `login --force`，否则有效的平台会话可能仍是旧账号。`<平台> logout` 只清除该平台会话；有可用凭据时，下次查询可以重新登录。要停用后续自动登录，用 `csucli auth credentials clear` 清除钥匙串凭据并取消当前环境注入；这不会清除现有的平台会话。

`csucli auth login` 直接访问学校 CAS，不带平台服务参数。macOS 会在钥匙串保存已验证的 CAS 票据，不再设置本地时限（旧缓存的八小时字段会忽略）。票据遵循学校签发的过期时间；未注明时，下次使用由学校核验。票据缺失、过期或被确认无效时才重新认证；网络失败或人工验证不会被当作过期重试。Linux 和 Windows 可正常验证，但不持久化 CAS 票据。`auth status` 检查本机缓存，加 `--verify` 才联网；`auth logout` 只清除 CLI 的 CAS 缓存，不退出浏览器或任何业务平台。畅课可在 macOS 上显式使用 `tronclass login --remember-cas`，由 CAS 使用终端会话为畅课签发其自己的服务票据。

兼容旧脚本的 `auth login/status/logout --platform tronclass` 仍操作畅课；不带 `--platform` 时只操作 CAS。退出畅课优先用 `csucli tronclass logout`。

学工号通讯录与资讯是同一 CAS 服务的不同页面，共用 `sessions/wxxy.json` 会话； `txl` 和 `news` 任一处登录成功都会保存共享会话，任一处 `logout` 都会清除它。旧版 `sessions/txl.json` 会被兼容读取，下一次登录成功时迁移到共享文件。

## 凭据来源

CAS 需要重新认证时，按以下顺序取值：

1. 完整、非空的 `CSUCLI_USERNAME` 和 `CSUCLI_PASSWORD`。只设置一项或有空值时提示修正，不混用不同来源。
2. macOS 系统钥匙串。推荐首次在终端运行 `csucli auth login --save-credentials`，交互登录并验证成功后才保存；已通过 `csucli auth credentials set` 录入的凭据也可用。后者只录入、不验证。不会保存环境变量中的密码，也不会在普通登录时默认保存手输密码。
3. 显式 `login` 可在交互终端输入学号和无回显密码；自动登录只使用前两项，缺少凭据时提供配置指引。

Linux 和 Windows 的自动化可由系统凭据管理器为 CLI 进程注入两个变量。临时手动配置可用以下示例；不需要将密码写进 shell 配置或命令历史。

Bash：

```bash
(
  read -r -p '学号/工号：' CSUCLI_USERNAME &&
  read -r -s -p 'CAS 密码：' CSUCLI_PASSWORD &&
  printf '\n' &&
  export CSUCLI_USERNAME CSUCLI_PASSWORD &&
  csucli tronclass courses list --active
)
```

PowerShell：

```powershell
$env:CSUCLI_USERNAME = Read-Host '学号/工号'
$env:CSUCLI_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'CAS 密码' -AsSecureString)).Password
try {
    csucli tronclass courses list --active
} finally {
    Remove-Item Env:CSUCLI_USERNAME, Env:CSUCLI_PASSWORD -ErrorAction SilentlyContinue
}
```

酷学途是例外：走 Classroom 的酷学途学校入口，不发送 CAS 密码、不复用 CAS 票据。优先复用本人有效会话。仅用 CLI 生成的默认密码且无验证码时，HTTPS 连接无法建立才自动回退一次官方 HTTP 登录；`--https-only` 可禁用。HTTP 回退未成功时，不会继续询问自设密码。微信授权和业务请求不回退。详见 [KXT 命令手册](../skills/csucli/references/kxt.md)。

宿舍水电（`znu-hip.csu.edu.cn`，租户 `S10352`）也是例外：不走学校 CAS，使用平台自己的微信 OAuth 登录。`csucli utility login` 先请求平台的微信授权入口，把二维码图片保存到数据目录的 `qr/`（仅当前用户可读）并输出本地路径，同时在终端渲染二维码和授权链接；本人在微信中完成授权后，从微信内置浏览器复制回调链接，粘贴回交互终端，也可以只粘贴 `code`。CLI 用一次性授权 `code` 换取 `openid`，再经一码通用户信息与授权接口取得 `saas_wap_token`，通过平台登录入口换取水电系统令牌，并用 `/getInfo` 验证后才创建本地会话。CLI 不启动本地 HTTP 回调服务，不读取微信或浏览器 Cookie；授权 `code` 输入不回显，也不落盘。

水电会话保存在 `sessions/utility.json`，只包含水电服务令牌、内部用户 ID、基础地址和租户；不保存微信 `openid`、`saas_wap_token` 或一次性授权 `code`。授权 `code` 短时有效且只能用一次，过期或换账号时重新运行 `csucli utility login --force`。登录和诊断输出不记录授权 `code`、`openid`、令牌或手机号；充值返回的支付链接可能携带登录令牌，不要转发给他人。

## 开发约定

- CAS 平台使用共享的凭据读取与登录重试规则。各平台只保存自己的会话，不把 CAS Cookie 或其他平台令牌发给业务站点。CAS 密码只发给学校认证中心；业务回调按官方地址使用 HTTP 或 HTTPS。
- 只对可安全重查的命令注册 CAS 自动登录，并在索引中声明 `session_write`；不把写操作或预览包进自动登录重查。
- 图片验证码由本人处理；手机验证到学校页面完成。网络超时、限流和验证挑战不当作密码错误重试。诊断只记录阶段、状态和凭据来源，不记录凭据、Cookie 或含票据的 URL。
- 用模拟 HTTP 验证入口隔离、凭据优先级、会话保存和错误处理。自动化不使用真实账号。
