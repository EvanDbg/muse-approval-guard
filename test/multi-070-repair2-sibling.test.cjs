"use strict";
const test = require("node:test");
const {isolatedDocument, marker} = require("./multi-070-repair2-fixture.cjs");
for (const [name, raw] of [["literal null", "null"], ["number scalar", "17"], ["array", JSON.stringify([marker])]]) {
  test(`repair2: nondefault onboarding ${name} is local; healthy unpaused sibling and authenticated HTTP survive`,
    t => isolatedDocument(t, raw, true));
}
