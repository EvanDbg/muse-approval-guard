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
  PASSWORD_CONFIRM_MISMATCH: "两次输入的密码不一致，请重新输入。",
  PASSWORD_INVALID: "新密码须至少 12 个 Unicode 字符，且 UTF-8 不超过 1024 字节。",
  SETUP_PASSWORD_INVALID: "初始管理密码须至少 8 个字符，且不超过 1024 字节。",
  SETUP_ALREADY_COMPLETED: "管理密码已完成初始化，请直接登录。",
  SETUP_REQUIRED: "请先完成首次管理密码初始化。",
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
  CREDENTIALS_INVALID: "Muse 邮箱或密码格式无效，请检查后重新输入。",
  NO_CREDENTIALS: "此账号尚未保存 Muse 邮箱和密码，请先输入邮箱密码登录。",
  NO_MATCH: "Muse 邮箱或密码错误，请核对后重新输入（自动重登已保护性暂停）。",
  CAPTCHA: "Muse 上游要求安全检查点或人工验证，请先改用「手动 Cookie（兜底）」导入完成续期。",
  PASSWORD_LOGIN_UNAVAILABLE: "Muse 提示该邮箱当前未开启密码登录（可能仅支持验证码或第三方登录），请确认邮箱或先改用「手动 Cookie（兜底）」。",
  TWO_FACTOR_REQUIRED: "该 Muse 账号开启了二步验证（2FA），原生密码协议无法跳过 2FA，请改用「手动 Cookie（兜底）」导入或先调整 2FA 设置。",
  ACCOUNT_SELECTION_REQUIRED: "该邮箱关联了多个 Meta 账号，无法自动选择；请改用「手动 Cookie（兜底）」导入。",
  COMPLETION_REQUIRED: "Muse 要求先在网页端完成条款确认或资料补全，请在浏览器登录 muse.ai 确认一次后重试。",
  REGION_NOT_SUPPORTED: "Muse 拒绝了当前服务器所在地区的登录请求（regionNotSupported），请改用「手动 Cookie（兜底）」。",
  AUTH_FLOW_EXPIRED: "Muse 登录流程已过期，请重新点击登录。",
  PENDING_CONFIRMATION: "Muse 提示当前账号待确认，请先在浏览器登录 muse.ai 确认后重试。",
  OTP_SEND_FAILED: "Muse 上游发送前置验证码失败，请稍后重试或改用「手动 Cookie（兜底）」。",
  LOGIN_BREAKER: "登录次数保护熔断已触发（6 小时内最多 2 次），请核对原因后重置登录保护。",
  LOGIN_OTP_UNCERTAIN: "验证码提交状态不确定，请先人工确认后再重置登录保护。",
  COOKIE_CHECK_FAILED: "新会话校验未通过，请稍后重试或改用手动 Cookie 导入。",
  LOGIN_SCHEMA: "Muse 上游登录响应格式异常，请稍后重试或改用手动 Cookie 导入。",
  LOGIN_NO_SESSION: "Muse 登录未返回有效会话（可能触发附加校验），请检查账号状态或改用手动 Cookie 导入。",
  LOGIN_FAILED: "Muse 登录请求失败，请检查网络连接后重试。",
  HTTP_400: "Muse 拒绝了本次登录请求（HTTP 400），请检查邮箱密码或改用「手动 Cookie（兜底）」。",
  HTTP_401: "Muse 认证已失效，请重新登录。",
  HTTP_403: "Muse 拒绝访问，请检查账号权限。",
  HTTP_NETWORK: "连接 Muse 上游网络失败，请稍后重试。",
  TIMEOUT: "连接 Muse 上游超时，请稍后重试。",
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

function humanTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "暂无";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "暂无";
  const hms = date.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const md = date.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" });
  const diffSec = Math.round((Date.now() - value) / 1000);
  if (diffSec < -2) {
    const ahead = -diffSec;
    if (ahead < 60) return `${ahead} 秒后 · ${hms}`;
    if (ahead < 3600) return `${Math.round(ahead / 60)} 分钟后 · ${hms}`;
    return `${md} ${hms}`;
  }
  if (diffSec < 12) return `刚刚 · ${hms}`;
  if (diffSec < 60) return `${diffSec} 秒前 · ${hms}`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前 · ${hms}`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前 · ${hms}`;
  return `${md} ${hms}`;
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

