// js/google.js — Static client-side Google Sign-In (GIS) & Drive appDataFolder Backup

const AUTH_STORAGE_KEY = "langplayer_google_auth_v1";
const BACKUP_META_KEY = "langplayer_backup_meta_v1";
const SCOPES = "openid email https://www.googleapis.com/auth/drive.appdata";
const GIS_SRC = "https://accounts.google.com/gsi/client";

const SCHEDULE_SECONDS = {
  off: 0,
  hourly: 3600,
  twice_daily: 12 * 3600,
  daily: 24 * 3600,
  weekly: 7 * 24 * 3600
};

export function backupIntervalSeconds(schedule) {
  return SCHEDULE_SECONDS[schedule] || 0;
}

export function isBackupDue(lastIso, schedule, nowMs = Date.now()) {
  const interval = backupIntervalSeconds(schedule);
  if (!interval) return false;
  if (!lastIso) return true;
  const lastMs = Date.parse(lastIso);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= interval * 1000;
}

function loadAuth() {
  try {
    return JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || "null") || {};
  } catch {
    return {};
  }
}

function saveAuth(data) {
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(data || {}));
  } catch {
    // Ignore quota
  }
}

export function loadBackupMeta() {
  try {
    return JSON.parse(localStorage.getItem(BACKUP_META_KEY) || "null") || {};
  } catch {
    return {};
  }
}

function saveBackupMeta(meta) {
  try {
    localStorage.setItem(BACKUP_META_KEY, JSON.stringify(meta || {}));
  } catch {
    // Ignore quota
  }
}

export function getGoogleAuthState() {
  const auth = loadAuth();
  const valid = Boolean(auth.accessToken && auth.expiryMs && Date.now() < auth.expiryMs - 30000);
  return {
    signedIn: valid,
    email: auth.email || "",
    accessToken: valid ? auth.accessToken : "",
    expiryMs: auth.expiryMs || 0
  };
}

export function signOutGoogle() {
  const auth = loadAuth();
  if (auth.accessToken && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(auth.accessToken, () => {});
    } catch {
      // Ignore revoke errors
    }
  }
  saveAuth({});
}

let gisLoadPromise = null;
function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SRC}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("Failed to load Google Sign-In script.")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoadPromise = null;
      reject(new Error("Could not load Google Sign-In (check network/ad-blocker)."));
    };
    document.head.appendChild(script);
  });
  return gisLoadPromise;
}

export async function signInWithGoogle(clientId, { prompt = "consent" } = {}) {
  const cid = String(clientId || "").trim();
  if (!cid) {
    throw new Error("Add your Google OAuth Web Client ID in Settings first.");
  }
  await loadGisScript();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2?.initTokenClient) {
    throw new Error("Google Identity Services is unavailable.");
  }

  const tokenResp = await new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: cid,
      scope: SCOPES,
      callback: (resp) => {
        if (resp?.error) reject(new Error(resp.error_description || resp.error));
        else if (!resp?.access_token) reject(new Error("No access token returned by Google."));
        else resolve(resp);
      },
      error_callback: (err) => {
        reject(new Error(err?.message || err?.type || "Google sign-in cancelled."));
      }
    });
    client.requestAccessToken({ prompt });
  });

  const accessToken = tokenResp.access_token;
  const expiresIn = Number(tokenResp.expires_in || 3600);
  const expiryMs = Date.now() + expiresIn * 1000;

  let email = "";
  try {
    const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (userRes.ok) {
      const info = await userRes.json();
      email = info?.email || "";
    }
  } catch {
    // Non-fatal
  }

  saveAuth({ accessToken, expiryMs, email });
  return { signedIn: true, email, accessToken, expiryMs };
}

export async function ensureGoogleToken(clientId) {
  const st = getGoogleAuthState();
  if (st.signedIn) return st.accessToken;
  const fresh = await signInWithGoogle(clientId, { prompt: "" });
  return fresh.accessToken;
}

export async function listDriveBackups(accessToken) {
  const url =
    "https://www.googleapis.com/drive/v3/files" +
    "?spaces=appDataFolder" +
    "&fields=files(id,name,createdTime,size)" +
    "&orderBy=createdTime%20desc" +
    "&pageSize=20";
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Drive list failed (HTTP ${res.status})`);
  }
  return Array.isArray(data.files) ? data.files : [];
}

export async function uploadDriveBackup(accessToken, payloadObj) {
  const jsonStr = JSON.stringify(payloadObj, null, 2);
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `langplayer-backup-${ts}.json`;
  const metadata = {
    name: filename,
    parents: ["appDataFolder"]
  };

  const boundary = `langplayer_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonStr}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime,size",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`
      },
      body
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Drive backup failed (HTTP ${res.status})`);
  }

  saveBackupMeta({
    lastBackupAt: data.createdTime || new Date().toISOString(),
    lastBackupSize: Number(data.size || jsonStr.length),
    lastBackupId: data.id || ""
  });
  return data;
}

export async function downloadDriveBackup(accessToken, fileId) {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Drive restore failed (HTTP ${res.status})`);
  }
  return res.json();
}
