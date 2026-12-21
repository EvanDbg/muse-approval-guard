# Muse Approval Guard

用于个人管理 Muse 审批的独立 Docker 服务：**多账号同时工作**、**Muse 原生邮箱密码登录与到期自动重登保活**（保留手动 Cookie 导入兜底）、HTTPS 控制台（365 天滑动持久化会话）、Telegram 精准告警、公网 Agent 自动化接口、失败回读/重试与 SQLite 永久精确去重。

非 Muse 官方项目。协议来源固定到 `bytehola/muse-guardian` 的 `b6241874bc85f85790b62cfca672852ec1389343`，归属和限制见 [PROVENANCE.md](PROVENANCE.md)。上游快照未附明确 LICENSE，本仓库不替上游授予再分发许可；请在进一步传播前确认授权。

## 核心能力与安全边界

- **多账号隔离管理**：一个管理密码管理多个独立 Muse 账号；页面切换账号只影响查看与操作，不会影响其他账号继续运行。
- **邮箱密码登录 + 自动重登保活（推荐）**：
  - 使用 Muse 原生加密协议（`#PWD_BROWSER:5` libsodium sealed box + AES-256-GCM）直接通过邮箱和密码登录签发 `hatch_sess`。
  - 凭据按账号独立保存于 `/app/data/accounts/<id>/muse-credentials.json`（`0600` 原子写入），接口与前端永不回显明文密码，提交后输入框立即清空；可随时在页面开关自动重登或一键清除已保存密码。
  - 当 5 分钟会话保活（`Session.touch`）或轮询连接遇到 `HTTP_401` / `NO_SESSION` 时，已启用自动重登的账号会静默重登并轮换新 Cookie。
  - **严格熔断保护（`LoginGuard`）**：后台自动重登 6 小时最多 2 次；遇到密码错误（`NO_MATCH`）、Meta 安全检查点（`CAPTCHA` / `checkpointRequired`）、限流（`RATE_LIMIT`）、二步验证（`TWO_FACTOR_REQUIRED`）或验证码不确定状态立即停止并熔断，避免无限重登或高频触发邮件。
  - 每次原生密码登录会触发 Muse 发送 1 封未读验证邮件（协议前置步骤，无需点击或读码）。
- **手动 Cookie 导入（兜底）**：完整保留粘贴 `hatch_sess` 或拖入 Cookie JSON 的一键续期与首次 3 步接入流程，适配 2FA、多账号选择或检查点场景。
- **单 VM 不可变绑定**：每个账号显式绑定一个 VM，独立保存会话轮换、模式、暂停、重试、登录保护、审批记录、SQLite 归档和通知 outbox。新增账号默认 **observe + paused**；若误用其他 Muse 账号登录已绑定账号，会返回 `VM_NOT_DISCOVERED` 并拒绝覆盖凭据与原模式。
- **安全生命周期与全局暂停**：停用与移除均保留全部历史和永久去重记录，重新启用或恢复仍保持暂停。全局暂停会立即阻断所有账号发送；解除全局暂停**不会自动恢复各账号**。
- **强认证与双入口隔离**：公网和私有入口均需认证；严格校验 Host/Origin、CSRF，采用 `Secure; HttpOnly; SameSite=Strict` 的 365 天滑动持久化会话（重启不掉登）；两个入口的登录失败预算和会话相互隔离，不信任客户端转发头。
- **共享管理密码轮换**：登录后可在页面修改管理密码（至少 12 字符），保存后所有入口既有会话立即失效，不影响各 Muse 账号凭据或审批策略。
- **公网 Agent API（可选）**：支持独立的只读/续期 Bearer Token（`secrets/agent-api-token.json`），供外部 Agent 轮询账号状态、触发密码重登或回写 Cookie 并自动切回原模式恢复运行。

**自动批准会授予真实权限。** 必须理解有效策略后再恢复工作。`approved` 只证明上游审批状态，不证明永久规则安装、邮件投递或任务完成。

## 运行要求

- Node `>=22.13.0 <23`（开发/离线测试）或 Docker + Compose（部署）。
- 运行镜像支持 Linux ARM64；`node:sqlite` 可能输出 ExperimentalWarning。
- 独立可写数据目录，运行 UID/GID `1000:1000`。不要挂载其他 Muse 服务的数据或登录目录。
- 后端仅绑定宿主 `127.0.0.1:18761`；公开访问由已有反向代理终止 HTTPS，不能直接裸露后端端口。

## 30 秒快速部署（推荐：直接拉取 GHCR 镜像）

