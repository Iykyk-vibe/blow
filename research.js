const PROMPT = (q) => `Today is ${new Date().toISOString().slice(0, 10)}. Research the Indian IPO of "${q}". Prefer sebi.gov.in, nseindia.com, bseindia.com and the RHP. Never guess. No grey market premium. Reply with only JSON:
{"found":bool,"name":str,"fields":{KEY:{"value":num|str,"url":str,"conflict":str|null}},"why":[{"text":str,"url":str}],"whyNot":[{"text":str,"url":str}],"unknown":[str]}
KEY is one of: priceLow, priceHigh, lot, closeDate, closeTime, patNow, patPrev, ocf, eps, peerPE, ofsPct, topCustomerPct, issueSizeCr. Omit a KEY you did not find. Money in INR crore except price and eps. patNow and patPrev are full financial years. conflict = the other value if sources differ. why and whyNot: max 3, very simple English.`;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const q = String(req.query.q || "").trim();
  if (q.length < 2 || q.length > 120) return res.status(400).json({ error: "Type a company name or CIN." });
  const { ANTHROPIC_API_KEY: key, APP_PASSWORD: pass } = process.env;
  if (!key || !pass) return res.status(500).json({ error: "Set ANTHROPIC_API_KEY and APP_PASSWORD in Vercel." });
  if (req.headers["x-app-password"] !== pass) return res.status(401).json({ error: "Wrong password." });

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(55000),
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-5-5",
        max_tokens: 8000,
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 4 }],
        messages: [{ role: "user", content: PROMPT(q) }],
      }),
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: data.error?.message || "Research service failed." });

    const seen = new Set();
    let text = "";
    for (const b of data.content) {
      if (b.type === "text") text += b.text;
      if (b.type === "web_search_tool_result" && Array.isArray(b.content)) b.content.forEach((x) => seen.add(x.url));
    }
    const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    // Drop anything whose link did not come from a real search result
    for (const k of Object.keys(out.fields || {})) if (!seen.has(out.fields[k]?.url)) delete out.fields[k];
    out.why = (out.why || []).filter((x) => seen.has(x.url)).slice(0, 3);
    out.whyNot = (out.whyNot || []).filter((x) => seen.has(x.url)).slice(0, 3);
    out.checkedAt = new Date().toISOString();
    return res.status(200).json(out);
  } catch (e) {
    return res.status(502).json({ error: e.name === "TimeoutError" ? "Took too long. Try again." : "Could not read the research. Try again." });
  }
}
