"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict");
test("browser fixture is loopback-only synthetic entrypoint with real staged flow and no password entry", async (t) => {
  const { startFixture } = require("./fixtures/onboarding-browser.cjs");
  const f = await startFixture(0);
  t.after(() => f.stop());
  assert.equal(f.address.address, "127.0.0.1");
  const call = async (route, data) => {
    const r = await fetch(f.origin + route, {
      ...(data
        ? {
            method: "POST",
            headers: {
              Origin: f.origin,
              "Content-Type": "application/json",
              "X-CSRF-Token": "synthetic-fixture-csrf",
            },
            body: JSON.stringify(data),
          }
        : {}),
    });
    return { code: r.status, data: await r.json() };
  };
  assert.equal((await call("/api/status")).data.fixture, true);
  assert.equal(
    (
      await call("/api/session", {
        cookie: JSON.stringify([
          {
            name: "hatch_sess",
            domain: ".muse.ai",
            value: "synthetic-demo-cookie",
          },
        ]),
      })
    ).code,
    200,
  );
  let s = (await call("/api/check", {})).data;
  assert.equal(s.selectedVM, null);
  await call("/api/select-vm", {
    vmId: s.candidates[1].id,
    revision: s.revision,
  });
  await call("/api/check", {});
  s = (await call("/api/finish", {})).data;
  assert.equal(s.finished, true);
  assert.equal(s.paused, true);
  assert.equal(s.mode, "observe");
});
