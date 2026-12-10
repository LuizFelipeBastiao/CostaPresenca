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

test("manterSessaoAoReabrir liga 'Continuar de onde parei' sem apagar as outras preferencias", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { manterSessaoAoReabrir } = await import("../src/browser.js");

  const perfilNovo = fs.mkdtempSync(path.join(os.tmpdir(), "perfil-"));
  assert.equal(manterSessaoAoReabrir(perfilNovo), true);
  const lido = JSON.parse(fs.readFileSync(path.join(perfilNovo, "Default", "Preferences"), "utf8"));
  assert.equal(lido.session.restore_on_startup, 1);
  assert.equal(manterSessaoAoReabrir(perfilNovo), false); // já ligado: não reescreve

  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "perfil-"));
  fs.mkdirSync(path.join(perfil, "Default"));
  fs.writeFileSync(
    path.join(perfil, "Default", "Preferences"),
    JSON.stringify({ intl: { accept_languages: "pt-BR" }, session: { restore_on_startup: 5, startup_urls: ["x"] } })
  );
  assert.equal(manterSessaoAoReabrir(perfil), true);
  const prefs = JSON.parse(fs.readFileSync(path.join(perfil, "Default", "Preferences"), "utf8"));
  assert.equal(prefs.session.restore_on_startup, 1);
  assert.deepEqual(prefs.session.startup_urls, ["x"]);
  assert.equal(prefs.intl.accept_languages, "pt-BR");
});
