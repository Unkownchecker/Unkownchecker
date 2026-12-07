// ---- Local network discovery ----
// Browsers can't do real mDNS/Bonjour lookups from a web page, so "auto-
// discover" here means: try the address that worked last time, and if that
// fails, probe the local /24 subnet for something answering on the LAN
// Print port. Works well on typical flat home/office Wi-Fi; won't find the
// server across VLANs, guest networks with client isolation, or unusually
// large subnets.

const PORT = 3000;
const LOCAL_IP_KEY = "lanprint_server_ip";
const MODE_KEY = "lanprint_mode"; // 'local' | 'remote'
const RELAY_URL_KEY = "lanprint_relay_url";
const RELAY_ID_KEY = "lanprint_relay_id";
const RELAY_SECRET_KEY = "lanprint_relay_secret";

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

async function pingLocal(ip) {
  const base = `http://${ip}:${PORT}`;
  const res = await withTimeout(fetch(base + "/api/ping", { cache: "no-store" }), 1200);
  if (!res.ok) throw new Error("bad response");
  const data = await res.json();
  if (!data.ok) throw new Error("not a LAN Print server");
  return base;
}

function getOwnLocalIP() {
  return new Promise((resolve) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.createDataChannel("");
      pc.onicecandidate = (e) => {
        if (!e.candidate) return;
        const match = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(e.candidate.candidate);
        if (match) { resolve(match[1]); pc.close(); }
      };
      pc.createOffer().then((offer) => pc.setLocalDescription(offer));
      setTimeout(() => resolve(null), 1500);
    } catch { resolve(null); }
  });
}

