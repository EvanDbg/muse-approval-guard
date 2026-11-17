# Muse Approval Guard

用于个人管理 Muse 审批的独立 Docker 服务：**多组 Cookie 同时工作**、HTTPS 管理页、独立会话保活、Telegram 告警、失败回读/重试、SQLite 永久精确去重。

非 Muse 官方项目。协议来源固定到 `bytehola/muse-guardian` 的 `b6241874bc85f85790b62cfca672852ec1389343`，归属和限制见 [PROVENANCE.md](PROVENANCE.md)。上游快照未附明确 LICENSE，本仓库不替上游授予再分发许可；请在进一步传播前确认授权。

## 能力与安全边界

- 一个管理密码管理多个独立账号；页面选择账号只是查看和操作，不会让其他账号停止。
- 每组 Cookie 显式绑定一个 VM，独立保存会话轮换、模式、暂停、重试、登录保护、审批记录、SQLite 归档和通知 outbox。
- 新增账号默认 **observe + paused**；保存 Cookie 不联网。需要发现 VM、明确选择、再次检查并完成接入，再明确启用批准和恢复。
- 同一个 VM 不能由两个账号工作实例竞争；已绑定 VM 不可在原命名空间改成另一个 VM，更新该 VM 的 Cookie 不会清除历史。
- 禁用、删除是安全停用/保留历史，不删除永久去重记录；重新启用或恢复仍保持暂停。
- 全局暂停阻止所有账号继续发送；解除全局暂停**不会自动恢复各账号**。已经发出的外部请求无法撤销。
- 一个账号的认证失效或存储保护不自动解除，也不应阻塞其他正常账号；根账号注册表的完整性/持久化故障会阻止全局继续。
- 公网和私有入口都需要认证；严格配对 Host/Origin、CSRF，Secure/HttpOnly/SameSite=Strict 的 host-only 会话；两个入口的登录失败预算和会话相互隔离，不信任客户端的转发头。
- 登录后可修改共享管理密码：验证旧密码、确认新密码，持久保存后使所有入口的既有登录会话失效；不会修改 Muse Cookie 或审批策略。
- 不自动获取验证码，不做账号密码自动重登，不从其他应用读取 Muse 账号。

**自动批准会授予真实权限。** 必须理解有效策略后再恢复工作。`approved` 只证明上游审批状态，不证明永久规则安装、邮件投递或任务完成。

## 运行要求

- Node `>=22.13.0 <23`（开发/离线测试）或 Docker + Compose（部署）。
- 运行镜像支持 Linux ARM64；`node:sqlite` 可能输出 ExperimentalWarning。
- 独立可写数据目录，运行 UID/GID `1000:1000`。不要挂载其他 Muse 服务的数据或登录目录。
- 后端仅绑定宿主 `127.0.0.1:18761`；公开访问由已有反向代理终止 HTTPS，不能直接裸露后端端口。

## 首次部署

```sh
npm ci
mkdir -p config secrets data admin-auth
cp config.example.json config/config.json
cp .env.example .env
# 修改 .env 中 MUSE_ADMIN_ORIGINS，填写真实且精确的 HTTPS Origin。
# 单入口只保留一个值；不要尾斜线、路径、通配符、用户名或查询参数。

# 密码只保存到项目外私有文件；不会输出密码，也不会覆盖已有凭据。
node scripts/provision-admin.cjs \
  --auth-file "$PWD/admin-auth/admin-auth.json" \
  --password-file "$HOME/.muse-guard-admin-password"

sudo chown -R 1000:1000 config secrets data admin-auth
sudo chmod 700 config secrets data admin-auth
sudo chmod 600 config/config.json admin-auth/admin-auth.json

docker compose config --quiet
docker compose build
docker compose up -d --no-deps guardian
docker compose exec -T guardian node src/cli.cjs ops
```

仅在本机私密查看密码文件，或通过安全方式取回。不要将 Cookie、密码或验证码发到群聊、工单、日志或 GitHub。配置已有密码的升级部署不能重新运行初始化来换密码。

`.env` 的例子（域名仅为占位值）：

```dotenv
MUSE_ADMIN_ORIGINS=["https://muse-guard.example.com","https://your-host.your-tailnet.ts.net:8444"]
```

配置反向代理时，保留真实 Host 和 Origin，不用 `X-Forwarded-*` 修补不匹配。公网必须只接受本服务域名；如果保留私有入口，还应阻止公网调用者伪装私有 Host/Origin。使用 DNS-01 的证书续期或适当的 HTTP-01 例外，并验证自动续期任务。

## 修改管理密码

登录管理页，点击“修改密码”，填写旧密码、新密码和确认新密码，再保存。新密码至少 12 个字符、最多 1024 个 UTF-8 字节，两次输入必须完全一致，不会自动去除空格。

成功后公网与私网都要重新登录，所有既有会话失效。系统只保存密码哈希，不会把新密码写入明文文件；请自行保管。首次初始化时生成的私有密码文件不会同步后续网页改密。

Compose 仅为 `admin-auth/` 增加独立可写挂载；`config/` 和 `secrets/` 继续只读。旧部署升级时，应先停写并备份，再将当前权威哈希按原字节迁移到尚不存在的 `admin-auth/admin-auth.json`，保持 UID1000/0600；不要用旧配置文件覆盖已经网页改过的密码。不要通过重新初始化来覆盖已有凭据。

## 添加多个账号

1. 用管理密码登录，在账号区新增一个备注明确的账号。
2. 确认该账号为观察模式且暂停，导入它自己的 `hatch_sess` 原始值或 Muse Cookie JSON。
3. 点击检查，读取 VM 候选；明确选择 VM，再检查所选 VM，完成接入。
4. 选择有效审批策略，切换批准模式；这些操作仍保持暂停。
5. 确认账号/VM/策略后单独恢复该账号。
6. 按相同步骤添加下一组 Cookie。所有启用且恢复的账号同时工作，不需要轮流切换账号页面。

