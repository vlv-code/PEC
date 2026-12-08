import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { BACKGROUND_TEMPLATE } from "../src/templates/backgroundTemplate.js";
import { renderDashboardHtml } from "../src/views/dashboardView.js";

test("background.js and template implement Omaha auto-update check and reload listener", () => {
  const bgJs = fs.readFileSync("extension/background.js", "utf8");

  // Check BACKGROUND_TEMPLATE
  assert.ok(BACKGROUND_TEMPLATE.includes("chrome.runtime.onUpdateAvailable"), "BACKGROUND_TEMPLATE must listen to onUpdateAvailable");
  assert.ok(BACKGROUND_TEMPLATE.includes("chrome.runtime.reload()"), "BACKGROUND_TEMPLATE must reload when onUpdateAvailable fires");
  assert.ok(BACKGROUND_TEMPLATE.includes("chrome.runtime.requestUpdateCheck"), "BACKGROUND_TEMPLATE must call requestUpdateCheck");
  assert.ok(BACKGROUND_TEMPLATE.includes("checkForExtensionUpdates(true)"), "BACKGROUND_TEMPLATE must check updates on FORCE_SYNC");
  assert.ok(BACKGROUND_TEMPLATE.includes("checkForExtensionUpdates(false)"), "BACKGROUND_TEMPLATE must check updates on startup");

  // Check extension/background.js file
  assert.ok(bgJs.includes("chrome.runtime.onUpdateAvailable"), "extension/background.js must listen to onUpdateAvailable");
  assert.ok(bgJs.includes("chrome.runtime.reload()"), "extension/background.js must reload when onUpdateAvailable fires");
  assert.ok(bgJs.includes("chrome.runtime.requestUpdateCheck"), "extension/background.js must call requestUpdateCheck");
  assert.ok(bgJs.includes("checkForExtensionUpdates(true)"), "extension/background.js must check updates on FORCE_SYNC");
});

test("dashboardView renders modalEditRule with all required form controls", () => {
  const html = renderDashboardHtml({});

  assert.ok(html.includes('id="modalEditRule"'), "modalEditRule must be present in dashboardView");
  assert.ok(html.includes('id="editRuleIndex"'), "editRuleIndex hidden input must be present");
  assert.ok(html.includes('id="editRuleName"'), "editRuleName input must be present");
  assert.ok(html.includes('id="editRulePattern"'), "editRulePattern input must be present");
  assert.ok(html.includes('id="editRuleAction"'), "editRuleAction select must be present");
  assert.ok(html.includes('id="btnSaveEditedRule"'), "btnSaveEditedRule button must be present");
  assert.ok(html.includes('id="btnCancelEditRule"'), "btnCancelEditRule button must be present");
});

test("dashboard client implements rule editing UI and handlers", async () => {
  // PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith
  // public/dashboard.js (removed; history: git show
  // c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js) to the modular
  // source. Static contracts pin core/i18n.ts (dictionary) + tabs/routing.ts
  // (handlers). The behavioral block now drives the REAL routing.ts functions
  // against a mock document: the monolith's new Function extraction cannot run on
  // TS-typed, state-coupled module source, and the shipped bundle mangles these
  // names - importing the source under tsx exercises the actual shipped logic.
  const i18nSrc = fs.readFileSync("src/client/dashboard/core/i18n.ts", "utf8");
  const routingSrc = fs.readFileSync("src/client/dashboard/tabs/routing.ts", "utf8");

  // Check translations
  assert.ok(i18nSrc.includes("titleEditRule: 'Edit Routing Rule'"), "EN dictionary must include titleEditRule");
  assert.ok(i18nSrc.includes("titleEditRule: 'Редактировать правило маршрутизации'"), "RU dictionary must include titleEditRule");

  // Check renderRules has edit button + handlers are defined
  assert.ok(routingSrc.includes("btn-edit-rule"), "renderRules must render .btn-edit-rule");
  assert.ok(routingSrc.includes("openEditRuleModal"), "routing.ts must define openEditRuleModal");
  assert.ok(routingSrc.includes("closeEditRuleModal"), "routing.ts must define closeEditRuleModal");
  assert.ok(routingSrc.includes("saveEditedRule"), "routing.ts must define saveEditedRule");

  // Test functional logic of the real openEditRuleModal / saveEditedRule.
  const domElements: Record<string, any> = {
    modalEditRule: { style: { display: "none" } },
    editRuleIndex: { value: "" },
    editRuleName: { value: "" },
    editRulePattern: { value: "" },
    editRuleAction: { value: "" },
    editRuleError: { style: { display: "none" }, textContent: "" },
    rulesTableBody: { innerHTML: "" },
  };
  const mockDoc: any = {
    getElementById: (id: string) => domElements[id] || { value: "", style: {} },
    addEventListener: () => {},
    createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
    body: { appendChild: () => {} },
  };

  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = mockDoc;
  try {
    const { state } = await import("../src/client/dashboard/core/state.js");
    const { openEditRuleModal, saveEditedRule, setUnsavedRouting } =
      await import("../src/client/dashboard/tabs/routing.js");

    const currentProfile: any = {
      id: "prof_test",
      name: "Test Profile",
      rules: [
        { id: "r1", name: "Old Rule", pattern: "old.example.com", action: "direct", enabled: true, targetType: "wildcard" },
        { id: "r2", name: "Preset Rule", pattern: "preset:ai", action: "proxy", enabled: true, targetType: "preset" },
      ],
    };
    const prevProfile = state.currentProfile;
    const prevLang = state.currentLang;
    state.currentProfile = currentProfile;
    state.currentLang = "ru";
    setUnsavedRouting(false);

    try {
      // 1. Open edit modal for rule index 0
      openEditRuleModal(0);
      assert.equal(domElements.editRuleIndex.value, "0");
      assert.equal(domElements.editRuleName.value, "Old Rule");
      assert.equal(domElements.editRulePattern.value, "old.example.com");
      assert.equal(domElements.editRuleAction.value, "direct");
      assert.equal(domElements.modalEditRule.style.display, "flex");

      // 2. Modify values in DOM
      domElements.editRuleName.value = "Updated Domain Rule";
      domElements.editRulePattern.value = "new.example.com, api.new.com";
      domElements.editRuleAction.value = "proxy";

      // 3. Save edited rule
      saveEditedRule();
      assert.equal(currentProfile.rules[0].name, "Updated Domain Rule");
      assert.equal(currentProfile.rules[0].pattern, "new.example.com, api.new.com");
      assert.equal(currentProfile.rules[0].action, "proxy");
      assert.equal(currentProfile.rules[0].targetType, "wildcard");
      assert.equal(state.hasUnsavedRouting, true, "setUnsavedRouting must mark the profile dirty");
      assert.equal(domElements.modalEditRule.style.display, "none", "modal must be closed after save");
    } finally {
      state.currentProfile = prevProfile;
      state.currentLang = prevLang;
    }
  } finally {
    (globalThis as any).document = prevDoc;
  }
});
