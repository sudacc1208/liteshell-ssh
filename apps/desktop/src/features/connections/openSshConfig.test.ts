import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOpenSshConfig } from "./openSshConfig.ts";

test("accepts optional whitespace around equals", () => {
  for (const separator of [" ", "=", " =", "= ", " = "]) {
    const result = parseOpenSshConfig(`Host${separator}demo\n HostName${separator}example.org\n Port${separator}2222`);
    assert.equal(result.hosts[0]?.hostname, "example.org");
    assert.equal(result.hosts[0]?.port, 2222);
  }
});

test("does not expand escaped hostname tokens twice", () => {
  const result = parseOpenSshConfig("Host demo\n HostName %%h.example.org");
  assert.equal(result.hosts[0]?.hostname, "%h.example.org");
  assert.equal(result.hosts[0]?.requiresManualReview, false);
});

test("rejects non-decimal and out-of-range ports", () => {
  for (const port of ["0x16", "2.2e1", "0", "65536", "22.5"]) {
    assert.equal(parseOpenSshConfig(`Host demo\n Port ${port}`).hosts.length, 0);
  }
});

test("preserves first matching value and excludes negated hosts", () => {
  const result = parseOpenSshConfig("Host demo\n Port 2222\nHost * !demo\n User other\nHost *\n Port 22");
  assert.equal(result.hosts[0]?.port, 2222);
  assert.equal(result.hosts[0]?.username, "");
});
