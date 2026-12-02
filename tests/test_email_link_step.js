import test from "node:test";
import assert from "node:assert/strict";
import { detectEmailLinkStep } from "../extension/inline/email-link-step.js";

function detectedMailType(text) {
  const panel = { innerText: text, getClientRects: () => [{}], checkVisibility: () => true };
  return detectEmailLinkStep({ querySelectorAll: () => [panel] })?.mailType;
}

test("detects Outlier's delivered sign-in link automatically and tracks its recipient", () => {
  const panel = {
    innerText: "Welcome to Outlier\nCompetitive pay, delivered weekly\nSet your own schedule\nImprove pre-release AI models using your existing knowledge and expertise\nTo continue, click the link sent to preview@yahoo.com\nNot seeing the email? Please wait\nand if it doesn't arrive, Send Again.\nBack",
    getClientRects: () => [{}], checkVisibility: () => true,
  };
  const document = { querySelectorAll: () => [], body: panel };
  const first = detectEmailLinkStep(document);
  assert.equal(first?.mailType, "confirmationOrSignInLinks");
  assert.deepEqual(JSON.parse(first.recipientKey), ["preview@yahoo.com"]);
  panel.innerText = panel.innerText.replace("Please wait", "Please wait 15 seconds");
  assert.deepEqual(detectEmailLinkStep(document), first);
  panel.innerText = panel.innerText.replace("preview@yahoo.com", "another@yahoo.com");
  assert.notEqual(detectEmailLinkStep(document).recipientKey, first.recipientKey);
});

test("generic delivered links require an email destination and completed delivery", () => {
  for (const text of [
    "Click the link sent to your email address",
    "Follow the link we sent to your inbox",
    "Open the link that was sent to preview@example.com",
  ]) assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  for (const text of [
    "Click the link sent to your phone",
    "Click the link sent to you by SMS",
    "Click the link sent to our support team",
    "Click the link we will send to preview@example.com",
    "Click the link sent to preview@example.com for our newsletter",
  ]) assert.equal(detectedMailType(text), undefined, text);
  assert.equal(detectedMailType("Click the link sent to your email to reset your password"), "passwordResetLinks");
});

test("rendered panel text limits apply before classifying either link purpose", () => {
  for (const [prompt, mailType] of [
    ["Check your email", "confirmationOrSignInLinks"],
    ["Reset your password. Check your email", "passwordResetLinks"],
  ]) {
    const atLimit = `${prompt}\n${" ".repeat(2500 - prompt.length - 2)}x`;
    assert.equal(atLimit.length, 2500);
    assert.equal(detectedMailType(atLimit), mailType);
    assert.equal(detectedMailType(`  ${atLimit}\n`), mailType);
    assert.equal(detectedMailType(`${atLimit}x`), undefined);
  }
});

test("classifies confirmation prompts without treating resets, newsletters or long pages as confirmation", () => {
  for (const text of ["Check your inbox", "We've sent a verification email", "Follow the link in your email to confirm your account"])
    assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  for (const text of ["Reset your password. Check your email", "Check your email for our newsletter", "Welcome to our website", "x".repeat(2501) + " Check your email"])
    assert.notEqual(detectedMailType(text), "confirmationOrSignInLinks", text);
});

test("detects KeenFace's delivered verification-link instruction and tracks its recipient", () => {
  const panel = {
    innerText: "Sign in\nOpen Studio, your API keys and your balance.\nVerify your email\nUse the verification link sent to your email address\npreview@yahoo.com\nDidn't receive a link? Resend (17)\nHave an access code? Sign in with code",
    getClientRects: () => [{}], checkVisibility: () => true,
  };
  const document = { querySelectorAll: () => [panel] };
  const first = detectEmailLinkStep(document);
  assert.equal(first?.mailType, "confirmationOrSignInLinks");
  assert.deepEqual(JSON.parse(first.recipientKey), ["preview@yahoo.com"]);
  panel.innerText = panel.innerText.replace("Resend (17)", "Resend (16)");
  assert.deepEqual(detectEmailLinkStep(document), first);
  panel.innerText = panel.innerText.replace("preview@yahoo.com", "another@yahoo.com");
  assert.notEqual(detectEmailLinkStep(document).recipientKey, first.recipientKey);
});

test("a verification link must already be sent to email to qualify as a waiting instruction", () => {
  for (const text of [
    "Use the verification link sent to your email address",
    "Use the confirmation link we sent to your inbox",
    "Follow the activation link that was sent to your email",
  ]) assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  for (const text of [
    "Verify your email. Request a verification link",
    "Send a verification link to your email address",
    "A verification link sent by SMS",
    "Verification link sent to your email for our newsletter",
  ]) assert.equal(detectedMailType(text), undefined, text);
});

