import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { copyFileSync, existsSync } from "node:fs";
import { promisify } from "node:util";
import { runForecast } from "../src/lib/forecast";
import { loadQuote } from "../src/lib/market";
import { defaultPolicy } from "../src/lib/adaptive-policy";
import { mapPool } from "../src/lib/scan-pool";
import { todayCaptureKey } from "../src/lib/scan-history";
import { dateKeyInTimeZone, CAPTURE_TIMEZONE } from "../src/lib/market-hours";
import { predictionsFromPriorScan } from "../src/lib/prior-predictions";
import type { PublishedAutoTrades } from "../src/lib/published-data";
import { advancePublishedBook, buildPublishedReview, portfolioFromPublished } from "../src/lib/published-session";
import { slimForecastForPublish, type SavedScan } from "../src/lib/scan-cache";
import type { CompanyForecast, Horizon } from "../src/lib/types";
import { companiesFromNasdaqFiles, loadUsEquityUniverse } from "../src/lib/us-universe";

const execFileAsync = promisify(execFile);
const MIN_US_SYMBOLS = 2000;

const HORIZON: Horizon = 21;
const CONCURRENCY = 8;
const BATCH = 80;
const SCAN_CANDIDATES = ["data/us-scan.json", "docs/data/us-scan.json", "public/data/us-scan.json"];

async function readScan(path: string): Promise<SavedScan | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as SavedScan;
    if (!parsed?.generatedAt || !Array.isArray(parsed.quotes)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeJson(name: string, value: unknown) {
  const body = JSON.stringify(value);
  for (const dir of ["public/data", "data", "docs/data"]) {
    await mkdir(dir, { recursive: true });
    await writeFile(`${dir}/${name}`, body);
  }
}

async function curlText(url: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "curl",
    ["-fsSL", "--retry", "3", "--retry-delay", "2", "-A", "Mozilla/5.0", url],
    { maxBuffer: 20 * 1024 * 1024, timeout: 60_000 },
  );
  return stdout.toString();
}

