import "./helpers/setup.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { setupDashboardDom } from "./helpers/dashboardDom.js";

const dashboardMinJsPath = path.resolve("public/dashboard.min.js");
const dashboardCssPath = path.resolve("public/dashboard.css");

test("D-DIALOG-01: public/dashboard.min.js exports pecConfirm/pecPrompt and spreads them onto window", () => {
  const js = fs.readFileSync(dashboardMinJsPath, "utf8");
  // PRE-REFACTOR-STABILIZATION (b): the legacy monolith public/dashboard.js was
  // removed (history stays reachable via
  // git show c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js).
  // esbuild --minify mangles function names, so the literal `window.pecConfirm
  // = pecConfirm` form survives as the module export map (pecConfirm:()=>X)
  // that index.ts spreads onto window via Object.assign(window, {...notify}).
  // D-DIALOG-04 proves the runtime window exposure behaviorally through the
  // same shipped bundle, so the structural check stays equivalent, not weaker.
  assert.match(js, /pecConfirm:\(\)=>[A-Za-z_$][\w$]*/);
  assert.match(js, /pecPrompt:\(\)=>[A-Za-z_$][\w$]*/);
  assert.ok(js.includes("Object.assign(window"), "the bundle must spread module namespaces onto window");
});

test("D-DIALOG-02: public/dashboard.min.js contains no unmediated alert(), confirm(), prompt() calls", () => {
  const js = fs.readFileSync(dashboardMinJsPath, "utf8");
  // PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith to the
  // shipped bundle. No comment-stripping pass: esbuild strips comments during
  // build:ui, and a `//...` strip on a minified single-line bundle would eat
  // the code after the first URL string literal. The invocation regex itself
  // is unchanged (same matching strength as the legacy assertion).
  const invocationRegex = /(?:^|[^\w$.])(window\.)?(alert|confirm|prompt)\s*\(/g;
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = invocationRegex.exec(js)) !== null) {
    matches.push(m[0].trim());
  }

  assert.deepEqual(
    matches,
    [],
    `Found unmediated browser dialog calls in dashboard.min.js: ${matches.join(", ")}`
  );
});

test("D-DIALOG-03: public/dashboard.css defines .pec-dialog styles and theme/layout adapters", () => {
  const css = fs.readFileSync(dashboardCssPath, "utf8");
  assert.ok(css.includes(".pec-dialog"), "dashboard.css must define .pec-dialog");
  assert.ok(css.includes(".pec-dialog::backdrop") || css.includes(".pec-dialog:backdrop"), "dashboard.css must define backdrop styling");
  assert.ok(css.includes('data-layout="terminal"') && css.includes(".pec-dialog"), "terminal layout must style .pec-dialog (radius 0)");
  assert.ok(css.includes('data-layout="console"') && css.includes(".pec-dialog"), "console layout must style .pec-dialog");
});

test("D-DIALOG-04: pecConfirm and pecPrompt create <dialog id='pecModalDialog'> with ARIA and resolve correctly", async () => {
  const env = setupDashboardDom({ autoEval: true });
  try {
    const win = env.window;
    assert.equal(typeof win.pecConfirm, "function", "window.pecConfirm must be a function");
    assert.equal(typeof win.pecPrompt, "function", "window.pecPrompt must be a function");

    // 1. Test pecConfirm - Confirm action
    const confirmPromise = win.pecConfirm("Are you sure you want to test?", {
      title: "Test Confirm",
      isDanger: true,
      confirmText: "Yes, proceed",
      cancelText: "No, cancel",
    });

    const dialog = env.document.getElementById("pecModalDialog") as HTMLElement;
    assert.ok(dialog, "<dialog id='pecModalDialog'> must be created in the DOM");
    assert.equal(dialog.getAttribute("role"), "dialog");
    assert.equal(dialog.getAttribute("aria-modal"), "true");

    const titleEl = env.document.getElementById("pecDialogTitle");
    assert.ok(titleEl && titleEl.textContent?.includes("Test Confirm"), "Title must be set");

    const messageEl = env.document.getElementById("pecDialogMessage");
    assert.ok(messageEl && messageEl.textContent?.includes("Are you sure you want to test?"), "Message must be set");

    const confirmBtn = env.document.getElementById("pecDialogConfirmBtn") as HTMLButtonElement;
    assert.ok(confirmBtn && confirmBtn.classList.contains("btn-danger"), "Confirm button must have btn-danger for isDanger");
    assert.equal(confirmBtn.textContent, "Yes, proceed");

    const cancelBtn = env.document.getElementById("pecDialogCancelBtn") as HTMLButtonElement;
    assert.equal(cancelBtn.textContent, "No, cancel");

    // Click confirm
    confirmBtn.click();
    const confirmResult = await confirmPromise;
    assert.equal(confirmResult, true, "Confirm click must resolve to true");

    // 2. Test pecConfirm - Cancel action
    const cancelPromise = win.pecConfirm("Another question?");
    const cancelBtn2 = env.document.getElementById("pecDialogCancelBtn") as HTMLButtonElement;
    cancelBtn2.click();
    const cancelResult = await cancelPromise;
    assert.equal(cancelResult, false, "Cancel click must resolve to false");

    // 3. Test pecConfirm - Escape key
    const escapePromise = win.pecConfirm("Escape question?");
    const escEvent = new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    dialog.dispatchEvent(escEvent);
    const escapeResult = await escapePromise;
    assert.equal(escapeResult, false, "Escape must resolve to false");

    // 4. Test pecPrompt - Input submit
    const promptPromise = win.pecPrompt("Please input profile name:", "Default Profile", {
      title: "New Profile",
      placeholder: "Profile name...",
    });
    const promptInput = env.document.getElementById("pecDialogInput") as HTMLInputElement;
    assert.ok(promptInput, "Prompt input must exist");
    assert.equal(promptInput.value, "Default Profile", "Prompt input must have defaultValue");

    promptInput.value = "Updated Profile";
    const promptConfirmBtn = env.document.getElementById("pecDialogConfirmBtn") as HTMLButtonElement;
    promptConfirmBtn.click();
    const promptResult = await promptPromise;
    assert.equal(promptResult, "Updated Profile", "Prompt confirm must resolve to input value");

    // 5. Test pecPrompt - Cancel action
    const promptCancelPromise = win.pecPrompt("Prompt cancel test:", "Initial");
    const promptCancelBtn = env.document.getElementById("pecDialogCancelBtn") as HTMLButtonElement;
    promptCancelBtn.click();
    const promptCancelResult = await promptCancelPromise;
    assert.equal(promptCancelResult, null, "Prompt cancel must resolve to null");
  } finally {
    env.teardown();
  }
});
