"use strict";
function importCookieJSON(text) {
  if (new TextEncoder().encode(text).length > 65536) throw new Error("COOKIES_INVALID");
  const list = JSON.parse(text);
  if (!Array.isArray(list) || list.length > 200) throw new Error("COOKIES_INVALID");
  const matches = list.filter(c => c?.name === "hatch_sess" && ["muse.ai", ".muse.ai"].includes(c.domain));
  if (!matches.length || matches.some(c => typeof c.value !== "string" || !c.value) || new Set(matches.map(c => c.value)).size !== 1)
    throw new Error("COOKIES_INVALID");
  return JSON.stringify(matches.map(c => ({ name: "hatch_sess", domain: c.domain, value: c.value })));
}
const UI_ERRORS = Object.freeze({
  CURRENT_PASSWORD_INVALID: "当前密码不正确，请重新输入。",
  PASSWORD_CONFIRM_MISMATCH: "两次新密码不一致，请重新输入。",
  PASSWORD_INVALID: "新密码须至少 12 个 Unicode 字符，且 UTF-8 不超过 1024 字节。",
  PASSWORD_UNCHANGED: "新密码不能与当前密码相同。",
  PASSWORD_CHANGE_BUSY: "密码修改正在处理，请勿重复提交。",
  PASSWORD_CHANGE_UNAVAILABLE: "此管理实例未配置密码修改能力，请联系管理员。",
  ADMIN_AUTH_WRITE_FAILED: "管理凭据保存失败，管理认证已保护性阻断。请联系管理员检查存储并受控重载；不要反复尝试。",
  UNAUTHORIZED: "管理会话已过期，请重新登录。",
  FORBIDDEN: "安全校验未通过，请刷新页面并重新登录。",
  RATE_LIMIT: "登录尝试过多，请一分钟后重试。",
  BUSY: "工作进程正忙，请稍后重试；仍可暂停后续请求。",
  COOKIES_INVALID: "Cookie 格式无效。请使用原始值或 muse.ai 的 Cookie JSON。",
  STALE_REVISION: "会话或候选列表已更新，请刷新后重新选择。",
  OBSERVE_PAUSE_REQUIRED: "请先暂停，再切换到观察模式。Cookie 接入还要求关闭自动登录。",
  PAUSE_REQUIRED: "请先暂停工作进程，再进行此操作。",
  PAUSED_REQUIRED: "请先暂停工作进程，再进行此操作。",
  VM_NOT_DISCOVERED: "该 VM 不在最新检查结果中。",
  CHECK_SELECTED_VM_REQUIRED: "请先选择 VM，再点击「检查连接」完成只读验证。",
  NO_SESSION: "请先保存 Cookie。",
  LOGIN_TERMINAL: "登录保护已阻止继续。检查原因后，在暂停状态下重置保护。",
  OTP_UNCERTAIN: "验证码提交结果不确定。请先人工确认，避免重复登录。",
  STATE_WRITE_FAILED: "状态写入失败，服务已保护性停止。请检查存储，不要反复恢复。",
  STATE_TOO_LARGE: "状态容量达到限制，请暂停并归档已结束记录。",
  SUBMISSION_CAPACITY: "记录数量达到限制，请暂停并归档已结束记录。",
  STORAGE_BLOCKED: "存储保护未解除，暂时不能恢复。",
  NOTIFICATIONS_DISABLED: "通知未启用，无法发送测试消息。",
  NOTIFICATIONS_NOT_CONFIGURED: "通知未配置完成，无法发送测试消息。",
  NOTIFICATION_FAILED: "通知发送失败，请检查服务端通知配置。",
  INVALID_ACTION: "不支持此操作，请刷新页面。",
  ACCOUNT_NOT_FOUND: "账号不存在，请刷新账号列表。",
  ACCOUNT_DISABLED: "账号已停用，请先启用；启用后仍保持暂停。",
  ACCOUNT_REMOVED: "账号已移除，历史保留；请先恢复账号。",
  GLOBAL_PAUSED: "全局暂停中。解除全局暂停不会恢复任何账号。",
  VM_BINDING_IMMUTABLE: "VM 绑定不可更改；请为其他 VM 创建独立账号。",
  VM_ALREADY_MANAGED: "此 VM 已由其他账号管理，不能重复绑定。",
  LABEL_INVALID: "标签不能为空且不得超过 80 字符。",
});
function operationError(code) {
  return Object.hasOwn(UI_ERRORS, code) ? UI_ERRORS[code] : "操作未完成。请检查当前状态后重试。";
}
function formatTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "暂无";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "暂无";
  return date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "（上海）";
}
function label(map, key, fallback = "未知") { return Object.hasOwn(map, key) ? map[key] : fallback; }
function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function short(value) { return typeof value === "string" ? value.slice(0, 180) : "暂无"; }
function duration(value) { return typeof value === "number" && value > 0 ? `${value / 1000} 秒` : "暂无"; }
function bytes(value) { return `${(count(value) / 1048576).toFixed(2)} MiB`; }
const REASONS = Object.freeze({
  still_pending: "上游仍待处理，等待下一轮", retry_waiting: "等待重试", detail_unavailable: "详情暂不可读",
  detail_unknown: "详情状态不确定", offer_unavailable: "暂不能读取候选范围", no_unique_scope_offer: "没有唯一可用范围",
  scope_offer_conflict: "候选范围冲突", intent_pending_readback: "已记录提交意图，等待回读", resolved: "已核对结果",
  blocked_auth: "认证保护阻止继续", gated: "暂停、模式或保护限制", upstream_id: "上游待处理项",
  NOT_CHECKED: "尚未检查上游", SESSION_IMPORTED_NOT_CHECKED: "新会话尚未检查", POLL_FAILED: "工作轮询失败",
  UPSTREAM_UNAVAILABLE: "上游暂不可用", EXPLICIT_VM_REQUIRED: "需要明确选择工作 VM", NO_SESSION: "尚无可用会话",
  NO_CREDENTIALS: "未配置登录凭据", LOGIN_BREAKER: "登录次数保护已触发", LOGIN_OTP_UNCERTAIN: "验证码结果不确定",
  NO_MATCH: "登录信息未匹配", CAPTCHA: "上游要求人工验证", RATE_LIMIT: "上游限流", COOKIES_INVALID: "会话格式无效",
  STATE_CORRUPT: "状态数据异常", HTTP_NETWORK: "上游网络不可用", TIMEOUT: "请求超时", TOKEN_SCHEMA: "令牌响应格式异常",
  STORAGE_FAILED: "存储故障", AUTH_BLOCKED: "认证受阻", RATE_LIMITED: "请求限流", UNCERTAIN_OLD: "结果长时间未确认",
  CAPACITY_WARNING: "状态容量预警", UPSTREAM_FAILED: "上游连续失败", READBACK_FAILED: "回读持续失败",
  TOUCH_FAILED: "保活失败", TOUCH_STALE: "长时间未保活",
  approved: "已批准", denied: "已拒绝", expired: "已过期", cancelled: "已取消", timed_out: "已超时", uncertain: "结果待核对", pending: "待处理",
  HTTP_401: "上游认证失效", HTTP_403: "上游拒绝访问", HTTP_429: "上游限流", LOGIN_TERMINAL: "登录保护已触发",
  OTP_UNCERTAIN: "验证码结果不确定", STATE_WRITE_FAILED: "状态写入失败", STATE_TOO_LARGE: "状态文件容量受限",
  SUBMISSION_CAPACITY: "记录数量受限", STORAGE_BLOCKED: "存储保护已触发", READBACK_DEGRADED: "回读能力降级",
});
function reason(value) { return value == null ? "暂无" : label(REASONS, value, "需检查服务端状态（详情不在页面展示）"); }
const OP_CONFIRM = Object.freeze({
  resume: "确认恢复工作进程？批准模式下将按当前策略自动处理待批准请求。请先核对模式和有效策略。",
  approve: "确认切换到批准模式？恢复后可能自动授予权限；本次只修改模式，仍保持暂停。",
  policy_once: "确认改为仅单次允许？此设置不撤销历史永久规则；修改后仍保持暂停。",
  policy_retry: "确认启用 always → once → offered 三级重试？会尝试永久授权，并可能采用上游当前提供的范围；修改后仍保持暂停。",
  "reset-login-breaker": "确认重置登录保护？请先确认账号和验证码状态。重置不会自动恢复运行。",
  archive: "确认归档已结束记录？仅归档可安全归档的记录，待处理与不确定记录保留；仍保持暂停。",
  "test-notification": "确认发送一条真实 Telegram 检查消息到已配置的接收方？页面不会显示接收方或凭据。",
});
const OP_BUTTONS = Object.freeze({
  "ops-pause": "pause", "ops-resume": "resume", "ops-observe": "observe", "ops-approve": "approve",
  "ops-reset": "reset-login-breaker", "ops-check": "check", "ops-archive": "archive", "ops-test-notification": "test-notification",
});
const OP_FIELDS = ["ops-run", "ops-upstream", "ops-progress", "ops-last-poll", "ops-next-retry", "ops-reason", "ops-login",
  "ops-policy-effective", "ops-policy-scope", "ops-policy-interval", "ops-session", "ops-token-mint", "ops-cookie-rotation", "ops-touch",
  "ops-next-touch", "ops-touch-error", "ops-notifications", "ops-notification-delivery", "ops-notification-last", "ops-notification-error",
  "ops-capacity", "ops-archive-summary", "ops-pending-count", "ops-history-count"];
