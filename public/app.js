/* =====================================================================
   BILAL VIP BOT — Pairing page logic
   ===================================================================== */
(function () {
  "use strict";

  /* ------------------------------- dom -------------------------------- */
  const $ = (id) => document.getElementById(id);

  const phoneInput  = $("phoneInput");
  const phoneShell  = $("phoneShell");
  const pairForm    = $("pairForm");
  const pairBtn     = $("pairBtn");
  const pairBtnLbl  = $("pairBtnLabel");
  const releaseBtn  = $("releaseBtn");
  const alertBox    = $("alertBox");
  const result      = $("result");
  const codeBox     = $("codeBox");
  const codeValue   = $("codeValue");
  const resultPhone = $("resultPhone");
  const toastWrap   = $("toastWrap");

  let busy = false;
  let lastCode = "";

  /* --------------------------- phone input ---------------------------- */
  phoneInput.addEventListener("input", () => {
    const digits = phoneInput.value.replace(/\D/g, "").slice(0, 15);
    phoneInput.value = digits.replace(/^0+/, "");
    phoneShell.classList.remove("is-invalid");
  });

  /* ------------------------------ toast ------------------------------- */
  const ICON_OK =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  const ICON_ERR =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg>';

  function toast(message, type) {
    const el = document.createElement("div");
    el.className = "toast toast--" + (type === "error" ? "error" : "ok");
    el.innerHTML = (type === "error" ? ICON_ERR : ICON_OK) + "<span></span>";
    el.querySelector("span").textContent = message;
    toastWrap.appendChild(el);
    setTimeout(() => {
      el.classList.add("is-out");
      setTimeout(() => el.remove(), 260);
    }, 2600);
  }

  /* ------------------------------ alert ------------------------------- */
  const ICON_WARN =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17.5v.01"/><path d="M10.3 3.9 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>';

  function showAlert(message, type, action) {
    alertBox.innerHTML = "";
    if (!message) return;
    const el = document.createElement("div");
    el.className = "alert alert--" + (type || "error");
    el.innerHTML = ICON_WARN + "<span></span>";
    el.querySelector("span").textContent = message;
    if (action && action.label && typeof action.onClick === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "alert__action";
      btn.textContent = action.label;
      btn.addEventListener("click", () => {
        btn.disabled = true;
        action.onClick();
      });
      el.appendChild(btn);
    }
    alertBox.appendChild(el);
  }

  /* ----------------------------- clipboard ---------------------------- */
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  codeBox.addEventListener("click", async () => {
    if (!lastCode) return;
    const ok = await copyText(lastCode);
    toast(ok ? "Pairing code copied" : "Copy failed — select it manually", ok ? "ok" : "error");
  });

  codeBox.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      codeBox.click();
    }
  });

  /* ------------------------------ submit ------------------------------ */
  function setBusy(state) {
    busy = state;
    pairBtn.disabled = state;
    if (state) {
      pairBtnLbl.innerHTML = '<span class="spinner"></span>';
      pairBtn.style.gap = "10px";
    } else {
      pairBtnLbl.textContent = "Get Pairing Code";
    }
  }

  /* --------------------------- pairing flow --------------------------- */
  async function doPair(full) {
    const res = await fetch("/api/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: full }),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.status) {
      const code = data.code || "";
      const msg = data.message || "Pairing code generate nahi ho saka. Dobara try karein.";
      const blocked =
        code === "NUMBER_TAKEN" ||
        code === "NUMBER_CONNECTED" ||
        /already assigned|already connected|already linked/i.test(msg);

      if (blocked) {
        showAlert(msg, "error", {
          label: "Purana pairing delete karke dobara try karein",
          onClick: () => releaseAndRetry(full),
        });
      } else {
        showAlert(msg, "error");
      }
      return;
    }

    lastCode = data.code || data.pairingCode || "";
    codeValue.textContent = lastCode;
    resultPhone.textContent = "+" + (data.phone || full);
    result.hidden = false;
    result.scrollIntoView({ behavior: "smooth", block: "nearest" });
    toast("Pairing code ready", "ok");
  }

  async function releaseAndRetry(full) {
    if (busy) return;
    setBusy(true);
    result.hidden = true;
    showAlert("Purana pairing delete ho raha hai…", "info");

    try {
      const res = await fetch("/api/pair/release", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: full }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.status) {
        showAlert(data.message || "Purana pairing delete nahi ho saka.", "error");
        return;
      }

      toast("Purana pairing delete ho gaya", "ok");
      showAlert("Purana pairing delete ho gaya. Naya code ban raha hai…", "info");
      await doPair(full);
    } catch (err) {
      showAlert("Network error — connection check karein aur dobara try karein.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function releaseOnly(full) {
    if (busy) return;
    if (!full || full.length < 8 || full.length > 15) {
      showAlert("Pehle country code ke sath valid WhatsApp number likhein.", "error");
      phoneInput.focus();
      return;
    }
    if (!window.confirm("+" + full + " ki purani pairing delete karni hai?")) return;

    setBusy(true);
    releaseBtn.disabled = true;
    result.hidden = true;
    showAlert("Purani pairing delete ho rahi hai…", "info");
    try {
      const res = await fetch("/api/pair/release", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: full }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.status) {
        showAlert(data.message || "Purani pairing delete nahi ho saki.", "error");
        return;
      }
      showAlert("Purani pairing delete ho gayi. Ab Get Pairing Code press karein.", "info");
      toast("Pairing delete ho gayi", "ok");
    } catch (_) {
      showAlert("Network error — connection check karein aur dobara try karein.", "error");
    } finally {
      releaseBtn.disabled = false;
      setBusy(false);
    }
  }

  pairForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;

    showAlert("");
    phoneShell.classList.remove("is-invalid");

    const full = phoneInput.value.replace(/\D/g, "");

    if (!full) {
      phoneShell.classList.add("is-invalid");
      showAlert("Apna WhatsApp number likhein.", "error");
      phoneInput.focus();
      return;
    }
    if (full.length < 8 || full.length > 15) {
      phoneShell.classList.add("is-invalid");
      showAlert("Number country code ke sath likhein — jaise 923001234567 (8 se 15 digits).", "error");
      phoneInput.focus();
      return;
    }

    setBusy(true);
    result.hidden = true;

    try {
      await doPair(full);
    } catch (err) {
      showAlert("Network error — connection check karein aur dobara try karein.", "error");
    } finally {
      setBusy(false);
    }
  });

  releaseBtn.addEventListener("click", () => {
    releaseOnly(phoneInput.value.replace(/\D/g, ""));
  });

  /* --------------------------- boot: branding ------------------------- */
  document.getElementById("year").textContent = new Date().getFullYear();

  (async function loadMeta() {
    try {
      const res = await fetch("/api/public-config", { headers: { Accept: "application/json" } });
      if (!res.ok) return;
      const cfg = await res.json();

      if (cfg && cfg.freeMode === false) {
        const badge = document.getElementById("statusBadge");
        badge.className = "badge badge--warn";
        badge.innerHTML = '<span class="badge__dot"></span> Free mode off';
      }

      const c = cfg && cfg.community;
      if (c) {
        const links = document.getElementById("communityLinks");
        if (links) {
          const urls = [c.telegramChannel, c.whatsappChannel, c.ownerContact];
          Array.from(links.children).forEach((a, i) => {
            const url = urls[i];
            if (url) {
              a.href = url;
              a.style.display = "";
            } else {
              a.style.display = "none";
            }
          });
        }
      }
    } catch (_) {
      /* silent — branding is optional */
    }
  })();
})();
