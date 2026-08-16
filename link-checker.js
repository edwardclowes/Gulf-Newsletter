#!/usr/bin/env node
/**
 * Newsletter Link Checker
 * Scans a plain-text/Markdown newsletter for hyperlinks, flags anything that
 * might be broken or point to the wrong destination, and prints a short
 * report for manual review. Errs on the side of flagging when uncertain.
 *
 * Usage:  node link-checker.js path/to/newsletter.txt
 */

import { readFileSync } from "node:fs";
import { getDomain } from "tldts";
import * as cheerio from "cheerio";
import pLimit from "p-limit";
import Anthropic from "@anthropic-ai/sdk";
import * as dotenv from "dotenv";

dotenv.config();

const FETCH_TIMEOUT_MS = 15000;
const FETCH_CONCURRENCY = 6;
const MAX_BODY_BYTES = 250_000;
const LLM_BATCH_SIZE = 8;
const LLM_MODEL = "claude-sonnet-4-6";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ─── Known outlets: name → registrable domain(s) ──────────────────────────────
const KNOWN_OUTLETS = [
  { names: ["reuters"], domains: ["reuters.com"] },
  { names: ["bloomberg"], domains: ["bloomberg.com"] },
  { names: ["financial times", "ft"], domains: ["ft.com"] },
  { names: ["wall street journal", "wsj"], domains: ["wsj.com"] },
  { names: ["associated press", "ap"], domains: ["apnews.com"] },
  { names: ["bbc"], domains: ["bbc.com", "bbc.co.uk"] },
  { names: ["the economist", "economist"], domains: ["economist.com"] },
  { names: ["new york times", "nyt"], domains: ["nytimes.com"] },
  { names: ["washington post"], domains: ["washingtonpost.com"] },
  { names: ["cnbc"], domains: ["cnbc.com"] },
  { names: ["cnn"], domains: ["cnn.com"] },
  { names: ["the guardian", "guardian"], domains: ["theguardian.com"] },
  { names: ["axios"], domains: ["axios.com"] },
  { names: ["politico"], domains: ["politico.com"] },
  { names: ["s&p global"], domains: ["spglobal.com"] },
  { names: ["forbes"], domains: ["forbes.com"] },
  { names: ["yahoo finance"], domains: ["finance.yahoo.com", "yahoo.com"] },
  { names: ["marketwatch"], domains: ["marketwatch.com"] },
  { names: ["business insider"], domains: ["businessinsider.com"] },
  { names: ["the national"], domains: ["thenationalnews.com"] },
  { names: ["arab news"], domains: ["arabnews.com"] },
  { names: ["gulf news"], domains: ["gulfnews.com"] },
  { names: ["khaleej times"], domains: ["khaleejtimes.com"] },
  { names: ["meed"], domains: ["meed.com"] },
  { names: ["arabian business"], domains: ["arabianbusiness.com"] },
  { names: ["zawya"], domains: ["zawya.com"] },
  { names: ["al monitor", "al-monitor"], domains: ["al-monitor.com"] },
  { names: ["middle east eye"], domains: ["middleeasteye.net"] },
  { names: ["asharq al-awsat", "asharq al awsat"], domains: ["aawsat.com"] },
  { names: ["al arabiya"], domains: ["alarabiya.net"] },
  { names: ["argaam"], domains: ["argaam.com"] },
  { names: ["al jazeera"], domains: ["aljazeera.com"] },
  { names: ["trt world", "trt"], domains: ["trtworld.com"] },
  { names: ["anadolu agency", "aa"], domains: ["aa.com.tr"] },
  { names: ["wam", "emirates news agency"], domains: ["wam.ae"] },
  { names: ["spa", "saudi press agency"], domains: ["spa.gov.sa"] },
  { names: ["trade arabia"], domains: ["tradearabia.com"] },
  { names: ["the peninsula", "peninsula qatar"], domains: ["thepeninsulaqatar.com"] },
  { names: ["times of oman"], domains: ["timesofoman.com"] },
  { names: ["oman observer"], domains: ["omanobserver.om"] },
  { names: ["saudi gazette"], domains: ["saudigazette.com.sa"] },
  { names: ["kuwait times"], domains: ["kuwaittimes.com"] },
  { names: ["bna", "bahrain news agency"], domains: ["bna.bh"] },
  { names: ["qna", "qatar news agency"], domains: ["qna.org.qa"] },
  { names: ["middle east monitor", "memo"], domains: ["middleeastmonitor.com"] },
  { names: ["emirates 24|7", "emirates 247"], domains: ["emirates247.com"] },
  { names: ["al-ahram", "ahram"], domains: ["ahram.org.eg"] },
  { names: ["egypt independent"], domains: ["egyptindependent.com"] },
];