更新既有 Cookie：先暂停并切换观察模式，重新完成该账号的接入流程，保持相同 VM 绑定。不会自动重置保护或丢弃去重记录。若要切换到另一个 VM，新增账号命名空间，不要删除历史伪造空状态。

## 审批与会话

- `policy_once`：仅尝试允许一次。
- `policy_retry`：全局 `allow_always` + 原样 `destination_domain` → fresh authoritative pending 后 `allow_once` → 当前 typed offers 中唯一一致的 literal scope。仍未结束则按 10/30/60 秒退避。
- 用户选择的 retry 策略允许 HTTP 500/timeout 后按 fresh pending 继续，但认证、限流、过期、暂停、单写者和存储保护优先。无法回读不是继续发送的授权。
- 已批准（即使 scope 不符合请求）、拒绝、取消或过期的请求不重发。详情先校验，意图先落盘，再发送并回读。
- `intervalMs=10000` 是每轮完成后再等待 10 秒，不是硬实时定时器。
- `sessionTouchEnabled` 控制定期 HTTP token touch，默认关闭；建议显式启用并保留正常间隔 `300000`。与审批轮询相互独立，暂停/终态/停机会阻止 touch。
- 保活、保存服务器 Set-Cookie、凭据重新登录是不同能力；保活不保证 Cookie 永久有效。本项目不增加自动重登。

更详细的旧策略语义见 [PENDING-RETRY.md](PENDING-RETRY.md)、[UPSTREAM-STRATEGY.md](UPSTREAM-STRATEGY.md)。

## Telegram 告警（可选）

服务端私有文件 `secrets/notifications.json`，所有者 `1000:1000`、权限 `0600`：

```json
{
  "version": 1,
  "enabled": true,
  "botToken": "REPLACE_LOCALLY_WITH_YOUR_BOT_TOKEN",
  "chatId": "REPLACE_LOCALLY_WITH_YOUR_NUMERIC_CHAT_ID"
}
```

账号共享通知配置，但各自有独立持久 outbox、去重、冷却与账号 ID 标识；不把 Cookie、上游原始错误或令牌 URL 发送到 Telegram。通知不占审批/暂停门；传输有界。

- 普通上游、回读及保活告警（`UPSTREAM_FAILED`、`READBACK_FAILED`、`TOUCH_FAILED`、`TOUCH_STALE`）的原始异常条件须连续保持 **10 分钟**才告警；健康或暂停会重置观察窗口。时间戳陈旧仍先按原来的陈旧阈值判断，再开始持续异常观察，不改变实际保活调度。
- 同账号、同类普通告警的新事件/重复提醒冷却 **2 小时**，重启和异常反复不会清空冷却。
- **普通恢复不推送**，只更新后台状态；暂停不作为连接恢复证据。升级时也会静默清除旧 outbox 中未发送完的普通恢复事件，不丢弃重要告警。
- 认证失效、存储失败、限流、容量等重要告警保持原来的及时规则；长时间未决仍用原有 5 分钟年龄阈值，重要恢复通知保留。

冷却限制新告警事件，不改变有界的投递失败重试。崩溃/回执不确定窗口仍可能重投，不保证 exactly-once；API 成功回执不等于收件人已读。审批策略、会话保活和密码管理不受此降噪规则影响。

## 数据、备份与迁移

审批状态、Cookie、注册表、SQLite 及所有运行状态都是私有资料，不能进镜像或仓库。

迁移现有单账号部署时，先保持原版运行并通过隔离测试；切换前暂停、停止唯一写者，对 `config`、`secrets`、`data` 做一致私有备份，保留旧镜像。新版将原账号迁入独立命名空间并保留 Cookie、VM、模式、暂停、历史、数据库身份和保护；不会通过清空 state 来完成升级。

```sh
docker compose exec -T guardian node src/cli.cjs pause
docker compose stop guardian
umask 077
# 将备份写到项目目录之外，且不得上传 GitHub。
tar -czf /owner-private-path/muse-guard-backup.tar.gz config secrets data
```

**迁移多账号后不能 code-only 回滚 v0.6；使用归档后也不能 code-only 回滚 v0.5。** 旧版无法读取新的命名空间/墓碑。不能恢复旧快照覆盖后续审批记录或更新后的 Cookie；先暂停并保留全部当前数据，再设计兼容恢复。备份要整体还原并对账，不要单独删除 registry、state 或 SQLite。

归档永久保留精确去重 ID，不 TTL 删除；uncertain 不归档。数据库 COMMIT 先于 hot 记录删除；required DB 缺失/替换/损坏触发保护，不建立空数据库继续批准。磁盘安全保护不能靠不断点击恢复绕过。

## 离线开发与验收

```sh
npm ci
npm test
node --check src/main.cjs
```

测试使用合成凭据和模块依赖注入，不提供生产 fake-mode 环境开关。将验证层级分开记录：离线测试、实际浏览器合成联调、ARM64 最终镜像、真实上游和真实通知。两个合成账号的并发证明不等于两个真实账号的验收；生产只配置一个账号时，不宣称已经验证了另一组真实 Cookie。

健康检查仅证明进程/管理端存活；健康轮询不代表审批成功。不要为了验收向生产发送虚假审批或缩短正常保活间隔。

## 安全与许可

见 [SECURITY.md](SECURITY.md)。不上报秘密；不把私有仓库当作保存运行凭据的保险箱。新仓库不启用自动 Docker 包发布或自动部署。

尚未实现完整 SNP/远程证明验证；协议兼容取决于固定上游及真实接口，不能承诺不受未来服务端改动影响。
