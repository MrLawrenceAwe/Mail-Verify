import test from "node:test";
import assert from "node:assert/strict";
import { requestInlineCheck } from "../extension/inline/inline-client.js";
import { createPreviewInlineRuntime } from "./support/mock_inline_runtime.js";

function runtime() {
  let message, disconnect, sent, closed = false;
  return {
    connect({ name }) {
      assert.equal(name, "mail-verify-inline");
      return {
        onMessage: { addListener(fn) { message = fn; } },
        onDisconnect: { addListener(fn) { disconnect = fn; } },
        postMessage(value) { sent = value; },
        disconnect() { closed = true; },
      };
    },
    respond(value) { message(value); },
    drop() { disconnect(); },
    get sent() { return sent; },
    get closed() { return closed; },
  };
}

test("inline check keeps its port open until the response arrives", async () => {
  const chromeRuntime = runtime();
  const pending = requestInlineCheck(chromeRuntime, "codes");
  assert.deepEqual(chromeRuntime.sent, { mailType: "codes", collectOnly: false });
  assert.equal(chromeRuntime.closed, false);
  chromeRuntime.respond({ ok: true, codes: [] });
  assert.deepEqual(await pending, { ok: true, codes: [] });
  assert.equal(chromeRuntime.closed, true);
});

test("collection requests preserve their mode and pending scan status", async () => {
  const chromeRuntime = runtime();
  const pending = requestInlineCheck(chromeRuntime, "confirmationOrSignInLinks", true);
  assert.deepEqual(chromeRuntime.sent, { mailType: "confirmationOrSignInLinks", collectOnly: true });
  chromeRuntime.respond({ ok: true, confirmationOrSignInLinks: [], scanPending: true });
  assert.equal((await pending).scanPending, true);
});

test("preview checks return the current item only for the expected mail type", async () => {
  let item = { uid: 1 };
  const chromeRuntime = createPreviewInlineRuntime("passwordResetLinks", () => item);
  assert.deepEqual(await requestInlineCheck(chromeRuntime, "passwordResetLinks"), {
    ok: true,
    passwordResetLinks: [item],
    scanPending: false,
  });
  await assert.rejects(requestInlineCheck(chromeRuntime, "codes"), {
    message: "Preview expected passwordResetLinks but received codes.",
  });
  item = { uid: 2 };
  const response = await requestInlineCheck(chromeRuntime, "passwordResetLinks");
  assert.deepEqual(response.passwordResetLinks, [item]);
});

test("inline check rejects failed responses and closes the port", async () => {
  for (const [response, message] of [
    [{ ok: false, error: "Connect Yahoo Mail first." }, "Connect Yahoo Mail first."],
    [undefined, "Could not check your inboxes."],
  ]) {
    const chromeRuntime = runtime();
    const pending = requestInlineCheck(chromeRuntime, "codes");
    chromeRuntime.respond(response);
    await assert.rejects(pending, { message });
    assert.equal(chromeRuntime.closed, true);
  }
});

test("inline check reports a disconnected service worker", async () => {
  const chromeRuntime = runtime();
  const pending = requestInlineCheck(chromeRuntime, "confirmationOrSignInLinks");
  chromeRuntime.drop();
  await assert.rejects(pending, /disconnected.*Reload the extension.*refresh this page/);
});
