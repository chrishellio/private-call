import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnostics } from "../public/diagnostics.mjs";

test("diagnostics are capped, downloadable, and tolerate unavailable storage", async t => {
  let data;
  let unavailable = false;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() {
        if (unavailable) throw new Error("storage is blocked");
        return data;
      },
      setItem(key, value) { data = value; },
    },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete globalThis.localStorage;
  });

  const button = {};
  const record = createDiagnostics(button);
  assert.equal(button.hidden, true);
  assert.doesNotThrow(button.onclick);
  data = "invalid JSON";
  assert.doesNotThrow(() => record("ignored"));

  data = JSON.stringify(Array.from({ length: 1000 }, (_, index) => ({ index })));
  record("online");
  assert.equal(button.hidden, false);
  assert.equal(JSON.parse(data).length, 1000);
  assert.equal(JSON.parse(data)[0].index, 1);
  assert.equal(JSON.parse(data).at(-1).event, "online");

  const link = { click: t.mock.fn() };
  const doc = { createElement: () => link };
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  t.after(() => { delete globalThis.document; });
  let blob;
  t.mock.method(URL, "createObjectURL", value => { blob = value; return "blob:test"; });
  const revoke = t.mock.method(URL, "revokeObjectURL", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  button.onclick();
  assert.equal(link.download, "video-call-diagnostics.json");
  assert.equal(link.href, "blob:test");
  assert.equal(link.click.mock.callCount(), 1);
  assert.equal(await blob.text(), data);
  t.mock.timers.tick(1000);
  assert.equal(revoke.mock.calls[0].arguments[0], "blob:test");

  unavailable = true;
  assert.doesNotThrow(() => createDiagnostics({}));
  assert.doesNotThrow(button.onclick);
});