官方多架构镜像同时支持 **`linux/amd64` 与 `linux/arm64`**（x86 服务器、群晖/绿联 NAS、树莓派、ARM 云服务器、Apple Silicon 均可直接运行），只需挂载 **1 个持久化数据卷** 即可开箱使用：

### 方式一：`docker run` 一键启动

```sh
docker run -d \
  --name muse-approval-guard \
  --restart unless-stopped \
  -p 8789:8789 \
  -v muse_guard_data:/app/data \
  ghcr.io/evandbg/muse-approval-guard:latest
```

### 方式二：Docker Compose（推荐，完整模板见 [docker-compose.ghcr.yml](docker-compose.ghcr.yml)）

```yaml
services:
  guardian:
    image: ghcr.io/evandbg/muse-approval-guard:latest
    container_name: muse-approval-guard
    restart: unless-stopped
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    ports:
      - "8789:8789"
    volumes:
      - muse_guard_data:/app/data

volumes:
  muse_guard_data:
```

### 首次启动步骤
1. 启动容器后，直接打开 `http://<你的服务器IP或localhost>:8789`（或你配置的反代 HTTPS 域名）。
2. 页面会自动弹出 **「初始化 Muse 审批守卫」**，输入并确认 **初始管理密码（最低 8 位字符）** 即可自动进入工作台。
3. 初始化完成后，管理密码哈希、365 天登录会话、默认配置、多账号加密凭据/Cookie 与 SQLite 归档全部自动持久化在 `muse_guard_data`（`/app/data`）中，后续重启或拉取新镜像升级均不丢数据；初始化接口亦永久锁定关闭。
4. （可选）如果你挂在公网 HTTPS 反向代理后，建议通过环境变量显式锁定允许的精确域名以启用最严格的 `__Host-` HTTPS 模式：
   ```dotenv
   MUSE_ADMIN_ORIGINS=["https://muse-guard.example.com"]
   ```

---

## 进阶：源码构建与四目录严格部署（原有方式完全兼容）

```sh
npm ci
mkdir -p config secrets data admin-auth
cp config.example.json config/config.json
cp .env.example .env
# 修改 .env 中 MUSE_ADMIN_ORIGINS，填写真实且精确的 HTTPS Origin。
# 单入口只保留一个值；不要尾斜线、路径、通配符、用户名或查询参数。

# 管理密码只保存到项目外私有文件；不会输出密码，也不会覆盖已有凭据。
node scripts/provision-admin.cjs \
  --auth-file "$PWD/admin-auth/admin-auth.json" \
  --password-file "$HOME/.muse-guard-admin-password"

# （可选）初始化公网 Agent API Bearer Token
node scripts/provision-agent-token.cjs \
  --token-file "$PWD/secrets/agent-api-token.json" \
  --raw-token-file "$HOME/.muse-guard-agent-token"

sudo chown -R 1000:1000 config secrets data admin-auth
sudo chmod 700 config secrets data admin-auth
sudo chmod 600 config/config.json admin-auth/admin-auth.json

docker compose config --quiet
docker compose build
docker compose up -d --no-deps guardian
docker compose exec -T guardian node src/cli.cjs ops
```

仅在本机私密查看密码/Token 文件，或通过安全方式取回。不要将 Cookie、密码、Bearer Token 或验证码发到群聊、工单、日志或 GitHub。配置已有密码的升级部署不能重新运行初始化来换密码。

`.env` 的例子（域名仅为占位值）：

```dotenv
MUSE_ADMIN_ORIGINS=["https://muse-guard.example.com","https://your-host.your-tailnet.ts.net:8444"]
# 可选：仅已启用账号认证失效时推送 1 次 Telegram 告警（不发提醒和恢复，其他告警仅后台记录）
MUSE_NOTIFICATION_POLICY=cookie_once
```

配置反向代理时，保留真实 Host 和 Origin，不用 `X-Forwarded-*` 修补不匹配。公网必须只接受本服务域名；如果保留私有入口，还应阻止公网调用者伪装私有 Host/Origin。

## 修改管理密码

登录管理页，点击「修改密码」，填写旧密码、新密码和确认新密码，再保存。新密码至少 12 个字符、最多 1024 个 UTF-8 字节，两次输入必须完全一致，不会自动去除空格。

成功后公网与私网所有既有会话立即失效，需使用新密码重新登录。系统只保存密码哈希，不会把新密码写入明文文件；首次初始化生成的私有密码文件不会同步后续网页改密。

