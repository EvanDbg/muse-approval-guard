"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { hashPassword, validateHash } = require("./admin-auth.cjs");
const { fault } = require("./state.cjs");

// This synchronous, bounded transaction has no event-loop yield between the
// final expected-current check, durable replacement and in-memory publication.
// The directory must be operator-owned, not writable by untrusted processes.
function persistPassword(file, expected, replacement) {
  let fd, directory, temporary, tempFD;
  try {
    const target = path.resolve(file), parent = path.dirname(target);
    if (fs.realpathSync(parent) !== parent) throw new Error("unsafe parent");
    directory = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const parentStat = fs.fstatSync(directory);
    if (!parentStat.isDirectory() || (parentStat.mode & 0o022)) throw new Error("unsafe directory");
    fd = fs.openSync(target, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    function checkTarget() {
      const current = fs.lstatSync(target), dir = fs.statSync(parent);
      if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino ||
          dir.dev !== parentStat.dev || dir.ino !== parentStat.ino ||
          (current.mode & 0o777) !== 0o600 || current.size > 4096 ||
          (process.geteuid && current.uid !== process.geteuid())) throw new Error("unsafe target");
    }
    checkTarget();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error("unsafe target");
    const current = validateHash(JSON.parse(fs.readFileSync(fd, "utf8")));
    if (!isDeepStrictEqual(current, expected)) throw new Error("changed target");
    temporary = path.join(parent, `.admin-auth-${crypto.randomBytes(16).toString("hex")}.tmp`);
    tempFD = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.fchmodSync(tempFD, 0o600);
    fs.writeFileSync(tempFD, JSON.stringify(validateHash(replacement)) + "\n");
    fs.fsyncSync(tempFD);
    fs.closeSync(tempFD); tempFD = undefined;
    checkTarget();
    // Detect an external in-place edit too, not only inode replacement.
    const bytes = Buffer.alloc(4097), length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (length > 4096 || !isDeepStrictEqual(validateHash(JSON.parse(bytes.subarray(0, length).toString("utf8"))), expected))
      throw new Error("changed target");
    fs.renameSync(temporary, target); temporary = undefined;
    fs.fsyncSync(directory);
  } catch {
    throw fault("ADMIN_AUTH_WRITE_FAILED");
  } finally {
    // Closing/unlinking errors also propagate: the caller blocks all admin auth.
    try { if (tempFD !== undefined) fs.closeSync(tempFD); }
    finally {
      try { if (fd !== undefined) fs.closeSync(fd); }
      finally {
        try { if (directory !== undefined) fs.closeSync(directory); }
        finally { if (temporary) fs.unlinkSync(temporary); }
      }
    }
  }
}

const SETUP_MIN_PASSWORD_LENGTH = 8;

function createInitialPassword(file, replacement) {
  let fd, directory;
  try {
    const target = path.resolve(file), parent = path.dirname(target);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(parent) !== parent) throw new Error("unsafe parent");
    directory = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const parentStat = fs.fstatSync(directory);
    if (!parentStat.isDirectory() || (parentStat.mode & 0o022)) throw new Error("unsafe directory");
    fd = fs.openSync(
      target,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(validateHash(replacement)) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.fsyncSync(directory);
  } catch (e) {
    if (e?.code === "EEXIST") throw fault("SETUP_ALREADY_COMPLETED");
    throw fault("ADMIN_AUTH_WRITE_FAILED");
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); }
    finally { if (directory !== undefined) fs.closeSync(directory); }
  }
}

class AdminPassword {
  constructor(authFile, authorities, limiter, onInitialized = null) {
    this.file = typeof authFile === "string" && authFile ? authFile : null;
    this.authorities = authorities;
    this.limiter = limiter;
    this.onInitialized = onInitialized;
    this.busy = false;
    this.blocked = false;
  }
  get available() { return !!this.file && !this.blocked; }
  async setup(input) {
    if (!this.file) throw fault("PASSWORD_CHANGE_UNAVAILABLE");
    if (this.blocked) throw fault("ADMIN_AUTH_WRITE_FAILED");
    if (this.busy) throw fault("PASSWORD_CHANGE_BUSY");
    for (const { auth } of this.authorities.values()) {
      if (!auth.setupRequired) throw fault("SETUP_ALREADY_COMPLETED");
    }
    if (fs.existsSync(this.file)) throw fault("SETUP_ALREADY_COMPLETED");
    if (
      typeof input?.password !== "string" ||
      [...input.password].length < SETUP_MIN_PASSWORD_LENGTH ||
      Buffer.byteLength(input.password) > 1024
    )
      throw fault("SETUP_PASSWORD_INVALID");
    if (input.confirmPassword !== input.password) throw fault("PASSWORD_CONFIRM_MISMATCH");
    if (this.limiter.inflight >= 2) throw fault("RATE_LIMIT");
    this.busy = true;
    this.limiter.inflight++;
    let replacement;
    try {
      replacement = await hashPassword(input.password);
    } finally {
      this.limiter.inflight--;
    }
    try {
      createInitialPassword(this.file, replacement);
      this.onInitialized?.(replacement);
      for (const { auth } of this.authorities.values()) auth.invalidate(replacement);
      return replacement;
    } catch (e) {
      if (e?.code === "SETUP_ALREADY_COMPLETED") throw e;
      this.blocked = true;
      for (const { auth } of this.authorities.values()) auth.invalidate();
      throw fault("ADMIN_AUTH_WRITE_FAILED");
    } finally {
      this.busy = false;
    }
  }
  async change(auth, id, session, input, remote) {
    if (!this.file) throw fault("PASSWORD_CHANGE_UNAVAILABLE");
    if (this.blocked) throw fault("ADMIN_AUTH_WRITE_FAILED");
    if (this.busy) throw fault("PASSWORD_CHANGE_BUSY");
    this.busy = true;
    const epoch = auth.epoch, expected = auth.material;
    const guard = () => {
      if (auth.epoch !== epoch || auth.material !== expected || auth.get(id) !== session)
        throw fault("UNAUTHORIZED");
    };
    try {
      try { await auth.verifyPassword(input.currentPassword, remote, epoch); }
      catch (e) {
        guard();
        if (e.code === "UNAUTHORIZED") throw fault("CURRENT_PASSWORD_INVALID");
        throw e;
      }
      guard();
      if (typeof input.newPassword !== "string" || [...input.newPassword].length < 12 || Buffer.byteLength(input.newPassword) > 1024)
        throw fault("PASSWORD_INVALID");
      if (input.confirmPassword !== input.newPassword) throw fault("PASSWORD_CONFIRM_MISMATCH");
      if (input.newPassword === input.currentPassword) throw fault("PASSWORD_UNCHANGED");
      if (this.limiter.inflight >= 2) throw fault("RATE_LIMIT");
      this.limiter.inflight++;
      let replacement;
      try { replacement = await hashPassword(input.newPassword); }
      finally { this.limiter.inflight--; }
      guard();
      try {
        persistPassword(this.file, expected, replacement);
      } catch {
        this.blocked = true;
        for (const {auth: authority} of this.authorities.values()) authority.invalidate();
        throw fault("ADMIN_AUTH_WRITE_FAILED");
      }
      for (const {auth: authority} of this.authorities.values()) authority.invalidate(replacement);
    } finally { this.busy = false; }
  }
}
module.exports = { AdminPassword, SETUP_MIN_PASSWORD_LENGTH };