function createApp(doc, fetcher, environment = doc.defaultView || {}) {
  const $ = id => doc.getElementById(id);
  let state = null, ops = null, busy = false, epoch = 0, uploaded = "", vmSignature = "", policyDirty = false;
  let timer = null, opsFlight = null, statusFlight = null, pauseFlight = null, authEpoch = 0;
  const actions = new Set();
  // Multi-account is negotiated only by authenticated /api/status. The old
  // single-account rendering/API contract is retained for 0.6 installations.
  let multi = false, accounts = null, selectedAccount = "", accountSignature = "", labelOwner = "";
  let globalPauseFlight = null;
  let passwordFlight = null, passwordAvailable = false, passwordView = 0;
  function clearPassword(close = false) {
    for (const id of ["current-password", "new-password", "confirm-password"]) if ($(id)) $(id).value = "";
    if (close) {
      passwordView++;
      if ($("password-change-panel")) $("password-change-panel").hidden = true;
      if ($("password-message")) $("password-message").textContent = "";
    }
  }
  function passwordControls() {
    if ($("change-password")) {
      $("change-password").hidden = !state || !passwordAvailable;
      $("change-password").disabled = !!passwordFlight;
    }
    for (const id of ["save-password", "current-password", "new-password", "confirm-password"])
      if ($(id)) $(id).disabled = !state || !passwordAvailable || !!passwordFlight;
  }
  async function changePassword() {
    if (!state?.csrfToken || !passwordAvailable || passwordFlight || !$("current-password")) return;
    const flight = {}, auth = authEpoch, view = passwordView;
    passwordFlight = flight;
    let payload = JSON.stringify({ currentPassword: $("current-password").value,
      newPassword: $("new-password").value, confirmPassword: $("confirm-password").value });
    clearPassword(); passwordControls();
    $("password-message").textContent = "正在修改；不会自动重复提交。";
    try {
      const request = fetcher("/api/admin/password", { method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrfToken }, body: payload });
      payload = "";
      const r = await request;
      if (auth !== authEpoch || passwordFlight !== flight) return;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED")); return; }
      const result = await r.json();
      if (auth !== authEpoch || passwordFlight !== flight) return;
      // This is a global credential operation: success invalidates this auth
      // generation even if the account selection/pause changed during IO.
      if (r.ok && result.ok === true && result.reauthenticate === true) {
        loggedOut(); message("管理密码已修改，所有入口的管理会话已失效。请使用新密码重新登录。"); return;
      }
      if (result.error === "ADMIN_AUTH_WRITE_FAILED") {
        loggedOut(); message(operationError(result.error)); return;
      }
      if (view === passwordView) $("password-message").textContent = operationError(result.error);
    } catch {
      if (auth === authEpoch && view === passwordView && passwordFlight === flight)
        $("password-message").textContent = "修改结果无法确认。请重新登录核对；不会自动重试。";
    } finally {
      payload = "";
      if (auth === authEpoch && passwordFlight === flight) {
        if (view === passwordView) clearPassword();
        passwordFlight = null; passwordControls();
      }
    }
  }
  const accountPauses = new Map();
  const currentAccount = () => accounts?.accounts.find(a => a.id === selectedAccount);
  const accountStorageBlocked = () => ["STATE_CORRUPT", "STATE_INVALID", "STATE_WRITE_FAILED", "STORAGE_BLOCKED", "ACCOUNT_STORAGE_BLOCKED"].includes(currentAccount()?.ops?.status?.reason);
  const validAccountID = id => typeof id === "string" && /^(default|[a-f0-9]{32})$/.test(id);
  const accountName = a => typeof a?.label === "string" ? a.label.slice(0, 80) : "未命名账号";
  function accountSummary(a) {
    const s = a.ops?.status || {};
    const health = s.login?.terminal || s.login?.otpUncertain || ["error", "blocked", "offline", "degraded"].includes(s.upstream) || ["invalid", "error"].includes(a.onboarding?.connection)
      ? "异常／需处理" : ["ok", "healthy", "ready", "connected"].includes(s.upstream) ? "上游健康（缓存）" : "尚待检查";
    return `${a.removed ? "已移除 · 历史保留" : a.enabled ? "已启用" : "已停用"} · ${s.paused ? "已暂停" : "运行中"} · ${health}`;
  }
  function clearAccountDetail() {
    clearSecrets(); clearOps(); vmSignature = ""; labelOwner = "";
    for (const id of ["connection", "presence", "last-check", "active-vm", "selected-vm", "finish-state", "safety", "account-heading", "account-state"]) $(id).textContent = "";
    $("vm").replaceChildren(); $("account-label").value = "";
  }
  function selectAccount(id) {
    if (!multi || !accounts?.accounts.some(a => a.id === id) || id === selectedAccount) return;
    // Selection never dispatches a worker mutation. Submitted IO retains its lock.
    epoch++; clearPassword(true); selectedAccount = id; clearAccountDetail(); message(""); renderAccounts(accounts);
  }
  function renderAccounts(value) {
    if (!multi || value?.version !== "0.7.0" || value.multiAccount !== true || !Array.isArray(value.accounts) ||
        typeof value.globalPaused !== "boolean" || typeof value.storageBlocked !== "boolean" ||
        value.accounts.some(a => !validAccountID(a.id) || !a.onboarding || !a.ops?.status) ||
        new Set(value.accounts.map(a => a.id)).size !== value.accounts.length) return false;
    accounts = value;
    if (!value.accounts.some(a => a.id === selectedAccount)) {
      clearAccountDetail(); selectedAccount = value.accounts[0]?.id || "";
    }
    $("login-panel").hidden = true; $("workspace").hidden = false; $("multi-panel").hidden = false;
    $("global-state").textContent = `${value.globalPaused ? "全局已暂停" : "全局暂停已解除（各账号独立控制）"}${value.storageBlocked ? " · 存储保护中" : ""}`;
    $("accounts-health").textContent = "最近缓存快照 · 可见时每 10 秒读取，不连接上游；选择仅影响展示。";
    const signature = JSON.stringify(value.accounts.map(a => [a.id, accountName(a)]));
    if (signature !== accountSignature) {
      $("account-select").replaceChildren();
      for (const a of value.accounts) {
        const option = doc.createElement("option"); option.value = a.id; option.textContent = accountName(a); $("account-select").append(option);
      }
      accountSignature = signature;
    }
    $("account-select").value = selectedAccount;
    $("account-list").replaceChildren();
    for (const a of value.accounts) {
      const row = doc.createElement("li"), name = doc.createElement("strong"), summary = doc.createElement("p");
      name.textContent = accountName(a); summary.textContent = accountSummary(a);
      row.append(name, summary); $("account-list").append(row);
    }
    if (!value.accounts.length) {
      const empty = doc.createElement("li"); empty.textContent = "暂无账号，请创建；初始状态为观察且暂停。"; $("account-list").append(empty);
    }
    const a = currentAccount();
    $("account-detail").hidden = !a; $("account-management").hidden = !a;
    if (a) {
      $("account-heading").textContent = `正在查看：${accountName(a)}`;
      $("account-state").textContent = accountSummary(a);
      if (labelOwner !== a.id) { $("account-label").value = accountName(a); labelOwner = a.id; }
      render({ ...a.onboarding, mode: a.ops.status.mode, paused: a.ops.status.paused, csrfToken: state?.csrfToken, fixture: value.fixture });
      if (!renderOps(a.ops)) { clearOps(); $("accounts-health").textContent = "账号运维快照无法确认，请刷新核对。"; }
    }
    controls(); schedule(); return true;
  }
  function releaseAction(flight) {
    // Release only this request's lock, including superseded responses. Never
    // claim that a preempted request was cancelled or allow overlapping writes.
    if (!actions.delete(flight)) return;
    if (pauseFlight === flight) pauseFlight = null;
    if (globalPauseFlight === flight) globalPauseFlight = null;
    for (const [id, owner] of accountPauses) if (owner === flight) accountPauses.delete(id);
    busy = actions.size > 0; controls(); schedule();
  }
  function message(text) { $("message").textContent = text; }
  function stopTimer() { if (timer !== null) environment.clearTimeout?.(timer); timer = null; }
  function schedule() {
    stopTimer();
    if (state && !doc.hidden && environment.setTimeout)
      timer = environment.setTimeout(() => { timer = null; return pollOps(); }, 10000);
  }
  function clearSecrets() {
    uploaded = "";
    for (const id of ["cookie", "upload", "password"]) $(id).value = "";
    $("file-presence").textContent = "尚未选择文件";
  }
  function clearOps() {
    ops = null; policyDirty = false;
    for (const id of OP_FIELDS) $(id).textContent = "";
    for (const id of ["ops-pending", "ops-history", "ops-alerts"]) $(id).replaceChildren();
    $("ops-policy").value = "";
    $("ops-health").textContent = "尚未读取运维快照";
    $("ops-panel").hidden = true;
  }
  function allowed(name) {
    if (!state || !ops || !state.csrfToken) return false;
    const s = ops.status;
    if (multi) {
      const a = currentAccount();
      if (!a || a.removed) return false;
      if (name === "pause") return !accountPauses.has(a.id);
      if (!a.enabled || accounts.storageBlocked || accountStorageBlocked() || (name === "resume" && accounts.globalPaused)) return false;
    }
    if (name === "pause") return !pauseFlight;
    if (busy || s.busy) return false;
    if (["observe", "approve", "policy_once", "policy_retry", "reset-login-breaker", "archive"].includes(name)) return s.paused === true;
    if (name === "resume") return s.paused === true && !s.login?.terminal && !s.login?.otpUncertain &&
      !["STATE_WRITE_FAILED", "STATE_CORRUPT", "STATE_INVALID", "STATE_TOO_LARGE", "SUBMISSION_CAPACITY", "STORAGE_BLOCKED"].includes(s.reason);
    if (name === "test-notification") return ops.notifications.enabled && ops.notifications.configured;
    return name === "check";
  }
  function controls() {
    passwordControls();
    const safe = state?.mode === "observe" && state?.paused;
    for (const id of ["login-button", "logout", "refresh", "upload", "password", "cookie", "vm"]) $(id).disabled = busy;
    $("save").disabled = busy || !safe;
    $("check").disabled = busy || !safe || !state?.credentialConfigured;
    $("select").disabled = busy || !safe || !state?.candidates?.length || state?.connection !== "connected";
    $("finish").disabled = busy || !safe || !state?.vmChecked || !state?.selectedVM || state?.finished;
    for (const [id, name] of Object.entries(OP_BUTTONS)) $(id).disabled = !allowed(name);
    $("ops-policy").disabled = !allowed("policy_once");
    $("ops-policy-apply").disabled = !allowed($("ops-policy").value);
    if (multi) {
      const a = currentAccount(), available = !!a && a.enabled && !a.removed && !accounts?.storageBlocked && !accountStorageBlocked();
      const finished = state?.finished === true, boundID = state?.activeVM?.id;
      for (const id of ["save", "check", "select", "finish", "cookie", "upload"]) $(id).disabled ||= !available;
      $("select").disabled ||= finished || !!(boundID && $("vm").value !== boundID);
      $("vm").disabled ||= finished || !available;
      $("logout").disabled = busy;
      $("account-select").disabled = !state || !accounts?.accounts.length;
      $("global-pause").disabled = !state?.csrfToken || !!globalPauseFlight;
      $("global-resume").disabled = !state?.csrfToken || busy || !accounts?.globalPaused || accounts?.storageBlocked;
      $("account-create").disabled = !state?.csrfToken || busy || accounts?.storageBlocked;
      $("account-rename").disabled = !a || busy || accounts?.storageBlocked;
      $("account-enable").disabled = !a || busy || a.enabled || a.removed || accounts?.storageBlocked;
      $("account-disable").disabled = !a || busy || !a.enabled || a.removed || accounts?.storageBlocked;
      $("account-remove").disabled = !a || busy || a.removed || accounts?.storageBlocked;
      $("account-restore").disabled = !a || busy || !a.removed || accounts?.storageBlocked;
    }
  }
  function safety() { $("safety").textContent = `${state?.mode === "approve" ? "批准模式" : "观察模式"} · ${state?.paused ? "已暂停" : "未暂停"}`; }
  function render(s) {
    state = s;
    if (Object.hasOwn(s, "passwordChangeAvailable")) passwordAvailable = s.passwordChangeAvailable === true;
    $("login-panel").hidden = true; $("workspace").hidden = false; $("ops-panel").hidden = false;
    $("fixture-banner").hidden = !s.fixture;
    safety();
    $("connection").textContent = label({ connected: "连接检查通过", untested: "尚未检查连接", invalid: "会话无效，请更新 Cookie", error: "检查失败，请稍后重试；不会自动登录" }, s.connection, "尚未检查连接");
    $("presence").textContent = s.credentialConfigured ? "已保存（不显示内容）" : "尚未保存";
    $("last-check").textContent = formatTime(s.lastCheck);
    $("active-vm").textContent = s.activeVM ? short(s.activeVM.name || s.activeVM.id) : "尚未激活";
    const list = (s.candidates || []).filter(vm => !multi || !s.activeVM || vm.id === s.activeVM.id);
    const signature = JSON.stringify(multi ? [s.revision, list] : list);
    if (signature !== vmSignature && (multi || doc.activeElement !== $("vm"))) {
      const previous = $("vm").value, placeholder = doc.createElement("option");
      placeholder.value = ""; placeholder.textContent = list.length ? "请主动选择 VM" : "请先检查连接";
      $("vm").replaceChildren(placeholder);
      for (const vm of list) {
        const option = doc.createElement("option"); option.value = vm.id;
        option.textContent = vm.name ? `${short(vm.name)} — ${short(vm.id)}` : short(vm.id); $("vm").append(option);
      }
      $("vm").value = multi ? (s.selectedVM?.id || "") : list.some(v => v.id === previous) ? previous : s.selectedVM?.id || "";
      vmSignature = signature;
    }
    $("selected-vm").textContent = s.selectedVM ? `已选择：${short(s.selectedVM.name || s.selectedVM.id)}${s.vmChecked ? " · 只读检查通过" : " · 请再次检查连接"}` : "尚未选择 VM";
    $("finish-state").textContent = s.finished ? "已完成接入。接入完成时保持 observe + 已暂停；当前运行模式以上方面板为准。" : "需要选定 VM，并再次通过只读检查。";
    controls(); schedule();
  }
  function listRows(id, items, lines) {
    const target = $(id); target.replaceChildren();
    for (const item of items.slice(0, 100)) {
      const row = doc.createElement("li");
      for (const [index, text] of lines(item).entries()) {
        const line = doc.createElement(index === 0 ? "strong" : "p"); line.textContent = text; row.append(line);
      }
      target.append(row);
    }
    if (!items.length) { const empty = doc.createElement("li"); empty.textContent = "暂无记录"; target.append(empty); }
  }
  function renderOps(value) {
    if (!state || !["0.6.0", ...(multi ? ["0.7.0"] : [])].includes(value?.version) || !value.status || !value.policy || !value.session || !value.capacity || !value.notifications || !Array.isArray(value.pending) || !Array.isArray(value.history)) return false;
    ops = value;
    const s = value.status, p = value.policy, session = value.session, n = value.notifications, c = value.capacity;
    // Only synchronize operation gates; never rebuild Cookie or VM inputs on ops polls.
    state = { ...state, mode: s.mode, paused: s.paused }; safety();
    $("ops-panel").hidden = false; $("ops-health").textContent = "最近缓存快照 · 页面约每 10 秒读取；不代表上游实时状态";
    $("ops-run").textContent = `${s.paused ? "已暂停" : "运行中"} · ${s.mode === "approve" ? "批准模式" : "观察模式"} · ${s.busy ? "正在处理（已发出请求仍可能完成）" : "空闲"}`;
    $("ops-upstream").textContent = label({ ok: "可用", connected: "已连接", healthy: "可用", ready: "就绪", idle: "尚未检查", unknown: "未知", blocked: "已阻断", error: "异常", degraded: "降级", offline: "离线", connecting: "连接中" }, s.upstream, "未知／待核对");
    $("ops-progress").textContent = `待核对 ${count(s.uncertain)} · 等待重试 ${count(s.retryWaiting)} · 已批准但范围不一致 ${count(s.approvedScopeMismatch)}${s.readbackDegraded ? " · 回读降级" : ""}`;
    $("ops-last-poll").textContent = formatTime(s.lastPoll); $("ops-next-retry").textContent = formatTime(s.nextRetryAt);
    $("ops-reason").textContent = reason(s.reason);
    $("ops-login").textContent = s.login?.terminal ? `登录保护已触发 · ${reason(s.login.terminal)}` : s.login?.otpUncertain ? "验证码结果不确定，请人工核对" : "未触发登录保护（不表示已登录上游）";
    $("ops-policy-effective").textContent = label({ retry_always: "三级重试：always → once → offered", allow_once: "仅单次允许：只发送 allow_once", strict: "严格策略（按服务端匹配规则）", upstream: "上游策略（按服务端配置）" }, p.effective);
    $("ops-policy-scope").textContent = `配置范围：${short(p.scope)}`;
    $("ops-policy-interval").textContent = `工作轮询间隔：${duration(p.intervalMs)}`;
    if (!policyDirty && doc.activeElement !== $("ops-policy")) $("ops-policy").value = p.effective === "retry_always" ? "policy_retry" : p.effective === "allow_once" ? "policy_once" : "";
    $("ops-session").textContent = `${session.enabled ? "已启用保活" : "保活未启用"} · 间隔 ${duration(session.intervalMs)} · 连续失败 ${count(session.touchFailures)}`;
    $("ops-token-mint").textContent = formatTime(session.lastTokenMint); $("ops-cookie-rotation").textContent = formatTime(session.lastCookieRotation);
    $("ops-touch").textContent = formatTime(session.lastTouch); $("ops-next-touch").textContent = formatTime(session.nextTouchAt);
    $("ops-touch-error").textContent = session.lastTouchError ? `最近保活失败 · ${reason(session.lastTouchError)}` : "暂无保活错误记录";
    $("ops-notifications").textContent = `${n.enabled ? "已启用" : "未启用"} · ${n.configured ? "已配置" : "未配置完整"}`;
    $("ops-notification-delivery").textContent = `${label({ disabled: "发送已禁用", idle: "暂无投递结果", pending: "等待发送", ok: "最近投递成功", failed: "最近投递失败" }, n.delivery)} · 待发送 ${count(n.pending)}`;
    $("ops-notification-last").textContent = formatTime(n.lastSentAt);
    $("ops-notification-error").textContent = n.lastError ? "最近发送失败；请检查服务端通知配置（不展示原始错误）。" : "暂无发送错误记录";
    listRows("ops-alerts", Array.isArray(n.active) ? n.active : [], a => [reason(a.code), `开始：${formatTime(a.since)} · 最近发送：${formatTime(a.lastSentAt)}`]);
    $("ops-capacity").textContent = `${c.warning ? "容量预警" : "容量未预警"} · 状态 ${bytes(c.stateBytes)} / ${bytes(c.limitBytes)} · 记录 ${count(c.submissions)} / ${count(c.limitSubmissions)}`;
    $("ops-archive-summary").textContent = `已归档 ${count(c.archived)} 条 · 归档文件 ${bytes(c.archiveBytes)}`;
    $("ops-pending-count").textContent = `最近缓存 ${Math.min(value.pending.length, 100)} 条（最多 100 条，非全量）`;
    $("ops-history-count").textContent = `最近缓存 ${Math.min(value.history.length, 100)} 条（最多 100 条，非全量）`;
    const decision = v => label({ allow_once: "单次允许", allow_always: "永久允许" }, v, "暂无决策");
    const result = v => label({ approved: "已批准", allowed: "已批准", uncertain: "结果待核对", pending: "待处理", denied: "已拒绝", rejected: "已拒绝", expired: "已过期", timed_out: "已超时", cancelled: "已取消", canceled: "已取消", dismissed: "已关闭" }, v, "状态待核对");
    listRows("ops-pending", value.pending, a => [short(a.id), `${result(a.status)} · ${decision(a.decision)} · ${a.retryWaiting ? "等待重试" : "未在等待重试"}`, `下次重试：${formatTime(a.nextRetryAt)} · 累计尝试 ${count(a.totalAttempts)}`, `最近原因：${reason(a.lastRetryReason || a.reason)} · 记录时间：${formatTime(a.at)}`]);
    listRows("ops-history", value.history, a => [short(a.id), `${result(a.status)} · ${decision(a.decision)} · ${label({ mismatch: "范围不一致（不是未批准）", verified: "范围已核对", not_applicable: "单次允许无需永久范围", unknown: "范围待核对" }, a.scopeConformity, "范围暂无核对结果")}`, `累计尝试 ${count(a.totalAttempts)} · 累计轮次 ${count(a.totalCycles)} · ${a.archived ? "已归档" : "活动状态文件"}`, `记录时间：${formatTime(a.at)}`]);
    controls(); return true;
  }
  function loggedOut() {
    clearPassword(true); passwordFlight = null; passwordAvailable = false;
    epoch++; authEpoch++; actions.clear(); pauseFlight = null;
    globalPauseFlight = null; accountPauses.clear();
    if (multi) {
      clearAccountDetail(); accounts = null; selectedAccount = ""; accountSignature = "";
      $("account-select").replaceChildren(); $("account-list").replaceChildren();
      $("account-new-label").value = ""; $("global-state").textContent = ""; $("accounts-health").textContent = "";
      $("multi-panel").hidden = true; $("account-management").hidden = true; $("account-detail").hidden = true;
    }
    opsFlight = null; statusFlight = null;
    busy = false; state = null; vmSignature = "";
    stopTimer(); clearSecrets(); clearOps();
    for (const id of ["connection", "presence", "last-check", "active-vm", "selected-vm", "finish-state", "safety"]) $(id).textContent = "";
    $("vm").replaceChildren(); $("fixture-banner").hidden = true;
    $("workspace").hidden = true; $("login-panel").hidden = false; message(""); controls();
  }
  async function pollOps() {
    if (!state || doc.hidden || (!multi && busy) || opsFlight) { schedule(); return; }
    stopTimer();
    const ticket = epoch, auth = authEpoch, flight = {}; opsFlight = flight;
    try {
      const r = await fetcher(multi ? "/api/accounts" : "/api/ops");
      if (auth !== authEpoch || (multi && ticket !== epoch)) return;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED")); return; }
      if (ticket !== epoch) return;
      const value = await r.json();
      if (ticket !== epoch) return;
      if (!r.ok || !(multi ? renderAccounts(value) : renderOps(value))) throw new Error();
    } catch {
      if (ticket === epoch && state) $(multi ? "accounts-health" : "ops-health").textContent = "运维快照读取失败；下方可能是旧缓存。不会自动重复任何操作。";
    } finally { if (opsFlight === flight) opsFlight = null; schedule(); }
  }
  async function refresh() {
    if (busy || (statusFlight && statusFlight.epoch === epoch)) return;
    const ticket = epoch, auth = authEpoch, flight = { epoch }; statusFlight = flight;
    try {
      const r = await fetcher("/api/status");
      if (auth !== authEpoch || (multi && ticket !== epoch)) return;
      if (r.status === 401) { loggedOut(); return; }
      if (ticket !== epoch) return;
      const s = await r.json(); if (ticket !== epoch) return;
      if (!r.ok) throw new Error();
      passwordAvailable = s.passwordChangeAvailable === true;
      if (s.multiAccount === true) {
        multi = true; state = s; $("multi-panel").hidden = false; $("workspace").hidden = false;
        $("login-panel").hidden = true; $("account-detail").hidden = !currentAccount(); controls();
      } else { render(s); }
      await pollOps();
    } catch { if (ticket === epoch) message("无法读取管理状态，请稍后重试。"); }
    finally { if (statusFlight === flight) statusFlight = null; }
  }
  async function multiAction(route, input, success, root = false) {
    const pausing = input?.action === "pause" && route.endsWith("/control");
    const id = selectedAccount, auth = authEpoch;
    if (!state?.csrfToken || (pausing ? (root ? !!globalPauseFlight : !allowed("pause")) : busy)) return;
    const accountRoute = route.startsWith("/api/accounts/");
    if (accountRoute && (!validAccountID(id) || !currentAccount())) return;
    const flight = {}; actions.add(flight);
    if (pausing) { if (root) globalPauseFlight = flight; else accountPauses.set(id, flight); }
    const ticket = ++epoch; busy = true; controls(); schedule();
    message("正在处理；已提交的请求不会因切换展示或暂停而取消。");
    // Capture transport input once, then remove credentials from UI/transient import.
    let payload = JSON.stringify(input); input = null;
    if (route.endsWith("/session")) clearSecrets();
    try {
      const request = fetcher(route, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrfToken }, body: payload });
      payload = "";
      const r = await request;
      if (auth !== authEpoch || ticket !== epoch || id !== selectedAccount) return;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED")); return; }
      const result = await r.json();
      if (auth !== authEpoch || ticket !== epoch || id !== selectedAccount) return;
      if (!r.ok) { message(operationError(result.error)); return; }
      // Reject reads issued before this acknowledged mutation, including reads
      // started while its IO was pending. No old response can undo a pause.
      epoch++;
      if (!result.ok || !renderAccounts(root ? result.ops : result.accounts)) {
        message("操作响应无法确认，请刷新核对；不会自动重试。"); return;
      }
      if (success) success();
      message(route.endsWith("/session") ? "Cookie 已保存，输入已清空。仅保存，不联网；请主动检查连接。" :
        route.endsWith("/select-vm") ? "VM 已选择，请再次检查连接；未切换其他账号。" :
        route.endsWith("/finish") ? "接入完成，仍为观察模式且已暂停。请另行明确批准模式及恢复。" :
        root ? "已读取全局控制返回快照。解除全局暂停不会恢复任何账号。" :
        "操作已接受，已读取此账号返回快照；除明确恢复外，不会自动开始工作。");
    } catch { if (auth === authEpoch && ticket === epoch) message("请求失败。请刷新确认状态；不会自动重复提交。"); }
    finally { payload = ""; releaseAction(flight); }
  }
  async function globalControl(name) {
    if (!multi || !state?.csrfToken || !["pause", "resume"].includes(name)) return;
    if (name === "pause" ? !!globalPauseFlight : busy || !accounts?.globalPaused || accounts?.storageBlocked) return;
    if (name === "resume" && !environment.confirm?.("确认仅解除全局暂停？这不会恢复任何账号。各账号仍保持暂停，需逐个明确恢复。")) return;
    return multiAction("/api/ops/control", { action: name }, null, true);
  }
  async function manageAccount(name) {
    if (!multi || !state?.csrfToken || busy || accounts?.storageBlocked) return;
    const a = currentAccount();
    if (name !== "create" && !a) return;
    if (["enable", "disable", "remove"].includes(name) && a.removed) return;
    if (name === "restore" && !a.removed) return;
    if (["disable", "remove", "restore"].includes(name) && !environment.confirm?.(
      name === "remove" ? "确认软移除此账号？保留全部历史与绑定，不删除记录；停止此账号工作。" :
      name === "restore" ? "确认恢复此账号？保留历史，恢复后仍保持暂停，不自动审批。" : "确认停用此账号？停止后续工作，保留历史。")) return;
    if (name === "create" || name === "rename") {
      const label = $(name === "create" ? "account-new-label" : "account-label").value;
      if (!label.trim() || label.length > 80) { message(operationError("LABEL_INVALID")); return; }
      return multiAction(name === "create" ? "/api/accounts" : `/api/accounts/${a.id}/label`, { label }, () => {
        if (name === "create") $("account-new-label").value = "";
      });
    }
    return multiAction(`/api/accounts/${a.id}/${name === "remove" ? "remove" : "control"}`, name === "remove" ? {} : { action: name });
  }
  async function action(route, input, success) {
    if (multi && !["/api/login", "/api/logout"].includes(route)) {
      const a = currentAccount();
      if (!a) return;
      const button = { "/api/session": "save", "/api/check": "check", "/api/select-vm": "select", "/api/finish": "finish" }[route];
      if (button && $(button).disabled) return;
      if (route === "/api/ops/control") {
        if (!allowed(input.action)) return;
        route = "/api/control";
      }
      if (!["/api/session", "/api/check", "/api/select-vm", "/api/finish", "/api/control"].includes(route)) return;
      if (route === "/api/session" && typeof input.cookie === "string" && input.cookie.trimStart().startsWith("[")) {
        try { input.cookie = importCookieJSON(input.cookie); }
        catch { clearSecrets(); message(operationError("COOKIES_INVALID")); return; }
      }
      return multiAction(`/api/accounts/${a.id}/${route.slice(5)}`, input, success);
    }
    const pausing = route === "/api/ops/control" && input?.action === "pause";
    if (pausing ? !allowed("pause") : busy) return;
    const flight = {}, auth = authEpoch;
    actions.add(flight); if (pausing) pauseFlight = flight;
    busy = true; const ticket = ++epoch; stopTimer(); controls(); message("正在处理，请稍候…");
    try {
      const r = await fetcher(route, {
        method: "POST", headers: { "Content-Type": "application/json", ...(state?.csrfToken ? { "X-CSRF-Token": state.csrfToken } : {}) },
        body: JSON.stringify(input),
      });
      input = null;
      if (auth !== authEpoch || (multi && ticket !== epoch)) return;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED")); return; }
      if (route === "/api/logout" && r.ok) { loggedOut(); message("已退出，管理会话已失效。"); return; }
      if (ticket !== epoch) return;
      const result = await r.json(); if (ticket !== epoch) return;
      if (!r.ok) { message(operationError(result.error)); return; }
      if (route === "/api/ops/control") {
        if (!result.ok || !renderOps(result.ops)) { message("操作响应无法确认，请刷新核对；不会自动重试。"); return; }
        if (success) success();
        message("操作已接受，已读取返回的运维快照。模式、策略和维护操作不会自动恢复运行。");
      } else if (route === "/api/login") {
        $("password").value = ""; busy = false; await refresh();
        if (ticket === epoch && state) message("已登录私有管理页。");
      } else if (route === "/api/logout") {
        loggedOut(); message("已退出，管理会话已失效。");
      } else {
        if (success) success(); render(result);
        message(route === "/api/session" ? "Cookie 已暂存，输入已清空。尚未联网，也未切换工作会话。" : route === "/api/finish" ? "接入完成；保持 observe + 已暂停。" : route === "/api/select-vm" ? "VM 已选择。请再次点击「检查连接」。" : result.connection === "connected" ? "只读检查通过。" : "检查未通过。没有登录、唤醒或审批动作。");
      }
    } catch { if (ticket === epoch) message("请求失败。请刷新确认状态；不会自动重复提交。"); }
    finally {
      if (ticket === epoch) $("password").value = "";
      releaseAction(flight);
    }
  }
  async function control(name) {
    if (!allowed(name)) { message("当前状态不允许此操作。请先暂停、等待空闲并核对保护状态。"); return; }
    if (Object.hasOwn(OP_CONFIRM, name) && (!environment.confirm || !environment.confirm(OP_CONFIRM[name]))) return;
    await action("/api/ops/control", { action: name }, () => {
      if (["policy_once", "policy_retry"].includes(name)) {
        policyDirty = false;
        if (doc.activeElement !== $("ops-policy")) $("ops-policy").value = name;
      }
    });
  }
  $("change-password")?.addEventListener("click", () => {
    if (!state || !passwordAvailable || passwordFlight) return;
    clearPassword(true); $("password-change-panel").hidden = false; $("current-password").focus?.();
  });
  $("cancel-password")?.addEventListener("click", () => clearPassword(true));
  $("save-password")?.addEventListener("click", changePassword);
  $("account-select")?.addEventListener("change", () => selectAccount($("account-select").value));
  $("global-pause")?.addEventListener("click", () => globalControl("pause"));
  $("global-resume")?.addEventListener("click", () => globalControl("resume"));
  for (const name of ["create", "rename", "enable", "disable", "remove", "restore"])
    $(`account-${name}`)?.addEventListener("click", () => manageAccount(name));
  $("vm").addEventListener("change", controls);
  $("login-form").addEventListener("submit", e => { e.preventDefault(); return action("/api/login", { password: $("password").value }); });
  $("logout").addEventListener("click", () => { clearPassword(true); return action("/api/logout", {}, clearSecrets); });
  $("refresh").addEventListener("click", refresh);
  $("save").addEventListener("click", () => action("/api/session", { cookie: uploaded || $("cookie").value }, clearSecrets));
  $("check").addEventListener("click", () => action("/api/check", {}));
  $("select").addEventListener("click", () => action("/api/select-vm", { vmId: $("vm").value, revision: state?.revision }));
  $("finish").addEventListener("click", () => action("/api/finish", {}));
  $("vm").addEventListener("blur", () => { if (state) render(state); });
  for (const [id, name] of Object.entries(OP_BUTTONS)) $(id).addEventListener("click", () => control(name));
  $("ops-policy").addEventListener("change", () => { policyDirty = true; controls(); });
  $("ops-policy-apply").addEventListener("click", () => control($("ops-policy").value));
  $("cookie").addEventListener("input", () => { uploaded = ""; $("upload").value = ""; $("file-presence").textContent = "使用文本输入"; });
  $("upload").addEventListener("change", async () => {
    if (busy) return;
    const file = $("upload").files[0]; uploaded = "";
    if (!file) return;
    if (file.size > 65536) { $("upload").value = ""; message("文件超过 64 KiB 限制。"); return; }
    const flight = {}; actions.add(flight);
    busy = true; const ticket = ++epoch; stopTimer(); controls();
    try {
      const text = await file.text(); if (ticket !== epoch) return;
      uploaded = importCookieJSON(text); $("cookie").value = "";
      $("file-presence").textContent = "已读取 Muse 会话（不显示内容），等待保存";
    } catch {
      if (ticket === epoch) { uploaded = ""; $("upload").value = ""; message(operationError("COOKIES_INVALID")); }
    } finally { releaseAction(flight); }
  });
  doc.addEventListener?.("visibilitychange", () => { if (doc.hidden) stopTimer(); else if (state) pollOps(); });
  controls();
  return { render, renderOps, refresh, pollOps, action, control, clearSecrets, loggedOut, state: () => state };
}
if (typeof module !== "undefined") module.exports = { createApp, importCookieJSON, formatTime, operationError };
if (typeof document !== "undefined") {
  const app = createApp(document, fetch.bind(globalThis)); app.refresh();
  addEventListener("pagehide", () => app.loggedOut());
  addEventListener("pageshow", e => { if (e.persisted) app.refresh(); });
}
