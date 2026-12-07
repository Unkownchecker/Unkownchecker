// Browser WebCrypto AES-256-GCM End-to-End Encryption (LPE1) for LAN Print Relay
(function (global) {
  const encoder = new TextEncoder();

  function normalizePairingId(id) {
    return String(id || "").trim().toUpperCase();
  }

  function normalizeSecretKey(secret) {
    return String(secret || "").replace(/[-\s]/g, "").toUpperCase();
  }

  async function sha256Bytes(text) {
    const data = encoder.encode(text);
    const hash = await window.crypto.subtle.digest("SHA-256", data);
    return new Uint8Array(hash);
  }

  function bytesToHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, "0");
    }
    return out;
  }

  async function deriveAuthToken(pairingId, secretKey) {
    const cleanId = normalizePairingId(pairingId);
    const cleanSecret = normalizeSecretKey(secretKey);
    if (!cleanId || !cleanSecret) return "";
    const digest = await sha256Bytes(`AUTH|${cleanId}|${cleanSecret}`);
    return bytesToHex(digest);
  }

  async function deriveAesKey(pairingId, secretKey) {
    const cleanId = normalizePairingId(pairingId);
    const cleanSecret = normalizeSecretKey(secretKey);
    const rawKey = await sha256Bytes(`ENC|${cleanId}|${cleanSecret}`);
    return await window.crypto.subtle.importKey(
      "raw",
      rawKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
  }

  async function encryptPrintJob(pairingId, secretKey, filename, options, fileArrayBuffer) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("HTTPS secure context required for End-to-End Encryption.");
    }
    const cleanId = normalizePairingId(pairingId);
    const cleanSecret = normalizeSecretKey(secretKey);
    if (!cleanId || !cleanSecret) {
      throw new Error("Pairing ID and Secret Key are required for encryption.");
    }

    const metaObj = {
      filename: String(filename || "document.pdf"),
      options: options || {},
    };
    const metaBytes = encoder.encode(JSON.stringify(metaObj));
    const fileBytes = new Uint8Array(fileArrayBuffer);

    const plain = new Uint8Array(4 + metaBytes.length + fileBytes.length);
    const view = new DataView(plain.buffer);
    view.setUint32(0, metaBytes.length, false); // Big-Endian
    plain.set(metaBytes, 4);
    plain.set(fileBytes, 4 + metaBytes.length);

    const aesKey = await deriveAesKey(cleanId, cleanSecret);
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const aad = encoder.encode(`LANPRINT-E2EE-V1|${cleanId}`);

    const encryptedBuf = await window.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: iv,
        additionalData: aad,
        tagLength: 128,
      },
      aesKey,
      plain
    );
    const cipherBytes = new Uint8Array(encryptedBuf);

    // Output envelope: [4B "LPE1"][12B IV][ciphertext + 16B tag]
    const out = new Uint8Array(4 + 12 + cipherBytes.length);
    out[0] = 0x4c; // 'L'
    out[1] = 0x50; // 'P'
    out[2] = 0x45; // 'E'
    out[3] = 0x31; // '1'
    out.set(iv, 4);
    out.set(cipherBytes, 16);
    return out;
  }

  global.LanPrintE2EE = {
    normalizePairingId,
    normalizeSecretKey,
    deriveAuthToken,
    encryptPrintJob,
  };
})(window);
