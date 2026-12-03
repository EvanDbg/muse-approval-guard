"use strict";

const COOKIE_EXPIRED_REASONS = new Set([
  "NO_SESSION",
  "HTTP_401",
  "HTTP_403",
  "NO_CREDENTIALS",
  "LOGIN_BREAKER",
  "LOGIN_TERMINAL",
  "LOGIN_OTP_UNCERTAIN",
  "NO_MATCH",
  "CAPTCHA",
  "COOKIES_INVALID",
  "AUTH_BLOCKED",
]);

const STORAGE_BLOCKED_REASONS = new Set([
  "STATE_CORRUPT",
  "STATE_INVALID",
  "STATE_WRITE_FAILED",
  "STORAGE_BLOCKED",
  "ACCOUNT_STORAGE_BLOCKED",
]);

const TOUCH_AUTH_ERRORS = new Set([
  "HTTP_401",
  "HTTP_403",
  "NO_SESSION",
  "COOKIES_INVALID",
]);

function buildAccountCookieView({ id = "default", label = "Default", enabled = true, removed = false, onboarding = null, ops = null }) {
  const status = ops?.status || {};
  const session = ops?.session || {};
  const activeAlerts = Array.isArray(ops?.notifications?.active)
    ? ops.notifications.active.map((x) => x.code)
    : [];
  const boundVm = onboarding?.activeVM
    ? {
        id: onboarding.activeVM.id,
        ...(onboarding.activeVM.name ? { name: onboarding.activeVM.name } : {}),
      }
    : null;
  const reason = status.reason ?? null;
  const loginTerminal = status.login?.terminal ?? null;
  const otpUncertain = Boolean(status.login?.otpUncertain);
  const lastPoll = status.lastPoll ?? null;
  const lastTouch = session.lastTouch ?? null;
  const lastTouchError = session.lastTouchError ?? null;

  let cookieState = "valid";
  let cookieExpired = false;

  if (removed) {
    cookieState = "removed";
  } else if (!enabled) {
    cookieState = "disabled";
  } else if (STORAGE_BLOCKED_REASONS.has(reason)) {
    cookieState = "storage_blocked";
  } else if (!boundVm) {
    cookieState = "unbound";
  } else {
    const touchAuthFailed =
      TOUCH_AUTH_ERRORS.has(lastTouchError) &&
      !(status.upstream === "healthy" && (lastPoll || 0) > (lastTouch || 0));
    const expired =
      onboarding?.connection === "invalid" ||
      Boolean(loginTerminal) ||
      otpUncertain ||
      COOKIE_EXPIRED_REASONS.has(reason) ||
      activeAlerts.includes("AUTH_BLOCKED") ||
      touchAuthFailed;
    if (expired) {
      cookieState = "expired";
      cookieExpired = true;
    }
  }

  return {
    id,
    label,
    enabled: Boolean(enabled),
    removed: Boolean(removed),
    paused: Boolean(status.paused),
    mode: status.mode || onboarding?.mode || "observe",
    upstream: status.upstream || "unknown",
    cookieExpired,
    cookieState,
    reason,
    loginTerminal,
    otpUncertain,
    boundVm,
    lastPoll,
    lastCheck: onboarding?.lastCheck ?? null,
    lastTouch,
    lastTouchError,
    activeAlerts,
    passwordAutoRelogin: Boolean(ops?.credentials?.configured && ops?.credentials?.autoRelogin),
  };
}

module.exports = {
  COOKIE_EXPIRED_REASONS,
  STORAGE_BLOCKED_REASONS,
  buildAccountCookieView,
};
