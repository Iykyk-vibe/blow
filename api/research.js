// api/research.js — Official SEBI Filing Discovery + Secondary IPO Data Enrichment for blow

const ALLOWED_HOSTS = new Set([
  "www.sebi.gov.in",
  "ipomaster.net",
  "www.chittorgarh.com",
]);

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 7500;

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

async function safeFetch(url, accept = "text/html,application/xml;q=0.9,*/*;q=0.8") {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error("Blocked: destination not on allowlist");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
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
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}`, text: "" };
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) {
      return { ok: false, status: 413, error: "Response exceeded 2 MB limit", text: "" };
    }
    return { ok: true, status: res.status, error: null, text: new TextDecoder("utf-8").decode(buf), finalUrl: res.url };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err.name === "AbortError" ? "Request timed out" : err.message,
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

function stripTags(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function parseNum(str) {
  if (!str) return null;
  const cleaned = String(str).replace(/,/g, "").trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

// Parse structured IPO terms & basic financials from secondary tracker (ipomaster.net)
function parseSecondaryIpoPage(html, sourceUrl) {
  const text = stripTags(html);
  const out = {
    sourceName: "IPOMaster (Secondary Tracker)",
    sourceUrl,
    priceBand: null,
    finalPrice: null,
    lotSize: null,
    totalIssueCr: null,
    freshIssueCr: null,
    ofsCr: null,
    openDate: null,
    closeDate: null,
    listingDate: null,
    financials: [],
  };

  // Price band: ₹774 – ₹819 or Rs 774-819
  const pbMatch = text.match(/Price\s*band\s*(?:is\s*)?(?:₹|Rs\.?\s*)?([\d,]+)(?:\s*(?:–|-|to)\s*(?:₹|Rs\.?\s*)?([\d,]+))?/i);
  if (pbMatch) {
    const low = parseNum(pbMatch[1]);
    const high = parseNum(pbMatch[2]) || low;
    if (high) {
      out.priceBand = low && high !== low ? `₹${low}–₹${high}` : `₹${high}`;
      out.finalPrice = high;
    }
  }

  // Lot size: 18 shares
  const lotMatch = text.match(/Lot\s*size\s*(?:is\s*|of\s*)?([\d,]+)\s*shares/i);
  if (lotMatch) out.lotSize = parseNum(lotMatch[1]);

  // Issue sizes (Cr)
  const totalMatch = text.match(/(?:Total\s*)?Issue\s*size\s*(?:₹|Rs\.?\s*)?([\d,]+(?:\.\d+)?)\s*(?:Cr|crore)/i);
  if (totalMatch) out.totalIssueCr = parseNum(totalMatch[1]);

  const freshMatch = text.match(/Fresh\s*issue\s*(?:of\s*)?(?:₹|Rs\.?\s*)?([\d,]+(?:\.\d+)?)\s*(?:Cr|crore)/i);
  if (freshMatch) out.freshIssueCr = parseNum(freshMatch[1]);

  const ofsMatch = text.match(/Offer\s*for\s*sale\s*(?:of\s*)?(?:₹|Rs\.?\s*)?([\d,]+(?:\.\d+)?)\s*(?:Cr|crore)/i);
  if (ofsMatch) out.ofsCr = parseNum(ofsMatch[1]);

  // If total is known and one of fresh/ofs is missing, infer cleanly
  if (out.totalIssueCr && out.freshIssueCr && out.ofsCr === null) {
    out.ofsCr = Math.max(0, Number((out.totalIssueCr - out.freshIssueCr).toFixed(2)));
  } else if (out.totalIssueCr && out.ofsCr && out.freshIssueCr === null) {
    out.freshIssueCr = Math.max(0, Number((out.totalIssueCr - out.ofsCr).toFixed(2)));
  }

  // Dates
  const openM = text.match(/Open\s*Date\s*([0-9]{1,2}\s+[A-Za-z]{3,9}\s+20[0-9]{2})/i);
  if (openM) out.openDate = openM[1];
  const closeM = text.match(/Close\s*Date\s*([0-9]{1,2}\s+[A-Za-z]{3,9}\s+20[0-9]{2})/i);
  if (closeM) out.closeDate = closeM[1];
  const listM = text.match(/listing\s*(?:date|on)\s*(?:is\s*expected\s*on\s*)?(?:[A-Za-z]{3},\s*)?([0-9]{1,2}\s+[A-Za-z]{3,9}\s+20[0-9]{2})/i);
  if (listM) out.listingDate = listM[1];

  // Narrative financial summary: "Between 31 Mar 2025 and 31 Mar 2026, Income fell/grew from ₹328.94 Cr to ₹121.23 Cr, and profit after tax fell/grew from ₹51.92 Cr to ₹15.74 Cr."
  const finNarr = text.match(/Between\s+31\s+Mar\s+(\d{4})\s+and\s+31\s+Mar\s+(\d{4}),\s+Income\s+(?:fell|grew|rose|increased|decreased)\s+from\s+₹([\d,.]+)\s*Cr\s+to\s+₹([\d,.]+)\s*Cr,\s+and\s+profit\s+after\s+tax\s+(?:fell|grew|rose|increased|decreased)\s+from\s+₹([\d,.-]+)\s*Cr\s+to\s+₹([\d,.-]+)\s*Cr/i);
  if (finNarr) {
    out.financials.push(
      { period: `FY${finNarr[1].slice(-2)}`, revenueCr: parseNum(finNarr[3]), ebitdaCr: null, patCr: parseNum(finNarr[5]), ocfCr: null, receivablesCr: null },
      { period: `FY${finNarr[2].slice(-2)}`, revenueCr: parseNum(finNarr[4]), ebitdaCr: null, patCr: parseNum(finNarr[6]), ocfCr: null, receivablesCr: null }
    );
  }

  return out;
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
      note: queryIsCin ? "Queried SEBI archive with CIN." : `Direct SEBI archive search for "${query}".`,
    });
  } else {
    sources.push({ id: "sebi_search", name: "SEBI Global Filing Search", status: "Unavailable", scannedCount: 0, matchCount: 0, note: sebiGlobal.error || "Unreachable" });
  }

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
    sources.push({ id: "sebi_filings", name: "SEBI Recent Public Issues", status: "Unavailable", scannedCount: 0, matchCount: 0, note: sebiDrhp.error || "Unreachable" });
  }

  const matches = [...allFound.values()];
  const detectedName = matches.length > 0 ? cleanCompanyName(matches[0].title) : query;
  const slug = toSlug(detectedName);

  // Parallel enrichment: SEBI PDF detail page + Secondary IPO tracker (ipomaster.net)
  const [detailRes, secondaryRes] = await Promise.all([
    matches.length > 0 ? safeFetch(matches[0].url) : Promise.resolve({ ok: false }),
    slug ? safeFetch(`https://ipomaster.net/ipos/${slug}-ipo`) : Promise.resolve({ ok: false }),
  ]);

  let secondaryData = null;
  if (secondaryRes.ok) {
    const parsed = parseSecondaryIpoPage(secondaryRes.text, secondaryRes.finalUrl || `https://ipomaster.net/ipos/${slug}-ipo`);
    if (parsed.finalPrice || parsed.totalIssueCr || parsed.financials.length > 0) {
      secondaryData = parsed;
      sources.push({
        id: "secondary_tracker",
        name: "Secondary IPO Tracker (IPOMaster)",
        status: "Verified",
        scannedCount: 1,
        matchCount: 1,
        note: `Extracted price band (${parsed.priceBand || "N/A"}), lot size (${parsed.lotSize || "N/A"}), and ${parsed.financials.length} financial periods.`,
      });
    } else {
      sources.push({
        id: "secondary_tracker",
        name: "Secondary IPO Tracker (IPOMaster)",
        status: "Unavailable",
        scannedCount: 1,
        matchCount: 0,
        note: "Page found but price band/lot size not yet published.",
      });
    }
  } else {
    sources.push({
      id: "secondary_tracker",
      name: "Secondary IPO Tracker (IPOMaster)",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: `No active IPO tracker page found for slug "${slug}-ipo" (likely DRHP stage or unannounced price band).`,
    });
  }

  let primaryCompany = null;
  if (matches.length > 0 || secondaryData) {
    const top = matches[0] || null;
    primaryCompany = {
      legalName: detectedName,
      cin: queryIsCin ? query.toUpperCase() : "See RHP/DRHP PDF",
      stage: top ? top.stage : "Active/Upcoming IPO",
      filingDate: top ? (top.publishedDate || "Not listed") : "Secondary Tracker",
      sebiUrl: top ? top.url : null,
      pdfUrl: detailRes.ok ? extractPdfFromDetailPage(detailRes.text) : null,
      secondaryUrl: secondaryData ? secondaryData.sourceUrl : null,
      priceBand: secondaryData ? secondaryData.priceBand : null,
      finalPrice: secondaryData ? secondaryData.finalPrice : null,
      lotSize: secondaryData ? secondaryData.lotSize : null,
      totalIssueCr: secondaryData ? secondaryData.totalIssueCr : null,
      freshIssueCr: secondaryData ? secondaryData.freshIssueCr : null,
      ofsCr: secondaryData ? secondaryData.ofsCr : null,
      openDate: secondaryData ? secondaryData.openDate : null,
      closeDate: secondaryData ? secondaryData.closeDate : null,
      listingDate: secondaryData ? secondaryData.listingDate : null,
      financials: secondaryData ? secondaryData.financials : [],
      dataProvenance: secondaryData
        ? "SEBI Primary Filing + Secondary Tracker (IPOMaster) for Price/Lot/Financials"
        : "SEBI Primary Filing Only (Price/Lot/Financials not yet announced)",
    };
  }

  res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
  return res.status(200).json({
    query,
    retrievedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    totalScanned,
    matchCount: matches.length + (secondaryData ? 1 : 0),
    sources,
    matches,
    primaryCompany,
  });
}