test("large panels are rejected before layout and rendered-text extraction", () => {
  const panel = {
    nodeType: 1,
    get innerText() { assert.fail("must not extract a large panel's rendered text"); },
    getClientRects() { assert.fail("must not request layout for a large panel"); },
  };
  panel.firstChild = { nodeType: 3, data: "x".repeat(10001), parentNode: panel };
  assert.equal(detectEmailLinkStep({ querySelectorAll: () => [panel] }), null);
});

test("panel traversal stops at its node budget and still checks a later short panel", () => {
  let inspected = 0;
  const large = {
    nodeType: 1,
    get innerText() { assert.fail("must not read oversized panels"); },
    getClientRects() { assert.fail("must not lay out oversized panels"); },
  };
  let previous;
  for (let index = 0; index < 2000; index++) {
    const node = { nodeType: 1, parentNode: large,
      get firstChild() { inspected++; return null; } };
    if (previous) previous.nextSibling = node;
    else large.firstChild = node;
    previous = node;
  }
  const small = { nodeType: 1, innerText: "Check your email", getClientRects: () => [{}], checkVisibility: () => true };
  assert.equal(detectEmailLinkStep({ querySelectorAll: () => [large, small] }).mailType, "confirmationOrSignInLinks");
  assert.ok(inspected < 500);
});

test("large body fallback is bounded, while hidden templates do not reject a short panel", () => {
  const body = { nodeType: 1, firstChild: { nodeType: 3, data: "x".repeat(10001) } };
  assert.equal(detectEmailLinkStep({ querySelectorAll: () => [], body }), null);
  const panel = { nodeType: 1, innerText: "Reset your password. Check your email",
    getClientRects: () => [{}], checkVisibility: () => true };
  const template = { nodeType: 1, tagName: "TEMPLATE", parentNode: panel,
    get firstChild() { assert.fail("must not traverse template content"); } };
  panel.firstChild = template;
  template.nextSibling = { nodeType: 3, data: panel.innerText, parentNode: panel };
  assert.equal(detectEmailLinkStep({ querySelectorAll: () => [panel] }).mailType, "passwordResetLinks");
});

test("distinguishes replacement confirmation panels with identical text", () => {
  const panel = () => ({ innerText: "Check your email", getClientRects: () => [{}], checkVisibility: () => true });
  let current = panel();
  const document = { querySelectorAll: () => [current] };
  const first = detectEmailLinkStep(document);
  assert.deepEqual(detectEmailLinkStep(document), first);
  current = panel();
  assert.notEqual(detectEmailLinkStep(document).panel, first.panel);
});

test("countdown changes keep the same confirmation step", () => {
  const panel = { innerText: "Check your email. Resend in 30 seconds", getClientRects: () => [{}], checkVisibility: () => true };
  const document = { querySelectorAll: () => [panel] };
  const first = detectEmailLinkStep(document);
  panel.innerText = "Check your email. Resend in 29 seconds";
  assert.deepEqual(detectEmailLinkStep(document), first);
});

test("status messages and unrelated contact addresses retain the email request identity", () => {
  for (const prompt of ["Check your email", "Reset your password. Check your email"]) {
    const panel = { innerText: `${prompt}\nWe sent a link to preview@yahoo.com.`,
      getClientRects: () => [{}], checkVisibility: () => true };
    const document = { querySelectorAll: () => [panel] };
    const first = detectEmailLinkStep(document);
    panel.innerText += '\nConnection restored.\nContact support@example.test for help. Email help@example.test.';
    assert.deepEqual(detectEmailLinkStep(document), first);
    panel.innerText = panel.innerText.replace('preview@yahoo.com', 'another@yahoo.com');
    assert.notEqual(detectEmailLinkStep(document).recipientKey, first.recipientKey);
  }
});

test("an active native modal takes precedence over background waiting panels", () => {
  const modal = { querySelectorAll: () => [], innerText: 'Password reset. Check your email.',
    getClientRects: () => [{}], checkVisibility: () => true };
  const background = { innerText: 'Check your email',
    getClientRects: () => [{}], checkVisibility: () => true };
  assert.equal(detectEmailLinkStep({ querySelector: () => modal,
    querySelectorAll: () => [background] }).mailType, 'passwordResetLinks');
});

test("the active stacked modal determines link purpose instead of the first dialog", () => {
  const panel = text => ({ querySelectorAll: () => [], innerText: text,
    getClientRects: () => [{}], checkVisibility: () => true });
  const inactive = panel('Check your email for a confirmation link.');
  const active = panel('Password reset. Check your email.');
  const document = { activeElement: { closest: () => active }, querySelector: () => inactive };
  const step = detectEmailLinkStep(document);
  assert.equal(step.panel, active);
  assert.equal(step.mailType, 'passwordResetLinks');
});

