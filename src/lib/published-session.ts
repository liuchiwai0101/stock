import { defaultPolicy, updatePolicy } from "@/lib/adaptive-policy";
import { planAutoTrades } from "@/lib/auto-trade";
import { DEFAULT_AUTO_TRADE_SETTINGS } from "@/lib/auto-trade-settings";
import { evaluateHorizon, evaluatePrediction, horizonHitRate, liveHitRate } from "@/lib/evaluate-predictions";
import { businessDaysBetween } from "@/lib/market-hours";
import { computeBookPnL } from "@/lib/pnl";
import type { LoggedPrediction } from "@/lib/prediction-log";
import { modelHitRates } from "@/lib/prediction-log";
import type { PublishedAutoTrades, PublishedBookPnL, PublishedReview } from "@/lib/published-data";
import type { SavedScan } from "@/lib/scan-cache";
import { isScanFreshToday } from "@/lib/scan-freshness";
import { applyTrade, emptyPortfolio, STARTING_CASH, type TradeRequest } from "@/lib/trading";
import type { Fill, Portfolio } from "@/lib/types";

const SCHEDULED_SETTINGS = {
  ...DEFAULT_AUTO_TRADE_SETTINGS,
  enabled: true,
  sellOnSellSignal: true,
};

function publishedPnL(pnl: ReturnType<typeof computeBookPnL>): PublishedBookPnL {
  return {
    startingCash: pnl.startingCash,
    cash: pnl.cash,
    equity: pnl.equity,
    totalPnL: pnl.totalPnL,
    totalPnLPct: pnl.totalPnLPct,
    unrealizedPnL: pnl.unrealizedPnL,
    realizedPnL: pnl.realizedPnL,
  };
}

/** Restore the shared paper book. Older files stored fills only, so those buys are replayed. */
export function portfolioFromPublished(published: Partial<PublishedAutoTrades> | null | undefined): Portfolio {
  if (!published) return emptyPortfolio();
  const fills = Array.isArray(published.fills) ? published.fills : [];
  if (Array.isArray(published.positions) && published.positions.length > 0 && typeof published.cash === "number") {
    return { cash: published.cash, positions: published.positions, fills };
  }
  const ordered = [...fills].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  let book = emptyPortfolio();
  for (const fill of ordered) {
    const result = applyTrade(book, {
      symbol: fill.symbol,
      name: fill.name,
      side: fill.side,
      shares: fill.shares,
      price: fill.price,
      note: fill.note,
    });
    if (result.ok) book = result.portfolio;
  }
  return { cash: book.cash, positions: book.positions, fills };
}

/**
 * Apply the scheduled paper round to the shared book.
 * A stale scan returns null so yesterday's file is left untouched.
 * Buys and sells both run. Sells need the open positions carried in that book.
 */
export function advancePublishedBook(args: {
  previous?: Partial<PublishedAutoTrades> | null;
  quotes: SavedScan["quotes"];
  scanGeneratedAt: string;
  now?: Date;
}): PublishedAutoTrades | null {
  const now = args.now ?? new Date();
  if (!isScanFreshToday(args.scanGeneratedAt, now)) return null;

  let book = portfolioFromPublished(args.previous);
  const plan = planAutoTrades({
    quotes: args.quotes,
    scanGeneratedAt: args.scanGeneratedAt,
    portfolio: book,
    settings: SCHEDULED_SETTINGS,
    requireFreshToday: true,
    now,
  });
  if (plan.ok) {
    for (const order of [...plan.sells, ...plan.buys]) {
      const result = applyTrade(book, order);
      if (!result.ok) continue;
      book = stampNewestFill(result.portfolio, order, args.scanGeneratedAt);
    }
  }

  const marks = Object.fromEntries(args.quotes.map((quote) => [quote.symbol, quote.last]));
  const pnl = publishedPnL(computeBookPnL(book, marks, STARTING_CASH));
  return {
    generatedAt: now.toISOString(),
    scanGeneratedAt: args.scanGeneratedAt,
    autoBuy: true,
    autoSell: true,
    cash: book.cash,
    positions: book.positions,
    fills: book.fills,
    pnl,
  };
}

function stampNewestFill(book: Portfolio, order: TradeRequest, scanGeneratedAt: string): Portfolio {
  const [newest, ...rest] = book.fills;
  if (!newest) return book;
  const stamped: Fill = {
    ...newest,
    id: `auto:${scanGeneratedAt}:${order.side}:${order.symbol}:${book.fills.length}`,
    at: scanGeneratedAt,
    note: order.note ?? newest.note,
  };
  return { ...book, fills: [stamped, ...rest] };
}

/** Paper round from a fresh scan and an empty book. A stale scan returns null. */
export function buildPublishedAutoTrades(scan: SavedScan, now = new Date()): PublishedAutoTrades | null {
  return advancePublishedBook({ quotes: scan.quotes, scanGeneratedAt: scan.generatedAt, now });
}

/** Score earlier suggestions against later prices and retune the ensemble policy. */
export function buildPublishedReview(args: {
  predictions: LoggedPrediction[];
  marks: Record<string, number>;
  today: string;
  scanGeneratedAt: string;
  priorScanGeneratedAt: string;
  priorDate: string;
  now?: Date;
}): PublishedReview | null {
  const evaluatedAt = (args.now ?? new Date()).toISOString();
  const scored: LoggedPrediction[] = [];

  for (const row of args.predictions) {
    const mark = args.marks[row.symbol];
    if (!(mark > 0) || !(row.last > 0) || !(row.date < args.today)) continue;
    let next = evaluatePrediction(row, mark, evaluatedAt);
    if (!next.evaluated) continue;
    if (businessDaysBetween(row.date, args.today) >= row.horizon) {
      next = evaluateHorizon(next, mark, evaluatedAt);
    }
    scored.push(next);
  }
  if (!scored.length) return null;

  const hit = liveHitRate(scored);
  const horizon = horizonHitRate(scored);
  const hitsByModel = modelHitRates(scored);
  const policy = updatePolicy(defaultPolicy(), {
    samples: hit.n,
    liveHitRate: hit.rate,
    horizonSamples: horizon.n,
    horizonHitRate: horizon.rate,
    modelHitRates: hitsByModel,
    modelHitRatesCalm: modelHitRates(scored, "calm"),
    modelHitRatesHigh: modelHitRates(scored, "high"),
    tradingWinRate: 0.5,
    tradingPnL: 0,
  });

  return {
    generatedAt: evaluatedAt,
    scanGeneratedAt: args.scanGeneratedAt,
    priorScanGeneratedAt: args.priorScanGeneratedAt,
    priorDate: args.priorDate,
    scoredCalls: scored.map((row) => ({
      date: row.date,
      symbol: row.symbol,
      name: row.name,
      signal: row.signal,
      expectedReturn: row.expectedReturn,
      actualReturn: row.evaluated?.actualReturn ?? 0,
      directionHit: Boolean(row.evaluated?.directionHit),
      horizonHit: row.horizonEvaluated ? row.horizonEvaluated.directionHit : null,
    })),
    liveHit: { hits: hit.hits, n: hit.n, rate: hit.rate },
    horizonHit: { hits: horizon.hits, n: horizon.n, rate: horizon.rate },
    modelHits: hitsByModel,
    policy: {
      samples: policy.samples,
      liveHitRate: policy.liveHitRate,
      buyHurdleScale: policy.buyHurdleScale,
      confidenceScale: policy.confidenceScale,
      sizeScale: policy.sizeScale,
      modelBoosts: policy.modelBoosts,
    },
  };
}
