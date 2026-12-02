import {
  MAIL_PRESENTATION,
  formatSenderLabel,
  formatReceivedAt,
} from "../shared/mail-presentation.js";
import { appendEmailLinkDetails } from "../shared/email-link-details.js";

export function createPopupView(
  document,
  { onRemoveAccount, onFillCode, onUseLink, onCheckMail, onSaveAccount },
) {
  const getElement = (id) => document.getElementById(id);
  const checkButtonMailTypes = [
    ["checkCodes", "codes"],
    ["checkConfirmationOrSignInLinks", "confirmationOrSignInLinks"],
    ["checkPasswordResetLinks", "passwordResetLinks"],
  ];
  let renderedResultsKey;

  function setStatus(text, error = false) {
    getElement("status").textContent = text;
    getElement("status").classList.toggle("error", error);
  }

  function showAccountSetup() {
    getElement("accountSetup").hidden = false;
    getElement("email").focus();
  }

  function showCompanionSetup() {
    getElement("companionSetup").hidden = false;
  }

  function setMailType(mailType) {
    getElement("codeContext").hidden = mailType !== "codes";
    getElement("linkGuidance").hidden = mailType === "codes";
    getElement("linkGuidance").textContent =
      MAIL_PRESENTATION[mailType].guidance || "";
  }

  function setCodeTargetPage(targetTab) {
    getElement("codeTarget").hidden = !targetTab;
    getElement("targetPage").textContent = targetTab
      ? new URL(targetTab.url).hostname
      : "";
    getElement("codePageHelp").hidden = !!targetTab;
  }

  function readCredentialsAndClearPassword() {
    const email = getElement("email").value;
    const password = getElement("password").value;
    getElement("password").value = "";
    return { email, password };
  }

  function clearAccountEmail() {
    getElement("email").value = "";
  }

  function setControlsDisabled({ accountAndCheckDisabled, resultsDisabled }) {
    getElement("saveAccountSubmit").disabled = accountAndCheckDisabled;
    getElement("showAccountSetup").disabled = accountAndCheckDisabled;
    for (const [id] of checkButtonMailTypes)
      getElement(id).disabled = accountAndCheckDisabled;
    for (const button of getElement("accounts").querySelectorAll("button"))
      button.disabled = accountAndCheckDisabled;
    for (const button of getElement("results").querySelectorAll("button"))
      button.disabled = resultsDisabled;
  }

  function resetResultLabels(mailType) {
    const { actionLabel } = MAIL_PRESENTATION[mailType];
    for (const button of getElement("results").querySelectorAll("button"))
      button.textContent = actionLabel;
  }

  function markCodeFilled(button) {
    button.textContent = "Filled";
  }

  function markLinkOpened(button) {
    button.textContent = "Opened";
  }

  function renderAccounts(accounts) {
    getElement("accountSetup").hidden = accounts.length > 0;
    getElement("companionSetup").hidden = true;
    getElement("connectedAccountsPanel").hidden = accounts.length === 0;
    getElement("accounts").replaceChildren();
    for (const email of accounts) {
      const row = document.createElement("div");
      row.className = "account";
      const label = document.createElement("span");
      label.textContent = email;
      const remove = document.createElement("button");
      remove.className = "button-secondary button-compact";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${email}`);
      remove.addEventListener("click", () => onRemoveAccount(email));
      row.append(label, remove);
      getElement("accounts").append(row);
    }
  }

  function clearResults() {
    getElement("results").replaceChildren();
    renderedResultsKey = undefined;
  }

  function appendCodeDetails(card, item) {
    for (const [tag, className, value] of [
      ["div", "code", item.code],
      ["p", "account-email", item.accountEmail],
      ["p", "result-detail", formatSenderLabel(item.sender)],
      ["p", "subject", item.subject],
      ["p", "result-detail", formatReceivedAt(item.receivedAt)],
    ]) {
      const element = document.createElement(tag);
      element.className = className;
      element.textContent = value;
      card.append(element);
    }
  }

  function renderResults(items, mailType) {
    const key = mailType + ":" + JSON.stringify(items);
    if (key === renderedResultsKey) return;
    renderedResultsKey = key;
    const results = getElement("results");
    results.replaceChildren();
    const isCode = mailType === "codes";
    const onSelect = isCode ? onFillCode : onUseLink;
    const { actionLabel } = MAIL_PRESENTATION[mailType];
    for (const item of items) {
      const card = document.createElement("article");
      card.className = "card";
      if (isCode) appendCodeDetails(card, item);
      else appendEmailLinkDetails(document, card, item, "result-detail");
      const button = document.createElement("button");
      button.textContent = actionLabel;
      button.addEventListener("click", () => onSelect(item, button));
      card.append(button);
      results.append(card);
    }
  }

  for (const [id, mailType] of checkButtonMailTypes)
    getElement(id).addEventListener("click", () => onCheckMail(mailType));
  getElement("accountForm").addEventListener("submit", (event) => {
    event.preventDefault();
    return onSaveAccount();
  });
  getElement("showAccountSetup").addEventListener("click", showAccountSetup);

  return {
    setStatus,
    showAccountSetup,
    showCompanionSetup,
    setMailType,
    setCodeTargetPage,
    readCredentialsAndClearPassword,
    clearAccountEmail,
    setControlsDisabled,
    resetResultLabels,
    markCodeFilled,
    markLinkOpened,
    renderAccounts,
    clearResults,
    renderResults,
  };
}
