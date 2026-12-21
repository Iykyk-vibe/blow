// api/research.js — blow Step 1: Search Pipeline (SEBI -> NSE/BSE -> Trackers) with 8.5s budget

const ALLOWED_HOSTS = new Set([
  "www.sebi.gov.in",
  "www.nseindia.com",
  "api.bseindia.com",
  "ipomaster.net",
  "www.chittorgarh.com",
  "ipowatch.in",
]);

const MAX_BYTES = 2 * 1024 * 1024;
const TOTAL_BUDGET_MS = 8500;

function compactNorm(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\b(limited|ltd|private|pvt|india|inc|ipo)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function toSlug(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(limited|ltd|private|pvt|ipo)\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function tokenMatch(text, query) {
  const rawText = String(text || "").toLowerCase();
  const rawQuery = String(query || "").trim().toLowerCase();
  if (!rawQuery) return false;
  if (rawText.includes(rawQuery)) return true;
  const cText = compactNorm(text);
  const cQuery = compactNorm(query);
  return cQuery.length >= 4 && cText.includes(cQuery);
}

function isCin(q) {
  return /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/i.test(q.trim());
}

async function safeFetch(url, timeoutMs = 3000, accept = "text/html,application/xml;q=0.9,*/*;q=0.8") {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error("Blocked: destination not on allowlist");
  }
  const effectiveTimeout = Math.max(800, Math.min(timeoutMs, 3800));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const res = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: accept,
      },
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}`, text: "" };
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) return { ok: false, status: 413, error: "Response exceeded 2 MB", text: "" };
    return { ok: true, status: res.status, error: null, text: new TextDecoder("utf-8").decode(buf), finalUrl: res.url };
  } catch (err) {
    return { ok: false, status: 0, error: err.name === "AbortError" ? `Timed out (${effectiveTimeout}ms)` : err.message, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

function extractSebiFilings(html, defaultStage) {
  const filings = [];
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const row = rowMatch[1];
    const linkMatch = row.match(/<a[^>]+href=["'](https?:\/\/www\.sebi\.gov\.in\/filings\/public-issues\/[^"']+|\/filings\/public-issues\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const href = linkMatch[1].startsWith("http") ? linkMatch[1] : `https://www.sebi.gov.in${linkMatch[1]}`;
    const title = linkMatch[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    const dateMatch = row.match(/\b([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\b/);
    const stage = defaultStage || (/drhp|draft/i.test(title) ? "DRHP" : /rhp|red herring|abridged/i.test(title) ? "RHP" : /prospectus/i.test(title) ? "Prospectus" : "Filing");
    filings.push({ title, url: href, publishedDate: dateMatch ? dateMatch[1] : null, stage });
  }
  return filings;
}

function extractPdfFromDetailPage(html) {
  const m =
    html.match(/file=(https?:\/\/www\.sebi\.gov\.in\/sebi_data\/[^"'&\s]+\.pdf)/i) ||
    html.match(/(https?:\/\/www\.sebi\.gov\.in\/sebi_data\/[^"'\s]+\.pdf)/i) ||
    html.match(/(\/sebi_data\/[^"'\s]+\.pdf)/i);
  if (!m) return null;
  return m[1].startsWith("http") ? m[1] : `https://www.sebi.gov.in${m[1]}`;
}

function cleanCompanyName(title) {
  return String(title || "")
    .replace(/\s*[-–—]\s*(DRHP|RHP|Draft Red Herring Prospectus|Red Herring Prospectus|Abridged Prospectus|Draft Abridged Prospectus|Prospectus|Addendum|Corrigendum).*$/i, "")
    .trim();
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const deadline = startedAt + TOTAL_BUDGET_MS;
  const checkedAt = new Date().toISOString();

  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const query = String(req.query.q || "").trim();
  if (query.length < 2 || query.length > 120) {
    return res.status(400).json({ error: "Enter at least 2 characters (company name or CIN)." });
  }

  const queryIsCin = isCin(query);
  const steps = [];

  // STEP 1: SEBI (Official)
  const t1 = Date.now();
  const [sebiGlobal, sebiDrhp, sebiRhp, sebiFinal] = await Promise.all([
    safeFetch(`https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListingAll=yes&search=${encodeURIComponent(query)}`, 3200),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10", 3200),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=11", 3200),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=12", 3200),
  ]);

  const foundMap = new Map();
  if (sebiGlobal.ok) {
    for (const f of extractSebiFilings(sebiGlobal.text, null)) foundMap.set(f.url, f);
  }
  const sections = [
    { res: sebiDrhp, stage: "DRHP" },
    { res: sebiRhp, stage: "RHP" },
    { res: sebiFinal, stage: "Prospectus" },
  ];
  for (const s of sections) {
    if (!s.res.ok) continue;
    for (const f of extractSebiFilings(s.res.text, s.stage)) {
      if (tokenMatch(f.title, query) || tokenMatch(f.url, query)) foundMap.set(f.url, f);
    }
  }
  const sebiFilings = [...foundMap.values()];
  steps.push({
    step: 1,
    name: "SEBI",
    status: sebiFilings.length > 0 ? "found" : "no_match",
    ms: Date.now() - t1,
    detail: sebiFilings.length > 0 ? `${sebiFilings.length} official filing(s) found` : "No matching SEBI filing found",
  });

  const companyName = sebiFilings.length > 0 ? cleanCompanyName(sebiFilings[0].title) : query;
  const slug = toSlug(companyName);

  // STEP 2 & 3: NSE/BSE + Trackers (run in parallel within remaining budget)
  const t2 = Date.now();
  const rem = Math.max(1000, Math.min(3500, deadline - Date.now()));
  const [detailRes, nseRes, bseRes, ipoMasterRes, ipoWatchRes] = await Promise.all([
    sebiFilings.length > 0 ? safeFetch(sebiFilings[0].url, rem) : Promise.resolve({ ok: false }),
    safeFetch("https://www.nseindia.com/api/ipo-current-issue", Math.min(2000, rem), "application/json"),
    safeFetch("https://api.bseindia.com/BseIndiaAPI/api/GetPublicIssue_new/w", Math.min(2000, rem), "application/json"),
    slug ? safeFetch(`https://ipomaster.net/ipos/${slug}-ipo`, rem) : Promise.resolve({ ok: false }),
    slug ? safeFetch(`https://ipowatch.in/${slug}-ipo-details/`, rem) : Promise.resolve({ ok: false }),
  ]);

  steps.push({
    step: 2,
    name: "NSE / BSE",
    status: nseRes.ok || bseRes.ok ? "checked" : "blocked",
    ms: Date.now() - t2,
    detail: nseRes.ok || bseRes.ok
      ? "Exchange API reachable"
      : `Blocked direct server request (NSE: ${nseRes.error || "err"}, BSE: ${bseRes.error || "err"})`,
  });

  const trackerHits = [];
  if (ipoMasterRes.ok) trackerHits.push({ name: "IPOMaster", url: ipoMasterRes.finalUrl || `https://ipomaster.net/ipos/${slug}-ipo` });
  if (ipoWatchRes.ok) trackerHits.push({ name: "IPOWatch", url: ipoWatchRes.finalUrl || `https://ipowatch.in/${slug}-ipo-details/` });

  steps.push({
    step: 3,
    name: "Trackers",
    status: trackerHits.length > 0 ? "found" : "no_match",
    ms: Date.now() - t2,
    detail: trackerHits.length > 0
      ? `Found on ${trackerHits.map((t) => t.name).join(" + ")} (unofficial gap-fill only)`
      : "No tracker page matched",
  });

  steps.push({
    step: 4,
    name: "Maths",
    status: "pending_step2",
    ms: 0,
    detail: "Ready for Step 2 (Facts) & Step 3 (Maths)",
  });

  const found = sebiFilings.length > 0 || trackerHits.length > 0;
  const pdfUrl = detailRes.ok ? extractPdfFromDetailPage(detailRes.text) : null;

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    found,
    status: found ? "ok" : "not found",
    query,
    queryType: queryIsCin ? "CIN" : "NAME",
    checkedAt,
    durationMs: Date.now() - startedAt,
    steps,
    company: found
      ? {
          legalName: companyName,
          cin: queryIsCin ? query.toUpperCase() : "Not known yet (check RHP PDF)",
          sebiFilings,
          pdfUrl,
          trackers: trackerHits,
        }
      : null,
  });
}
