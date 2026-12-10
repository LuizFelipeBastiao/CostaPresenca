import test from "node:test";
import assert from "node:assert/strict";
import { erroNavegadorAusente, ordemNavegadores, semTela } from "../src/browser.js";

test("ordemNavegadores: auto comeca pelo ultimo que funcionou", () => {
  assert.deepEqual(ordemNavegadores(undefined, null), ["msedge", "chrome", "chromium"]);
  assert.deepEqual(ordemNavegadores("auto", "chromium"), ["chromium", "msedge", "chrome"]);
  assert.deepEqual(ordemNavegadores("", "lixo"), ["msedge", "chrome", "chromium"]);
});

test("ordemNavegadores: NAVEGADOR fixo ou em lista", () => {
  assert.deepEqual(ordemNavegadores("chrome", "msedge"), ["chrome"]);
  assert.deepEqual(ordemNavegadores("Edge, chromium", null), ["msedge", "chromium"]);
  assert.throws(() => ordemNavegadores("firefox", null), /NAVEGADOR inv/);
});

test("erroNavegadorAusente separa navegador ausente de outros erros", () => {
  assert.equal(erroNavegadorAusente(new Error("Chromium distribution 'msedge' is not found at /opt/microsoft/msedge/msedge")), true);
  assert.equal(erroNavegadorAusente(new Error("browserType.launchPersistentContext: Executable doesn't exist at /x")), true);
  assert.equal(erroNavegadorAusente(new Error("The profile appears to be in use by another process")), false);
});

test("semTela so vale no Linux sem DISPLAY", () => {
  assert.equal(semTela({}, "linux"), true);
  assert.equal(semTela({ DISPLAY: ":0" }, "linux"), false);
  assert.equal(semTela({ NAVEGADOR_DISPLAY: ":10" }, "linux"), false);
  assert.equal(semTela({}, "win32"), false);
});