const OP_CONFIRM_META = Object.freeze({
  resume: { title: "恢复运行", accept: "恢复" },
  approve: { title: "切换为批准模式", accept: "切换" },
  policy_once: { title: "设为仅单次允许", accept: "应用策略" },
  policy_retry: { title: "启用三级重试策略", accept: "应用策略" },
  "reset-login-breaker": { title: "重置登录保护", accept: "重置" },
  archive: { title: "归档已结束记录", accept: "归档" },
  "test-notification": { title: "发送 Telegram 测试", accept: "发送" },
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
  const setAttr = (el, k, v) => { if (el && typeof el.setAttribute === "function") el.setAttribute(k, v); };
  const removeAttr = (el, k) => { if (el && typeof el.removeAttribute === "function") el.removeAttribute(k); };
  const setClass = (el, cls, on = true) => {
    if (!el?.classList || !cls) return;
    for (const c of cls.split(" ")) if (c) el.classList.toggle(c, Boolean(on));
  };
  const mk = (tag, cls, txt) => {
    const n = doc.createElement(tag);
    if (cls) setClass(n, cls, true);
    if (txt !== undefined) n.textContent = txt;
    return n;
  };

  const realBrowserModal = Boolean(doc.defaultView && environment === doc.defaultView && $("confirm-modal"));

  let state = null, ops = null, busy = false, epoch = 0, uploaded = "", vmSignature = "", policyDirty = false;
  let timer = null, opsFlight = null, statusFlight = null, pauseFlight = null, authEpoch = 0;
  const actions = new Set();
  // Multi-account is negotiated only by authenticated /api/status. The old
  // single-account rendering/API contract is retained for 0.6 installations.
  let multi = false, accounts = null, selectedAccount = "", accountSignature = "", labelOwner = "";
  let globalPauseFlight = null;
  let passwordFlight = null, passwordAvailable = false, passwordView = 0;
  let activeTab = "overview", userPickedTab = false, themeMode = "auto";
  let historyFilter = "all", historyQuery = "";
  let rebindExpanded = false;
  let authMethod = "password";
  let globalPushEnabled = true, accountPushEnabled = true;
  let bannerAction = "goto-onboard";
  let launchPrompt = null; // { accountId, kind: "renew" | "onboard", recommendApprove: boolean, vmName: string }
  let flowProgress = null; // { title, badge, badgeTone, steps: [{ label, status }], hint, hintTone }
  let confirmResolver = null, toastTimer = null;

  function renderFlowProgress() {
    const card = $("auto-flow-progress");
    if (!card) return;
    if (!flowProgress || !Array.isArray(flowProgress.steps) || !flowProgress.steps.length) {
      card.hidden = true;
      $("auto-flow-steps")?.replaceChildren();
      if ($("auto-flow-hint")) $("auto-flow-hint").textContent = "";
      return;
    }
    card.hidden = false;
    if ($("auto-flow-title")) $("auto-flow-title").textContent = flowProgress.title || "自动处理进度";
    const badge = $("auto-flow-badge");
    if (badge) {
      badge.textContent = flowProgress.badge || "执行中";
      setClass(badge, "badge-ok", flowProgress.badgeTone === "ok");
      setClass(badge, "badge-danger", flowProgress.badgeTone === "danger");
      setClass(badge, "badge-warn", flowProgress.badgeTone === "warn");
      setClass(badge, "badge-neutral", !["ok", "danger", "warn"].includes(flowProgress.badgeTone));
    }
    const list = $("auto-flow-steps");
    if (list) {
      list.replaceChildren();
      const marks = { done: "✓", active: "…", error: "✕", pending: "○", skip: "–" };
      for (const step of flowProgress.steps) {
        const li = mk("li", "flow-step-item");
        setAttr(li, "data-status", step.status || "pending");
        li.append(mk("span", "flow-step-mark", marks[step.status] || "○"), mk("span", "", step.label));
        list.append(li);
      }
    }
    const hint = $("auto-flow-hint");
    if (hint) {
      hint.textContent = flowProgress.hint || "";
      setAttr(hint, "data-tone", flowProgress.hintTone || "info");
    }
  }

  function clearFlowProgress() {
    flowProgress = null;
    renderFlowProgress();
  }

  function setAuthMethod(method) {
    authMethod = method === "cookie" ? "cookie" : "password";
    setClass($("auth-mode-password"), "is-active", authMethod === "password");
    setClass($("auth-mode-cookie"), "is-active", authMethod === "cookie");
    if ($("password-login-pane")) $("password-login-pane").hidden = authMethod !== "password";
    if ($("cookie-login-pane")) $("cookie-login-pane").hidden = authMethod !== "cookie";
    if (state) updateWizardProgress(state);
  }

  function openCookieFlow(expand = true) {
    if (expand) rebindExpanded = true;
    clearFlowProgress();
    setTab("onboarding", true);
    if (state) updateWizardProgress(state);
    $("cookie")?.focus?.();
    if (authMethod === "password") $("muse-email")?.focus?.();
  }

  function syncPushToggles() {
    const gOn = Boolean(globalPushEnabled);
    const aOn = Boolean(accountPushEnabled);
    const effectiveOn = ops?.notifications && typeof ops.notifications.pushEnabled === "boolean"
      ? ops.notifications.pushEnabled
      : (multi ? (gOn && aOn) : gOn);

    for (const id of ["global-push-toggle", "records-global-push-toggle"]) {
      const el = $(id);
      if (el) {
        setClass(el, "is-on", gOn);
        setAttr(el, "aria-checked", gOn ? "true" : "false");
      }
    }
    const acctToggle = $("account-push-toggle");
    if (acctToggle) {
      setClass(acctToggle, "is-on", aOn);
      setAttr(acctToggle, "aria-checked", aOn ? "true" : "false");
    }
    if ($("account-push-row")) $("account-push-row").hidden = !multi;

    const cookieOnly = ops?.notifications?.pushPolicy === "cookie_once";
    const overviewBadge = $("push-mode-badge");
    if (overviewBadge) {
      overviewBadge.textContent = effectiveOn
        ? (cookieOnly ? "仅 Cookie 过期推送" : "自动推送开启")
        : "仅后台记录（已静音）";
      setClass(overviewBadge, "badge-ok", effectiveOn);
      setClass(overviewBadge, "badge-warn", !effectiveOn);
    }
    const recordsBadge = $("records-push-badge");
    if (recordsBadge) {
      recordsBadge.textContent = effectiveOn
        ? (cookieOnly ? "仅 Cookie 过期推送（单次）" : "Telegram 推送已开启")
        : "仅后台记录（推送已关闭）";
      setClass(recordsBadge, "badge-ok", effectiveOn);
      setClass(recordsBadge, "badge-warn", !effectiveOn);
    }
    if ($("push-toggle-caption")) {
      $("push-toggle-caption").textContent = effectiveOn
        ? (cookieOnly
          ? "仅已启用账号的 Cookie 过期时推送 1 次（不重复轰炸）；其他异常仅在后台留存"
          : "关闭后异常仅在后台「记录与告警」中留存，不再发消息打扰")
        : (!gOn ? "全局 Telegram 自动推送已关闭；异常与恢复仅在后台留存供随时查看" : "当前账号推送已静默（独立关闭或账号已停用）；异常仅在后台留存");
    }
  }

  function closeConfirm(accepted = false) {
    const modal = $("confirm-modal");
    if (modal) modal.hidden = true;
    if (confirmResolver) {
      const resolve = confirmResolver;
      confirmResolver = null;
      resolve(Boolean(accepted));
    }
  }

  function openConfirmModal(text, meta = {}) {
    closeConfirm(false);
    const modal = $("confirm-modal");
    if (!modal) return Promise.resolve(false);
    if ($("confirm-title")) $("confirm-title").textContent = meta.title || "确认操作";
    if ($("confirm-body")) $("confirm-body").textContent = text;
    if ($("confirm-icon")) setAttr($("confirm-icon"), "data-danger", meta.danger ? "true" : "false");
    const acceptBtn = $("confirm-accept");
    if (acceptBtn) {
      acceptBtn.textContent = meta.accept || "确认";
      setClass(acceptBtn, "is-danger", Boolean(meta.danger));
    }
    modal.hidden = false;
    acceptBtn?.focus?.();
    return new Promise(resolve => { confirmResolver = resolve; });
  }

  function setTab(tab, manual = false) {
    activeTab = tab;
    if (manual) userPickedTab = true;
    const detail = $("account-detail");
    if (detail) setAttr(detail, "data-active-tab", tab);
    for (const name of ["overview", "onboarding", "records", "settings"]) {
      setClass($(`tab-btn-${name}`), "is-active", name === tab);
    }
    if (state) updateWizardProgress(state);
  }

  function syncTabs() {
    const hasOps = Boolean(ops);
    if ($("tab-btn-overview")) $("tab-btn-overview").hidden = !hasOps && !multi;
    if ($("tab-btn-records")) $("tab-btn-records").hidden = !hasOps && !multi;
    if ($("tab-btn-settings")) $("tab-btn-settings").hidden = !multi || !currentAccount();
    if (!hasOps && !multi) {
      setTab("onboarding", false);
      return;
    }
    if (!userPickedTab && hasOps && activeTab === "onboarding" && hasBoundSession(state) && !isSessionBroken(state)) {
      setTab("overview", false);
    }
    if (activeTab === "settings" && (!multi || !currentAccount())) {
      setTab("overview", false);
    }
  }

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
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED"), "warn"); return; }
      const result = await r.json();
      if (auth !== authEpoch || passwordFlight !== flight) return;
      if (r.ok && result.ok === true && result.reauthenticate === true) {
        loggedOut(); message("管理密码已修改，所有入口的管理会话已失效。请使用新密码重新登录。", "ok"); return;
      }
      if (result.error === "ADMIN_AUTH_WRITE_FAILED") {
        loggedOut(); message(operationError(result.error), "danger"); return;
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

  function recoveredDraft(h, s) {
    return Boolean(h?.activeVM && !h.finished && ["error", "invalid"].includes(h.connection) &&
      ["ok", "healthy", "ready", "connected"].includes(s?.upstream) && !s.reason &&
      !s.login?.terminal && !s.login?.otpUncertain && !s.readbackDegraded &&
      Number.isFinite(h.lastCheck) && Number.isFinite(s.lastPoll) && s.lastPoll > h.lastCheck);
  }

  // Keep the last successful wake separate from the current upstream diagnosis.
  function connectionHint(value) {
    const s = value?.status;
    if (!s || s.login?.terminal || s.login?.otpUncertain || s.readbackDegraded ||
        value.notifications?.active?.some(x => ["AUTH_BLOCKED", "RATE_LIMITED", "STORAGE_FAILED"].includes(x.code))) return null;
    if (s.upstream === "blocked" && ["NOT_CHECKED", "SESSION_IMPORTED_NOT_CHECKED"].includes(s.reason))
      return { tone: "neutral", text: "等待首次检查", detail: "尚无审批连接检查结果" };
    if (s.upstream !== "degraded" || s.reason !== "UPSTREAM_UNAVAILABLE") return null;
    if (value.vmWake?.pending === true) return {
      tone: "ok", text: "VM 待唤醒",
      detail: "网关连接尚未建立，暂时无法读取审批列表。" +
        (value.vmWake.enabled ? "" : "自动唤醒已关闭。"),
    };
    return { tone: "warn", text: "上游连接待确认", detail: "暂时无法读取审批列表，连接原因待确认。" };
  }

  function needsAttention(a) {
    const s = a.ops?.status || {};
    return s.login?.terminal || s.login?.otpUncertain || s.readbackDegraded ||
      ["error", "blocked", "offline", "degraded"].includes(s.upstream) ||
      (["invalid", "error"].includes(a.onboarding?.connection) && !recoveredDraft(a.onboarding,s));
  }

  const wakeButtons = [$("vm-wake-toggle"), $("settings-vm-wake-toggle")].filter(Boolean);

  function accountTone(a) {
    if (a.removed || !a.enabled) return "neutral";
    const s = a.ops?.status || {};
    const hint = connectionHint(a.ops);
    if (hint) return s.paused ? "warn" : hint.tone;
    if (needsAttention(a))
      return "danger";
    return s.paused ? "warn" : "ok";
  }

  function accountSummary(a) {
    const s = a.ops?.status || {};
    const health = connectionHint(a.ops)?.text || (needsAttention(a)
      ? "异常／需处理" : ["ok", "healthy", "ready", "connected"].includes(s.upstream) ? "上游健康（缓存）" : "尚待检查");
    return `${a.removed ? "已移除 · 历史保留" : a.enabled ? "已启用" : "已停用"} · ${s.paused ? "已暂停" : "运行中"} · ${health}`;
  }

  function clearAccountDetail() {
    clearSecrets(); clearOps(); vmSignature = ""; labelOwner = ""; rebindExpanded = false;
    launchPrompt = null; clearFlowProgress();
    for (const id of ["connection", "presence", "last-check", "active-vm", "selected-vm", "finish-state", "safety", "account-heading", "account-state"])
      if ($(id)) $(id).textContent = "";
    $("vm")?.replaceChildren();
    $("vm-cards")?.replaceChildren();
    $("hero-badges")?.replaceChildren();
    if ($("account-label")) $("account-label").value = "";
  }

  function selectAccount(id, targetTab = null) {
    if (!multi || !accounts?.accounts.some(a => a.id === id) || id === selectedAccount) {
      if (targetTab) setTab(targetTab, true);
      return;
    }
    epoch++; clearPassword(true); closeConfirm(false); selectedAccount = id; clearAccountDetail(); message("");
    if (targetTab) setTab(targetTab, true);
    renderAccounts(accounts);
  }

  function renderHeroBadges(s, opsValue) {
    const box = $("hero-badges");
    if (!box) return;
    box.replaceChildren();
    if (!s) return;
    const modePill = mk("span", `badge ${s.mode === "approve" ? "badge-ok" : "badge-neutral"}`, s.mode === "approve" ? "批准模式" : "观察模式");
    const runPill = mk("span", `badge ${s.paused ? "badge-warn" : "badge-ok"}`, s.paused ? "已暂停" : "运行中");
    box.append(modePill, runPill);
    if (opsValue?.status) {
      const up = opsValue.status.upstream;
      const hint = connectionHint(opsValue);
      const upOk = ["ok", "healthy", "ready", "connected"].includes(up);
      const upBad = ["error", "blocked", "offline", "degraded"].includes(up);
      if (hint) box.append(mk("span", `badge badge-${hint.tone}`, hint.text));
      else box.append(mk("span", `badge ${upBad ? "badge-danger" : upOk ? "badge-ok" : "badge-neutral"}`,
        `上游${label({ ok: "正常", connected: "已连", healthy: "健康", ready: "就绪", idle: "待检", unknown: "未知", blocked: "阻断", error: "异常", degraded: "降级", offline: "离线", connecting: "连接中" }, up, "待检")}`));
    }
    if (s.activeVM) {
      box.append(mk("span", "badge badge-neutral mono-text", short(s.activeVM.name || s.activeVM.id).slice(0, 28)));
    }
  }

  function renderAccounts(value) {
    if (!multi || value?.version !== "0.7.0" || value.multiAccount !== true || !Array.isArray(value.accounts) ||
        typeof value.globalPaused !== "boolean" || typeof value.storageBlocked !== "boolean" ||
        value.accounts.some(a => !validAccountID(a.id) || !a.onboarding || !a.ops?.status) ||
        new Set(value.accounts.map(a => a.id)).size !== value.accounts.length) return false;
    accounts = value;
    if (typeof value.notificationsPushEnabled === "boolean") {
      globalPushEnabled = value.notificationsPushEnabled;
    }
    if (!value.accounts.some(a => a.id === selectedAccount)) {
      clearAccountDetail(); selectedAccount = value.accounts[0]?.id || "";
    }
    $("login-panel").hidden = true;
    if ($("setup-panel")) $("setup-panel").hidden = true;
    $("workspace").hidden = false;
    setClass($("workspace"), "is-multi", true);
    $("multi-panel").hidden = false;
    if ($("mobile-account-bar")) $("mobile-account-bar").hidden = false;
    if ($("mobile-global-pause")) $("mobile-global-pause").hidden = false;

    const gState = $("global-state");
    gState.textContent = `${value.globalPaused ? "全局已暂停" : "独立运行中"}${value.storageBlocked ? " · 存储保护" : ""}`;
    setAttr(gState, "data-tone", value.storageBlocked ? "danger" : value.globalPaused ? "warn" : "ok");
    setClass(doc.querySelector?.(".global-controls"), "is-latched", value.globalPaused || value.storageBlocked);

    $("accounts-health").textContent = `${value.accounts.length} 个账号 · 每 10 秒同步缓存`;

    const signature = JSON.stringify(value.accounts.map(a => [a.id, accountName(a)]));
    if (signature !== accountSignature) {
      $("account-select").replaceChildren();
      for (const a of value.accounts) {
        const option = doc.createElement("option");
        option.value = a.id;
        option.textContent = accountName(a);
        $("account-select").append(option);
      }
      accountSignature = signature;
    }
    $("account-select").value = selectedAccount;

    $("account-list").replaceChildren();
    const mobileTrack = $("mobile-account-pills");
    mobileTrack?.replaceChildren();

    for (const a of value.accounts) {
      const tone = accountTone(a);
      const row = mk("li", "account-card-item");
      setClass(row, "is-selected", a.id === selectedAccount);
      setAttr(row, "tabindex", "0");
      setAttr(row, "role", "button");

      const top = mk("div", "acct-card-top");
      const nameWrap = mk("div", "acct-name-wrap");
      const dot = mk("span", "acct-dot");
      setAttr(dot, "data-tone", tone);
      const name = mk("strong", "", accountName(a));
      nameWrap.append(dot, name);

      const st = a.ops?.status || {};
      const miniText = a.removed ? "已移除" : !a.enabled ? "已停用" : st.paused ? "已暂停" : st.mode === "approve" ? "批准中" : "观察中";
      top.append(nameWrap, mk("span", "acct-mini-pill", miniText));

      const summary = mk("p", "", accountSummary(a));
      row.addEventListener("click", () => selectAccount(a.id));
      row.addEventListener("keydown", e => {
        if (e?.key === "Enter" || e?.key === " ") {
          e.preventDefault?.();
          selectAccount(a.id);
        }
      });
      row.append(top, summary);
      $("account-list").append(row);

      if (mobileTrack) {
        const pill = mk("button", "mobile-acct-pill");
        setAttr(pill, "type", "button");
        setClass(pill, "is-selected", a.id === selectedAccount);
        const pDot = mk("span", "acct-dot");
        setAttr(pDot, "data-tone", tone);
        pill.append(pDot, mk("span", "", accountName(a)));
        pill.addEventListener("click", () => selectAccount(a.id));
        mobileTrack.append(pill);
      }
    }

    if (!value.accounts.length) {
      $("account-list").append(mk("li", "", "暂无账号，点击右上角「+ 新建」添加；初始为观察且暂停。"));
    }

    const a = currentAccount();
    $("account-detail").hidden = !a;
    $("account-management").hidden = !a;
    if (a) {
      $("account-heading").textContent = accountName(a);
      $("account-state").textContent = accountSummary(a);
      if (labelOwner !== a.id) { $("account-label").value = accountName(a); labelOwner = a.id; }
      render({ ...a.onboarding, mode: a.ops.status.mode, paused: a.ops.status.paused, csrfToken: state?.csrfToken, fixture: value.fixture });
      if (!renderOps(a.ops)) { clearOps(); $("accounts-health").textContent = "账号运维快照无法确认，请刷新核对。"; }
    }
    syncTabs(); controls(); schedule(); return true;
  }

  function releaseAction(flight) {
    if (!actions.delete(flight)) return;
    if (pauseFlight === flight) pauseFlight = null;
    if (globalPauseFlight === flight) globalPauseFlight = null;
    for (const [id, owner] of accountPauses) if (owner === flight) accountPauses.delete(id);
    busy = actions.size > 0; controls(); schedule();
  }

  function inferTone(text) {
    if (!text) return "info";
    if (/失败|无效|错误|过期|阻断|未通过|异常|限制|不允许/.test(text)) return "danger";
    if (/正在|请先|暂停中/.test(text)) return "warn";
    if (/已保存|已选择|接入完成|已登录|已接受|已生效|通过|已修改|已创建|已开启|已关闭|已清空/.test(text)) return "ok";
    return "info";
  }

  function message(text, tone = null, quickAction = null) {
    if (toastTimer !== null) { environment.clearTimeout?.(toastTimer); toastTimer = null; }
    $("message").textContent = text;
    const bar = $("message-bar");
    const actBox = $("message-actions");
    const resolvedTone = tone || inferTone(text);
    actBox?.replaceChildren();
    if (bar) {
      bar.hidden = !text;
      setAttr(bar, "data-tone", resolvedTone);
    }
    if (text && quickAction && actBox) {
      const btn = mk("button", "btn-pill btn-pill-sm", quickAction.label);
      setAttr(btn, "type", "button");
      btn.addEventListener("click", quickAction.onClick);
      actBox.append(btn);
    }
    if (text && realBrowserModal && resolvedTone === "ok" && !quickAction && bar) {
      toastTimer = environment.setTimeout?.(() => { toastTimer = null; bar.hidden = true; }, 4000) ?? null;
    }
  }

  function stopTimer() { if (timer !== null) environment.clearTimeout?.(timer); timer = null; }
  function schedule() {
    stopTimer();
    if (state && !doc.hidden && environment.setTimeout)
      timer = environment.setTimeout(() => { timer = null; return pollOps(); }, 10000);
  }

  function clearSecrets() {
    uploaded = "";
    for (const id of ["cookie", "upload", "password", "setup-password", "setup-confirm-password", "muse-email", "muse-password"]) if ($(id)) $(id).value = "";
    if ($("file-presence")) $("file-presence").textContent = "尚未选择文件（≤ 64 KiB）";
  }

  function clearOps() {
    ops = null; policyDirty = false;
    for (const id of OP_FIELDS) if ($(id)) $(id).textContent = "";
    for (const id of ["ops-pending", "ops-history", "ops-alerts", "ops-alert-history"]) $(id)?.replaceChildren();
    if ($("ops-policy")) $("ops-policy").value = "";
    if ($("ops-health")) $("ops-health").textContent = "尚未读取运维快照";
    if ($("ops-panel")) $("ops-panel").hidden = true;
    if ($("tab-badge-overview")) $("tab-badge-overview").textContent = "";
    if ($("tab-badge-records")) $("tab-badge-records").textContent = "";
    if ($("policy-lock-callout")) $("policy-lock-callout").hidden = true;
    if ($("smart-mode-switch")) $("smart-mode-switch").hidden = true;
    if ($("smart-policy-apply")) $("smart-policy-apply").hidden = true;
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
    if (["notifications_on", "notifications_off", "clear-alert-history", "vm_wake_on", "vm_wake_off"].includes(name)) {
      return !busy && !["STATE_WRITE_FAILED", "STATE_CORRUPT", "STATE_INVALID", "STORAGE_BLOCKED"].includes(s.reason);
    }
    if (["auto_relogin_on", "auto_relogin_off"].includes(name)) {
      return !busy && Boolean(ops?.credentials?.configured) &&
        !["STATE_WRITE_FAILED", "STATE_CORRUPT", "STATE_INVALID", "STORAGE_BLOCKED"].includes(s.reason);
    }
    if (busy || s.busy) return false;
    if (["observe", "approve", "policy_once", "policy_retry", "reset-login-breaker", "archive"].includes(name)) return s.paused === true;
    if (name === "resume") return s.paused === true && !s.login?.terminal && !s.login?.otpUncertain &&
      !["STATE_WRITE_FAILED", "STATE_CORRUPT", "STATE_INVALID", "STATE_TOO_LARGE", "SUBMISSION_CAPACITY", "STORAGE_BLOCKED"].includes(s.reason);
    if (name === "test-notification") return ops.notifications.enabled && ops.notifications.configured;
    return name === "check";
  }

  function canAutoPrepare() {
    if (!state?.csrfToken || busy) return false;
    if (multi) {
      const a = currentAccount();
      return Boolean(a && !a.removed && !accounts?.storageBlocked && !accountStorageBlocked());
    }
    return !["STATE_CORRUPT", "STATE_INVALID", "STATE_WRITE_FAILED", "STORAGE_BLOCKED"].includes(ops?.status?.reason);
  }

  function controls() {
    passwordControls();
    const safe = state?.mode === "observe" && state?.paused;
    const autoReady = canAutoPrepare();
    for (const id of ["login-button", "setup-button", "setup-password", "setup-confirm-password", "logout", "refresh", "upload", "password", "cookie", "vm"]) if ($(id)) $(id).disabled = busy;
    $("save").disabled = busy || !safe;
    if ($("save-and-check")) $("save-and-check").disabled = !autoReady;
    if ($("one-click-renew")) $("one-click-renew").disabled = !autoReady || !state?.activeVM?.id;
    const credConfigured = Boolean(ops?.credentials?.configured);
    for (const button of wakeButtons) {
      button.disabled = typeof ops?.vmWake?.enabled !== "boolean" || !allowed(ops.vmWake.enabled ? "vm_wake_off" : "vm_wake_on");
    }
    const credAuto = Boolean(ops?.credentials?.autoRelogin);
    for (const id of ["muse-email", "muse-password"]) if ($(id)) $(id).disabled = !autoReady;
    if ($("password-login-btn")) $("password-login-btn").disabled = !autoReady;
    if ($("relogin-saved-btn")) $("relogin-saved-btn").disabled = !autoReady || !credConfigured;
    if ($("clear-saved-cred-btn")) $("clear-saved-cred-btn").disabled = !autoReady || !credConfigured;
    if ($("auto-relogin-toggle")) $("auto-relogin-toggle").disabled = !credConfigured || !allowed(credAuto ? "auto_relogin_off" : "auto_relogin_on");
    $("check").disabled = busy || !safe || !state?.credentialConfigured;
    $("select").disabled = busy || !safe || !state?.candidates?.length || state?.connection !== "connected";
    $("finish").disabled = busy || !safe || !state?.vmChecked || !state?.selectedVM || state?.finished;
    for (const [id, name] of Object.entries(OP_BUTTONS)) if ($(id)) $(id).disabled = !allowed(name);
    if ($("policy-quick-pause")) $("policy-quick-pause").disabled = !allowed("pause");
    if ($("overview-renew-cookie")) $("overview-renew-cookie").disabled = !autoReady;

    // Launch card controls
    const globalPaused = Boolean(multi && accounts?.globalPaused);
    const launchBlocked = busy || !state?.csrfToken || globalPaused || Boolean(multi && accounts?.storageBlocked) || accountStorageBlocked();
    if ($("launch-approve-resume")) $("launch-approve-resume").disabled = launchBlocked;
    if ($("launch-observe-resume")) $("launch-observe-resume").disabled = launchBlocked;
    if ($("launch-clear-global-pause")) $("launch-clear-global-pause").disabled = !state?.csrfToken || busy || !globalPaused || Boolean(accounts?.storageBlocked);

    // Single-state contextual button visibility (eliminates paired disabled button noise)
    if (ops?.status) {
      const isPaused = Boolean(ops.status.paused);
      setClass($("ops-pause"), "is-contextual-hidden", isPaused);
      setClass($("ops-resume"), "is-contextual-hidden", !isPaused);
      setClass($("ops-observe"), "is-active", state?.mode !== "approve");
      setClass($("ops-approve"), "is-active", state?.mode === "approve");
      if ($("mode-segmented-wrap")) $("mode-segmented-wrap").hidden = !isPaused;
      if ($("smart-mode-switch")) {
        $("smart-mode-switch").hidden = isPaused;
        $("smart-mode-switch").disabled = busy || !allowed("pause");
        $("smart-mode-switch").textContent = state?.mode === "approve" ? "暂停并切为观察" : "暂停并切为批准…";
      }
      if ($("ops-policy-apply")) $("ops-policy-apply").hidden = !isPaused;
      if ($("smart-policy-apply")) {
        $("smart-policy-apply").hidden = isPaused;
        $("smart-policy-apply").disabled = busy || !allowed("pause") || !["policy_once", "policy_retry"].includes($("ops-policy")?.value);
      }
    }

    // Allow selecting target policy in dropdown while running so 1-click "暂停并应用" works smoothly
    $("ops-policy").disabled = busy || !state || !ops || Boolean(ops?.status?.busy);
    $("ops-policy-apply").disabled = !allowed($("ops-policy").value);

    const globalPushDisabled = multi
      ? (!state?.csrfToken || busy || Boolean(accounts?.storageBlocked))
      : !allowed(globalPushEnabled ? "notifications_off" : "notifications_on");
    if ($("global-push-toggle")) $("global-push-toggle").disabled = globalPushDisabled;
    if ($("records-global-push-toggle")) $("records-global-push-toggle").disabled = globalPushDisabled;
    if ($("account-push-toggle")) $("account-push-toggle").disabled = !allowed(accountPushEnabled ? "notifications_off" : "notifications_on");
    if ($("clear-alert-history")) {
      const hasResolved = Array.isArray(ops?.notifications?.history) && ops.notifications.history.some(h => h.status === "resolved");
      $("clear-alert-history").disabled = !allowed("clear-alert-history") || !hasResolved;
    }
    syncPushToggles();

    if (multi) {
      const a = currentAccount(), available = !!a && a.enabled && !a.removed && !accounts?.storageBlocked && !accountStorageBlocked();
      const inputAvailable = !!a && !a.removed && !accounts?.storageBlocked && !accountStorageBlocked();
      const finished = state?.finished === true, boundID = state?.activeVM?.id;
      for (const id of ["save", "check", "select", "finish"]) if ($(id)) $(id).disabled ||= !available;
      for (const id of ["cookie", "upload"]) if ($(id)) $(id).disabled ||= !inputAvailable;
      $("select").disabled ||= finished || !!(boundID && $("vm").value !== boundID);
      $("vm").disabled ||= finished || !available;
      $("logout").disabled = busy;
      $("account-select").disabled = !state || !accounts?.accounts.length;
      $("global-pause").disabled = !state?.csrfToken || !!globalPauseFlight;
      if ($("mobile-global-pause")) $("mobile-global-pause").disabled = $("global-pause").disabled;
      $("global-resume").disabled = !state?.csrfToken || busy || !accounts?.globalPaused || accounts?.storageBlocked;
      $("account-create").disabled = !state?.csrfToken || busy || accounts?.storageBlocked;
      $("account-rename").disabled = !a || busy || accounts?.storageBlocked;
      $("account-enable").disabled = !a || busy || a.enabled || a.removed || accounts?.storageBlocked;
      $("account-disable").disabled = !a || busy || !a.enabled || a.removed || accounts?.storageBlocked;
      $("account-remove").disabled = !a || busy || a.removed || accounts?.storageBlocked;
      $("account-restore").disabled = !a || busy || !a.removed || accounts?.storageBlocked;

      // Single-state contextual buttons for Account Settings
      if (a) {
        setClass($("account-enable"), "is-contextual-hidden", a.removed || a.enabled);
        setClass($("account-disable"), "is-contextual-hidden", a.removed || !a.enabled);
        setClass($("account-remove"), "is-contextual-hidden", a.removed);
        setClass($("account-restore"), "is-contextual-hidden", !a.removed);
      }
    }
    renderVMCards();
  }

  function safety() {
    const el = $("safety");
    if (!el) return;
    el.textContent = `${state?.mode === "approve" ? "批准模式" : "观察模式"} · ${state?.paused ? "已暂停" : "运行中"}`;
    setAttr(el, "data-tone", state?.paused ? "warn" : "ok");
  }

  function renderVMCards() {
    const container = $("vm-cards");
    if (!container || !state) return;
    container.replaceChildren();
    const s = state;
    const safe = s.mode === "observe" && s.paused;
    const a = multi ? currentAccount() : null;
    const available = !multi || (!!a && a.enabled && !a.removed && !accounts?.storageBlocked && !accountStorageBlocked());
    const list = (s.candidates || []).filter(vm => !multi || !s.activeVM || vm.id === s.activeVM.id);

    if (!list.length) {
      const box = mk("div", "vm-empty-placeholder");
      if (!s.credentialConfigured) {
        box.textContent = "在左侧完成第 1 步后，此处将展示可选工作 VM。";
      } else if (s.connection !== "connected") {
        const tip = mk("p", "", "Cookie 已保存，点击下方读取可选工作 VM。");
        const btn = mk("button", "secondary btn-compact", "读取候选 VM");
        setAttr(btn, "type", "button");
        btn.disabled = busy || !safe || !available;
        btn.addEventListener("click", () => action("/api/check", {}));
        box.append(tip, btn);
      } else {
        box.textContent = "当前未发现可用工作 VM。";
      }
      container.append(box);
      return;
    }

    for (const vm of list) {
      const isSelected = s.selectedVM?.id === vm.id;
      const isFinishedBound = s.finished && s.activeVM?.id === vm.id;

      const card = mk("div", "vm-card");
      setClass(card, "is-selected", isSelected || isFinishedBound);

      const info = mk("div", "vm-card-info");
      const titleText = vm.name ? short(vm.name) : "未命名工作 VM";
      info.append(
        mk("span", "vm-card-title", list.length === 1 && !s.activeVM ? `${titleText} · 推荐` : titleText),
        mk("span", "vm-card-id mono-text", short(vm.id))
      );

      let rightNode;
      if (isFinishedBound) {
        rightNode = mk("span", "badge badge-ok", "已绑定生效");
      } else {
        const btn = mk("button", "btn-primary btn-compact",
          isSelected && s.vmChecked ? "完成接入" : "选定并完成接入");
        setAttr(btn, "type", "button");
        btn.disabled = busy || !safe || !available || (multi && s.finished);
        btn.addEventListener("click", () => selectVerifyAndFinish(vm.id));
        rightNode = btn;
      }

      card.append(info, rightNode);
      container.append(card);
    }
  }

  const AUTH_BROKEN_REASONS = new Set([
    "HTTP_401", "HTTP_403", "NO_SESSION", "NO_CREDENTIALS",
    "AUTH_BLOCKED", "LOGIN_TERMINAL", "LOGIN_BREAKER", "COOKIES_INVALID",
  ]);

  function hasBoundSession(s) {
    return Boolean(s?.activeVM || s?.finished || (s && s.paused === false));
  }

  function isSessionBroken(s) {
    return (s?.connection === "invalid" && !recoveredDraft(s,ops?.status)) ||
      Boolean(ops?.status?.login?.terminal) ||
      AUTH_BROKEN_REASONS.has(ops?.status?.reason);
  }

  function isRenewalInProgress(s) {
    return !recoveredDraft(s,ops?.status) && Boolean(s?.activeVM && !s?.finished && (s?.connection === "connected" || s?.connection === "error" || s?.selectedVM));
  }

  function updateWizardProgress(s) {
    const badge = $("onboarding-progress-badge");
    const a = multi ? currentAccount() : null;
    const bound = hasBoundSession(s);
    const broken = isSessionBroken(s);
    const renewal = isRenewalInProgress(s);
    const renewMode = Boolean(s?.activeVM?.id);
    const showBoundCard = bound && !broken;
    const showLaunch = Boolean(
      (launchPrompt && (!multi || launchPrompt.accountId === selectedAccount) && s.paused) ||
      (s.finished && s.paused && !broken && (!multi || (a && a.enabled && !a.removed)))
    );
    if (s.paused === false && launchPrompt && (!multi || launchPrompt.accountId === selectedAccount)) {
      launchPrompt = null;
    }

    const step1 = (!bound || renewal || rebindExpanded || broken) && (!s.credentialConfigured || s.connection === "invalid" || (s.activeVM && s.connection === "untested"));
    const step2 = !step1 && (!bound || renewal) && !s.finished;

    setClass($("wizard-step-1"), "is-current-step", step1);
    setClass($("wizard-step-2"), "is-current-step", step2);
    setClass($("wizard-collapsible"), "is-renew-mode", renewMode);

    // Update linear 3-step stepper (visible for unbound setup, active renewal, or post-finish launch)
    const stepper = $("flow-stepper");
    if (stepper) {
      const showStepper = !showBoundCard || rebindExpanded || renewal || showLaunch;
      stepper.hidden = !showStepper;
      if (showStepper) {
        if ($("stepper-1-title")) $("stepper-1-title").textContent = renewMode ? "登录 / 更新会话" : "登录 Muse 账号";
        if ($("stepper-1-desc")) $("stepper-1-desc").textContent = renewMode ? "推荐邮箱密码自动保活，支持 Cookie 兜底" : "推荐邮箱密码登录，也支持粘贴 Cookie";
        if ($("stepper-2-title")) $("stepper-2-title").textContent = renewMode ? "自动绑定原 VM" : "选择工作 VM";
        if ($("stepper-2-desc")) $("stepper-2-desc").textContent = renewMode ? "自动匹配原 VM 并完成验证" : "校验权限并完成安全绑定";
        if ($("stepper-3-title")) $("stepper-3-title").textContent = renewMode ? "一键恢复运行" : "启动运行";
        if ($("stepper-3-desc")) $("stepper-3-desc").textContent = renewMode ? "确认后切回批准模式并运行" : "原地一键确认开启审批或观察";

        const stage = showLaunch || (bound && !broken && !rebindExpanded && !renewal) ? 3 : step2 ? 2 : 1;
        setClass($("stepper-1"), "is-done", stage > 1);
        setClass($("stepper-1"), "is-active", stage === 1);
        setClass($("stepper-2"), "is-done", stage > 2);
        setClass($("stepper-2"), "is-active", stage === 2);
        setClass($("stepper-3"), "is-done", !s.paused && bound && !broken);
        setClass($("stepper-3"), "is-active", stage === 3 && s.paused);
      }
    }

    // Update Step 1 headings & primary button between "One-Click Renew" and "First-Time Onboarding"
    if ($("wizard-step-1-heading")) {
      $("wizard-step-1-heading").textContent = renewMode ? "更新 Muse 登录会话" : "登录或导入 Muse 会话";
    }
    if ($("wizard-step-1-sub")) {
      $("wizard-step-1-sub").textContent = renewMode
        ? `当前已绑定：${short(s.activeVM.name || s.activeVM.id)} · 推荐输入邮箱密码开启自动保活，或手动粘贴 Cookie`
        : "推荐使用 Muse 邮箱密码登录（支持到期自动重登），也可手动导入 Cookie";
    }
    if ($("renew-auto-note")) $("renew-auto-note").hidden = !renewMode;
    if ($("one-click-renew")) $("one-click-renew").hidden = !renewMode;
    if ($("save-and-check")) $("save-and-check").hidden = renewMode;
    if ($("password-login-btn")) {
      $("password-login-btn").textContent = renewMode ? "登录并一键续期（自动保活）" : "登录并读取候选 VM";
    }

    // Update Bound Device Card
    if ($("bound-device-card")) {
      $("bound-device-card").hidden = !showBoundCard;
      if (showBoundCard && $("bound-device-name")) {
        $("bound-device-name").textContent = s.activeVM ? short(s.activeVM.name || s.activeVM.id) : "已绑定工作会话";
      }
      if (showBoundCard && $("bound-device-sub")) {
        $("bound-device-sub").textContent = recoveredDraft(s,ops?.status)
          ? "当前会话连接正常。上次续期未完成，仍使用原会话。"
          : s.paused
          ? "会话已绑定。需要重新登录或更换 Cookie 时点击右侧，系统将自动完成校验与原 VM 续期。"
          : "会话正在运行。如需重新登录或更换 Cookie，点击右侧即可自动安全暂停、续期并引导恢复。";
      }
      if ($("toggle-rebind-wizard")) {
        $("toggle-rebind-wizard").textContent = (rebindExpanded || renewal) ? "收起更新面板" : "更新登录 / Cookie…";
      }
    }
    setClass($("wizard-collapsible"), "is-collapsed", showBoundCard && !rebindExpanded && !renewal);

    // Update In-Place Completion & Launch Card
    const launchCard = $("onboarding-launch-card");
    if (launchCard) {
      launchCard.hidden = !showLaunch;
      if (showLaunch) {
        const isRenew = launchPrompt?.kind === "renew" || (renewMode && !launchPrompt);
        const recommendApprove = launchPrompt ? launchPrompt.recommendApprove : true;
        if ($("launch-card-title")) {
          $("launch-card-title").textContent = isRenew ? "登录会话已更新并完成校验" : "账号会话接入已完成";
        }
        if ($("launch-card-desc")) {
          const vmLabel = launchPrompt?.vmName || (s.activeVM ? short(s.activeVM.name || s.activeVM.id) : "目标工作 VM");
          $("launch-card-desc").textContent = `已安全绑定「${vmLabel}」，当前保持「观察模式 · 已暂停」。可直接在此一键启动运行：`;
        }
        if ($("launch-approve-resume")) {
          $("launch-approve-resume").textContent = (isRenew && recommendApprove) ? "恢复自动审批并运行…" : "开启自动审批并运行…";
        }
        if ($("launch-global-pause-note")) {
          $("launch-global-pause-note").hidden = !(multi && accounts?.globalPaused);
        }
      }
    }

    if (badge) {
      badge.textContent = broken ? "会话已失效" : (bound && !renewal) ? "已连接绑定" : step2 ? "请选择目标 VM" : "待导入会话";
      setAttr(badge, "data-tone", broken ? "danger" : (bound && !renewal) ? "ok" : "warn");
    }
    if ($("tab-badge-onboarding")) {
      $("tab-badge-onboarding").textContent = broken ? "需更新" : bound ? "已绑定" : "待接入";
    }

    // Smart Global Action Banner (in-place recovery across all tabs)
    const callout = $("onboarding-guide-callout");
    if (callout) {
      let show = false, tone = "info", title = "", desc = "", btnText = "";
      if (multi && a?.removed) {
        show = true; tone = "warn"; bannerAction = "restore";
        title = "此账号已软移除（历史记录已保留）";
        desc = "如需继续使用，可直接在此一键恢复账号，无需切换页面。";
        btnText = "恢复此账号…";
      } else if (multi && a && !a.enabled) {
        show = true; tone = "warn"; bannerAction = "enable";
        title = "此账号已停用";
        desc = "后台轮询与保活已停止；你可以直接启用，或前往「登录与会话」重新登录（将自动启用）。";
        btnText = "启用账号";
      } else if ((ops || multi) && activeTab !== "onboarding" && broken) {
        show = true; tone = "danger"; bannerAction = "goto-renew";
        title = "当前 Muse 会话已失效，请重新登录";
        desc = "在「登录与会话」输入邮箱密码（推荐自动保活）或手动粘贴 Cookie，系统将自动完成原 VM 重新绑定。";
        btnText = "立即更新登录 →";
      } else if ((ops || multi) && activeTab !== "onboarding" && !bound) {
        show = true; tone = "info"; bannerAction = "goto-onboard";
        title = "此账号尚未完成会话接入";
        desc = "输入 Muse 邮箱密码（或粘贴 Cookie）并选定工作 VM，即可一键启动运行。";
        btnText = "开始接入 →";
      } else if (multi && accounts?.globalPaused) {
        show = true; tone = "warn"; bannerAction = "global-resume";
        title = "全局安全暂停已开启";
        desc = "所有子账号暂不可恢复运行；解除全局暂停不会自动恢复子账号，解除后可逐个确认启动。";
        btnText = "解除全局暂停…";
      }
      callout.hidden = !show;
      if (show) {
        setAttr(callout, "data-tone", tone);
        if ($("onboarding-callout-title")) $("onboarding-callout-title").textContent = title;
        if ($("onboarding-callout-desc")) $("onboarding-callout-desc").textContent = desc;
        if ($("jump-to-onboarding")) $("jump-to-onboarding").textContent = btnText;
      }
    }
  }

  function render(s) {
    state = s;
    if (Object.hasOwn(s, "passwordChangeAvailable")) passwordAvailable = s.passwordChangeAvailable === true;
    $("login-panel").hidden = true;
    if ($("setup-panel")) $("setup-panel").hidden = true;
    $("workspace").hidden = false;
    setClass($("workspace"), "is-multi", multi);
    if (!multi && ops) $("ops-panel").hidden = false;
    $("fixture-banner").hidden = !s.fixture;
    if (!multi) {
      $("account-heading").textContent = s.fixture ? "离线接入演示" : "主工作会话";
      $("account-state").textContent = `${s.mode === "approve" ? "批准模式" : "观察模式"} · ${s.paused ? "已暂停" : "运行中"}`;
    }
    safety();
    renderHeroBadges(s, ops);
    $("connection").textContent = recoveredDraft(s,ops?.status) ? "上次续期未完成，当前会话连接正常" : label({ connected: "连接检查通过", untested: "尚未检查连接", invalid: "会话无效，请更新 Cookie", error: "检查失败，请稍后重试" }, s.connection, "尚未检查连接");
    $("presence").textContent = s.credentialConfigured ? "已保存（已隐藏）" : "尚未保存";
    $("last-check").textContent = humanTime(s.lastCheck);
    $("active-vm").textContent = s.activeVM ? short(s.activeVM.name || s.activeVM.id) : "尚未激活";

    const list = (s.candidates || []).filter(vm => !multi || !s.activeVM || vm.id === s.activeVM.id);
    const signature = JSON.stringify(multi ? [s.revision, list] : list);
    if (signature !== vmSignature && (multi || doc.activeElement !== $("vm"))) {
      const previous = $("vm").value, placeholder = doc.createElement("option");
      placeholder.value = ""; placeholder.textContent = list.length ? "请主动选择 VM" : "请先检查连接";
      $("vm").replaceChildren(placeholder);
      for (const vm of list) {
        const option = doc.createElement("option"); option.value = vm.id;
        option.textContent = vm.name ? `${short(vm.name)} — ${short(vm.id)}` : short(vm.id);
        $("vm").append(option);
      }
      $("vm").value = multi ? (s.selectedVM?.id || "") : list.some(v => v.id === previous) ? previous : s.selectedVM?.id || "";
      vmSignature = signature;
    }
    $("selected-vm").textContent = s.selectedVM ? `已选择：${short(s.selectedVM.name || s.selectedVM.id)}${s.vmChecked ? " · 只读验证通过" : " · 待只读验证"}` : "尚未选择 VM";
    $("finish-state").textContent = s.finished
      ? "已完成接入（默认保持观察 + 已暂停）。"
      : (hasBoundSession(s) && !isRenewalInProgress(s))
        ? "当前工作会话已绑定生效；如需续期可导入新 Cookie 后重新验证。"
        : "选择目标 VM 后将自动完成验证与绑定。";

    updateWizardProgress(s);
    syncTabs();
    controls();
    schedule();
  }

  function listRows(id, items, lines) {
    const target = $(id);
    if (!target) return;
    target.replaceChildren();
    for (const item of items.slice(0, 100)) {
      const row = doc.createElement("li");
      for (const [index, text] of lines(item).entries()) {
        const line = doc.createElement(index === 0 ? "strong" : "p");
        line.textContent = text;
        row.append(line);
      }
      target.append(row);
    }
    if (!items.length) {
      const empty = doc.createElement("li");
      empty.textContent = "暂无记录";
      target.append(empty);
    }
  }

  function renderHistoryList(items) {
    const bounded = items.slice(0, 100);
    const q = historyQuery.trim().toLowerCase();
    const filtered = bounded.filter(a => {
      if (historyFilter === "approved" && !["approved", "allowed"].includes(a.status)) return false;
      if (historyFilter === "uncertain" && !["uncertain", "pending"].includes(a.status)) return false;
      if (historyFilter === "mismatch" && a.scopeConformity !== "mismatch") return false;
      if (q && !String(a.id || "").toLowerCase().includes(q)) return false;
      return true;
    });
    const decision = v => label({ allow_once: "单次允许", allow_always: "永久允许" }, v, "暂无决策");
    const result = v => label({ approved: "已批准", allowed: "已批准", uncertain: "结果待核对", pending: "待处理", denied: "已拒绝", rejected: "已拒绝", expired: "已过期", timed_out: "已超时", cancelled: "已取消", canceled: "已取消", dismissed: "已关闭" }, v, "状态待核对");
    listRows("ops-history", filtered, a => [
      short(a.id),
      `${result(a.status)} · ${decision(a.decision)} · ${label({ mismatch: "范围不一致（不是未批准）", verified: "范围已核对", not_applicable: "单次允许", unknown: "范围待核对" }, a.scopeConformity, "范围暂无核对")}`,
      `尝试 ${count(a.totalAttempts)} 次 · 轮次 ${count(a.totalCycles)} · ${a.archived ? "已归档" : "活动记录"}`,
      humanTime(a.at)
    ]);
  }

  function renderOps(value) {
    if (!state || !["0.6.0", ...(multi ? ["0.7.0"] : [])].includes(value?.version) || !value.status || !value.policy || !value.session || !value.capacity || !value.notifications || !Array.isArray(value.pending) || !Array.isArray(value.history)) return false;
    ops = value;
    const s = value.status, p = value.policy, session = value.session, n = value.notifications, c = value.capacity;
    state = { ...state, mode: s.mode, paused: s.paused };
    safety();
    renderHeroBadges(state, value);
    updateWizardProgress(state);

    $("ops-panel").hidden = false;
    $("ops-health").textContent = "最近缓存快照 · 每 10 秒自动同步（不主动连接上游）";
    $("ops-run").textContent = `${s.paused ? "已暂停" : "运行中"} · ${s.mode === "approve" ? "批准模式" : "观察模式"} · ${s.busy ? "处理中" : "空闲"}`;
    const hint = connectionHint(value);
    $("ops-upstream").textContent = hint?.text || label({ ok: "正常", connected: "已连接", healthy: "健康", ready: "就绪", idle: "尚未检查", unknown: "未知", blocked: "已阻断", error: "异常", degraded: "降级", offline: "离线", connecting: "连接中" }, s.upstream, "未知／待核对");
    $("ops-progress").textContent = `待核对 ${count(s.uncertain)} · 待重试 ${count(s.retryWaiting)} · 范围差异 ${count(s.approvedScopeMismatch)}${s.readbackDegraded ? " · 回读降级" : ""}`;
    $("ops-last-poll").textContent = humanTime(s.lastPoll);
    $("ops-next-retry").textContent = humanTime(s.nextRetryAt);
    $("ops-reason").textContent = hint?.detail || reason(s.reason);
    $("ops-login").textContent = s.login?.terminal ? `登录保护已触发 · ${reason(s.login.terminal)}` : s.login?.otpUncertain ? "验证码结果不确定，请人工核对" : "登录保护正常";

    if ($("policy-lock-callout")) $("policy-lock-callout").hidden = Boolean(s.paused);
    $("ops-policy-effective").textContent = label({ retry_always: "三级重试：always → once → offered", allow_once: "仅单次允许：allow_once", strict: "严格策略（服务端规则）", upstream: "上游策略（服务端配置）" }, p.effective);
    $("ops-policy-scope").textContent = `范围：${short(p.scope)}`;
    $("ops-policy-interval").textContent = `轮询：${duration(p.intervalMs)}`;
    if (!policyDirty && doc.activeElement !== $("ops-policy")) $("ops-policy").value = p.effective === "retry_always" ? "policy_retry" : p.effective === "allow_once" ? "policy_once" : "";

    $("ops-session").textContent = `${session.enabled ? "已启用自动保活" : "保活未启用"} · 间隔 ${duration(session.intervalMs)} · 连续失败 ${count(session.touchFailures)}`;
    $("ops-token-mint").textContent = humanTime(session.lastTokenMint);
    $("ops-cookie-rotation").textContent = humanTime(session.lastCookieRotation);
    $("ops-touch").textContent = humanTime(session.lastTouch);
    $("ops-next-touch").textContent = humanTime(session.nextTouchAt);
    $("ops-touch-error").textContent = session.lastTouchError ? `最近保活异常 · ${reason(session.lastTouchError)}` : "保活运行正常";

    const cred = value.credentials || { configured: false, emailMasked: null, autoRelogin: false, lastLoginAt: null, lastLoginError: null };
    if ($("auto-relogin-status")) {
      $("auto-relogin-status").textContent = cred.configured
        ? `${cred.autoRelogin ? "已开启" : "已关闭"} · ${cred.emailMasked || "已保存凭据"}${cred.lastLoginError ? ` · 最近异常：${reason(cred.lastLoginError)}` : cred.lastLoginAt ? ` · 最近登录：${humanTime(cred.lastLoginAt)}` : ""}`
        : "未配置邮箱密码 · 过期时需手动登录或导入 Cookie";
    }
    const wake = value.vmWake;
    for (const wakeToggle of wakeButtons) {
      setClass(wakeToggle, "is-on", wake?.enabled === true);
      setAttr(wakeToggle, "aria-checked", wake?.enabled ? "true" : "false");
    }
    if ($("vm-wake-status")) {
      const last = {accepted:"请求已受理", failed:"请求失败", busy:"通道忙，等待下轮", unknown:"结果待确认"}[wake?.result];
      const summary = !wake ? "当前账号设置不可用" : wake.enabled
        ? "已开启 · 审批轮询、登录或续期验证遇到网关 502、503、504 时尝试唤醒。暂停后仅主动登录或续期可触发。"
        : "已关闭 · 轮询、登录和续期均不会自动唤醒 VM。";
      $("vm-wake-status").textContent = summary + (last && wake.lastAt ? ` 最近一次 ${humanTime(wake.lastAt)}，${last}。` : "") +
        (wake?.enabled && wake.nextAt > Date.now() ? ` 冷却至 ${humanTime(wake.nextAt)}。` : "");
    }
    const autoToggle = $("auto-relogin-toggle");
    if (autoToggle) {
      setClass(autoToggle, "is-on", Boolean(cred.configured && cred.autoRelogin));
      setAttr(autoToggle, "aria-checked", Boolean(cred.configured && cred.autoRelogin) ? "true" : "false");
    }
    if ($("saved-cred-bar")) $("saved-cred-bar").hidden = !cred.configured;
    if ($("saved-cred-email")) $("saved-cred-email").textContent = cred.configured ? (cred.emailMasked || "已保存凭据") : "";

    if (typeof n.globalPushEnabled === "boolean") globalPushEnabled = n.globalPushEnabled;
    else if (!multi && typeof n.pushEnabled === "boolean") globalPushEnabled = n.pushEnabled;
    accountPushEnabled = typeof n.accountPushEnabled === "boolean"
      ? n.accountPushEnabled
      : (typeof n.pushEnabled === "boolean" ? n.pushEnabled : true);
    syncPushToggles();

    $("ops-notifications").textContent = `${n.enabled ? "已启用" : "未启用"} · ${n.configured ? "已就绪" : "未配置完整"}`;
    $("ops-notification-delivery").textContent = n.pushEnabled === false
      ? "已静音（仅后台记录） · 待发 0"
      : `${label({ disabled: "已禁用", idle: "暂无新投递", pending: "等待发送", ok: "投递正常", failed: "最近投递失败" }, n.delivery)} · 待发 ${count(n.pending)}`;
    $("ops-notification-last").textContent = humanTime(n.lastSentAt);
    $("ops-notification-error").textContent = n.lastError ? "最近发送失败，请检查服务端通知配置。" : "通知通道正常";

    const activeAlerts = Array.isArray(n.active) ? n.active : [];
    listRows("ops-alerts", activeAlerts, a => [reason(a.code), `开始：${humanTime(a.since)} · 最近通知：${humanTime(a.lastSentAt)}`]);

    const alertHistory = Array.isArray(n.history) ? n.history : [];
    listRows("ops-alert-history", alertHistory, h => [
      reason(h.code),
      `${h.status === "active" ? "告警中" : "已恢复"} · 触发：${humanTime(h.since)}${h.resolvedAt ? ` · 恢复：${humanTime(h.resolvedAt)}` : ""}`
    ]);

    $("ops-capacity").textContent = `${c.warning ? "容量预警" : "空间充足"} · 已用 ${bytes(c.stateBytes)} / ${bytes(c.limitBytes)} · 记录 ${count(c.submissions)} / ${count(c.limitSubmissions)}`;
    $("ops-archive-summary").textContent = `已归档 ${count(c.archived)} 条历史（${bytes(c.archiveBytes)}）`;

    const bytePct = c.limitBytes > 0 ? Math.min(100, Math.round((count(c.stateBytes) / c.limitBytes) * 100)) : 0;
    const recPct = c.limitSubmissions > 0 ? Math.min(100, Math.round((count(c.submissions) / c.limitSubmissions) * 100)) : 0;
    if ($("meter-bytes")) { $("meter-bytes").value = bytePct; setAttr($("meter-bytes"), "data-warn", c.warning || bytePct >= 75 ? "true" : "false"); }
    if ($("meter-records")) { $("meter-records").value = recPct; setAttr($("meter-records"), "data-warn", c.warning || recPct >= 75 ? "true" : "false"); }
    if ($("meter-bytes-label")) $("meter-bytes-label").textContent = `${bytePct}%`;
    if ($("meter-records-label")) $("meter-records-label").textContent = `${recPct}%`;

    $("ops-pending-count").textContent = `最近缓存 ${Math.min(value.pending.length, 100)} 条`;
    $("ops-history-count").textContent = `最近缓存 ${Math.min(value.history.length, 100)} 条`;

    const decision = v => label({ allow_once: "单次允许", allow_always: "永久允许" }, v, "暂无决策");
    const result = v => label({ approved: "已批准", allowed: "已批准", uncertain: "结果待核对", pending: "待处理", denied: "已拒绝", rejected: "已拒绝", expired: "已过期", timed_out: "已超时", cancelled: "已取消", canceled: "已取消", dismissed: "已关闭" }, v, "状态待核对");
    listRows("ops-pending", value.pending, a => [
      short(a.id),
      `${result(a.status)} · ${decision(a.decision)} · ${a.retryWaiting ? "等待重试" : "未等待重试"}`,
      `下次重试：${humanTime(a.nextRetryAt)} · 累计尝试 ${count(a.totalAttempts)}`,
      `原因：${reason(a.lastRetryReason || a.reason)} · ${humanTime(a.at)}`
    ]);
    renderHistoryList(value.history);

    if ($("tab-badge-overview")) $("tab-badge-overview").textContent = s.paused ? "已暂停" : "运行中";
    const attentionCount = value.pending.length + activeAlerts.length;
    if ($("tab-badge-records")) $("tab-badge-records").textContent = attentionCount > 0 ? `${attentionCount}` : `${Math.min(value.history.length, 100)}`;

    syncTabs();
    controls();
    return true;
  }

  function loggedOut(setupMode = false) {
    closeConfirm(false);
    clearPassword(true); passwordFlight = null; passwordAvailable = false;
    epoch++; authEpoch++; actions.clear(); pauseFlight = null;
    globalPauseFlight = null; accountPauses.clear();
    historyFilter = "all"; historyQuery = ""; rebindExpanded = false;
    globalPushEnabled = true; accountPushEnabled = true;
    launchPrompt = null; clearFlowProgress();
    if ($("history-search")) $("history-search").value = "";
    for (const k of ["all", "approved", "pending", "mismatch"]) setClass($(`filter-${k}`), "is-active", k === "all");
    if ($("create-account-drawer")) $("create-account-drawer").hidden = true;
    if ($("mobile-account-bar")) $("mobile-account-bar").hidden = true;
    if ($("mobile-global-pause")) $("mobile-global-pause").hidden = true;
    $("mobile-account-pills")?.replaceChildren();
    if (multi) {
      clearAccountDetail(); accounts = null; selectedAccount = ""; accountSignature = "";
      $("account-select").replaceChildren(); $("account-list").replaceChildren();
      $("account-new-label").value = ""; $("global-state").textContent = ""; $("accounts-health").textContent = "";
      $("multi-panel").hidden = true; $("account-management").hidden = true; $("account-detail").hidden = true;
    }
    opsFlight = null; statusFlight = null;
    busy = false; state = null; vmSignature = ""; userPickedTab = false;
    stopTimer(); clearSecrets(); clearOps();
    if ($("setup-message")) $("setup-message").textContent = "";
    for (const id of ["connection", "presence", "last-check", "active-vm", "selected-vm", "finish-state", "safety"])
      if ($(id)) $(id).textContent = "";
    $("vm")?.replaceChildren();
    $("vm-cards")?.replaceChildren();
    $("hero-badges")?.replaceChildren();
    $("fixture-banner").hidden = true;
    $("workspace").hidden = true;
    if ($("setup-panel")) $("setup-panel").hidden = !setupMode;
    $("login-panel").hidden = Boolean(setupMode);
    message("");
    controls();
  }

  async function pollOps() {
    if (!state || doc.hidden || (!multi && busy) || opsFlight) { schedule(); return; }
    stopTimer();
    const ticket = epoch, auth = authEpoch, flight = {}; opsFlight = flight;
    try {
      const r = await fetcher(multi ? "/api/accounts" : "/api/ops");
      if (auth !== authEpoch || (multi && ticket !== epoch)) return;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED"), "warn"); return; }
      if (ticket !== epoch) return;
      const value = await r.json();
      if (ticket !== epoch) return;
      if (!r.ok || !(multi ? renderAccounts(value) : renderOps(value))) throw new Error();
    } catch {
      if (ticket === epoch && state) $(multi ? "accounts-health" : "ops-health").textContent = "快照读取失败，下方为上次缓存；不会自动重试操作。";
    } finally { if (opsFlight === flight) opsFlight = null; schedule(); }
  }

  async function refresh() {
    if (busy || (statusFlight && statusFlight.epoch === epoch)) return;
    const ticket = epoch, auth = authEpoch, flight = { epoch }; statusFlight = flight;
    try {
      const r = await fetcher("/api/status");
      if (auth !== authEpoch || (multi && ticket !== epoch)) return;
      if (r.status === 401) {
        let info = null;
        if (typeof r.json === "function") { try { info = await r.json(); } catch {} }
        if (auth !== authEpoch || ticket !== epoch) return;
        loggedOut(info?.setupRequired === true);
        return;
      }
      if (ticket !== epoch) return;
      const s = await r.json(); if (ticket !== epoch) return;
      if (!r.ok) throw new Error();
      passwordAvailable = s.passwordChangeAvailable === true;
      if (s.multiAccount === true) {
        multi = true; state = s;
        $("multi-panel").hidden = false; $("workspace").hidden = false;
        setClass($("workspace"), "is-multi", true);
        $("login-panel").hidden = true;
        if ($("setup-panel")) $("setup-panel").hidden = true;
        $("account-detail").hidden = !currentAccount();
        controls();
      } else { render(s); }
      await pollOps();
    } catch { if (ticket === epoch) message("无法读取管理状态，请稍后重试。", "danger"); }
    finally { if (statusFlight === flight) statusFlight = null; }
  }

  async function multiAction(route, input, success, root = false) {
    const actionName = input?.action || "";
    const pausing = actionName === "pause" && route.endsWith("/control");
    const id = selectedAccount, auth = authEpoch;
    if (!state?.csrfToken || (pausing ? (root ? !!globalPauseFlight : !allowed("pause")) : busy)) return false;
    const accountRoute = route.startsWith("/api/accounts/");
    if (accountRoute && (!validAccountID(id) || !currentAccount())) return false;
    const flight = {}; actions.add(flight);
    if (pausing) { if (root) globalPauseFlight = flight; else accountPauses.set(id, flight); }
    const ticket = ++epoch; busy = true; controls(); schedule();
    message("正在处理…", "warn");
    let payload = JSON.stringify(input); input = null;
    if (route.endsWith("/session")) clearSecrets();
    try {
      const request = fetcher(route, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrfToken }, body: payload });
      payload = "";
      const r = await request;
      if (auth !== authEpoch || ticket !== epoch || id !== selectedAccount) return false;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED"), "warn"); return false; }
      const result = await r.json();
      if (auth !== authEpoch || ticket !== epoch || id !== selectedAccount) return false;
      if (!r.ok) { message(operationError(result.error), "danger"); return false; }
      epoch++;
      if (route.endsWith("/finish")) rebindExpanded = false;
      if (!result.ok || !renderAccounts(root ? result.ops : result.accounts)) {
        message("操作响应无法确认，请刷新核对；不会自动重试。", "danger"); return false;
      }
      if (success) success(result);
      const createdId = route === "/api/accounts" && validAccountID(result.accountId) ? result.accountId : null;
      if (createdId && accounts?.accounts.some(a => a.id === createdId)) {
        selectAccount(createdId, "onboarding");
        $("cookie")?.focus?.();
      }
      message(
        route.endsWith("/session") ? "Cookie 已保存，输入已清空。" :
        route.endsWith("/select-vm") ? "已选择目标 VM。" :
        route.endsWith("/finish") ? "接入完成，当前安全保持观察模式且已暂停。" :
        createdId ? "新账号已创建，请输入 Muse 邮箱密码（或粘贴 Cookie）开始第 1 步接入。" :
        actionName === "notifications_off" ? (root ? "已关闭全局 Telegram 自动推送，告警仅在后台记录。" : "已关闭当前账号 Telegram 自动推送，告警仅在后台记录。") :
        actionName === "notifications_on" ? (root ? "已开启全局 Telegram 自动推送。" : "已开启当前账号 Telegram 自动推送。") :
        actionName === "auto_relogin_on" ? "已开启邮箱密码自动重登保活。" :
        actionName === "auto_relogin_off" ? "已关闭邮箱密码自动重登保活（凭据仍保留，可随时重新开启）。" :
        actionName === "clear-alert-history" ? "已清空已恢复告警记录。" :
        root ? "全局控制已生效。解除全局暂停不会恢复子账号。" :
        "操作已生效。",
        "ok",
        route.endsWith("/finish") ? { label: "前往运行概览 →", onClick: () => setTab("overview", true) } : null
      );
      return true;
    } catch {
      if (auth === authEpoch && ticket === epoch) message("请求失败。请刷新确认状态；不会自动重复提交。", "danger");
      return false;
    } finally { payload = ""; releaseAction(flight); }
  }

  async function globalControl(name) {
    if (!multi || !state?.csrfToken || !["pause", "resume", "notifications_on", "notifications_off"].includes(name)) return;
    if (name === "pause") {
      if (globalPauseFlight) return;
    } else if (name === "resume") {
      if (busy || !accounts?.globalPaused || accounts?.storageBlocked) return;
    } else if (busy || accounts?.storageBlocked) {
      return;
    }
    if (name === "resume") {
      const text = "确认仅解除全局暂停？这不会恢复任何账号。各账号仍保持暂停，需逐个明确恢复。";
      if (realBrowserModal) {
        if (!(await openConfirmModal(text, { title: "解除全局暂停", accept: "解除门闩" }))) return;
      } else if (!environment.confirm?.(text)) return;
    }
    return multiAction("/api/ops/control", { action: name }, null, true);
  }

  async function manageAccount(name) {
    if (!multi || !state?.csrfToken || busy || accounts?.storageBlocked) return;
    const a = currentAccount();
    if (name !== "create" && !a) return;
    if (["enable", "disable", "remove"].includes(name) && a.removed) return;
    if (name === "restore" && !a.removed) return;
    if (["disable", "remove", "restore"].includes(name)) {
      const text = name === "remove"
        ? "确认软移除此账号？保留全部历史与绑定，不删除记录；停止此账号工作。"
        : name === "restore"
          ? "确认恢复此账号？保留历史，恢复后仍保持暂停，不自动审批。"
          : "确认停用此账号？停止后续工作，保留历史。";
      if (realBrowserModal) {
        if (!(await openConfirmModal(text, {
          title: name === "remove" ? "移除账号" : name === "restore" ? "恢复账号" : "停用账号",
          accept: name === "remove" ? "移除" : name === "restore" ? "恢复" : "停用",
          danger: name === "remove"
        }))) return;
      } else if (!environment.confirm?.(text)) return;
    }
    if (name === "create" || name === "rename") {
      const labelText = $(name === "create" ? "account-new-label" : "account-label").value;
      if (!labelText.trim() || labelText.length > 80) { message(operationError("LABEL_INVALID"), "danger"); return; }
      return multiAction(name === "create" ? "/api/accounts" : `/api/accounts/${a.id}/label`, { label: labelText }, () => {
        if (name === "create") {
          $("account-new-label").value = "";
          if ($("create-account-drawer")) $("create-account-drawer").hidden = true;
        }
      });
    }
    return multiAction(`/api/accounts/${a.id}/${name === "remove" ? "remove" : "control"}`, name === "remove" ? {} : { action: name });
  }

  async function action(route, input, success) {
    if (multi && !["/api/login", "/api/logout"].includes(route)) {
      const a = currentAccount();
      if (!a) return false;
      const button = { "/api/session": "save", "/api/check": "check", "/api/select-vm": "select", "/api/finish": "finish" }[route];
      if (button && $(button).disabled) return false;
      if (route === "/api/ops/control") {
        if (!allowed(input.action)) return false;
        route = "/api/control";
      }
      if (!["/api/session", "/api/check", "/api/select-vm", "/api/finish", "/api/control"].includes(route)) return false;
      if (route === "/api/session" && typeof input.cookie === "string" && input.cookie.trimStart().startsWith("[")) {
        try { input.cookie = importCookieJSON(input.cookie); }
        catch { clearSecrets(); message(operationError("COOKIES_INVALID"), "danger"); return false; }
      }
      return multiAction(`/api/accounts/${a.id}/${route.slice(5)}`, input, success);
    }
    const actionName = input?.action || "";
    const pausing = route === "/api/ops/control" && actionName === "pause";
    if (pausing ? !allowed("pause") : busy) return false;
    const flight = {}, auth = authEpoch;
    actions.add(flight); if (pausing) pauseFlight = flight;
    busy = true; const ticket = ++epoch; stopTimer(); controls(); message("正在处理…", "warn");
    try {
      const r = await fetcher(route, {
        method: "POST", headers: { "Content-Type": "application/json", ...(state?.csrfToken ? { "X-CSRF-Token": state.csrfToken } : {}) },
        body: JSON.stringify(input),
      });
      input = null;
      if (auth !== authEpoch || (multi && ticket !== epoch)) return false;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED"), "warn"); return false; }
      if (route === "/api/logout" && r.ok) { loggedOut(); message("已退出登录。", "info"); return true; }
      if (ticket !== epoch) return false;
      const result = await r.json(); if (ticket !== epoch) return false;
      if (!r.ok) { message(operationError(result.error), "danger"); return false; }
      if (route === "/api/ops/control") {
        if (!result.ok || !renderOps(result.ops)) { message("操作响应无法确认，请刷新核对；不会自动重试。", "danger"); return false; }
        if (success) success();
        message(
          actionName === "notifications_off" ? "已关闭 Telegram 自动推送，告警仅在后台记录。" :
          actionName === "notifications_on" ? "已开启 Telegram 自动推送。" :
          actionName === "auto_relogin_on" ? "已开启邮箱密码自动重登保活。" :
          actionName === "auto_relogin_off" ? "已关闭邮箱密码自动重登保活（凭据仍保留，可随时重新开启）。" :
          actionName === "clear-alert-history" ? "已清空已恢复告警记录。" :
          "操作已生效。模式、策略和维护操作不会自动恢复运行。",
          "ok"
        );
      } else if (route === "/api/login") {
        $("password").value = ""; busy = false; await refresh();
        if (ticket === epoch && state) message("欢迎回来。", "ok");
      } else if (route === "/api/logout") {
        loggedOut(); message("已退出登录。", "info");
      } else {
        if (route === "/api/finish") rebindExpanded = false;
        if (success) success(); render(result);
        message(
          route === "/api/session" ? "Cookie 已暂存，输入已清空。" :
          route === "/api/finish" ? "接入完成；保持 observe + 已暂停。" :
          route === "/api/select-vm" ? "VM 已选择。请再次点击「检查连接」。" :
          result.connection === "connected" ? "只读检查通过。" : input?.wakeRevision !== undefined ? "VM 验证未通过，请查看按需唤醒状态。" : "检查未通过。没有登录、唤醒或审批动作。",
          route === "/api/check" && result.connection !== "connected" ? "danger" : "ok"
        );
      }
      return true;
    } catch {
      if (ticket === epoch) message("请求失败。请刷新确认状态；不会自动重复提交。", "danger");
      return false;
    } finally {
      if (ticket === epoch && $("password")) $("password").value = "";
      releaseAction(flight);
    }
  }

  async function confirmPrompt(text, meta = {}) {
    if (realBrowserModal) return openConfirmModal(text, meta);
    return Boolean(environment.confirm?.(text));
  }

  // Safely prepares account state (enable -> pause -> observe -> reset login breaker) before onboarding/renewal
  async function prepareForOnboarding(startAccount, startAuth) {
    const stillValid = () => startAuth === authEpoch && (!multi || selectedAccount === startAccount);
    if (multi) {
      const a = currentAccount();
      if (!a || a.removed || accounts?.storageBlocked || accountStorageBlocked()) {
        return { ok: false, reason: "账号当前不可操作，请先确认账号状态或存储保护。" };
      }
      if (!a.enabled) {
        const enabledOk = await multiAction(`/api/accounts/${a.id}/control`, { action: "enable" });
        if (!enabledOk || !stillValid()) return { ok: false, reason: "自动启用账号失败，请刷新后重试。" };
      }
    }
    if (!state?.paused) {
      const pausedOk = await action("/api/ops/control", { action: "pause" });
      if (!pausedOk || !stillValid()) return { ok: false, reason: "自动暂停账号失败，请刷新后重试。" };
    }
    if (ops?.status?.busy) {
      return { ok: false, reason: "工作进程正在收尾，请稍等 2 秒后重新点击。" };
    }
    if (state?.mode !== "observe") {
      if (!allowed("observe")) return { ok: false, reason: "无法切换为观察模式，请检查账号当前状态。" };
      const observeOk = await action("/api/ops/control", { action: "observe" });
      if (!observeOk || !stillValid()) return { ok: false, reason: "自动切换观察模式失败，请刷新后重试。" };
    }
    if (ops?.status?.login?.terminal || ops?.status?.login?.otpUncertain) {
      if (ops.status.login.otpUncertain) {
        const okOtp = await confirmPrompt(
          "检测到上次验证码提交结果不确定，重置登录保护前请先人工确认账号与验证码状态。确认继续重置并更新 Cookie？",
          { title: "确认重置登录保护", accept: "继续重置" }
        );
        if (!okOtp || !stillValid()) return { ok: false, reason: "已取消重置登录保护。" };
      }
      if (!allowed("reset-login-breaker")) return { ok: false, reason: "当前无法重置登录保护，请稍后重试。" };
      const resetOk = await action("/api/ops/control", { action: "reset-login-breaker" });
      if (!resetOk || !stillValid()) return { ok: false, reason: "自动重置登录保护失败，请刷新后重试。" };
    }
    if (!(state?.mode === "observe" && state?.paused)) {
      return { ok: false, reason: "账号未进入观察与暂停安全态，请刷新确认。" };
    }
    return { ok: true };
  }

  // Muse native email + password login (auto-rebinds existing activeVM or discovers candidates for new accounts)
  async function passwordLogin(useSaved = false) {
    if (!canAutoPrepare()) return false;
    let email = "";
    let pwd = "";
    if (useSaved) {
      if (!ops?.credentials?.configured) {
        message(operationError("NO_CREDENTIALS"), "warn");
        return false;
      }
    } else {
      email = ($("muse-email")?.value || "").trim();
      pwd = $("muse-password")?.value || "";
      if (!email || !email.includes("@") || !pwd) {
        message(operationError("CREDENTIALS_INVALID"), "warn");
        (email ? $("muse-password") : $("muse-email"))?.focus?.();
        return false;
      }
    }
    const id = selectedAccount, auth = authEpoch;
    if (multi && (!validAccountID(id) || !currentAccount())) return false;
    const renewMode = Boolean(state?.activeVM?.id);
    const targetVmName = renewMode ? short(state.activeVM.name || state.activeVM.id) : "";
    clearSecrets();

    const steps = renewMode
      ? [
        { label: "通过 Muse 原生加密协议登录并验证会话", status: "active" },
        { label: `自动匹配原绑定 VM（${targetVmName}）并开启自动重登保活`, status: "pending" },
        { label: "续期完成，等待原地确认启动", status: "pending" },
      ]
      : [
        { label: "通过 Muse 原生加密协议登录并保存保活凭据", status: "active" },
        { label: "读取可选工作 VM（完成后在右侧点击绑定）", status: "pending" },
      ];
    const updateProgress = (badge, badgeTone, hint, hintTone = "info") => {
      flowProgress = {
        title: renewMode ? "邮箱密码一键续期进度" : "邮箱密码登录接入进度",
        badge, badgeTone, steps: steps.map(x => ({ ...x })), hint, hintTone,
      };
      renderFlowProgress();
    };
    const failAt = (idx, hint) => {
      steps[idx].status = "error";
      updateProgress("已安全中止", "danger", hint, "danger");
      message(hint, "danger");
      return false;
    };

    const flight = {};
    actions.add(flight);
    busy = true;
    const ticket = ++epoch;
    stopTimer();
    controls();
    message("正在通过 Muse 原生协议登录…", "warn");
    updateProgress("执行中", "warn", "正在与 Muse 完成加密认证并校验会话…");

    const route = multi ? `/api/accounts/${id}/credentials-login` : "/api/credentials-login";
    let payload = JSON.stringify(useSaved
      ? { useSaved: true, save: true, autoRelogin: true }
      : { email, password: pwd, save: true, autoRelogin: true });
    pwd = "";
    try {
      const request = fetcher(route, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrfToken },
        body: payload,
      });
      payload = "";
      const r = await request;
      if (auth !== authEpoch || ticket !== epoch || (multi && id !== selectedAccount)) return false;
      let result = null;
      try { result = await r.json(); } catch { result = null; }
      if (auth !== authEpoch || ticket !== epoch || (multi && id !== selectedAccount)) return false;
      if (r.status === 401 && result?.error === "UNAUTHORIZED") {
        loggedOut();
        message(operationError("UNAUTHORIZED"), "warn");
        return false;
      }
      if (!r.ok || !result?.ok) {
        return failAt(0, operationError(result?.error));
      }
      epoch++;
      if (multi) {
        if (!renderAccounts(result.accounts)) {
          return failAt(1, "操作响应无法确认，请刷新核对；不会自动重试。");
        }
      } else {
        if (result.onboarding) render({ ...result.onboarding, csrfToken: state?.csrfToken });
        if (result.ops) renderOps(result.ops);
      }

      if (result.autoBound) {
        for (const s of steps) s.status = "done";
        rebindExpanded = false;
        const vmName = short(state?.activeVM?.name || state?.activeVM?.id || targetVmName || "目标工作 VM");
        launchPrompt = {
          accountId: selectedAccount,
          kind: "renew",
          recommendApprove: result.previousMode === "approve",
          vmName,
        };
        updateProgress("已完成", "ok", "邮箱密码登录成功，已自动绑定原 VM 并开启自动重登保活！请点击上方按钮一键确认启动。", "ok");
        updateWizardProgress(state);
        controls();
        message("邮箱密码登录并续期成功！已开启自动重登保活，请在页面内一键确认启动。", "ok");
        return true;
      }

      for (const s of steps) s.status = "done";
      updateProgress("请选择目标 VM", "ok", "登录成功并已开启自动重登保活！请点击右侧目标工作 VM 的「选定并完成接入」完成绑定。", "ok");
      updateWizardProgress(state);
      controls();
      message("Muse 登录成功！已开启自动重登保活，请在右侧点击目标工作 VM 完成接入。", "ok");
      return true;
    } catch {
      if (auth === authEpoch && ticket === epoch) {
        return failAt(0, "登录请求失败，请检查网络连接后重试；不会自动重复提交。");
      }
      return false;
    } finally {
      pwd = "";
      payload = "";
      releaseAction(flight);
    }
  }

  async function clearSavedCredentials() {
    if (!canAutoPrepare() || !ops?.credentials?.configured) return false;
    const confirmed = await confirmPrompt(
      "确认清除此账号已保存的 Muse 邮箱和密码？清除后将关闭自动重登保活，但不会影响当前有效会话。",
      { title: "清除已保存密码", accept: "清除", danger: true }
    );
    if (!confirmed) return false;
    const id = selectedAccount, auth = authEpoch;
    if (multi && (!validAccountID(id) || !currentAccount())) return false;
    const flight = {};
    actions.add(flight);
    busy = true;
    const ticket = ++epoch;
    stopTimer();
    controls();
    message("正在清除已保存凭据…", "warn");
    const route = multi ? `/api/accounts/${id}/credentials-clear` : "/api/credentials-clear";
    try {
      const r = await fetcher(route, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrfToken },
        body: "{}",
      });
      if (auth !== authEpoch || ticket !== epoch || (multi && id !== selectedAccount)) return false;
      if (r.status === 401) { loggedOut(); message(operationError("UNAUTHORIZED"), "warn"); return false; }
      const result = await r.json();
      if (auth !== authEpoch || ticket !== epoch || (multi && id !== selectedAccount)) return false;
      if (!r.ok || !result?.ok) { message(operationError(result?.error), "danger"); return false; }
      epoch++;
      if (multi) renderAccounts(result.accounts);
      else if (result.ops) renderOps(result.ops);
      message("已清除保存的 Muse 邮箱和密码，自动重登保活已关闭。", "ok");
      return true;
    } catch {
      if (auth === authEpoch && ticket === epoch) message("请求失败。请刷新确认状态；不会自动重复提交。", "danger");
      return false;
    } finally {
      releaseAction(flight);
    }
  }

  // One-click Cookie renewal for already-bound accounts (auto-prepares environment + re-binds immutable activeVM)
  async function oneClickRenewCookie() {
    if (!canAutoPrepare() || !state?.activeVM?.id) return false;
    let raw = uploaded || $("cookie").value;
    if (!raw || !raw.trim()) {
      message("请先粘贴新的 hatch_sess 值或拖入 Cookie JSON 文件。", "warn");
      $("cookie")?.focus?.();
      return false;
    }
    if (raw.trimStart().startsWith("[")) {
      try { raw = importCookieJSON(raw); }
      catch { clearSecrets(); message(operationError("COOKIES_INVALID"), "danger"); return false; }
    }
    const startAccount = selectedAccount, startAuth = authEpoch;
    const stillValid = () => startAuth === authEpoch && (!multi || selectedAccount === startAccount);
    const targetVmId = state.activeVM.id;
    const targetVmName = short(state.activeVM.name || targetVmId);
    const hadApproveBefore = state.mode === "approve";
    clearSecrets();

    const steps = [
      { label: "准备安全环境（启用 / 暂停 / 观察模式 / 重置保护）", status: "active" },
      { label: "保存并校验新 Cookie", status: "pending" },
      { label: `自动匹配原绑定 VM（${targetVmName}）并完成接入`, status: "pending" },
      { label: "更新完成，等待原地确认启动", status: "pending" },
    ];
    const updateProgress = (badge, badgeTone, hint, hintTone = "info") => {
      flowProgress = { title: "一键更新 Cookie 进度", badge, badgeTone, steps: steps.map(x => ({ ...x })), hint, hintTone };
      renderFlowProgress();
    };
    const failAt = (idx, hint) => {
      steps[idx].status = "error";
      updateProgress("已安全中止", "danger", hint, "danger");
      message(hint, "danger");
      return false;
    };

    updateProgress("执行中", "warn", "正在自动准备安全环境…");
    try {
      const prep = await prepareForOnboarding(startAccount, startAuth);
      if (!prep.ok) return failAt(0, prep.reason);
      if (!stillValid()) return false;
      steps[0].status = "done";
      steps[1].status = "active";
      updateProgress("执行中", "warn", "正在保存并校验新 Cookie…");

      const saved = await action("/api/session", { cookie: raw });
      raw = "";
      if (!saved || !stillValid()) return failAt(1, "新 Cookie 格式无效或保存失败，请核对后重新粘贴。");

      const checked = await action("/api/check", {});
      if (!checked || !stillValid()) return failAt(1, "连接校验请求失败，请检查网络或稍后重试。");
      if (state?.connection !== "connected") {
        return failAt(1, "新 Cookie 验证未通过（可能已过期或无效），请重新复制最新的 hatch_sess 后重试。");
      }

      const matched = (state.candidates || []).find(v => v.id === targetVmId);
      if (!matched) {
        return failAt(2, `新 Cookie 未返回原绑定的工作 VM（${targetVmName}）。请确认登录的是同一个 Muse 账号；如需绑定其他 VM 请新建账号。`);
      }

      steps[1].status = "done";
      steps[2].status = "active";
      updateProgress("执行中", "warn", `正在验证「${targetVmName}」，按需唤醒已开启时可能需要等待几秒…`);

      $("vm").value = targetVmId;
      controls();
      const selected = await action("/api/select-vm", { vmId: targetVmId, revision: state.revision });
      if (!selected || !stillValid()) return failAt(2, "自动选定原工作 VM 失败，请刷新后重试。");

      const verified = await action("/api/check", { wakeRevision: state.revision });
      if (!verified || !state?.vmChecked || !stillValid()) {
        return failAt(2, "原 VM 暂未通过连接校验，新会话未生效。请检查「按需唤醒 VM」状态和冷却时间。");
      }

      const finished = await action("/api/finish", {});
      if (!finished || !stillValid()) return failAt(2, "完成接入提交失败，请刷新确认状态。");

      steps[2].status = "done";
      steps[3].status = "done";
      rebindExpanded = false;
      launchPrompt = { accountId: selectedAccount, kind: "renew", recommendApprove: hadApproveBefore, vmName: targetVmName };
      updateProgress("已完成", "ok", "新 Cookie 已生效并完成验证，请点击上方按钮一键确认启动运行。", "ok");
      updateWizardProgress(state);
      controls();
      message("Cookie 更新并验证成功！请在页面内一键确认启动运行。", "ok");
      return true;
    } finally {
      raw = "";
    }
  }

  // Step 1: 1-click Save Cookie + Discover VMs (for first-time onboarding; auto-prepares if needed)
  async function saveAndCheck() {
    if (!canAutoPrepare()) return false;
    let raw = uploaded || $("cookie").value;
    if (!raw || !raw.trim()) {
      message(operationError("NO_SESSION"), "warn");
      $("cookie")?.focus?.();
      return false;
    }
    if (raw.trimStart().startsWith("[")) {
      try { raw = importCookieJSON(raw); }
      catch { clearSecrets(); message(operationError("COOKIES_INVALID"), "danger"); return false; }
    }
    const startAccount = selectedAccount, startAuth = authEpoch;
    const stillValid = () => startAuth === authEpoch && (!multi || selectedAccount === startAccount);
    const needsPrep = (multi && !currentAccount()?.enabled) || !state?.paused || state?.mode !== "observe" ||
      Boolean(ops?.status?.login?.terminal || ops?.status?.login?.otpUncertain);
    clearSecrets();
    try {
      if (needsPrep) {
        const prep = await prepareForOnboarding(startAccount, startAuth);
        if (!prep.ok || !stillValid()) {
          if (prep.reason) message(prep.reason, "danger");
          return false;
        }
      }
      const saved = await action("/api/session", { cookie: raw });
      raw = "";
      if (!saved || !stillValid()) return false;
      if (!$("check")?.disabled && state?.credentialConfigured) {
        const checked = await action("/api/check", {});
        if (checked && state?.candidates?.length) {
          message(
            state.candidates.length === 1
              ? "已发现 1 台工作 VM，点击右侧「选定并完成接入」即可完成绑定。"
              : `发现 ${state.candidates.length} 台候选 VM，点击目标 VM「选定并完成接入」即可完成。`,
            "ok"
          );
        }
      }
      return true;
    } finally {
      raw = "";
    }
  }

  // Step 2: 1-click Select VM + Verify + Finish Onboarding (3-Step Setup Assistant)
  async function selectVerifyAndFinish(vmId) {
    if (!vmId || busy || !state) return;
    const startAccount = selectedAccount, startAuth = authEpoch;
    const stillValid = () => startAuth === authEpoch && (!multi || selectedAccount === startAccount);
    const vmMatch = (state.candidates || []).find(v => v.id === vmId);
    const vmName = short(vmMatch?.name || vmId);
    $("vm").value = vmId;
    controls();
    if (state.selectedVM?.id !== vmId) {
      if ($("select")?.disabled) return;
      const selected = await action("/api/select-vm", { vmId, revision: state.revision });
      if (!selected || !stillValid()) return;
    }
    if (!state?.vmChecked) {
      if ($("check")?.disabled) return;
      const verified = await action("/api/check", { wakeRevision: state.revision });
      if (!verified || !state?.vmChecked || !stillValid()) return;
    }
    if (!$("finish")?.disabled && state?.selectedVM?.id === vmId && state?.vmChecked && !state?.finished) {
      const done = await action("/api/finish", {});
      if (done && stillValid()) {
        launchPrompt = { accountId: selectedAccount, kind: "onboard", recommendApprove: true, vmName };
        updateWizardProgress(state);
        controls();
        message("绑定已完成！请在下方一键确认启动运行。", "ok");
      }
    }
  }

  // Step 3: In-place 1-click launch right after onboarding or Cookie renewal (explicit confirmation required)
  async function launchAfterOnboarding(targetMode = "approve") {
    if (!state?.csrfToken || busy || !ops?.status) return false;
    if (multi && accounts?.globalPaused) {
      message("当前处于全局暂停状态，请先解除全局暂停再启动此账号。", "warn");
      return false;
    }
    const startAccount = selectedAccount, startAuth = authEpoch;
    const stillValid = () => startAuth === authEpoch && (!multi || selectedAccount === startAccount);
    const isApprove = targetMode === "approve";
    const text = isApprove
      ? "确认切换为批准模式并立即恢复运行？恢复后将按当前策略自动处理待批准请求。"
      : "确认以观察模式立即恢复运行？观察模式仅监测记录，不会自动批准请求。";
    const confirmed = await confirmPrompt(text, {
      title: isApprove ? "开启自动审批并运行" : "以观察模式运行",
      accept: isApprove ? "开启并运行" : "开始运行",
    });
    if (!confirmed || !stillValid()) return false;

    if (ops?.status?.login?.terminal && !ops?.status?.login?.otpUncertain && allowed("reset-login-breaker")) {
      const resetOk = await action("/api/ops/control", { action: "reset-login-breaker" });
      if (!resetOk || !stillValid()) return false;
    }
    if (isApprove && state.mode !== "approve") {
      if (!allowed("approve")) {
        message("当前无法切换为批准模式，请检查账号保护状态。", "warn");
        return false;
      }
      const approveOk = await action("/api/ops/control", { action: "approve" });
      if (!approveOk || !stillValid()) return false;
    }
    if (state.paused) {
      if (!allowed("resume")) {
        message("当前无法恢复运行，请检查登录保护或存储状态。", "warn");
        return false;
      }
      const resumeOk = await action("/api/ops/control", { action: "resume" });
      if (!resumeOk || !stillValid()) return false;
    }
    launchPrompt = null;
    clearFlowProgress();
    setTab("overview", true);
    message(isApprove ? "已开启自动审批并开始运行。" : "已以观察模式开始运行。", "ok");
    return true;
  }

  // Smart 1-click Pause + Switch Mode when currently running
  async function pauseAndSwitchMode() {
    if (!ops?.status || ops.status.paused || busy || !allowed("pause")) return;
    const targetMode = state?.mode === "approve" ? "observe" : "approve";
    if (targetMode === "approve") {
      const text = "将先暂停当前轮询并切换为批准模式（完成后保持暂停供你核对策略）。是否继续？";
      if (realBrowserModal) {
        if (!(await openConfirmModal(text, { title: "暂停并切为批准模式", accept: "继续" }))) return;
      } else if (!environment.confirm?.(text)) return;
    }
    const startAccount = selectedAccount, startAuth = authEpoch;
    const pausedOk = await action("/api/ops/control", { action: "pause" });
    if (!pausedOk || startAuth !== authEpoch || (multi && selectedAccount !== startAccount)) return;
    if (allowed(targetMode)) {
      await action("/api/ops/control", { action: targetMode });
    }
  }

  // Smart 1-click Pause + Apply Policy when currently running
  async function pauseAndApplyPolicy() {
    const chosen = $("ops-policy")?.value;
    if (!ops?.status || ops.status.paused || busy || !allowed("pause") || !["policy_once", "policy_retry"].includes(chosen)) return;
    const confirmText = `将先暂停工作进程，随后${OP_CONFIRM[chosen]}`;
    if (realBrowserModal) {
      if (!(await openConfirmModal(confirmText, OP_CONFIRM_META[chosen]))) return;
    } else if (!environment.confirm?.(confirmText)) return;
    const startAccount = selectedAccount, startAuth = authEpoch;
    const pausedOk = await action("/api/ops/control", { action: "pause" });
    if (!pausedOk || startAuth !== authEpoch || (multi && selectedAccount !== startAccount)) return;
    if (allowed(chosen)) {
      await action("/api/ops/control", { action: chosen }, () => {
        policyDirty = false;
        if (doc.activeElement !== $("ops-policy")) $("ops-policy").value = chosen;
      });
    }
  }

  async function control(name) {
    if (!allowed(name)) { message("当前状态不允许此操作。请先暂停、等待空闲并核对保护状态。", "warn"); return; }
    if (Object.hasOwn(OP_CONFIRM, name)) {
      if (realBrowserModal) {
        if (!(await openConfirmModal(OP_CONFIRM[name], OP_CONFIRM_META[name]))) return;
      } else if (!environment.confirm || !environment.confirm(OP_CONFIRM[name])) {
        return;
      }
    }
    await action("/api/ops/control", { action: name }, () => {
      if (["policy_once", "policy_retry"].includes(name)) {
        policyDirty = false;
        if (doc.activeElement !== $("ops-policy")) $("ops-policy").value = name;
      }
    });
  }

  async function importFileObject(file) {
    uploaded = "";
    if (!file) return;
    if (file.size > 65536) { if ($("upload")) $("upload").value = ""; message("文件超过 64 KiB 限制。", "danger"); return; }
    const flight = {}; actions.add(flight);
    busy = true; const ticket = ++epoch; stopTimer(); controls();
    try {
      const text = await file.text(); if (ticket !== epoch) return;
      uploaded = importCookieJSON(text);
      if ($("cookie")) $("cookie").value = "";
      if ($("file-presence")) $("file-presence").textContent = "已就绪（内容已隐藏）· 点击下方「继续」";
    } catch {
      if (ticket === epoch) { uploaded = ""; if ($("upload")) $("upload").value = ""; message(operationError("COOKIES_INVALID"), "danger"); }
    } finally { releaseAction(flight); }
  }

  // Theme toggle (memory-only; preserves zero browser storage invariant)
  $("theme-toggle")?.addEventListener("click", () => {
    const order = ["auto", "dark", "light"];
    themeMode = order[(order.indexOf(themeMode) + 1) % order.length];
    if (themeMode === "auto") removeAttr(doc.documentElement, "data-theme");
    else setAttr(doc.documentElement, "data-theme", themeMode);
    const names = { auto: "外观：自动", dark: "外观：深色", light: "外观：浅色" };
    $("theme-toggle").textContent = names[themeMode];
  });

  // Tab navigation & contextual jumps
  for (const name of ["overview", "onboarding", "records", "settings"]) {
    $(`tab-btn-${name}`)?.addEventListener("click", () => setTab(name, true));
  }
  $("jump-to-onboarding")?.addEventListener("click", () => {
    if (bannerAction === "restore") return manageAccount("restore");
    if (bannerAction === "enable") return manageAccount("enable");
    if (bannerAction === "global-resume") return globalControl("resume");
    return openCookieFlow(bannerAction === "goto-renew");
  });
  $("overview-renew-cookie")?.addEventListener("click", () => openCookieFlow(true));
  $("jump-to-overview")?.addEventListener("click", () => setTab("overview", true));
  $("launch-goto-overview")?.addEventListener("click", () => {
    launchPrompt = null;
    clearFlowProgress();
    setTab("overview", true);
  });
  $("launch-approve-resume")?.addEventListener("click", () => launchAfterOnboarding("approve"));
  $("launch-observe-resume")?.addEventListener("click", () => launchAfterOnboarding("observe"));
  $("launch-clear-global-pause")?.addEventListener("click", () => globalControl("resume"));
  $("one-click-renew")?.addEventListener("click", oneClickRenewCookie);
  $("auth-mode-password")?.addEventListener("click", () => setAuthMethod("password"));
  $("auth-mode-cookie")?.addEventListener("click", () => setAuthMethod("cookie"));
  $("password-login-btn")?.addEventListener("click", () => passwordLogin(false));
  $("relogin-saved-btn")?.addEventListener("click", () => passwordLogin(true));
  $("clear-saved-cred-btn")?.addEventListener("click", clearSavedCredentials);
  $("muse-password")?.addEventListener("keydown", e => {
    if (e?.key === "Enter") { e.preventDefault?.(); passwordLogin(false); }
  });
  for (const button of wakeButtons) button.addEventListener("click", () => {
    if (typeof ops?.vmWake?.enabled !== "boolean") return;
    return control(ops.vmWake.enabled ? "vm_wake_off" : "vm_wake_on");
  });
  $("auto-relogin-toggle")?.addEventListener("click", () => {
    const on = Boolean(ops?.credentials?.autoRelogin);
    return control(on ? "auto_relogin_off" : "auto_relogin_on");
  });
  $("toggle-rebind-wizard")?.addEventListener("click", () => {
    rebindExpanded = !rebindExpanded;
    if (state) updateWizardProgress(state);
    if (rebindExpanded) {
      $("cookie")?.focus?.();
      if (authMethod === "password") $("muse-email")?.focus?.();
    }
  });
  $("policy-quick-pause")?.addEventListener("click", () => control("pause"));
  $("smart-mode-switch")?.addEventListener("click", pauseAndSwitchMode);
  $("smart-policy-apply")?.addEventListener("click", pauseAndApplyPolicy);

  // Create account drawer & keyboard shortcuts
  $("toggle-create-account")?.addEventListener("click", () => {
    const drawer = $("create-account-drawer");
    if (!drawer) return;
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) $("account-new-label")?.focus?.();
  });
  $("account-new-label")?.addEventListener("keydown", e => {
    if (e?.key === "Enter") { e.preventDefault?.(); manageAccount("create"); }
  });
  $("account-label")?.addEventListener("keydown", e => {
    if (e?.key === "Enter") { e.preventDefault?.(); manageAccount("rename"); }
  });

  // History filters & search
  for (const [id, fKey] of [["filter-all", "all"], ["filter-approved", "approved"], ["filter-pending", "uncertain"], ["filter-mismatch", "mismatch"]]) {
    $(id)?.addEventListener("click", () => {
      historyFilter = fKey;
      for (const other of ["filter-all", "filter-approved", "filter-pending", "filter-mismatch"]) setClass($(other), "is-active", other === id);
      if (ops?.history) renderHistoryList(ops.history);
    });
  }
  $("history-search")?.addEventListener("input", () => {
    historyQuery = $("history-search").value || "";
    if (ops?.history) renderHistoryList(ops.history);
  });

  // Custom modal & capsule toast events
  $("toast-close")?.addEventListener("click", () => { if ($("message-bar")) $("message-bar").hidden = true; });
  $("confirm-cancel")?.addEventListener("click", () => closeConfirm(false));
  $("confirm-accept")?.addEventListener("click", () => closeConfirm(true));
  $("confirm-modal")?.addEventListener("click", e => { if (e?.target === $("confirm-modal")) closeConfirm(false); });
  $("password-change-panel")?.addEventListener("click", e => { if (e?.target === $("password-change-panel") && !passwordFlight) clearPassword(true); });
  doc.addEventListener?.("keydown", e => {
    if (e?.key === "Escape") {
      if ($("confirm-modal") && !$("confirm-modal").hidden) closeConfirm(false);
      else if ($("password-change-panel") && !$("password-change-panel").hidden && !passwordFlight) clearPassword(true);
    }
  });

  // Password change handlers
  $("change-password")?.addEventListener("click", () => {
    if (!state || !passwordAvailable || passwordFlight) return;
    clearPassword(true); $("password-change-panel").hidden = false; $("current-password").focus?.();
  });
  $("cancel-password")?.addEventListener("click", () => clearPassword(true));
  $("save-password")?.addEventListener("click", changePassword);

  // Multi-account & core controls
  $("account-select")?.addEventListener("change", () => selectAccount($("account-select").value));
  $("global-pause")?.addEventListener("click", () => globalControl("pause"));
  $("mobile-global-pause")?.addEventListener("click", () => globalControl("pause"));
  $("global-resume")?.addEventListener("click", () => globalControl("resume"));
  const toggleGlobalPush = () => {
    if (multi) return globalControl(globalPushEnabled ? "notifications_off" : "notifications_on");
    const effectiveOn = ops?.notifications && typeof ops.notifications.pushEnabled === "boolean"
      ? ops.notifications.pushEnabled
      : Boolean(globalPushEnabled);
    return control(effectiveOn ? "notifications_off" : "notifications_on");
  };
  $("global-push-toggle")?.addEventListener("click", toggleGlobalPush);
  $("records-global-push-toggle")?.addEventListener("click", toggleGlobalPush);
  $("account-push-toggle")?.addEventListener("click", () =>
    control(accountPushEnabled ? "notifications_off" : "notifications_on")
  );
  $("clear-alert-history")?.addEventListener("click", () => control("clear-alert-history"));
  for (const name of ["create", "rename", "enable", "disable", "remove", "restore"])
    $(`account-${name}`)?.addEventListener("click", () => manageAccount(name));

  async function submitInitialSetup() {
    if (busy || !$("setup-password") || !$("setup-confirm-password")) return false;
    let pwd = $("setup-password").value || "";
    let confirmPwd = $("setup-confirm-password").value || "";
    if ([...pwd].length < 8 || new TextEncoder().encode(pwd).length > 1024) {
      if ($("setup-message")) $("setup-message").textContent = operationError("SETUP_PASSWORD_INVALID");
      return false;
    }
    if (pwd !== confirmPwd) {
      if ($("setup-message")) $("setup-message").textContent = operationError("PASSWORD_CONFIRM_MISMATCH");
      return false;
    }
    const flight = {}, auth = authEpoch;
    actions.add(flight);
    busy = true;
    const ticket = ++epoch;
    let payload = JSON.stringify({ password: pwd, confirmPassword: confirmPwd });
    pwd = "";
    confirmPwd = "";
    clearSecrets();
    controls();
    if ($("setup-message")) $("setup-message").textContent = "正在安全初始化管理密码…";
    try {
      const req = fetcher("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      payload = "";
      const r = await req;
      if (auth !== authEpoch || ticket !== epoch) return false;
      let result = null;
      if (typeof r.json === "function") { try { result = await r.json(); } catch {} }
      if (auth !== authEpoch || ticket !== epoch) return false;
      if (!r.ok || !result?.ok) {
        const msg = operationError(result?.error);
        if ($("setup-message")) $("setup-message").textContent = msg;
        if (result?.error === "SETUP_ALREADY_COMPLETED") {
          loggedOut(false);
          message(msg, "warn");
        }
        return false;
      }
      if ($("setup-message")) $("setup-message").textContent = "";
      busy = false;
      await refresh();
      if (ticket === epoch && state) message("管理密码初始化完成，欢迎使用！", "ok");
      return true;
    } catch {
      if (auth === authEpoch && ticket === epoch && $("setup-message")) {
        $("setup-message").textContent = "初始化请求失败，请刷新页面核对状态。";
      }
      return false;
    } finally {
      pwd = "";
      confirmPwd = "";
      payload = "";
      releaseAction(flight);
    }
  }

  $("vm").addEventListener("change", controls);
  $("setup-form")?.addEventListener("submit", e => { e.preventDefault?.(); return submitInitialSetup(); });
  $("login-form").addEventListener("submit", e => { e.preventDefault(); return action("/api/login", { password: $("password").value }); });
  $("logout").addEventListener("click", () => { clearPassword(true); return action("/api/logout", {}, clearSecrets); });
  $("refresh").addEventListener("click", refresh);
  $("save").addEventListener("click", () => action("/api/session", { cookie: uploaded || $("cookie").value }, clearSecrets));
  $("save-and-check")?.addEventListener("click", saveAndCheck);
  $("check").addEventListener("click", () => action("/api/check", {}));
  $("select").addEventListener("click", () => action("/api/select-vm", { vmId: $("vm").value, revision: state?.revision }));
  $("finish").addEventListener("click", () => action("/api/finish", {}));
  $("vm").addEventListener("blur", () => { if (state) render(state); });
  for (const [id, name] of Object.entries(OP_BUTTONS)) $(id).addEventListener("click", () => control(name));
  $("ops-policy").addEventListener("change", () => { policyDirty = true; controls(); });
  $("ops-policy-apply").addEventListener("click", () => control($("ops-policy").value));
  $("cookie").addEventListener("input", () => { uploaded = ""; $("upload").value = ""; $("file-presence").textContent = "使用文本输入"; });
  $("upload").addEventListener("change", () => {
    if (busy) return;
    return importFileObject($("upload").files[0]);
  });

  // Drag-and-drop JSON file support on dropzone
  const dz = $("dropzone");
  if (dz) {
    dz.addEventListener("dragover", e => { e.preventDefault?.(); if (!busy) setClass(dz, "is-dragover", true); });
    dz.addEventListener("dragleave", () => setClass(dz, "is-dragover", false));
    dz.addEventListener("drop", e => {
      e.preventDefault?.(); setClass(dz, "is-dragover", false);
      if (busy) return;
      const file = e?.dataTransfer?.files?.[0];
      if (file) importFileObject(file);
    });
  }

  doc.addEventListener?.("visibilitychange", () => { if (doc.hidden) stopTimer(); else if (state) pollOps(); });
  controls();
  return {
    render, renderOps, refresh, pollOps, action, control, globalControl, clearSecrets, loggedOut, submitInitialSetup,
    saveAndCheck, oneClickRenewCookie, passwordLogin, clearSavedCredentials, setAuthMethod,
    selectVerifyAndFinish, launchAfterOnboarding,
    pauseAndSwitchMode, pauseAndApplyPolicy, setTab,
    state: () => state,
  };
}

if (typeof module !== "undefined") module.exports = { createApp, importCookieJSON, formatTime, humanTime, operationError };
if (typeof document !== "undefined") {
  const app = createApp(document, fetch.bind(globalThis)); app.refresh();
  addEventListener("pagehide", () => app.loggedOut());
  addEventListener("pageshow", e => { if (e.persisted) app.refresh(); });
}
