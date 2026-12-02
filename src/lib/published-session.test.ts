import { describe, expect, it } from "vitest";
import { MODEL_IDS } from "./adaptive-policy";
import type { LoggedPrediction } from "./prediction-log";
import { predictionsFromPriorScan } from "./prior-predictions";
import { advancePublishedBook, buildPublishedAutoTrades, buildPublishedReview } from "./published-session";
import type { SavedScan } from "./scan-cache";
import type { CompanyForecast, ModelId } from "./types";

const NOW = new Date("2026-12-02T08:00:00.000Z");
const FRESH = "2026-12-02T07:30:00.000Z";
const STALE = "2026-09-09T07:20:12.656Z";

function quote(partial: Partial<CompanyForecast> & { symbol: string }): CompanyForecast {
  return {
    symbol: partial.symbol,
    name: partial.name ?? partial.symbol,
    currency: "USD",
    last: partial.last ?? 100,
    changePct: 0,
    source: "yahoo",
    history: partial.history ?? [],
    forecast: [],
    targetPrice: partial.targetPrice ?? 110,
    expectedReturn: partial.expectedReturn ?? 0.05,
    annualizedReturn: 0.2,
    signal: partial.signal ?? "BUY",
    rawSignal: partial.rawSignal ?? "BUY",
    confidence: 0.6,
    recommendedWeight: partial.recommendedWeight ?? 0.1,
    liveReady: partial.liveReady ?? true,
    metrics: {
      hitRate: partial.metrics?.hitRate ?? 0.6,
      mape: 0,
      rmse: 0,
      residualVol: 0.1,
    },
    weights: {} as CompanyForecast["weights"],
    models: [],
    backtest: {
      periodDays: 252,
      horizon: 21,
      trades: 1,
      winRate: 0.55,
      hitRate: 0.6,
      totalReturn: 0.1,
      benchmarkReturn: 0.05,
      sharpe: 0.5,
      maxDrawdown: 0.1,
      passed: true,
      checks: { hitRate: true, sharpe: true, drawdown: true, trades: true, direction: true },
      gates: {
        minHitRate: 0.48,
        minSharpe: 0.1,
        maxDrawdown: 0.35,
        minTrades: 1,
        minDirectionAccuracy: 0.5,
      },
      tradeLog: [],
      summary: "ok",
    },
    rationale: "",
  };
}

function scan(generatedAt: string, quotes: CompanyForecast[]): SavedScan {
  return {
    horizon: 21,
    generatedAt,
    scanMeta: { scanned: quotes.length, total: quotes.length, passed: quotes.length, buyCount: quotes.length },
    quotes,
  };
}

describe("buildPublishedAutoTrades", () => {
  it("refuses the 9 Sep scan", () => {
    const trades = buildPublishedAutoTrades(scan(STALE, [quote({ symbol: "AAPL" })]), NOW);
    expect(trades).toBeNull();
  });

  it("writes fills from a scan captured today in Hong Kong", () => {
    const trades = buildPublishedAutoTrades(
      scan(FRESH, [
        quote({ symbol: "AAPL", last: 100, expectedReturn: 0.08 }),
        quote({ symbol: "MSFT", last: 50, expectedReturn: 0.04, metrics: { hitRate: 0.52, mape: 0, rmse: 0, residualVol: 0.1 } }),
      ]),
      NOW,
    );
    expect(trades).not.toBeNull();
    expect(trades!.scanGeneratedAt).toBe(FRESH);
    expect(trades!.autoBuy).toBe(true);
    expect(trades!.autoSell).toBe(true);
    expect(trades!.positions.length).toBeGreaterThan(0);
    expect(trades!.fills.length).toBeGreaterThan(0);
    expect(trades!.pnl.startingCash).toBe(100_000);
    expect(trades!.fills.every((fill) => fill.at === FRESH)).toBe(true);
    expect(new Set(trades!.fills.map((fill) => fill.symbol)).size).toBe(trades!.fills.length);
  });

  it("sells a restored paper position when the fresh signal is SELL", () => {
    const bought = buildPublishedAutoTrades(scan(FRESH, [quote({ symbol: "AAPL", last: 100 })]), NOW);
    const fillsOnly = { ...bought!, positions: [], cash: undefined };
    const sold = advancePublishedBook({
      previous: fillsOnly,
      quotes: [quote({ symbol: "AAPL", signal: "SELL", rawSignal: "SELL", last: 110 })],
      scanGeneratedAt: FRESH,
      now: NOW,
    });
    expect(sold).not.toBeNull();
    expect(sold!.positions).toHaveLength(0);
    expect(sold!.fills.some((fill) => fill.side === "SELL" && fill.symbol === "AAPL")).toBe(true);
    expect(sold!.pnl.realizedPnL).toBeGreaterThan(0);
    expect(sold!.pnl.totalPnL).toBeGreaterThan(0);
  });
});

describe("published review", () => {
  it("rebuilds model leans from bars on or before the prior scan day", () => {
    const history = Array.from({ length: 45 }, (_, i) => {
      const close = 80 + i;
      const day = new Date(Date.UTC(2026, 6, 1 + i));
      const date = day.toISOString().slice(0, 10);
      return { date, close, open: close, high: close, low: close, volume: 1 };
    });
    const rows = predictionsFromPriorScan(
      scan(STALE, [quote({ symbol: "AAPL", last: 90, history })]),
      NOW,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.date).toBe("2026-09-09");
    expect(Object.keys(rows[0]?.modelLeans ?? {}).length).toBeGreaterThan(0);
  });

  it("scores prior calls and moves the BUY hurdle", () => {
    const leans = Object.fromEntries(MODEL_IDS.map((id) => [id, 0.04])) as Record<ModelId, number>;
    const predictions: LoggedPrediction[] = Array.from({ length: 6 }, (_, i) => ({
      id: `2026-09-09:S${i}`,
      date: "2026-09-09",
      symbol: `S${i}`,
      name: `Stock ${i}`,
      last: 100,
      targetPrice: 110,
      expectedReturn: 0.05,
      signal: "BUY",
      confidence: 0.6,
      horizon: 21,
      volRegime: "calm",
      modelLeans: leans,
    }));
    const marks = Object.fromEntries(predictions.map((row) => [row.symbol, 120]));
    const review = buildPublishedReview({
      predictions,
      marks,
      today: "2026-12-02",
      scanGeneratedAt: FRESH,
      priorScanGeneratedAt: STALE,
      priorDate: "2026-09-09",
      now: NOW,
    });
    expect(review).not.toBeNull();
    expect(review!.liveHit).toEqual({ hits: 6, n: 6, rate: 1 });
    expect(review!.horizonHit.n).toBe(6);
    expect(review!.policy.samples).toBe(6);
    expect(review!.policy.buyHurdleScale).toBeLessThan(1);
    expect(review!.policy.modelBoosts.holt).toBeGreaterThan(1);
    expect(review!.scoredCalls[0]?.directionHit).toBe(true);
  });
});
