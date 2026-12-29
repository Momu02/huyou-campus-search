import { isIP } from "node:net";

function publicImageUrl(value) {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\u0000-\u0020\u007f\\]/u.test(value)) return "";
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return "";
    // This adapter does not fetch or resolve URLs. Literal IPs and obvious
    // internal names are excluded before an untrusted URL reaches an <img>.
    if (!host.includes(".") || isIP(host) || /^(?:localhost|localhost\.localdomain)$/u.test(host)
      || /\.(?:localhost|local|localdomain|internal|lan|home)$/u.test(host)) return "";
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

/** Only observed upstream fields: picUrl is one preview, picCount is the total. */
export function normalizeFeedMedia(raw) {
  const url = publicImageUrl(raw?.picUrl);
  const value = typeof raw?.picCount === "number" || typeof raw?.picCount === "string" ? Number(raw.picCount) : NaN;
  const imageCount = Math.max(url ? 1 : 0, Number.isSafeInteger(value) && value >= 0 && value <= 1000 ? value : 0);
  return { images: url ? [{ url, kind: "image" }] : [], imageCount, imageTextStatus: "unread" };
}
