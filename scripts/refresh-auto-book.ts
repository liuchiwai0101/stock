import { readFile, writeFile, mkdir } from "node:fs/promises";
import { defaultPolicy } from "../src/lib/adaptive-policy";
import { runForecast } from "../src/lib/forecast";
import { loadQuote } from "../src/lib/market";
import type { PublishedAutoTrades } from "../src/lib/published-data";
import { advancePublishedBook, portfolioFromPublished } from "../src/lib/published-session";
import type { SavedScan } from "../src/lib/scan-cache";
import type { CompanyForecast } from "../src/lib/types";

async function main() {
  const scan = JSON.parse(await readFile("data/us-scan.json", "utf8")) as SavedScan;
  const previous = JSON.parse(await readFile("data/auto-trades.json", "utf8")) as PublishedAutoTrades;
  const bySymbol = new Map(scan.quotes.map((quote) => [quote.symbol, quote]));
  const held = portfolioFromPublished(previous).positions;
  process.stdout.write(`Refreshing ${held.length} open paper names.\n`);
  for (const position of held) {
    const series = await loadQuote(position.symbol, "5y", { allowSimulated: false });
    const forecast: CompanyForecast = runForecast(series, scan.horizon, defaultPolicy());
    bySymbol.set(forecast.symbol, forecast);
    process.stdout.write(
      `  ${forecast.symbol} ${forecast.signal} live ${forecast.liveReady} last ${forecast.last}\n`,
    );
  }
  const next = advancePublishedBook({
    previous,
    quotes: [...bySymbol.values()],
    scanGeneratedAt: scan.generatedAt,
  });
  if (!next) throw new Error(`Refusing to update the book from scan ${scan.generatedAt}`);
  const body = JSON.stringify(next);
  for (const dir of ["data", "docs/data"]) {
    await mkdir(dir, { recursive: true });
    await writeFile(`${dir}/auto-trades.json`, body);
  }
  const sells = next.fills.filter((fill) => fill.side === "SELL");
  process.stdout.write(
    `Book · open ${next.positions.length} · fills ${next.fills.length} · sells ${sells.length} (${sells.map((fill) => fill.symbol).join(", ") || "none"}) · total P&L ${next.pnl.totalPnL.toFixed(2)}\n`,
  );
}

void main();