test("detects reset email waiting screens while excluding request and new-password forms", () => {
  for (const text of ["Reset your password. Check your inbox", "Password reset link sent to your email", "We sent a link to reset your password", "Follow the link in your email to change your password"])
    assert.equal(detectedMailType(text), "passwordResetLinks", text);
  for (const text of ["Forgot password? Enter your email", "Choose a new password", "Check your email", "Reset password newsletter. Check your email", "x".repeat(2501)])
    assert.notEqual(detectedMailType(text), "passwordResetLinks", text);
});

test("reset intent must belong to the email instruction or its heading", () => {
  for (const innerText of [
    "Check your email. Sign in. Forgot password?",
    "Check your email. Contact support. Reset password",
  ]) assert.notEqual(detectedMailType(innerText), "passwordResetLinks", innerText);
  for (const innerText of [
    "Forgot password? Check your inbox for the reset link",
    "Check your email for a password reset link. Sign in",
    "We sent you a link to reset your password. Sign in",
  ]) assert.equal(detectedMailType(innerText), "passwordResetLinks", innerText);
});

test("line-separated navigation still cannot select reset mail type", () => {
  for (const text of [
    "Check your email\nForgot password?",
    "Check your email\nSign in\nReset password",
    "Check your email to confirm your account\nForgot password?",
  ]) {
    assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  }
});

test("step detection reads each visible panel once and returns its purpose separately", () => {
  let reads = 0;
  let text = "Reset your password. Check your email.";
  const panel = {
    get innerText() { reads++; return text; },
    getClientRects: () => [{}], checkVisibility: () => true,
  };
  const step = detectEmailLinkStep({ querySelectorAll: () => [panel] });
  assert.equal(reads, 1);
  assert.equal(step.mailType, "passwordResetLinks");
  text = "Confirm your account. Check your email.";
  const confirmationStep = detectEmailLinkStep({ querySelectorAll: () => [panel] });
  assert.equal(reads, 2);
  assert.equal(confirmationStep.panel, step.panel);
  assert.equal(confirmationStep.recipientKey, step.recipientKey);
  assert.equal(confirmationStep.mailType, "confirmationOrSignInLinks");
});

test("unrelated password navigation cannot override explicit confirmation instructions", () => {
  for (const text of [
    "Check your email to confirm your account. Sign in. Forgot password?",
    "Check your inbox to verify your email. Forgot password?",
    "We sent an activation email. Sign in. Forgot password?",
  ]) {
    assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  }
});

test("line-separated headings and continuation lines retain reset intent", () => {
  for (const text of [
    "Forgot password?\nCheck your inbox\nSign in",
    "Check your email\nWe have sent you a link to\nreset your password",
    "Check your inbox\nWe sent you a\nlink to\nreset your\npassword",
    "Check your email\nWe sent you a link\nto reset your password",
  ]) {
    assert.equal(detectedMailType(text), "passwordResetLinks", text);
  }
});

test("a waiting form inside main owns the link step instead of the outer region", () => {
  const form = { innerText: "Check your email.", getClientRects: () => [{}], checkVisibility: () => true };
  const main = { ...form, contains: node => node === form };
  const other = { ...form, innerText: "Phone verification" };
  const step = detectEmailLinkStep({ querySelectorAll: () => [main, form, other] });
  assert.equal(step.panel, form);
});

test("a form inside the active modal owns its resend controls", () => {
  const form = { innerText: "Reset your password. Check your email.", getClientRects: () => [{}], checkVisibility: () => true };
  const modal = { ...form, querySelectorAll: () => [form], contains: node => node === form };
  const step = detectEmailLinkStep({ querySelector: () => modal });
  assert.equal(step.panel, form);
  assert.equal(step.mailType, "passwordResetLinks");
});

test("detects Workday's sent-email notice beside sign-in and password navigation", () => {
  const notice = "An email has been sent to you. Please verify your account.";
  const resendNotice = "An email has been sent to you.\nStill can't sign in? Be sure to check your spam folder, your account may need verification\nResend Account Verification";
  for (const text of [notice, resendNotice, `Sign In\n${notice}\nEmail Address\nPassword\nSign In\nCreate Account\nForgot your password?`]) {
    assert.equal(detectedMailType(text), "confirmationOrSignInLinks", text);
  }
  for (const text of [
    "An email has been sent to you.",
    "Please verify your account.",
    "An email will be sent to you. Please verify your account.",
    "An email has been sent to you. Please reset your password.",
  ]) assert.notEqual(detectedMailType(text), "confirmationOrSignInLinks", text);
});
