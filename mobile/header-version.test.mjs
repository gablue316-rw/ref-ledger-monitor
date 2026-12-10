import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../web/admin.js", import.meta.url), "utf8");
const code = source.slice(source.indexOf("  async function monitorRelease()"), source.indexOf("  let users = []"));
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");

function header(platform, release) {
  const about = {hidden: false};
  const version = {hidden: true};
  const nodes = {shellAbout: about, monitorVersion: version, "rl-about-open": {}};
  const calls = [];
  vm.runInNewContext(code, {
    $: (id) => nodes[id],
    window: platform ? {Capacitor: {getPlatform: () => platform}} : {},
    request: async (path) => {
      calls.push(path);
      return release();
    },
  });
  return {about, version, calls};
}

test("Android displays the running Monitor release under the administration heading", async () => {
  assert.match(html, /Ref Ledger \/ Administration<\/div>\s*<div[^>]+id="monitorVersion"[^>]*hidden/);
  const {about, version, calls} = header("android", () => ({version: " v1.2.3 "}));
  assert.equal(about.hidden, true);
  assert.equal(version.hidden, false);
  await new Promise(setImmediate);
  assert.equal(version.textContent, "Version: v1.2.3");
  assert.deepEqual(calls, ["api/about"]);
});

test("Android reports an unavailable version when the request fails", async () => {
  const {version} = header("android", () => { throw Error("Offline"); });
  await new Promise(setImmediate);
  assert.equal(version.textContent, "Version unavailable");
});

test("the browser retains About and does not load the release on page entry", () => {
  const {about, version, calls} = header(undefined, () => ({version: "unused"}));
  assert.equal(about.hidden, false);
  assert.equal(typeof about.onclick, "function");
  assert.equal(version.hidden, true);
  assert.deepEqual(calls, []);
});