async function scanSubnet(onProgress) {
  const myIp = await getOwnLocalIP();
  if (!myIp) return null;
  const prefix = myIp.split(".").slice(0, 3).join(".");
  const candidates = Array.from({ length: 254 }, (_, i) => `${prefix}.${i + 1}`);

  const concurrency = 40;
  let index = 0, found = null, scanned = 0;

  async function worker() {
    while (index < candidates.length && !found) {
      const ip = candidates[index++];
      try { found = await pingLocal(ip); } catch { /* not it */ }
      scanned++;
      onProgress && onProgress(scanned, candidates.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return found;
}

async function discoverLocalServer(onStatus) {
  const params = new URLSearchParams(location.search);
  const fromQr = params.get("ip");
  if (fromQr) {
    try {
      const base = await pingLocal(fromQr);
      localStorage.setItem(LOCAL_IP_KEY, fromQr);
      history.replaceState({}, "", location.pathname);
      return base;
    } catch { /* fall through */ }
  }

  const remembered = localStorage.getItem(LOCAL_IP_KEY);
  if (remembered) {
    try {
      onStatus && onStatus("Checking last known printer…");
      return await pingLocal(remembered);
    } catch { /* fall through */ }
  }

  onStatus && onStatus("Searching your network for the printer…");
  const found = await scanSubnet((done, total) => {
    onStatus && onStatus(`Searching your network for the printer… (${done}/${total})`);
  });
  if (found) {
    localStorage.setItem(LOCAL_IP_KEY, new URL(found).hostname);
    return found;
  }
  return null;
}

// ---- Remote (anywhere) mode, via relay + pairing ID ----
function normalizeUrl(rawUrl) {
  let url = (rawUrl || "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) {
    url = (location.protocol === "http:" ? "http://" : "https://") + url;
  }
  return url;
}

async function checkRemote(relayUrl, id, secretKey) {
  const url = normalizeUrl(relayUrl);
  const cleanId = (id || "").trim().toUpperCase();
  const cleanSecret = window.LanPrintE2EE ? window.LanPrintE2EE.normalizeSecretKey(secretKey) : (secretKey || "").trim();
  if (!cleanSecret) throw new Error("Please enter your Secret Key from the PrintBridge phone app.");
  const authToken = await window.LanPrintE2EE.deriveAuthToken(cleanId, cleanSecret);

  const res = await withTimeout(
    fetch(`${url}/relay/${cleanId}/status`, {
      cache: "no-store",
      headers: { "X-Relay-Auth": authToken },
    }),
    20000
  );
  if (!res.ok) {
    let errMsg = "";
    try { errMsg = (await res.json()).error || ""; } catch {}
    if (res.status === 401 || res.status === 403) throw new Error(errMsg || "Invalid Secret Key — check the key on your phone.");
    if (res.status === 404) throw new Error("Printer device offline (check Pairing ID and ensure app is Running)");
    if (res.status === 429) throw new Error("Too many requests — please wait a moment");
    throw new Error(errMsg || `Server returned error ${res.status}`);
  }
  const data = await res.json();
  if (!data.online) throw new Error("Printer host is offline (ensure PrintBridge Pro is running on the host phone)");
  return { url, authToken };
}

// ---- App wiring ----
document.addEventListener("DOMContentLoaded", () => {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

  const connEl = document.getElementById("connection");
  const connStatus = document.getElementById("connStatus");
  const spinner = document.querySelector("#connection .spinner");
  const manualForm = document.getElementById("manualForm");
  const manualInput = document.getElementById("manualIp");
  const rescanBtn = document.getElementById("rescanBtn");
  const changeServerLink = document.getElementById("changeServer");
  const printSection = document.getElementById("printSection");
  const tabLocal = document.getElementById("tabLocal");
  const tabRemote = document.getElementById("tabRemote");
  const remoteForm = document.getElementById("remoteForm");
  const relayUrlInput = document.getElementById("relayUrlField");
  const relayIdInput = document.getElementById("relayIdField");
  const relaySecretInput = document.getElementById("relaySecretField");

  const params = new URLSearchParams(location.search);
  const hashId = (location.hash || "").replace(/^#/, "").trim().toUpperCase();
  const queryId = (params.get("id") || params.get("pairing") || hashId || "").trim().toUpperCase();
  const queryRelay = (params.get("relay") || params.get("server") || "").trim();
  const querySecret = (params.get("key") || params.get("secret") || "").trim();

  let defaultOrigin = "";
  try {
    if (location.origin && location.origin !== "null" && !location.origin.startsWith("file:")) {
      defaultOrigin = location.origin;
    }
  } catch {}
  if (!defaultOrigin) {
    defaultOrigin = "https://printer-p35v.onrender.com";
  }

  let mode = localStorage.getItem(MODE_KEY) || "local";

  // Pages loaded over HTTPS (i.e., opened via the relay's URL) can't fetch a
  // plain-HTTP local printer PC — browsers block that as mixed content. When
  // that's the case, this is really only useful in Anywhere mode, so hide
  // the local tab entirely rather than offering a button that can't work.
  const isSecurePage = location.protocol === "https:";
  if (isSecurePage) {
    tabLocal.classList.add("hidden");
    mode = "remote";
  }

  function showConnecting(msg) {
    connEl.classList.remove("hidden");
    printSection.classList.add("hidden");
    manualForm.classList.add("hidden");
    remoteForm.classList.add("hidden");
    if (spinner) spinner.classList.remove("hidden");
    connStatus.textContent = msg;
    rescanBtn.classList.add("hidden");
  }

  function setTabs() {
    tabLocal.classList.toggle("active", mode === "local");
    tabRemote.classList.toggle("active", mode === "remote");
  }

  async function connectLocal() {
    setTabs();
    showConnecting("Looking for your printer…");
    const base = await discoverLocalServer((msg) => (connStatus.textContent = msg));
    if (base) {
      connEl.classList.add("hidden");
      printSection.classList.remove("hidden");
      window.initPrintForm({ printers: base + "/api/printers", print: base + "/api/print" });
    } else {
      if (spinner) spinner.classList.add("hidden");
      connStatus.textContent = "Couldn't find it automatically.";
      manualForm.classList.remove("hidden");
      rescanBtn.classList.remove("hidden");
    }
  }

  async function connectRemote(relayUrl, id, secretKey) {
    const cleanUrl = normalizeUrl(relayUrl) || defaultOrigin;
    const cleanId = (id || "").trim().toUpperCase();
    const cleanSecret = (secretKey || "").trim();
    if (!cleanId) {
      if (spinner) spinner.classList.add("hidden");
      connStatus.textContent = "Please enter your pairing ID.";
      remoteForm.classList.remove("hidden");
      return;
    }
    if (!cleanSecret) {
      if (spinner) spinner.classList.add("hidden");
      connStatus.textContent = "Please enter your Secret Key from the PrintBridge phone app.";
      remoteForm.classList.remove("hidden");
      return;
    }

    setTabs();
    showConnecting(`Verifying encrypted connection [${cleanId}]…`);
    try {
      const { url: base, authToken } = await checkRemote(cleanUrl, cleanId, cleanSecret);
      localStorage.setItem(RELAY_URL_KEY, cleanUrl);
      localStorage.setItem(RELAY_ID_KEY, cleanId);
      localStorage.setItem(RELAY_SECRET_KEY, cleanSecret);
      connEl.classList.add("hidden");
      printSection.classList.remove("hidden");
      window.initPrintForm(
        {
          printers: `${base}/relay/${cleanId}/printers`,
          print: `${base}/relay/${cleanId}/print`,
          telemetry: `${base}/relay/${cleanId}/telemetry`,
        },
        { remote: true, pairingId: cleanId, relayUrl: base, secretKey: cleanSecret, authToken }
      );
    } catch (err) {
      if (spinner) spinner.classList.add("hidden");
      connStatus.textContent = err.message || "Couldn't connect.";
      remoteForm.classList.remove("hidden");
      rescanBtn.classList.remove("hidden");
    }
  }

  function startMode(newMode) {
    mode = newMode;
    localStorage.setItem(MODE_KEY, mode);
    if (mode === "local") {
      connectLocal();
    } else {
      const activeUrl = queryRelay || localStorage.getItem(RELAY_URL_KEY) || defaultOrigin;
      const activeId = queryId || localStorage.getItem(RELAY_ID_KEY);
      const activeSecret = querySecret || localStorage.getItem(RELAY_SECRET_KEY);
      if (activeUrl && activeId && activeSecret) {
        connectRemote(activeUrl, activeId, activeSecret);
      } else {
        setTabs();
        if (spinner) spinner.classList.add("hidden");
        connEl.classList.remove("hidden");
        printSection.classList.add("hidden");
        connStatus.textContent = "Enter your pairing ID and Secret Key to connect";
        remoteForm.classList.remove("hidden");
        rescanBtn.classList.add("hidden");
      }
    }
  }

  tabLocal.addEventListener("click", () => startMode("local"));
  tabRemote.addEventListener("click", () => startMode("remote"));

  manualForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ip = manualInput.value.trim();
    if (!ip) return;
    connStatus.textContent = "Connecting…";
    try {
      const base = await pingLocal(ip);
      localStorage.setItem(LOCAL_IP_KEY, ip);
      connEl.classList.add("hidden");
      printSection.classList.remove("hidden");
      window.initPrintForm({ printers: base + "/api/printers", print: base + "/api/print" });
    } catch {
      connStatus.textContent = "Couldn't reach that address. Check it and try again.";
    }
  });

  remoteForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const rawUrl = relayUrlInput.value.trim() || defaultOrigin;
    const url = normalizeUrl(rawUrl);
    const id = relayIdInput.value.trim().toUpperCase();
    const secret = relaySecretInput ? relaySecretInput.value.trim() : "";
    if (!id) {
      connStatus.textContent = "Please enter your pairing ID.";
      return;
    }
    if (!secret) {
      connStatus.textContent = "Please enter the Secret Key shown in your phone app.";
      return;
    }
    relayUrlInput.value = url;
    connectRemote(url, id, secret);
  });

  rescanBtn.addEventListener("click", () => startMode(mode));
  changeServerLink.addEventListener("click", (e) => {
    e.preventDefault();
    if (mode === "local") localStorage.removeItem(LOCAL_IP_KEY);
    else {
      localStorage.removeItem(RELAY_URL_KEY);
      localStorage.removeItem(RELAY_ID_KEY);
      localStorage.removeItem(RELAY_SECRET_KEY);
    }
    startMode(mode);
  });

  // Prefill remote form with anything remembered, for convenience when re-editing.
  const initialUrl = queryRelay || localStorage.getItem(RELAY_URL_KEY) || defaultOrigin;
  const initialId = queryId || localStorage.getItem(RELAY_ID_KEY) || "";
  const initialSecret = querySecret || localStorage.getItem(RELAY_SECRET_KEY) || "";
  if (initialUrl) relayUrlInput.value = initialUrl;
  if (initialId) relayIdInput.value = initialId;
  if (relaySecretInput && initialSecret) relaySecretInput.value = initialSecret;

  startMode(mode);
});
