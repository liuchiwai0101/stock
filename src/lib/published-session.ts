import { defaultPolicy, updatePolicy } from "@/lib/adaptive-policy";
import { planAutoTrades } from "@/lib/auto-trade";
import { DEFAULT_AUTO_TRADE_SETTINGS } from "@/lib/auto-trade-settings";
import { evaluateHorizon, evaluatePrediction, horizonHitRate, liveHitRate } from "@/lib/evaluate-predictions";
import { businessDaysBetween } from "@/lib/market-hours";
import type { LoggedPrediction } from "@/lib/prediction-log";
import { modelHitRates } from "@/lib/prediction-log";
import type { PublishedAutoTrades, PublishedReview } from "@/lib/published-data";
import type { SavedScan } from "@/lib/scan-cache";
import { isScanFreshToday } from "@/lib/scan-freshness";
import { applyTrade, emptyPortfolio } from "@/lib/trading";

/** Paper fills for a fresh scan. A stale scan, including the 2026-09-09 file, returns null. */
export function buildPublishedAutoTrades(scan: SavedScan, now = new Date()): PublishedAutoTrades | null {
  if (!isScanFreshToday(scan.generatedAt, now)) return null;

  const plan = planAutoTrades({
    quotes: scan.quotes,
    scanGeneratedAt: scan.generatedAt,
    portfolio: emptyPortfolio(),
    settings: { ...DEFAULT_AUTO_TRADE_SETTINGS, enabled: true },
    requireFreshToday: true,
    now,
  });
  if (!plan.ok) return null;

  let book = emptyPortfolio();
  for (const order of [...plan.sells, ...plan.buys]) {
    const result = applyTrade(book, order);
    if (result.ok) book = result.portfolio;
  }

  const fills = book.fills.map((fill) => ({
    ...fill,
    id: `auto:${scan.generatedAt}:${fill.side}:${fill.symbol}`,
    at: scan.generatedAt,
  }));
  if (!fills.length) return null;

  return {
    generatedAt: now.toISOString(),
    scanGeneratedAt: scan.generatedAt,
    fills,
  };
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
