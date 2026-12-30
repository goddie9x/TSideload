// TSideload GUI. i18n via ./i18n/{en,vi}.json, backend via Tauri `invoke`.
// Install flow: pick IPA (dialog plugin) -> Apple ID login (+2FA dialog,
// mediated by backend events + the `twofa_answer` command) -> sign & install.
// The password is cleared from the DOM on submit and never logged.
(function () {
  "use strict";

  var strings = {};
  var lang = localStorage.getItem("tsideload-lang") || "en";
  var devicesCache = [];
  var certsCache = [];
  var lastStage = null;   // {stage, detail} — re-rendered on language change
  var lastPairing = null; // {ok, error?} — outcome of the pairing push, re-rendered on language change
  var lastMethod = "apple_id"; // signing method used by the running install
  var twofaPrompt = null; // last 2FA prompt DTO — re-rendered on language change
  var appVersion = null;  // from Tauri getVersion(); null outside the app
  var updateState = null; // last update-check outcome — re-rendered on language change

  function $(id) { return document.getElementById(id); }

  function t(path, vars) {
    var parts = path.split(".");
    var cur = strings;
    for (var i = 0; i < parts.length; i++) {
      cur = cur && cur[parts[i]];
    }
    var s = typeof cur === "string" ? cur : path;
    if (vars) {
      Object.keys(vars).forEach(function (k) {
        s = s.split("{" + k + "}").join(String(vars[k]));
      });
    }
    return s;
  }

  function applyI18n() {
    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-ph]").forEach(function (el) {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph")));
    });
    document.documentElement.lang = lang;
    renderDeviceOptions();
    renderCertOptions();
    renderStage();
    renderPairing();
    renderVersion();
    renderUpdate();
    if (twofaPrompt) renderTwofa();
  }

  function loadLang(next) {
    lang = next;
    localStorage.setItem("tsideload-lang", lang);
    fetch("i18n/" + lang + ".json")
      .then(function (r) { return r.json(); })
      .then(function (j) { strings = j; applyI18n(); })
      .catch(function () { /* keep previous strings */ });
  }

  function tauriCore() { return (window.__TAURI__ && window.__TAURI__.core) || null; }
  function tauriEvent() {
    var g = window.__TAURI__;
    return (g && g.event && typeof g.event.listen === "function") ? g.event : null;
  }
  function isTauri() { return !!tauriCore(); }

  function setMsg(text, cls) {
    var el = $("install_msg");
    el.textContent = text || "";
    el.className = cls || "hint";
  }

  // ---- devices ----

  function refreshDevices() {
    var list = $("devices"), count = $("devcount");
    if (!isTauri()) {
      devicesCache = [];
      list.innerHTML = "";
      count.textContent = "Preview mode (no Tauri backend).";
      renderDeviceOptions();
      return;
    }
    tauriCore().invoke("list_devices").then(function (devices) {
      devicesCache = devices || [];
      list.innerHTML = "";
      devicesCache.forEach(function (d) {
        var li = document.createElement("li");
        li.textContent = d.udid + "  (" + d.connection_type + ")";
        list.appendChild(li);
      });
      if (!devicesCache.length) {
        var li = document.createElement("li");
        li.textContent = t("devices.empty");
        list.appendChild(li);
      }
      count.textContent = t("devices.count", { n: devicesCache.length });
      renderDeviceOptions();
    }).catch(function (e) {
      count.textContent = t("install.error", { msg: String(e) });
    });
  }

  function renderDeviceOptions() {
    var sel = $("target_device");
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = "";
    var first = document.createElement("option");
    first.value = "";
    first.textContent = t("install.first_device");
    sel.appendChild(first);
    devicesCache.forEach(function (d) {
      var o = document.createElement("option");
      o.value = d.udid;
      o.textContent = d.udid + " (" + d.connection_type + ")";
      sel.appendChild(o);
    });
    var stillThere = cur === "" || devicesCache.some(function (d) { return d.udid === cur; });
    sel.value = stillThere ? cur : "";
  }

  // ---- imported certificates ----

  function onMethodChange() {
    var useCert = $("sign_method").value === "cert";
    $("cert_wrap").hidden = !useCert;
    $("appleid_wrap").hidden = useCert;
    if (useCert) refreshCerts();
  }

  function refreshCerts() {
    var sel = $("cert_name");
    if (!isTauri()) { certsCache = []; renderCertOptions(); return; }
    tauriCore().invoke("list_certs").then(function (certs) {
      certsCache = certs || [];
      renderCertOptions();
    }).catch(function (e) {
      certsCache = [];
      renderCertOptions();
      setMsg(t("install.error", { msg: String(e) }), "err");
    });
  }

  function renderCertOptions() {
    var sel = $("cert_name");
    if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = "";
    if (!certsCache.length) {
      var o = document.createElement("option");
      o.value = "";
      o.textContent = t("certs.none");
      sel.appendChild(o);
      return;
    }
    certsCache.forEach(function (c) {
      var o = document.createElement("option");
      o.value = c.name;
      o.textContent = c.name + " — " + c.profile_name + " (exp " + c.expires_rfc3339.slice(0, 10) + ")";
      sel.appendChild(o);
    });
    var stillThere = certsCache.some(function (c) { return c.name === cur; });
    sel.value = stillThere ? cur : certsCache[0].name;
  }

  // ---- install ----

  function onBrowse() {
    var core = tauriCore();
    if (!core) { setMsg(t("install.no_dialog"), "err"); return; }
    // tauri-plugin-dialog v2 command; the capability + plugin init live in
    // src-tauri. Works without the npm package via the core invoke bridge.
    core.invoke("plugin:dialog|open", {
      options: { filters: [{ name: "IPA", extensions: ["ipa"] }], multiple: false }
    }).then(function (path) {
      if (Array.isArray(path)) path = path[0] || "";
      if (path) {
        $("ipa_path").value = path;
        setMsg("", "hint");
      }
    }).catch(function (e) {
      setMsg(t("install.error", { msg: String(e) }), "err");
    });
  }

  function onInstall() {
    var core = tauriCore(), ev = tauriEvent();
    if (!core) { setMsg(t("install.no_dialog"), "err"); return; }
    if (!ev) { setMsg(t("install.no_backend"), "err"); return; }
    var ipa = $("ipa_path").value.trim();
    if (!ipa) { setMsg(t("install.no_ipa"), "err"); return; }
    var req;
    if ($("sign_method").value === "cert") {
      var certName = $("cert_name").value;
      var p12El = $("p12_password");
      var p12pw = p12El.value;
      p12El.value = ""; // never keep the password in the DOM
      if (!certName) { setMsg(t("install.no_cert"), "err"); return; }
      lastMethod = "cert";
      req = {
        apple_id: "", password: "",
        ipa_path: ipa,
        udid: $("target_device").value || null,
        increased_memory_limit: $("mem_limit").checked,
        cert_name: certName,
        p12_password: p12pw
      };
    } else {
      var appleId = $("apple_id").value.trim();
      var pwEl = $("apple_password");
      var password = pwEl.value;
      pwEl.value = ""; // never keep the password in the DOM
      if (!appleId || !password) { setMsg(t("install.no_credentials"), "err"); return; }
      lastMethod = "apple_id";
      req = {
        apple_id: appleId, password: password,
        ipa_path: ipa,
        udid: $("target_device").value || null,
        increased_memory_limit: $("mem_limit").checked,
        cert_name: null,
        p12_password: null
      };
    }

    var btn = $("do_install");
    btn.disabled = true;
    setMsg("", "hint");
    lastStage = null;
    lastPairing = null;
    renderStage();
    renderPairing();

    // Single struct arg: Tauri matches it by parameter name (`req`).
    core.invoke("install_ipa", { req: req }).catch(function (e) {
      // The backend already emitted an "error" stage on the normal path;
      // this only fires for failures before any stage was emitted.
      if (!lastStage || lastStage.stage !== "error") {
        renderStage({ stage: "error", detail: String((e && e.message) || e) });
      }
    }).finally(function () {
      btn.disabled = false;
    });
  }

  function renderStage(stage) {
    if (stage) lastStage = stage;
    var el = $("progress");
    var s = stage || lastStage;
    if (!s) { el.hidden = true; return; }
    if (s.stage === "pairing_pushed") {
      lastPairing = { ok: true };
      renderPairing();
      return;
    }
    if (s.stage === "pairing_failed") {
      lastPairing = { ok: false, error: s.detail || "" };
      renderPairing();
      return;
    }
    if (s.stage === "done" || s.stage === "done_cert") {
      el.hidden = true;
      setMsg(t(lastMethod === "cert" ? "install.success_cert" : "install.success"), "ok");
      renderPairing();
      return;
    }
    if (s.stage === "error") {
      el.hidden = true;
      setMsg(t("install.error", { msg: s.detail || "" }), "err");
      return;
    }
    el.hidden = false;
    setMsg("", "hint");
    if (s.stage === "login") el.textContent = t("install.stage_login", { id: s.detail || "" });
    else if (s.stage === "signing") el.textContent = t("install.stage_signing");
  }

  // ---- pairing file ----
  // After a successful install the backend pushes the pairing file to the
  // phone and reports the outcome as pairing_pushed / pairing_failed stages.
  // The box below lets the user retry the push or export the file (save
  // dialog) without reinstalling — and without a terminal.

  function selectedUdid() {
    var v = $("target_device").value;
    return v ? v : null;
  }

  function setPairingMsg(text, cls) {
    var el = $("pairing_msg");
    el.textContent = text || "";
    el.className = cls || "hint";
  }

  function renderPairing() {
    var box = $("pairing_box");
    if (!box) return;
    if (!lastPairing) { box.hidden = true; return; }
    box.hidden = false;
    var st = $("pairing_status");
    if (lastPairing.ok) {
      st.textContent = t("pairing.pushed");
      st.className = "ok";
    } else {
      st.textContent = t("pairing.push_failed", { msg: lastPairing.error || "" });
      st.className = "err";
    }
  }

  function onPushPairing() {
    var core = tauriCore();
    if (!core) { setPairingMsg(t("install.no_dialog"), "err"); return; }
    var btn = $("push_pairing");
    btn.disabled = true;
    setPairingMsg(t("pairing.pushing"), "hint");
    core.invoke("push_pairing", { udid: selectedUdid() }).then(function () {
      lastPairing = { ok: true };
      renderPairing();
      setPairingMsg("", "hint");
    }).catch(function (e) {
      lastPairing = { ok: false, error: String((e && e.message) || e) };
      renderPairing();
      setPairingMsg("", "hint");
    }).finally(function () { btn.disabled = false; });
  }

  function onExportPairing() {
    var core = tauriCore();
    if (!core) { setPairingMsg(t("install.no_dialog"), "err"); return; }
    var btn = $("export_pairing");
    btn.disabled = true;
    setPairingMsg(t("pairing.exporting"), "hint");
    core.invoke("export_pairing", { udid: selectedUdid() }).then(function (path) {
      setPairingMsg(t("pairing.exported", { path: path }), "ok");
    }).catch(function (e) {
      var msg = String((e && e.message) || e);
      // Cancelling the save dialog is not an error.
      setPairingMsg(msg === "save cancelled" ? "" : t("pairing.export_failed", { msg: msg }), msg === "save cancelled" ? "hint" : "err");
    }).finally(function () { btn.disabled = false; });
  }

  // ---- version & updates ----
  // The version comes from Tauri (tauri.conf.json) — the single source of
  // truth; never hardcode it here. Updates are distributed as GitHub
  // Releases tagged desktop-vX.Y.Z on the public repo (no Store listing).

  var RELEASES_API = "https://api.github.com/repos/goddie9x/TSideload/releases?per_page=30";

  function loadAppVersion() {
    var app = window.__TAURI__ && window.__TAURI__.app;
    if (!app || typeof app.getVersion !== "function") { renderVersion(); return; }
    app.getVersion().then(function (v) {
      appVersion = typeof v === "string" && v ? v : null;
      renderVersion();
    }).catch(function () { appVersion = null; renderVersion(); });
  }

  function renderVersion() {
    var header = $("app_version");
    if (header) {
      header.hidden = !appVersion;
      header.textContent = appVersion ? "v" + appVersion : "";
    }
    var about = $("about_version");
    if (about) about.textContent = appVersion || t("update.version_unknown");
  }

  function renderUpdate() {
    var msg = $("update_msg"), btn = $("open_release"), url = $("update_url");
    if (!msg || !btn || !url) return;
    var s = updateState;
    btn.hidden = true;
    url.hidden = true;
    if (!s) { msg.textContent = ""; msg.className = "hint"; return; }
    if (s.kind === "checking") {
      msg.textContent = t("update.checking");
      msg.className = "hint";
    } else if (s.kind === "up_to_date") {
      msg.textContent = t("update.up_to_date", { version: s.version });
      msg.className = "ok";
    } else if (s.kind === "available" || s.kind === "latest_found") {
      msg.textContent = t(s.kind === "available" ? "update.available" : "update.latest_found",
        { version: s.version });
      msg.className = s.openFailed ? "err" : "ok";
      if (s.openFailed) msg.textContent += " " + t("update.open_failed");
      btn.hidden = !s.url;
      url.hidden = !s.url;
      url.textContent = s.url || "";
    } else if (s.kind === "error") {
      msg.textContent = t(s.key, s.vars || {});
      msg.className = "err";
    }
  }

  function onCheckUpdate() {
    var btn = $("check_update");
    btn.disabled = true;
    updateState = { kind: "checking" };
    renderUpdate();

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 15000) : null;

    fetch(RELEASES_API, {
      headers: { "Accept": "application/vnd.github+json" },
      cache: "no-store",
      signal: controller ? controller.signal : undefined
    }).then(function (r) {
      if (r.status === 403 || r.status === 429) {
        updateState = { kind: "error", key: "update.error_rate_limit" };
        renderUpdate();
        return null;
      }
      if (!r.ok) {
        updateState = { kind: "error", key: "update.error_http", vars: { status: r.status } };
        renderUpdate();
        return null;
      }
      return r.json();
    }).then(function (releases) {
      if (!releases) return;
      var result = window.TSideloadUpdate.evaluateUpdate(appVersion, releases);
      if (result.status === "no_release") {
        updateState = { kind: "error", key: "update.error_no_release" };
      } else if (result.status === "update_available") {
        updateState = { kind: "available", version: result.latest.version, url: result.latest.url };
      } else if (result.status === "unknown_current") {
        updateState = { kind: "latest_found", version: result.latest.version, url: result.latest.url };
      } else {
        updateState = { kind: "up_to_date", version: result.latest.version };
      }
      renderUpdate();
    }).catch(function () {
      // Network failure, timeout/abort, or malformed JSON.
      updateState = { kind: "error", key: "update.error_network" };
      renderUpdate();
    }).finally(function () {
      if (timer) clearTimeout(timer);
      btn.disabled = false;
    });
  }

  function onOpenRelease() {
    if (!updateState || !updateState.url) return;
    var core = tauriCore();
    var fail = function () {
      updateState.openFailed = true;
      renderUpdate();
    };
    if (!core) { fail(); return; }
    // tauri-plugin-opener command; capability + plugin init live in src-tauri.
    core.invoke("plugin:opener|open_url", { url: updateState.url }).catch(fail);
  }

  // ---- 2FA dialog ----
  // Same contract as the `tsd` CLI: when the prompt has `unknown` set, code
  // entry is refused upstream — only method selection / abort are offered.

  function onTwofaPrompt(e) {
    twofaPrompt = e.payload || {};
    renderTwofa();
    $("twofa_modal").hidden = false;
    if (!twofaPrompt.unknown) {
      var code = $("twofa_code");
      if (code) code.focus();
    }
  }

  function renderTwofa() {
    var p = twofaPrompt;
    if (!p) return;
    var errEl = $("twofa_error");
    errEl.hidden = !p.last_error;
    errEl.textContent = p.last_error || "";
    $("twofa_desc").textContent = p.unknown ? t("auth.twofa_unknown") : t("auth.twofa_prompt");

    $("twofa_code_wrap").hidden = !!p.unknown;
    $("twofa_resend").hidden = !!p.unknown;
    $("twofa_devices").hidden = !(p.unknown || p.sms);

    var smsWrap = $("twofa_sms_wrap");
    smsWrap.hidden = !p.sms;
    if (p.sms) {
      var sel = $("twofa_sms_number");
      sel.innerHTML = "";
      (p.numbers || []).forEach(function (n) {
        var o = document.createElement("option");
        o.value = n.id;
        o.textContent = n.number;
        sel.appendChild(o);
      });
    }
  }

  function answerTwofa(dto) {
    $("twofa_modal").hidden = true;
    twofaPrompt = null;
    var codeEl = $("twofa_code");
    if (codeEl) codeEl.value = "";
    var core = tauriCore();
    if (!core) return;
    // Internally-tagged enum on the backend: {kind:"code",code}, {kind:"resend"},
    // {kind:"send_to_devices"}, {kind:"send_sms",number_id}, {kind:"abort"}.
    core.invoke("twofa_answer", { answer: dto }).catch(function (e) {
      setMsg(t("install.error", { msg: String(e) }), "err");
    });
  }

  function subscribeEvents() {
    var ev = tauriEvent();
    if (!ev) return;
    ev.listen("tsideload://install-stage", function (e) { renderStage(e.payload); });
    ev.listen("tsideload://twofa-prompt", onTwofaPrompt);
  }

  // ---- init ----

  $("lang").value = lang;
  $("lang").addEventListener("change", function (e) { loadLang(e.target.value); });
  $("refresh").addEventListener("click", refreshDevices);
  $("browse").addEventListener("click", onBrowse);
  $("do_install").addEventListener("click", onInstall);
  $("push_pairing").addEventListener("click", onPushPairing);
  $("export_pairing").addEventListener("click", onExportPairing);
  $("check_update").addEventListener("click", onCheckUpdate);
  $("open_release").addEventListener("click", onOpenRelease);
  $("sign_method").addEventListener("change", onMethodChange);
  $("twofa_submit").addEventListener("click", function () {
    answerTwofa({ kind: "code", code: $("twofa_code").value.trim() });
  });
  $("twofa_resend").addEventListener("click", function () { answerTwofa({ kind: "resend" }); });
  $("twofa_devices").addEventListener("click", function () { answerTwofa({ kind: "send_to_devices" }); });
  $("twofa_sms").addEventListener("click", function () {
    answerTwofa({ kind: "send_sms", number_id: parseInt($("twofa_sms_number").value, 10) || 0 });
  });
  $("twofa_abort").addEventListener("click", function () { answerTwofa({ kind: "abort" }); });

  onMethodChange();
  loadLang(lang);
  loadAppVersion();
  subscribeEvents();
  // Re-apply device list after strings load.
  setTimeout(refreshDevices, 300);
})();
