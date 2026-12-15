"use strict";
/**
 * Regression test for FolderCheck choose->replace state reset.
 *
 * Defect (Polar 9b5c00773178, item48 C1): choosing "Choose another folder…",
 * typing a valid path, ENTER inspects ok but UI sticks in choose-mode because
 * replace('folderCheck', ...) re-renders the same component instance so
 * mode='choose' state persists. The new folder's decision screen is never shown.
 *
 * Fix: reset mode/input/note/busy when the info prop (or reason) changes.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let ink, React, AppContext, FolderCheck;

const rendered = [];
const show = (tree) => {
  const r = ink.render(tree);
  rendered.push(r);
  return r;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (r) => r.lastFrame() || "";
async function waitFor(r, needle, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const f = frame(r);
    if (f.includes(needle)) return f;
    await sleep(30);
  }
  throw new Error(`timeout waiting for ${JSON.stringify(needle)}\nframe:\n${frame(r)}`);
}
async function press(r, ...keys) {
  for (const k of keys) {
    r.stdin.write(k);
    await sleep(60);
  }
}

test.before(async () => {
  ink = await import("ink-testing-library");
  React = await import("react");
  AppContext = (await import("../tui/context.mjs")).AppContext;
  FolderCheck = (await import("../tui/folder.mjs")).FolderCheck;
});

test.after(() => {
  for (const r of rendered) { try { r.unmount(); } catch { /* already */ } }
});

function makeCtx(overrides = {}) {
  return {
    status: () => "ready",
    folder: null,
    inspectFolder: async () => ({ ok: true, path: "/tmp/other", short: "ClientDocs", documents: 2, broad: null, truncated: false }),
    replace: () => {},
    useFolder: () => {},
    forbidFolder: async () => {},
    ...overrides,
  };
}

function renderFolderCheck(ctx, info, reason = "new") {
  const h = React.createElement;
  return show(h(AppContext.Provider, { value: ctx }, h(FolderCheck, { info, reason })));
}

test("FolderCheck choose-path shows new folder decision after inspect (regression item48 C1)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-fc-"));
  const chosen = path.join(tmp, "ClientDocs");
  fs.mkdirSync(chosen, { recursive: true });
  fs.writeFileSync(path.join(chosen, "memo.txt"), "x");
  fs.writeFileSync(path.join(chosen, "index.md"), "y");

  const h = React.createElement;
  const originalInfo = { path: tmp, short: "work", documents: 3, broad: null, truncated: false };
  let setInfoExternal = null;
  let replaced = null;

  const ctx = makeCtx({
    inspectFolder: async (p) => ({
      ok: true,
      path: p,
      short: "ClientDocs",
      documents: 2,
      broad: null,
      truncated: false,
    }),
    replace: (screen, props) => {
      replaced = { screen, props };
      // Simulate app stack replace: same component instance gets new props.
      if (setInfoExternal) setInfoExternal(props.info);
    },
  });

  function Wrapper() {
    const [info, setInfo] = React.useState(originalInfo);
    const [reason, setReason] = React.useState("new");
    setInfoExternal = (newInfo) => { setInfo(newInfo); setReason("new"); };
    return h(AppContext.Provider, { value: ctx }, h(FolderCheck, { info, reason }));
  }

  const r = show(h(Wrapper));

  // Initial decision screen for original folder.
  await waitFor(r, "OpenLex can read the files in this folder");
  await waitFor(r, "3 documents");
  await waitFor(r, "Choose another folder");

  // Select "Choose another folder…" (3rd option). Menu is numbered.
  await press(r, "3");
  await waitFor(r, "Which folder should OpenLex work in?");

  // Type the chosen path and submit. Synchronise on the field actually
  // showing the typed path, not a fixed sleep: under CI load the 60ms below
  // could elapse before Ink processes the input, and Enter then submits the
  // still-empty field (cleanPath('') returns early, replace() never fires).
  r.stdin.write(chosen);
  await waitFor(r, "ClientDocs");
  await press(r, "\r");

  // The inspect should have triggered replace() with the new folder info.
  const until = Date.now() + 10000;
  while (!replaced && Date.now() < until) await sleep(30);
  assert.ok(replaced, "replace() should be called after inspect");
  assert.equal(replaced.screen, "folderCheck");
  assert.equal(replaced.props.info.short, "ClientDocs");
  assert.equal(replaced.props.info.documents, 2);

  // REGRESSION: after replace updates props on the SAME component instance,
  // the new folder's decision screen must be shown, not the choose field.
  await waitFor(r, "2 documents");
  const f = frame(r);
  assert.match(f, /OpenLex can read the files in this folder/, "should show decision screen");
  assert.match(f, /ClientDocs/, "should show new folder name");
  assert.doesNotMatch(f, /Which folder should OpenLex work in\?/, "must NOT be stuck in choose-mode");
  assert.doesNotMatch(f, /3 documents/, "must NOT show old folder count");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("FolderCheck ESC returns from choose-mode to ask menu (C2 non-regression)", async () => {
  const ctx = makeCtx();
  const info = { path: "/tmp/work", short: "work", documents: 3, broad: null, truncated: false };
  const r = renderFolderCheck(ctx, info, "new");

  await waitFor(r, "Choose another folder");
  await press(r, "3");
  await waitFor(r, "Which folder should OpenLex work in?");

  // ESC should return to ask menu.
  await press(r, "\u001B");
  await waitFor(r, "OK, continue");
  const f = frame(r);
  assert.match(f, /Don't let OpenLex read this folder/);
  assert.match(f, /Choose another folder/);
  assert.doesNotMatch(f, /Which folder should OpenLex work in\?/);
});

test("FolderCheck broad reason shows broad warning (non-regression)", async () => {
  const ctx = makeCtx();
  const info = { path: "/home/user", short: "~", documents: 100, broad: "home", truncated: true };
  const r = renderFolderCheck(ctx, info, "broad");
  await waitFor(r, "whole home folder");
  const f = frame(r);
  assert.match(f, /Don't use a folder/);
  assert.match(f, /Use your whole home folder anyway/);
});
