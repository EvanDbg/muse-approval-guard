"use strict";
const test = require("node:test");
const {isolatedDocument, marker} = require("./multi-070-repair2-fixture.cjs");
for (const [name, raw] of [["literal null", "null"], ["string scalar", JSON.stringify(marker)], ["array", JSON.stringify([marker])]]) {
  test(`repair2: migrated default onboarding ${name} is local; healthy unpaused sibling and authenticated HTTP survive`,
    t => isolatedDocument(t, raw));
}
