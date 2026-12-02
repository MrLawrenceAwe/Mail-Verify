import { makeEmailLinkMessage } from "./mail_results.js";
import { waitForAsyncCallbacks } from "./async_callbacks.js";
import assert from "node:assert/strict";
import { detectEmailLinkStep } from "../../extension/inline/email-link-step.js";
import { startEmailLinkCard } from "../../extension/inline/email-link-card-controller.js";
import { createMockInlineRuntime } from "./mock_inline_runtime.js";
import { createTimerQueue } from "./timer_queue.js";

const emailLinkMessage = makeEmailLinkMessage({ receivedAt: 10_000 });

export const stepMutation = () => [
  {
    type: "characterData",
    target: { nodeType: 3, textContent: "Check your email" },
  },
];

export function createEmailLinkCardHarness(
  panel = null,
  mailType = "confirmationOrSignInLinks",
  modal = null,
) {
  const timers = createTimerQueue(),
    events = {},
    windowEvents = {};
  const state = {
    now: 10000,
    detected: true,
    mockStep: { panel: {}, recipientKey: "[]" },
    panel,
    modal,
    hasDetectedCodeField: false,
    requests: 0,
    collectionModes: [],
    stepReads: 0,
    views: [],
    respond: async () => ({
      ok: true,
      [mailType]: [emailLinkMessage],
      scanPending: false,
    }),
  };
  state.mailType = mailType;
  const document = {
    hidden: false,
    documentElement: { append(host) { host.parentNode = this; } },
    querySelector: (selector) => (selector === "dialog:modal" ? state.modal : {}),
    addEventListener(name, fn) {
      events[name] = fn;
    },
  };
  const location = { href: "https://example.com/verify" };
  startEmailLinkCard({
    environment: {
      document,
      location,
      window: {
        addEventListener(name, fn) {
          windowEvents[name] = fn;
        },
      },
      chrome: {
        runtime: createMockInlineRuntime(async (mailType, collectOnly) => {
          assert.equal(mailType, state.mailType);
          state.collectionModes.push(collectOnly);
          state.requests++;
          return state.respond();
        }),
      },
      Date: { now: () => state.now },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      MutationObserver: class {
        constructor(fn) {
          state.mutate = fn;
        }
        observe() {}
      },
    },
    detectStep: () => {
      state.stepReads++;
      return state.detected
        ? state.panel
          ? detectEmailLinkStep({ querySelectorAll: () => [state.panel] })
          : { ...state.mockStep, mailType: state.mailType }
        : null;
    },
    hasDetectedCodeField: () => state.hasDetectedCodeField,
    createView(_document, callbacks) {
      const attributes = new Map();
      const view = {
        callbacks,
        removed: false,
        links: [],
        host: {
          style: {},
          hasAttribute: (name) => attributes.has(name),
          setAttribute: (name, value) => attributes.set(name, value),
          removeAttribute: (name) => attributes.delete(name),
          showPopover() { this.inTopLayer = true; },
          hidePopover() { this.inTopLayer = false; },
          remove() {
            view.removed = true;
          },
          contains() {
            return false;
          },
        },
        setStatus(text) {
          view.status = text;
        },
        renderLinks(items) {
          view.links = items;
        },
      };
      state.views.push(view);
      return view;
    },
  });
  async function run(delay) {
    await timers.runNextWithDelay(delay);
    await waitForAsyncCallbacks();
  }
  return { state, document, location, events, windowEvents, run, timers };
}
