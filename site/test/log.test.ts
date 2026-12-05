import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBody, logEvent, scrub } from "../src/lib/log";

test("logging is off without a destination: nothing is sent", () => {
  assert.equal(logEvent("view"), false);
});

test("an event carries the name, path, a few fields and the day, never anything that identifies a visitor", () => {
  const b = JSON.parse(eventBody("wallet_error", "/vault/manage/", {
    via: "MyNearWallet", why: "alice.near rejected; 0x1234567890abcdef1234 and 8wpeCZi5C5TaGSaGuD7aXW29mFhdGta1bB83hWZe66dH, mail bob@example.com",
    wallet: "alice.near", account_id: "x", address: "y", key: "z", userId: "q",
  }, new Date("2026-12-05T03:58:12Z")));
  assert.deepEqual(Object.keys(b), ["e", "p", "d", "day"]);
  assert.equal(b.day, "2026-12-05", "no time finer than the day");
  assert.deepEqual(Object.keys(b.d), ["via", "why"], "fields named like an id, wallet, account, address or key are dropped");
  assert.equal(b.d.why, "<account> rejected; <hex> and <key>, mail <email>");
  assert.equal(eventBody("page_error", "/", { why: "x".repeat(500) }, new Date()).length < 300, true, "text is cut short");
});

test("scrub leaves ordinary words and short numbers alone", () => {
  assert.equal(scrub("Failed: Smart contract panicked: trade_cap 0.25"), "Failed: Smart contract panicked: trade_cap 0.25");
  assert.equal(scrub("sledgit.testnet"), "<account>");
});
