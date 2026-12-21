// api/research.js — Scans SEBI DRHP (smid=10), RHP (smid=11), Final Prospectus (smid=12), and SEBI RSS

const ALLOWED_HOSTS = new Set([
  "www.sebi.gov.in",
  "www.nseindia.com",
  "ipoforms.nseindia.com",
]);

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
        "User-Agent": "blow-ipo-research/1.0 (personal-research-tool)",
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
    filings.push({
      source: "SEBI Public Issues",
      title,
      url: href,
      publishedDate: dateMatch ? dateMatch[1] : null,
      stage: defaultStage,
    });
  }
  return filings;
}

function extractRssItems(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRegex.exec(xml)) !== null) {
    const block = m[1];
    const title = (block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1] || "").trim();
    const link = (block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || "").trim();
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || "").trim();
    if (title && link) {
      items.push({ source: "SEBI RSS", title, url: link, publishedDate: pubDate || null, stage: "Announcement" });
    }
  }
  return items;
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const query = String(req.query.q || "").trim();
  if (query.length < 2 || query.length > 120) {
    return res.status(400).json({ error: "Query must be between 2 and 120 characters." });
  }

  // Query all 3 SEBI Public Issue sections: DRHP (10), RHP (11), Final Prospectus (12) + RSS
  const [sebiDrhp, sebiRhp, sebiFinal, sebiRss] = await Promise.all([
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=11"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=12"),
    safeFetch("https://www.sebi.gov.in/sebirss.xml", "application/rss+xml,application/xml,text/xml"),
  ]);

  const sources = [];
  const matches = [];
  let totalScanned = 0;

  const sections = [
    { res: sebiDrhp, stage: "DRHP" },
    { res: sebiRhp, stage: "RHP" },
    { res: sebiFinal, stage: "Prospectus" },
  ];

  const okSections = sections.filter((s) => s.res.ok);
  if (okSections.length > 0) {
    const allFilings = okSections.flatMap((s) => extractSebiFilings(s.res.text, s.stage));
    const dedup = new Map();
    for (const f of allFilings) dedup.set(f.url, f);
    const uniqueFilings = [...dedup.values()];
    totalScanned += uniqueFilings.length;

    const hits = uniqueFilings.filter((f) => tokenMatch(f.title, query) || tokenMatch(f.url, query));
    matches.push(...hits);

    sources.push({
      id: "sebi_filings",
      name: "SEBI Public Issues (DRHP + RHP + Final)",
      status: okSections.length === 3 ? "Verified" : "Partial",
      scannedCount: uniqueFilings.length,
      matchCount: hits.length,
      note: `Scanned ${uniqueFilings.length} recent filings across ${okSections.length}/3 SEBI sections.`,
    });
  } else {
    sources.push({
      id: "sebi_filings",
      name: "SEBI Public Issues",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: sebiDrhp.error || "SEBI listing unreachable",
    });
  }

  if (sebiRss.ok) {
    const rssItems = extractRssItems(sebiRss.text);
    totalScanned += rssItems.length;
    const hits = rssItems.filter((item) => tokenMatch(item.title, query));
    matches.push(...hits);
    sources.push({
      id: "sebi_rss",
      name: "SEBI RSS",
      status: "Verified",
      scannedCount: rssItems.length,
      matchCount: hits.length,
      note: "Announcements feed only.",
    });
  } else {
    sources.push({
      id: "sebi_rss",
      name: "SEBI RSS",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: sebiRss.error || "SEBI RSS unreachable",
    });
  }

  res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
  return res.status(200).json({
    query,
    retrievedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    totalScanned,
    matchCount: matches.length,
    sources,
    matches,
    disclaimer:
      "Unmatched queries do not prove no IPO exists; only the latest 25 filings per SEBI section (DRHP, RHP, Final Prospectus) and SEBI RSS were checked.",
  });
}