const DOMAIN_TO_OUTLET = new Map();
for (const outlet of KNOWN_OUTLETS) {
  for (const domain of outlet.domains) DOMAIN_TO_OUTLET.set(domain, outlet);
}

function normalize(str = "") {
  return String(str).toLowerCase().replace(/[^a-z0-9]/g, "");
}

// ─── Source-label detection ─────────────────────────────────────────────────
const SOURCE_LABEL_PATTERNS = [
  /\(([A-Z][A-Za-z0-9&.'\- ]{1,40})\)/,
  /[-—–]\s*([A-Z][A-Za-z0-9&.'\- ]{1,40})\s*$/,
  /\bvia\s+([A-Z][A-Za-z0-9&.'\- ]{1,40})/,
  /\bsource:\s*([A-Za-z0-9&.'\- ]{1,40})/i,
];

// Words that show up in generic parentheticals/asides near a link but never
// name a news outlet — used to reject false hits from the fallback regexes.
const NON_OUTLET_WORDS = new Set([
  "api", "data", "draft", "photo", "image", "note", "update", "source",
  "link", "click", "here", "watch", "listen", "chart", "graph", "table",
  "file", "pdf", "test", "temp", "staging", "internal", "todo", "tbd",
  "see", "above", "below", "continued", "editor", "ed", "sic",
]);

function looksLikeOutletName(candidate) {
  const words = candidate.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.some((w) => NON_OUTLET_WORDS.has(w))) return false;
  return true;
}

function detectClaimedSource(windowText) {
  const lower = windowText.toLowerCase();
  for (const outlet of KNOWN_OUTLETS) {
    for (const name of outlet.names) {
      const re = new RegExp(`(?<![a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i");
      if (re.test(lower)) return outlet.names[0];
    }
  }

  for (const pattern of SOURCE_LABEL_PATTERNS) {
    const match = windowText.match(pattern);
    if (match) {
      const candidate = match[1].trim();
      if (candidate.length >= 2 && candidate.length <= 40 && looksLikeOutletName(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

// ─── Link extraction ─────────────────────────────────────────────────────────
function extractLinks(text) {
  const links = [];
  const markdownRanges = [];
  const mdLinkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

  let match;
  while ((match = mdLinkRe.exec(text))) {
    markdownRanges.push([match.index, match.index + match[0].length]);
    links.push({ index: match.index, text: match[1].trim(), url: match[2] });
  }

  const bareUrlRe = /https?:\/\/[^\s)>\]"']+/g;
  while ((match = bareUrlRe.exec(text))) {
    const insideMarkdown = markdownRanges.some(
      ([start, end]) => match.index >= start && match.index < end
    );
    if (insideMarkdown) continue;
    links.push({ index: match.index, text: match[0], url: match[0] });
  }

  links.sort((a, b) => a.index - b.index);

  const paragraphs = [];
  let offset = 0;
  for (const para of text.split(/\n\s*\n/)) {
    paragraphs.push({ start: offset, end: offset + para.length, text: para });
    offset += para.length + 2;
  }

  for (const link of links) {
    const para = paragraphs.find((p) => link.index >= p.start && link.index <= p.end);
    const rawParaText = para ? para.text : text.slice(Math.max(0, link.index - 200), link.index + 200);
    link.context = rawParaText.replace(/\s+/g, " ").trim().slice(0, 500);

    // Search only within this link's own paragraph so a source label from a
    // neighbouring story can't bleed across and get misattributed.
    link.claimedSource = detectClaimedSource(rawParaText);
  }

  return links;
}

// ─── Structural / pre-flight checks (no network) ──────────────────────────────
const PLACEHOLDER_HOSTS = new Set(["example.com", "example.org", "example.net", "test.com"]);
const HOMEPAGE_PATHS = new Set([
  "", "/", "/news", "/business", "/world", "/middle-east", "/home", "/en", "/index.html",
]);

function isPrivateHost(hostname) {
  return (
    /^localhost$/i.test(hostname) ||
    /\.local$/i.test(hostname) ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    hostname === "0.0.0.0" ||
    hostname === "::1"
  );
}

function preflightCheck(link) {
  let parsed;
  try {
    parsed = new URL(link.url);
  } catch {
    return { flags: [{ type: "INVALID_URL", reason: "not a well-formed URL" }], skipNetwork: true };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      flags: [{ type: "INTERNAL_OR_INVALID", reason: `non-http(s) link (${parsed.protocol})` }],
      skipNetwork: true,
    };
  }
  if (isPrivateHost(parsed.hostname)) {
    return {
      flags: [{ type: "INTERNAL_OR_INVALID", reason: `points to an internal/local address (${parsed.hostname})` }],
      skipNetwork: true,
    };
  }
  if (PLACEHOLDER_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      flags: [{ type: "INTERNAL_OR_INVALID", reason: `points to a placeholder domain (${parsed.hostname})` }],
      skipNetwork: true,
    };
  }

  return { flags: [], skipNetwork: false, parsed };
}

// ─── Tier 2: domain / source-label heuristic ───────────────────────────────────
function checkSourceMatch(link, hostname) {
  if (!link.claimedSource) return [];

  const registrable = getDomain(hostname) || hostname;
  const labelNorm = normalize(link.claimedSource);
  const actualOutlet = DOMAIN_TO_OUTLET.get(registrable);

  if (actualOutlet) {
    const aliasMatch = actualOutlet.names.some((n) => normalize(n) === labelNorm);
    if (aliasMatch) return [];
    return [
      {
        type: "WRONG_SOURCE",
        reason: `labeled "${link.claimedSource}" but the link actually goes to ${actualOutlet.names[0]} (${registrable})`,
      },
    ];
  }

  const domainCore = normalize(registrable.replace(/\.[a-z.]+$/, ""));
  const fuzzyMatch = domainCore && (domainCore.includes(labelNorm) || labelNorm.includes(domainCore));
  if (fuzzyMatch) return [];

  return [
    {
      type: "WRONG_SOURCE",
      reason: `labeled "${link.claimedSource}" but link domain is "${registrable}", which doesn't obviously match — please verify`,
    },
  ];
}

function checkHomepagePattern(hostname, pathname) {
  if (HOMEPAGE_PATHS.has(pathname.toLowerCase().replace(/\/$/, "") || "/")) {
    return [
      {
        type: "SUSPICIOUS_PATTERN",
        reason: `links to a homepage/section front page (${hostname}${pathname}), not a specific article`,
      },
    ];
  }
  return [];
}

// ─── Tier 1: reachability + content fetch ──────────────────────────────────────
async function readBodyCapped(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let received = 0;
  let out = "";
  while (received < MAX_BODY_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    out += decoder.decode(value, { stream: true });
  }
  try {
    await reader.cancel();
  } catch {
    // ignore
  }
  return out;
}

const SOFT_404_PATTERNS = [
  /page not found/i,
  /404 error/i,
  /content (is )?no longer available/i,
  /this page (doesn't|does not) exist/i,
  /we can.?t find that page/i,
  /article not found/i,
  /this article (is|has been) (unavailable|removed)/i,
];

const BOT_CHALLENGE_PATTERNS = [
  /client challenge/i,
  /just a moment/i,
  /attention required/i,
  /checking your browser/i,
  /verify you are human/i,
  /enable javascript and cookies/i,
  /access denied/i,
  /unusual traffic/i,
];

const PAYWALL_PATTERNS = [
  /subscribe to (read|continue)/i,
  /sign in to (read|continue)/i,
  /for subscribers only/i,
  /create a free account to (read|continue)/i,
  /this content is for (our )?subscribers/i,
];

async function fetchLink(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
    });
    clearTimeout(timer);

    const result = { status: response.status, finalUrl: response.url, flags: [] };

    if (response.status === 401 || response.status === 403) {
      result.flags.push({
        type: "UNVERIFIABLE",
        reason: `site blocked the automated check (HTTP ${response.status}) — please check manually`,
      });
      result.blocked = true;
      return result;
    }

    if (response.status >= 400) {
      result.flags.push({ type: "BROKEN", reason: `HTTP ${response.status}` });
      return result;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("html")) {
      result.ok = true;
      result.nonHtml = true;
      return result;
    }

    const body = await readBodyCapped(response);
    const $ = cheerio.load(body);
    $("script, style, nav, footer, noscript").remove();
    const title = $("title").first().text().trim();
    const metaDescription =
      $('meta[name="description"]').attr("content") ||
      $('meta[property="og:description"]').attr("content") ||
      "";
    const bodyText = $("body").text().replace(/\s+/g, " ").trim();
    const snippet = bodyText.slice(0, 1500);

    const combined = `${title} ${metaDescription} ${snippet.slice(0, 300)}`;
    if (SOFT_404_PATTERNS.some((p) => p.test(combined))) {
      result.flags.push({
        type: "BROKEN",
        reason: "page returned HTTP 200 but its content looks like an error/not-found page",
      });
      return result;
    }

    if (BOT_CHALLENGE_PATTERNS.some((p) => p.test(combined))) {
      result.flags.push({
        type: "UNVERIFIABLE",
        reason: "page returned a bot-protection/challenge screen instead of real content — please check manually",
      });
      return result;
    }

    if (PAYWALL_PATTERNS.some((p) => p.test(combined)) || bodyText.length < 120) {
      result.flags.push({
        type: "UNVERIFIABLE",
        reason: "likely paywalled or has very little content — could not fully verify, please check manually",
      });
    }

    result.ok = true;
    result.title = title;
    result.metaDescription = metaDescription;
    result.snippet = snippet;
    return result;
  } catch (err) {
    clearTimeout(timer);
    let reason = `network error: ${err.message}`;
    if (err.name === "AbortError") reason = `request timed out after ${FETCH_TIMEOUT_MS / 1000}s`;
    else if (err.cause?.code === "ENOTFOUND") reason = "DNS lookup failed (domain doesn't exist)";
    else if (err.cause?.code === "ECONNREFUSED") reason = "connection refused";
    else if (err.cause?.code?.startsWith("ERR_TLS") || err.cause?.code === "CERT_HAS_EXPIRED")
      reason = "SSL/certificate error";
    return { flags: [{ type: "BROKEN", reason }] };
  }
}

// ─── Tier 3: LLM content verification ───────────────────────────────────────────
async function runLlmBatch(anthropic, batch) {
  const items = batch.map((entry, i) => ({
    id: i,
    context: entry.link.context,
    claimed_source: entry.link.claimedSource || null,
    fetched_title: entry.fetch.title || null,
    fetched_description: entry.fetch.metaDescription || null,
    fetched_snippet: (entry.fetch.snippet || "").slice(0, 600) || null,
  }));

  const response = await anthropic.messages.create({
    model: LLM_MODEL,
    max_tokens: 1200,
    system: `You are fact-checking hyperlinks in a Middle East business newsletter. For each item, decide whether the fetched page plausibly matches what the surrounding newsletter text and claimed source say it links to.

Judge based on topic/entity/event match, not exact wording. A mismatch means the page is clearly about something else, the wrong company/country/story, or from an unrelated/wrong outlet.

IMPORTANT: False positives (flagging a correct link) are far preferable to false negatives (missing a genuinely wrong link). If you are not confident it's a correct match, mark it "uncertain" rather than "match".

Respond with ONLY a raw JSON array, no preamble, no code fences:
[{"id": 0, "verdict": "match" | "mismatch" | "uncertain", "reason": "one short sentence, omit for match"}]`,
    messages: [{ role: "user", content: JSON.stringify(items, null, 2) }],
  });

  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

  const jsonMatch = text.match(/\[[\s\S]*\]/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : text);
}

async function runTier3(candidates) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { skipped: true, reason: "no ANTHROPIC_API_KEY set" };
  }
  if (candidates.length === 0) return { skipped: false };

  const anthropic = new Anthropic({ apiKey });
  let failedBatches = 0;

  for (let i = 0; i < candidates.length; i += LLM_BATCH_SIZE) {
    const batch = candidates.slice(i, i + LLM_BATCH_SIZE);
    try {
      const verdicts = await runLlmBatch(anthropic, batch);
      for (const v of verdicts) {
        const entry = batch[v.id];
        if (!entry) continue;
        if (v.verdict === "mismatch") {
          entry.link.flags.push({ type: "CONTENT_MISMATCH", reason: v.reason || "content does not match" });
        } else if (v.verdict === "uncertain") {
          entry.link.flags.push({ type: "UNCERTAIN", reason: v.reason || "could not confidently verify match" });
        }
      }
    } catch (err) {
      failedBatches++;
      console.error(`  ! LLM check failed for a batch of ${batch.length} links: ${err.message}`);
    }
  }

  return { skipped: false, failedBatches };
}

// ─── Duplicate URL detection ────────────────────────────────────────────────────
function checkDuplicates(links) {
  const groups = new Map();
  for (const link of links) {
    let key;
    try {
      const u = new URL(link.url);
      key = `${u.origin}${u.pathname}`.replace(/\/$/, "").toLowerCase();
    } catch {
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(link);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Anchor text alone (e.g. just "Reuters") is often too generic to tell stories
    // apart, so compare the surrounding context instead — different paragraphs
    // sharing one URL is the real signal of a likely copy-paste error.
    const distinctContexts = new Set(group.map((l) => normalize(l.context)));
    if (distinctContexts.size < 2) continue;
    for (const link of group) {
      const others = group.filter((l) => l !== link).map((l) => `"${l.text}"`).join(", ");
      link.flags.push({
        type: "DUPLICATE_URL",
        reason: `same URL is also used for: ${others} — check this is the intended link for both`,
      });
    }
  }
}

// ─── Report ──────────────────────────────────────────────────────────────────
function printReport(links, tier3Result) {
  const flagged = links.filter((l) => l.flags.length > 0);
  console.log(`\n${links.length} link${links.length === 1 ? "" : "s"} checked, ${flagged.length} flagged for review.\n`);

  if (flagged.length === 0) {
    console.log("No links flagged. Still worth a quick manual skim.\n");
  } else {
    for (const link of flagged) {
      console.log(`- "${link.text}" -> ${link.url}`);
      for (const flag of link.flags) {
        console.log(`    ${flag.type}: ${flag.reason}`);
      }
    }
    console.log("");
  }

  if (tier3Result?.skipped) {
    console.log(`Note: content verification skipped (${tier3Result.reason}).\n`);
  } else if (tier3Result?.failedBatches) {
    console.log(`Note: content verification failed for ${tier3Result.failedBatches} batch(es) — those links only got technical/domain checks.\n`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("Usage: node link-checker.js path/to/newsletter.txt");
    process.exit(1);
  }

  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    console.error(`Could not read file: ${err.message}`);
    process.exit(1);
  }

  const links = extractLinks(text).map((l) => ({ ...l, flags: [] }));
  if (links.length === 0) {
    console.log("No links found in this file.");
    return;
  }

  console.log(`Checking ${links.length} link(s) in ${filePath} ...`);

  const limit = pLimit(FETCH_CONCURRENCY);
  const tier3Candidates = [];

  await Promise.all(
    links.map((link) =>
      limit(async () => {
        const pre = preflightCheck(link);
        link.flags.push(...pre.flags);
        if (pre.skipNetwork) return;

        link.flags.push(...checkSourceMatch(link, pre.parsed.hostname));
        link.flags.push(...checkHomepagePattern(pre.parsed.hostname, pre.parsed.pathname));

        const fetchResult = await fetchLink(link.url);
        link.flags.push(...fetchResult.flags);

        if (fetchResult.ok && !fetchResult.nonHtml && (fetchResult.title || fetchResult.snippet)) {
          tier3Candidates.push({ link, fetch: fetchResult });
        }
      })
    )
  );

  checkDuplicates(links);

  console.log("Running content verification...");
  const tier3Result = await runTier3(tier3Candidates);

  printReport(links, tier3Result);

  process.exitCode = links.some((l) => l.flags.length > 0) ? 1 : 0;
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
