// api/research.js — Narrowly allow-listed official-source research connector for blow

const ALLOWED_HOSTS = new Set([
  "www.sebi.gov.in",
  "www.nseindia.com",
  "ipoforms.nseindia.com",
]);

const MAX_BYTES = 2 * 1024 * 1024; // 2 MB cap per response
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

function extractSebiFilings(html) {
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
      stage: /rhp|red herring/i.test(title)
        ? /drhp|draft/i.test(title)
          ? "DRHP"
          : "RHP"
        : /prospectus/i.test(title)
        ? "Prospectus"
        : "Filing",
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

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const query = String(req.query.q || "").trim();
  if (query.length < 2 || query.length > 120) {
    return res.status(400).json({ error: "Query must be between 2 and 120 characters." });
  }

  const [sebiP1, sebiP2, sebiP3, sebiRss, nseIpo] = await Promise.all([
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10&nextValue=2"),
    safeFetch("https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&ssid=15&smid=10&nextValue=3"),
    safeFetch("https://www.sebi.gov.in/sebirss.xml", "application/rss+xml,application/xml,text/xml"),
    safeFetch("https://www.nseindia.com/api/ipo-current-issue", "application/json"),
  ]);

  const sources = [];
  const matches = [];
  let totalScanned = 0;

  const sebiPages = [sebiP1, sebiP2, sebiP3];
  const sebiOkPages = sebiPages.filter((p) => p.ok);
  if (sebiOkPages.length > 0) {
    const allFilings = sebiOkPages.flatMap((p) => extractSebiFilings(p.text));
    const dedup = new Map();
    for (const f of allFilings) dedup.set(f.url, f);
    const uniqueFilings = [...dedup.values()];
    totalScanned += uniqueFilings.length;

    const hits = uniqueFilings.filter((f) => tokenMatch(f.title, query) || tokenMatch(f.url, query));
    matches.push(...hits);

    sources.push({
      id: "sebi_filings",
      name: "SEBI Public Issues",
      status: sebiOkPages.length === 3 ? "Verified" : "Partial",
      scannedCount: uniqueFilings.length,
      matchCount: hits.length,
      note:
        sebiOkPages.length < 3
          ? `Fetched ${sebiOkPages.length}/3 index pages; coverage incomplete.`
          : `Scanned ${uniqueFilings.length} recent filings across 3 index pages.`,
    });
  } else {
    sources.push({
      id: "sebi_filings",
      name: "SEBI Public Issues",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: sebiP1.error || "SEBI listing unreachable",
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
      note: "Announcements feed only (does not contain all prospectuses).",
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

  if (nseIpo.ok) {
    try {
      const data = JSON.parse(nseIpo.text);
      const list = Array.isArray(data) ? data : [];
      totalScanned += list.length;
      const hits = list
        .filter((row) => tokenMatch(`${row.companyName || ""} ${row.symbol || ""}`, query))
        .map((row) => ({
          source: "NSE Current IPOs",
          title: `${row.companyName || row.symbol} (${row.series || "IPO"})`,
          url: "https://www.nseindia.com/market-data/all-upcoming-issues-ipo",
          publishedDate: row.issueStartDate || null,
          stage: row.status || "Active/Upcoming",
          meta: {
            symbol: row.symbol || null,
            priceBand: row.issuePrice || null,
            issueStartDate: row.issueStartDate || null,
            issueEndDate: row.issueEndDate || null,
            issueSize: row.issueSize || null,
          },
        }));
      matches.push(...hits);
      sources.push({
        id: "nse_ipo",
        name: "NSE IPO",
        status: "Verified",
        scannedCount: list.length,
        matchCount: hits.length,
        note: `Scanned ${list.length} active/upcoming NSE issues.`,
      });
    } catch {
      sources.push({
        id: "nse_ipo",
        name: "NSE IPO",
        status: "Unavailable",
        scannedCount: 0,
        matchCount: 0,
        note: "Non-JSON response returned by NSE.",
      });
    }
  } else {
    sources.push({
      id: "nse_ipo",
      name: "NSE IPO",
      status: "Unavailable",
      scannedCount: 0,
      matchCount: 0,
      note: `${nseIpo.error} — NSE blocks direct serverless requests without a browser session.`,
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
      "Unmatched queries do not prove no IPO exists; only recent SEBI index pages, SEBI RSS, and permitted endpoints were checked.",
  });
}
