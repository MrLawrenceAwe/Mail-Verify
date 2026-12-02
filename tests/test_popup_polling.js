import {
  makeVerificationCodeMessage,
  makeEmailLinkMessage,
} from "./support/mail_results.js";
import { waitForAsyncCallbacks } from "./support/async_callbacks.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createPopupHarness } from "./support/popup_harness.js";

const verificationCodeMessage = makeVerificationCodeMessage();
const emailLinkMessage = makeEmailLinkMessage();

test("polls whether codes are present or absent", async () => {
  for (const codes of [[verificationCodeMessage], []]) {
    const { timers } = await createPopupHarness({ codes });
    assert.equal(
      timers.length,
      1,
      "keep checking with or without an existing code",
    );
  }
});

test("popup collects pending results quickly without reporting an empty completed scan", async () => {
  const { state, timers, controls } = await createPopupHarness({ codes: [] });
  state.scanPending = true;
  await timers.runNextWithDelay(8000);
  assert.match(controls.status.textContent, /Checking/);
  state.scanPending = false;
  state.fetchCodes = async () => [verificationCodeMessage];
  await timers.runNextWithDelay(1000);
  assert.equal(state.sessionRequests.at(-1).collectOnly, true);
  assert.equal(controls.results.querySelectorAll("button").length, 1);
  await timers.runNextWithDelay(8000);
  assert.equal(state.sessionRequests.at(-1).collectOnly, false);
});

test("a manual popup retry starts a new scan instead of collecting a closed session", async () => {
  const { state, timers, controls } = await createPopupHarness({ codes: [] });
  state.scanPending = true;
  await timers.runNextWithDelay(8000);
  controls.checkCodes.trigger();
  await waitForAsyncCallbacks();
  assert.equal(state.sessionRequests.at(-1).collectOnly, false);
});

test("a slow account does not suppress normal popup scans for healthy accounts", async () => {
  const { state, timers } = await createPopupHarness({ codes: [] });
  state.scanPending = true;
  state.now += 8000;
  await timers.runNextWithDelay(8000);
  state.now += 1000;
  await timers.runNextWithDelay(1000);
  assert.equal(state.sessionRequests.at(-1).collectOnly, true);
  state.now += 7000;
  await timers.runNextWithDelay(1000);
  assert.equal(state.sessionRequests.at(-1).collectOnly, false);
});

test("stops polling after the deadline", async () => {
  const { controls, timers, state } = await createPopupHarness();
  state.now += 120001;
  await timers.takeOldest()();
  assert.equal(timers.length, 0, "stop after the polling deadline");
  assert.equal(
    controls.status.textContent,
    "Automatic checking finished. Check again for newer codes.",
  );
});

test("does not start a scheduled check after the deadline", async () => {
  const { timers, state } = await createPopupHarness();
  let requests = 0;
  state.fetchCodes = async () => {
    requests++;
    return [];
  };
  state.now += 120001;
  await timers.takeOldest()();
  assert.equal(requests, 0);
  assert.ok(state.closes >= 1);
});

test("popup completion retains mail errors and account warnings at either expiry boundary", async () => {
  for (const [control, fetchResults, label] of [
    ["checkCodes", "fetchCodes", "codes"],
    ["checkConfirmationOrSignInLinks", "fetchConfirmationOrSignInLinks", "confirmation or sign-in links"],
    ["checkPasswordResetLinks", "fetchPasswordResetLinks", "password reset links"],
  ]) {
    for (const failed of [false, true]) {
      for (const expiresDuringCheck of [false, true]) {
        const { controls, timers, state } = await createPopupHarness();
        const warning = "other@yahoo.com: Yahoo took too long to respond.";
        state.warnings = failed ? [] : [warning];
        state[fetchResults] = async () => {
          if (expiresDuringCheck) state.now += 120001;
          if (failed) throw Error("Temporary mail error");
          return [control === "checkCodes" ? verificationCodeMessage : emailLinkMessage];
        };
        controls[control].trigger();
        await waitForAsyncCallbacks();
        if (!expiresDuringCheck) {
          state.now += 120001;
          await timers.takeOldest()();
        }
        const issue = failed
          ? "Temporary mail error"
          : `Some accounts could not be checked: ${warning}`;
        assert.equal(
          controls.status.textContent,
          `${issue} Automatic checking finished. Check again for newer ${label}.`,
        );
        assert.equal(timers.length, 0);
        const buttons = controls.results.querySelectorAll("button");
        assert.equal(buttons.length, failed ? 0 : 1);
        if (!failed) assert.equal(buttons[0].disabled, false);
      }
    }
  }
});

test("successful automatic checks clear retained issues before popup completion", async () => {
  for (const failed of [false, true]) {
    const { controls, timers, state } = await createPopupHarness();
    state.warnings = failed ? [] : ["other@yahoo.com: Offline"];
    state.fetchCodes = async () => {
      if (failed) throw Error("Temporary mail error");
      return [verificationCodeMessage];
    };
    controls.checkCodes.trigger();
    await waitForAsyncCallbacks();
    state.warnings = [];
    state.fetchCodes = async () => [verificationCodeMessage];
    state.now += 8000;
    await timers.runNextWithDelay(8000);
    state.now += 120001;
    await timers.takeOldest()();
    assert.equal(
      controls.status.textContent,
      "Automatic checking finished. Check again for newer codes.",
    );
  }
});

