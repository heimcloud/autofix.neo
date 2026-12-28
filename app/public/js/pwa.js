/* Neo Autofix PWA client: Service Worker registration + Web Push subscription UI. */
(function () {
  function b64UrlToUint8Array(base64Url) {
    const pad = "=".repeat((4 - (base64Url.length % 4)) % 4);
    const b64 = (base64Url + pad).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function registerSw() {
    if (!("serviceWorker" in navigator)) return null;
    try {
      return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    } catch (err) {
      console.warn("[pwa] sw register failed:", err);
      return null;
    }
  }

  const swPromise = registerSw();

  async function initPushPanel() {
    const root = document.querySelector("[data-push-panel]");
    if (!root) return;
    const base = root.getAttribute("data-admin-base") || "/admin";
    const statusEl = root.querySelector("[data-push-status]");
    const enableBtn = root.querySelector("[data-push-enable]");
    const disableBtn = root.querySelector("[data-push-disable]");
    const testBtn = root.querySelector("[data-push-test]");

    const setStatus = (text, tone) => {
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.className = "badge " + (tone || "muted");
    };

    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setStatus("Not supported in this browser (on iOS: Add to Home Screen first)", "warn");
      if (enableBtn) enableBtn.disabled = true;
      return;
    }

    const reg = await swPromise;
    if (!reg) {
      setStatus("Service worker unavailable (HTTPS required)", "err");
      if (enableBtn) enableBtn.disabled = true;
      return;
    }

    const refresh = async () => {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        setStatus("Push enabled on this device", "ok");
        if (enableBtn) enableBtn.hidden = true;
        if (disableBtn) disableBtn.hidden = false;
        if (testBtn) testBtn.disabled = false;
      } else if (Notification.permission === "denied") {
        setStatus("Blocked in browser notification settings", "err");
        if (enableBtn) enableBtn.hidden = false;
        if (disableBtn) disableBtn.hidden = true;
      } else {
        setStatus("Not enabled on this device", "muted");
        if (enableBtn) enableBtn.hidden = false;
        if (disableBtn) disableBtn.hidden = true;
      }
    };

    if (enableBtn) {
      enableBtn.addEventListener("click", async () => {
        enableBtn.disabled = true;
        try {
          const perm = await Notification.requestPermission();
          if (perm !== "granted") {
            setStatus("Permission not granted (" + perm + ")", "warn");
            return;
          }
          const keyRes = await fetch(base + "/api/push/vapid-key", { credentials: "same-origin" });
          const keyData = await keyRes.json();
          if (!keyRes.ok || !keyData.publicKey) throw new Error(keyData.error || "Missing VAPID key");
          const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: b64UrlToUint8Array(keyData.publicKey),
          });
          const label = /iPhone|iPad/i.test(navigator.userAgent)
            ? "iPhone / iPad"
            : /Android/i.test(navigator.userAgent)
              ? "Android"
              : "Desktop browser";
          const saveRes = await fetch(base + "/api/push/subscribe", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ subscription: sub.toJSON(), label }),
          });
          if (!saveRes.ok) throw new Error("Failed to save subscription");
          await refresh();
          window.location.reload();
        } catch (err) {
          setStatus("Error: " + (err && err.message ? err.message : err), "err");
        } finally {
          enableBtn.disabled = false;
        }
      });
    }

    if (disableBtn) {
      disableBtn.addEventListener("click", async () => {
        disableBtn.disabled = true;
        try {
          const sub = await reg.pushManager.getSubscription();
          if (sub) {
            await fetch(base + "/api/push/unsubscribe", {
              method: "POST",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ endpoint: sub.endpoint }),
            });
            await sub.unsubscribe();
          }
          await refresh();
          window.location.reload();
        } catch (err) {
          setStatus("Error: " + (err && err.message ? err.message : err), "err");
        } finally {
          disableBtn.disabled = false;
        }
      });
    }

    if (testBtn) {
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        try {
          const r = await fetch(base + "/api/push/test", { method: "POST", credentials: "same-origin" });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || "Push test failed");
          setStatus("Test sent (" + d.sent + " delivered, " + d.failed + " failed)", d.sent > 0 ? "ok" : "warn");
        } catch (err) {
          setStatus("Test failed: " + (err && err.message ? err.message : err), "err");
        } finally {
          testBtn.disabled = false;
        }
      });
    }

    await refresh();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initPushPanel);
  } else {
    initPushPanel();
  }
})();