Compose 为 `admin-auth/` 提供独立可写挂载；`config/` 和 `secrets/` 保持只读。

## 添加与管理多个账号

1. 用管理密码登录，点击侧边栏「+ 新建」添加备注明确的账号（初始为观察模式 + 已暂停）。
2. 在「登录与会话」页，默认选择 **「邮箱密码登录（推荐）」**：输入 Muse 登录邮箱和密码，点击 **「登录并读取候选 VM」**；系统会完成加密登录、开启到期自动重登保活并读取候选 VM。（若账号启用 2FA 或需要手动兜底，可切至「手动 Cookie（兜底）」粘贴 `hatch_sess` 或拖入 JSON。）
3. 点击目标工作 VM 的 **「选定并完成接入」**，自动完成只读权限校验与安全绑定。
4. 在原地弹出的绿色完成卡片中确认 **「开启自动审批并运行」**（或仅以观察模式运行）。
5. 按相同步骤添加更多账号；所有启用且运行中的账号并发独立工作。

**更新或续期已有账号**：
- 已配置邮箱密码且开启自动重登的账号，会话到期时会自动静默重登保活；若在机房 IP 首次登录触发 Meta 安全检查点（`checkpointRequired`），先在浏览器登录 `muse.ai` 完成一次安全验证即可。
- 如需手动触发续期，在「登录与会话」点击 **「用已保存密码重登」**、输入新密码点击 **「登录并一键续期（自动保活）」**，或切到「手动 Cookie（兜底）」点击 **「一键更新 Cookie」**。系统会自动完成前置准备与原 VM 重新绑定，不丢弃历史去重记录。
- 在「运行概览 → 会话保活」卡片可随时单独开关 **「邮箱密码自动重登保活」**（无需暂停）。

## 审批策略与会话保活

- `policy_once`：仅尝试允许一次。
- `policy_retry`：三级重试（`allow_always` + `destination_domain` → `allow_once` → 上游唯一提供的有效范围），失败按 10/30/60 秒退避。
- 已批准、拒绝、取消或过期的请求不会重发；详情先校验、意图先落盘，再发送并权威回读。
- `intervalMs=10000` 是每轮完成后再等待 10 秒。
- `sessionTouchEnabled` 控制定期 HTTP token touch（建议设为 `true`，间隔 `300000` 毫秒即 5 分钟），持续刷新会话并接收服务端 `Set-Cookie` 轮换；配合账号级邮箱密码自动重登形成双层保活。
- 账号绿点配合「VM 待唤醒」表示最近一次轮询拿到了令牌，但审批网关升级连接时返回 502、503 或 504。这是可能休眠的信号，连接恢复前仍无法读取审批列表。原因不明的暂时断连显示橙色「上游连接待确认」。登录失效、限流等阻断仍显示红色。颜色仅影响控制台展示。
- 每个账号的「账号设置」和「运行概览 → 会话保活」共享一个「按需唤醒 VM」开关。默认开启，重启后保留。审批轮询、密码登录、Cookie 续期或首次显式选定 VM 后的验证，只有在令牌签发后 WebSocket 升级返回 502、503、504 时才尝试唤醒。已绑定账号只能唤醒原 VM。暂停时后台不唤醒，主动发起的登录和续期在暂停校验阶段仍可按需唤醒。全局暂停、停用、登录保护、单独的只读检查和保存凭据都不会触发唤醒。
- 登录或续期时，唤醒请求受理后等待 7 秒再连接一次，必须成功读取审批列表才能继续。不开启新的密码登录，也不重发验证码。普通轮询则在下一轮确认连接是否恢复。每次尝试后依次冷却 2、5、15、30 分钟，持续异常时保持 30 分钟间隔。轮询成功后重置退避级别，保留当次冷却。平台仍可能让 VM 休眠。

更详细的策略语义见 [PENDING-RETRY.md](PENDING-RETRY.md)、[UPSTREAM-STRATEGY.md](UPSTREAM-STRATEGY.md)。

## Telegram 告警与后台通知中心（可选）

服务端私有文件 `secrets/notifications.json`，所有者 `1000:1000`、权限 `0600`：

```json
{
  "version": 1,
  "enabled": true,
  "botToken": "REPLACE_LOCALLY_WITH_YOUR_BOT_TOKEN",
  "chatId": "REPLACE_LOCALLY_WITH_YOUR_NUMERIC_CHAT_ID"
}
```