test("failed selections after polling finishes retain their specific error", async () => {
  for (const mailType of ["codes", "confirmationOrSignInLinks", "passwordResetLinks"]) {
    for (const expired of [false, true]) {
      const { controls, timers, state } = await createPopupHarness();
      const control =
        mailType === "codes"
          ? controls.checkCodes
          : mailType === "confirmationOrSignInLinks"
            ? controls.checkConfirmationOrSignInLinks
            : controls.checkPasswordResetLinks;
      state.fetchConfirmationOrSignInLinks = async () => [emailLinkMessage];
      state.fetchPasswordResetLinks = async () => [emailLinkMessage];
      control.trigger();
      await waitForAsyncCallbacks();
      state.now += expired ? 600_001 : 120_001;
      await timers.takeOldest()();
      assert.match(controls.status.textContent, /Automatic checking finished/);

      state.failFill = true;
      state.failOpen = true;
      const requestCount = state.sessionRequests.length;
      await controls.results.querySelectorAll("button")[0].trigger();
      assert.equal(
        controls.status.textContent,
        expired
          ? mailType === "codes"
            ? "This code is no longer current. Request a new code."
            : "This link is no longer current. Request a new email."
          : "Tab unavailable",
      );
      assert.equal(timers.length, 0);
      assert.equal(state.sessionRequests.length, requestCount);

      control.trigger();
      await waitForAsyncCallbacks();
      assert.equal(state.sessionRequests.length, requestCount + 1);
      assert.equal(timers.length, 1, "manual checking starts a new window");
    }
  }
});

test("retries temporary mail errors", async () => {
  const { controls, timers, state } = await createPopupHarness();
  state.fetchCodes = async () => {
    state.now += 3000;
    throw Error("Temporary mail error");
  };
  controls.checkCodes.trigger();
  await waitForAsyncCallbacks();
  assert.equal(timers.length, 1, "retry after temporary errors");
  assert.equal([...timers.values()][0].delay, 8000);
  assert.equal(controls.status.textContent, "Temporary mail error");
  assert.equal(controls.results.querySelectorAll("button").length, 0);
});

test("a failed link check clears earlier confirmation links", async () => {
  const { controls, state } = await createPopupHarness();
  state.fetchConfirmationOrSignInLinks = async () => [emailLinkMessage];
  controls.checkConfirmationOrSignInLinks.trigger();
  await waitForAsyncCallbacks();
  assert.equal(controls.results.querySelectorAll("button").length, 1);
  state.fetchConfirmationOrSignInLinks = async () => {
    throw Error("Temporary mail error");
  };
  controls.checkConfirmationOrSignInLinks.trigger();
  await waitForAsyncCallbacks();
  assert.equal(controls.results.querySelectorAll("button").length, 0);
});

test("lets a manual retry supersede a pending check", async () => {
  const { controls, state } = await createPopupHarness();
  const pending = [];
  state.fetchCodes = () => new Promise((resolve) => pending.push(resolve));
  const initial = controls.results.replacements;
  controls.checkCodes.trigger();
  controls.checkCodes.trigger();
  pending[0]([{ ...verificationCodeMessage, code: "111111" }]);
  pending[1]([{ ...verificationCodeMessage, code: "222222" }]);
  await waitForAsyncCallbacks();
  assert.ok(state.closes >= 1, "manual retry interrupts the previous check");
  assert.equal(controls.results.replacements, initial + 1);
  assert.equal(controls.results.children[0].children[0].textContent, "222222");
  assert.equal(controls.checkCodes.disabled, false);
});

test("waits at least two seconds after successful checks without pending scans", async () => {
  for (const [duration, expected] of [
    [3000, 5000],
    [10000, 2000],
  ]) {
    const { controls, timers, state } = await createPopupHarness();
    state.fetchCodes = async () => {
      state.now += duration;
      return [];
    };
    controls.checkCodes.trigger();
    await waitForAsyncCallbacks();
    assert.equal([...timers.values()][0].delay, expected);
  }
});

test("finished link checks name the selected email purpose", async () => {
  for (const [control, label] of [
    ["checkConfirmationOrSignInLinks", "confirmation or sign-in links"],
    ["checkPasswordResetLinks", "password reset links"],
  ]) {
    const { controls, state, timers } = await createPopupHarness();
    controls[control].trigger();
    await waitForAsyncCallbacks();
    state.now += 120001;
    await timers.takeOldest()();
    assert.equal(
      controls.status.textContent,
      `Automatic checking finished. Check again for newer ${label}.`,
    );
  }
});

test("partial account failures keep popup results selectable and clear after recovery", async () => {
  for (const [control, fetchResults] of [
    ["checkCodes", "fetchCodes"],
    ["checkConfirmationOrSignInLinks", "fetchConfirmationOrSignInLinks"],
    ["checkPasswordResetLinks", "fetchPasswordResetLinks"],
  ]) {
    const { controls, state } = await createPopupHarness();
    state[fetchResults] = async () => [
      control === "checkCodes"
        ? makeVerificationCodeMessage()
        : makeEmailLinkMessage({ url: "https://example.com/verify" }),
    ];
    state.warnings = ["other@yahoo.com: Yahoo took too long to respond."];
    controls[control].trigger();
    await waitForAsyncCallbacks();
    const button = controls.results.querySelectorAll("button")[0];
    assert.equal(button.disabled, false);
    assert.equal(
      controls.status.textContent,
      "Some accounts could not be checked: other@yahoo.com: Yahoo took too long to respond.",
    );
    state.warnings = [];
    controls[control].trigger();
    await waitForAsyncCallbacks();
    assert.equal(controls.results.querySelectorAll("button")[0], button);
    assert.doesNotMatch(controls.status.textContent, /could not be checked/);
    await button.trigger();
    if (control === "checkCodes") assert.ok(state.scriptArgs);
    else assert.deepEqual(state.opened, [{ url: "https://example.com/verify" }]);
  }
});
