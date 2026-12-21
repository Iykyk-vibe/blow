// api/research.js — Official SEBI Public Issues + Global Search + Detail PDF Extractor for blow

const ALLOWED_HOSTS = new Set(["www.sebi.gov.in"]);
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 8000;

function compactNorm(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\b(limited|ltd|private|pvt|india|inc)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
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

async function safeFetch(url, accept = "text/html,application/xml;q=0.9,*/*;q=0.8") {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error("Blocked: destination not on official allowlist");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": "blow-ipo-research/2.0 (personal-research-tool)",
        Accept: accept,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, status: res.status, error: "Redirect blocked by security policy", text: "" };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}`, text: "" };
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) {
      return { ok: false, status: 413, error: "Response exceeded 2 MB limit", text: "" };
    }
    return { ok: true, status: res.status, error: null, text: new TextDecoder("utf-8").decode(buf) };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err.name === "AbortError" ? "Request timed out (8s)" : err.message,
      text: "",
    };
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
    const href = linkMatch[1].startsWith("http")
      ? linkMatch[1]
      : `https://www.sebi.gov.in${linkMatch[1]}`;
    const title = linkMatch[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    const dateMatch = row.match(/\b([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\b/);
    const stage =
      defaultStage ||
      (/drhp|draft/i.test(title) ? "DRHP" : /rhp|red herring|abridged/i.test(title) ? "RHP" : /prospectus/i.test(title) ? "Prospectus" : "Filing");
    filings.push({
      source: "SEBI Public Issues",
      title,
      url: href,
      publishedDate: dateMatch ? dateMatch[1] : null,
      stage,
    });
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
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const query = String(req.query.q || "").trim();
  if (query.length < 2 || query.length > 120) {
    return res.status(400).json({ error: "Query must be between 2 and 120 characters." });
  }

  const queryIsCin = isCin(query);
  const sebiSearchUrl = `https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListingAll=yes&search=${encodeURIComponent(query)}`;

  const [sebiGlobal, sebiDrhp, sebiRhp, sebiFinal] = await Promise.all([
    safeFetch(sebiSearchUrl),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=11"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=12"),
  ]);

  const sources = [];
  const allFound = new Map();
  let totalScanned = 0;

  // 1. SEBI Global Archive Search (works for older filings, company names, and IDs)
  if (sebiGlobal.ok) {
    const globalFilings = extractSebiFilings(sebiGlobal.text, null);
    totalScanned += globalFilings.length;
    for (const f of globalFilings) allFound.set(f.url, f);
    sources.push({
      id: "sebi_search",
      name: "SEBI Global Filing Search",
      status: "Verified",
      scannedCount: globalFilings.length,
      matchCount: globalFilings.length,
      note: queryIsCin
        ? "Queried SEBI archive with CIN. (Note: SEBI titles rarely include CIN; if 0 hits, search by legal company name.)"
        : `Direct SEBI archive search for "${query}".`,
    });
  } else {
    sources.push({
      id: "sebi_search",
      name: "SEBI Global Filing Search",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: sebiGlobal.error || "SEBI search unreachable",
    });
  }

  // 2. SEBI Recent Public Issues (DRHP + RHP + Final Prospectus)
  const sections = [
    { res: sebiDrhp, stage: "DRHP" },
    { res: sebiRhp, stage: "RHP" },
    { res: sebiFinal, stage: "Prospectus" },
  ];
  const okSections = sections.filter((s) => s.res.ok);
  if (okSections.length > 0) {
    const recent = okSections.flatMap((s) => extractSebiFilings(s.res.text, s.stage));
    const dedupRecent = new Map();
    for (const f of recent) dedupRecent.set(f.url, f);
    const uniqueRecent = [...dedupRecent.values()];
    totalScanned += uniqueRecent.length;

    const hits = uniqueRecent.filter((f) => tokenMatch(f.title, query) || tokenMatch(f.url, query));
    for (const h of hits) allFound.set(h.url, h);

    sources.push({
      id: "sebi_filings",
      name: "SEBI Recent Public Issues (DRHP/RHP/Final)",
      status: okSections.length === 3 ? "Verified" : "Partial",
      scannedCount: uniqueRecent.length,
      matchCount: hits.length,
      note: `Scanned ${uniqueRecent.length} latest filings across ${okSections.length}/3 sections.`,
    });
  } else {
    sources.push({
      id: "sebi_filings",
      name: "SEBI Recent Public Issues",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: sebiDrhp.error || "SEBI listings unreachable",
    });
  }

  const matches = [...allFound.values()];

  // 3. Enrich top match by fetching its SEBI filing page to extract the direct PDF link
  let primaryCompany = null;
  if (matches.length > 0) {
    const top = matches[0];
    let pdfUrl = null;
    const detail = await safeFetch(top.url);
    if (detail.ok) {
      pdfUrl = extractPdfFromDetailPage(detail.text);
    }
    primaryCompany = {
      legalName: cleanCompanyName(top.title),
      cin: queryIsCin ? query.toUpperCase() : "See RHP/DRHP PDF",
      stage: top.stage,
      filingDate: top.publishedDate || "Not listed",
      filingTitle: top.title,
      sebiUrl: top.url,
      pdfUrl,
      allFilings: matches,
    };
  }

  res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
  return res.status(200).json({
    query,
    queryType: queryIsCin ? "CIN" : "NAME_OR_ID",
    retrievedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    totalScanned,
    matchCount: matches.length,
    sources,
    matches,
    primaryCompany,
    disclaimer:
      "SEBI public issue listings provide verified filing metadata and official PDF links. Price band, lot size, and financial tables are only populated when verified data is imported.",
  });
}
