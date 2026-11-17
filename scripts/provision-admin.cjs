"use strict";
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { hashPassword } = require("../src/admin-auth.cjs");
async function main(args = process.argv.slice(2)) {
  process.umask(0o077);
  if (
    args.length !== 4 ||
    args[0] !== "--auth-file" ||
    args[2] !== "--password-file"
  )
    throw new Error("USAGE");
  const authFile = args[1],
    passwordFile = args[3],
    project = fs.realpathSync(path.join(__dirname, ".."));
  if (
    !path.isAbsolute(authFile) ||
    !path.isAbsolute(passwordFile) ||
    authFile === passwordFile
  )
    throw new Error("PATH");
  const passwordParent = fs.realpathSync(path.dirname(passwordFile));
  if (
    passwordParent === project ||
    passwordParent.startsWith(project + path.sep)
  )
    throw new Error("PRIVATE_OUTPUT_REQUIRED");
  if (fs.existsSync(authFile) || fs.existsSync(passwordFile))
    throw new Error("EXISTS");
  const password = crypto.randomBytes(32).toString("base64url");
  const material = await hashPassword(password);
  let wrotePassword = false;
  try {
    const fd = fs.openSync(passwordFile, "wx", 0o600);
    try {
      fs.writeFileSync(fd, password + "\n");
      fs.fsyncSync(fd);
      wrotePassword = true;
    } finally {
      fs.closeSync(fd);
    }
    const hashfd = fs.openSync(authFile, "wx", 0o600);
    try {
      fs.writeFileSync(hashfd, JSON.stringify(material) + "\n");
      fs.fsyncSync(hashfd);
    } finally {
      fs.closeSync(hashfd);
    }
  } catch (e) {
    if (wrotePassword) fs.unlinkSync(passwordFile);
    throw e;
  }
  // Password deliberately never printed, passed in argv/env, or included in errors.
  console.log(
    "Admin hash and private password file created. Retrieve the password locally via SSH/SFTP; never paste into chat.",
  );
}
if (require.main === module)
  main().catch(() => {
    console.error(
      "Provision failed: use new absolute output paths and a private password directory outside the project; never overwrite existing credentials.",
    );
    process.exitCode = 1;
  });
module.exports = { main };