/** Nasdaq's edge blocks node fetch. Curl still receives the symbol directory. */
async function loadFullUsSymbols(): Promise<string[]> {
  try {
    const live = await loadUsEquityUniverse(true);
    if (live.length >= MIN_US_SYMBOLS) {
      process.stdout.write(`US directory via fetch: ${live.length} names.\n`);
      return live.map((company) => company.symbol);
    }
    process.stderr.write(`US directory via fetch returned ${live.length} names.\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : "directory failed";
    process.stderr.write(`US directory via fetch failed: ${message}\n`);
  }

  const nasdaq = await curlText("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt");
  const other = await curlText("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt");
  const parsed = companiesFromNasdaqFiles(nasdaq, other);
  if (parsed.length < MIN_US_SYMBOLS) {
    throw new Error(`Refusing scan: symbol directory has ${parsed.length} names, need at least ${MIN_US_SYMBOLS}.`);
  }
  process.stdout.write(`US directory via curl: ${parsed.length} names.\n`);
  return parsed.map((company) => company.symbol);
}

async function readPreviousBook(): Promise<PublishedAutoTrades | null> {
  for (const path of ["data/auto-trades.json", "docs/data/auto-trades.json"]) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as PublishedAutoTrades;
      if (Array.isArray(parsed.fills)) return parsed;
    } catch {
      // Try the next copy.
    }
  }
  return null;
}

async function quotesForBook(scan: SavedScan, previous: PublishedAutoTrades | null): Promise<CompanyForecast[]> {
  const bySymbol = new Map(scan.quotes.map((quote) => [quote.symbol, quote]));
  const held = portfolioFromPublished(previous).positions;
  for (const position of held) {
    try {
      const series = await loadQuote(position.symbol, "5y", { allowSimulated: false });
      bySymbol.set(position.symbol, runForecast(series, HORIZON, defaultPolicy()));
    } catch (err) {
      const message = err instanceof Error ? err.message : "forecast failed";
      process.stderr.write(`  held ${position.symbol} FAIL ${message}\n`);
    }
  }
  return [...bySymbol.values()];
}

async function publishSession(scan: SavedScan, prior: SavedScan | null) {
  const now = new Date();
  const today = todayCaptureKey(now);
  const scanDay = dateKeyInTimeZone(new Date(scan.generatedAt), CAPTURE_TIMEZONE);
  const previous = await readPreviousBook();
  const quotes = await quotesForBook(scan, previous);
  const trades = advancePublishedBook({
    previous,
    quotes,
    scanGeneratedAt: scan.generatedAt,
    now,
  });
  if (!trades) {
    throw new Error(
      `Refusing auto-trade fills for scan ${scan.generatedAt} (${scanDay}, Hong Kong today is ${today}).`,
    );
  }
  const sells = trades.fills.filter((fill) => fill.side === "SELL").length;
  await writeJson("auto-trades.json", trades);
  process.stdout.write(
    `Wrote paper book · ${trades.positions.length} open · ${trades.fills.length} fills · ${sells} sells · P&L ${trades.pnl.totalPnL.toFixed(2)} · scan ${scan.generatedAt} (${scanDay}).\n`,
  );

  if (!prior?.generatedAt || prior.generatedAt === scan.generatedAt) {
    process.stdout.write("No earlier scan to score for review.\n");
    return;
  }
  const priorDay = dateKeyInTimeZone(new Date(prior.generatedAt), CAPTURE_TIMEZONE);
  if (priorDay >= today) {
    process.stdout.write(`Prior scan ${prior.generatedAt} is not an earlier day. Review left unchanged.\n`);
    return;
  }

  const predictions = predictionsFromPriorScan(prior, now);
  const marks: Record<string, number> = {};
  const fresh = new Map(scan.quotes.map((quote) => [quote.symbol, quote.last]));
  const missing: string[] = [];
  for (const row of predictions) {
    const price = fresh.get(row.symbol);
    if (price && price > 0) marks[row.symbol] = price;
    else missing.push(row.symbol);
  }
  await mapPool(missing, CONCURRENCY, async (symbol) => {
    try {
      const series = await loadQuote(symbol, "5d", { allowSimulated: false });
      const last = series.bars.at(-1)?.close ?? 0;
      if (last > 0) marks[symbol] = last;
    } catch (err) {
      const message = err instanceof Error ? err.message : "mark failed";
      process.stderr.write(`  mark ${symbol} FAIL ${message}\n`);
    }
  });

  process.stdout.write(`Review marks ${Object.keys(marks).length}/${predictions.length}.\n`);
  const review = buildPublishedReview({
    predictions,
    marks,
    today,
    scanGeneratedAt: scan.generatedAt,
    priorScanGeneratedAt: prior.generatedAt,
    priorDate: priorDay,
    now,
  });
  if (!review) {
    process.stdout.write("No prior calls could be scored. Review file left unchanged.\n");
    return;
  }
  await writeJson("review.json", review);
  process.stdout.write(
    `Wrote review: ${review.liveHit.hits}/${review.liveHit.n} scored · live hit ${(review.liveHit.rate * 100).toFixed(0)}% · BUY hurdle ${review.policy.buyHurdleScale.toFixed(2)}× · prior ${priorDay}.\n`,
  );
}

async function main() {
  await mkdir("public/data", { recursive: true });
  const priorPath = SCAN_CANDIDATES.find((path) => existsSync(path));
  const prior = priorPath ? await readScan(priorPath) : null;
  if (priorPath && process.env.FORCE_FULL_US_SCAN !== "1") {
    if (priorPath !== "public/data/us-scan.json") {
      copyFileSync(priorPath, "public/data/us-scan.json");
    }
    process.stdout.write(`Reusing ${priorPath} (set FORCE_FULL_US_SCAN=1 to rescan). Not writing fills from a reused scan.\n`);
    return;
  }

  const symbols = await loadFullUsSymbols();
  const policy = defaultPolicy();
  const buyMap = new Map<string, CompanyForecast>();
  let processed = 0;
  let passed = 0;
  let errors = 0;

  for (let offset = 0; offset < symbols.length; offset += BATCH) {
    const batch = symbols.slice(offset, offset + BATCH);
    const scanned = await mapPool(batch, CONCURRENCY, async (symbol) => {
      try {
        const series = await loadQuote(symbol, "5y", { allowSimulated: false });
        return runForecast(series, HORIZON, policy);
      } catch {
        errors += 1;
        return null;
      }
    });
    processed += batch.length;
    passed += scanned.filter((q) => q?.liveReady).length;
    for (const quote of scanned) {
      if (quote && quote.liveReady && quote.signal === "BUY") {
        buyMap.set(quote.symbol, slimForecastForPublish(quote));
      }
    }
    process.stdout.write(
      `  scanned ${processed}/${symbols.length} · passed ${passed} · BUY ${buyMap.size} · miss ${errors}\n`,
    );
  }

  if (symbols.length > 100 && errors > symbols.length * 0.5) {
    throw new Error(`Full US scan aborted: ${errors}/${symbols.length} symbols failed. Previous scan left in place.`);
  }

  const quotes = [...buyMap.values()].sort((a, b) => {
    const hit = b.metrics.hitRate - a.metrics.hitRate;
    if (Math.abs(hit) > 1e-9) return hit;
    return b.confidence - a.confidence;
  });

  const scan: SavedScan = {
    horizon: HORIZON,
    generatedAt: new Date().toISOString(),
    scanMeta: {
      scanned: processed,
      total: symbols.length,
      passed,
      buyCount: quotes.length,
    },
    quotes,
  };

  await publishSession(scan, prior);
  await writeJson("us-scan.json", scan);
  process.stdout.write(
    `Wrote full U.S. scan: ${processed}/${symbols.length} scanned · ${quotes.length} BUY names · ${scan.generatedAt}.\n`,
  );
}

void main();