- 推荐配置 `MUSE_NOTIFICATION_POLICY=cookie_once`：仅当已启用账号认证失效/自动重登熔断（`AUTH_BLOCKED`）时推送 **1 次** Telegram 告警（不重复轰炸，不推恢复消息，停用账号静默），其余全部告警均在控制台「记录与告警」中心持久留存。
- Telegram 错误告警与提醒会显示发送时的账号备注和 `account_id`。备注为空、包含 `@`、网址或常见凭据赋值时仅显示 ID。请勿在备注里填写敏感信息。测试和恢复消息仍只显示 ID。
- 页面支持随时切换 **全局推送总开关** 与 **单账号推送开关**（无需暂停即可生效），并可一键清空已恢复告警历史。
- 不向 Telegram 发送任何 Cookie、密码、上游原始错误或令牌 URL。

## 公网 Agent API（可选）

配置 `secrets/agent-api-token.json` 后，可通过 `Authorization: Bearer <TOKEN>` 调用以下接口（与网页登录会话、CSRF 完全隔离）：

- `GET /api/agent/accounts`：查询全部账号状态（含 `cookieExpired`、`passwordAutoRelogin`、`mode`、`paused`、`upstream` 等）。
- `GET /api/agent/accounts/:id/cookie-status`：查询指定账号缓存状态。
- `POST /api/agent/accounts/:id/cookie-check`：对指定账号执行一次真实只读检测。
- `POST /api/agent/accounts/:id/cookie-renew`：回写新 `cookie`（`{ "cookie": "...", "mode": "preserve", "resume": true }`），自动校验、绑定原 VM 并按原模式恢复运行。
- `POST /api/agent/accounts/:id/password-relogin`：触发原生密码重登（支持 `{ "useSaved": true, "mode": "preserve", "resume": true }` 或传入 `email`/`password`）。

### 内置 `muse-cli` HTTP 桥接（自动复用最新 Cookie，适配 iOS 快捷指令）

容器内置 [`nikships/muse-cli`](https://github.com/nikships/muse-cli)，自动复用本服务维护并自动更新的 `hatch_sess` Cookie（每个账号独立隔离于 `/app/data/muse-cli-runtime/<accountId>`，且鉴权过期时自动触发一次重登重试）：

- `GET` / `POST /api/agent/muse/threads`（或 `/api/agent/accounts/:id/muse/threads`）：列出 Muse 聊天频道（`POST` 可传 `{ "all": true }` 包含已归档）。
- `POST /api/agent/muse/send`（或 `/api/agent/accounts/:id/muse/send`）：向指定频道或主聊天发消息：
  - Body：`{ "text": "消息内容", "channel": "频道标题", "wait": 0 }`（也可直接传 `"thread": "<session_id>"`；均省略则发往主聊天；`wait` 为 `0..60` 秒，默认 `0` 立即返回，响应含顶层 `replyText` 便于 iOS 快捷指令直接读取）。
- `POST /api/agent/muse/history`（或 `/api/agent/accounts/:id/muse/history`）：读取指定频道聊天记录（`{ "channel": "频道标题", "limit": 10 }`）。
- `POST /api/agent/muse/cli`（或 `/api/agent/accounts/:id/muse/cli`）：调用白名单内的 `muse-cli` 只读/管理子命令（`{ "command": "status", "args": [] }`），自动拦截交互式及本地文件写入参数。

## 数据、备份与迁移

审批状态、Cookie、`muse-credentials.json`、注册表、SQLite、管理密码哈希及所有运行状态都是私有资料，绝不能进入镜像或 Git 仓库。

```sh
docker compose exec -T guardian node src/cli.cjs pause
docker compose stop guardian
umask 077
# 将备份写到项目目录之外，且不得上传 GitHub。
tar -czf /owner-private-path/muse-guard-backup.tar.gz config secrets admin-auth data
```

**迁移多账号后不能 code-only 回滚 v0.6；使用归档后也不能 code-only 回滚 v0.5。** 备份要整体还原并对账，不要单独删除 registry、state 或 SQLite。归档永久保留精确去重 ID，不 TTL 删除。

## 离线开发与验收

```sh
npm ci
npm test
node --check src/main.cjs
```

测试使用合成凭据和模块依赖注入，不提供生产 fake-mode 环境开关。健康检查仅证明进程与管理端存活，不代表上游审批成功。

## 安全与许可

见 [SECURITY.md](SECURITY.md)。不上报秘密；不把私有仓库当作保存运行凭据的保险箱。尚未实现完整 SNP/远程证明验证；协议兼容取决于固定上游及 Muse 线上接口，不能承诺不受未来服务端改动影响。
