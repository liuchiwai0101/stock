import { defaultPolicy } from "@/lib/adaptive-policy";
import { runForecast } from "@/lib/forecast";
import { CAPTURE_TIMEZONE, dateKeyInTimeZone } from "@/lib/market-hours";
import type { LoggedPrediction } from "@/lib/prediction-log";
import type { SavedScan } from "@/lib/scan-cache";
import { todayCaptureKey } from "@/lib/scan-history";
import type { QuoteSeries } from "@/lib/market";
import { volRegimeFromCloses } from "@/lib/vol-regime";

/**
 * Turn an earlier published US scan into prediction rows.
 * Ensemble fields stay as published. Model leans are rebuilt from bars on or before that scan day.
 */
export function predictionsFromPriorScan(scan: SavedScan, now = new Date()): LoggedPrediction[] {
  const captured = new Date(scan.generatedAt);
  if (Number.isNaN(captured.getTime())) return [];
  const date = dateKeyInTimeZone(captured, CAPTURE_TIMEZONE);
  if (date >= todayCaptureKey(now)) return [];

  const rows: LoggedPrediction[] = [];
  for (const quote of scan.quotes) {
    if (quote.signal !== "BUY" || !quote.liveReady || !(quote.last > 0)) continue;
    const bars = (quote.history ?? []).filter((bar) => bar.date <= date && bar.close > 0);
    let modelLeans: LoggedPrediction["modelLeans"] = {};
    let volRegime: LoggedPrediction["volRegime"] = "calm";
    if (bars.length >= 30) {
      try {
        const series: QuoteSeries = {
          symbol: quote.symbol,
          name: quote.name,
          currency: quote.currency || "USD",
          source: quote.source === "simulated" ? "simulated" : "yahoo",
          bars,
        };
        const forecast = runForecast(series, scan.horizon, defaultPolicy());
        modelLeans = Object.fromEntries(forecast.models.map((model) => [model.id, model.expectedReturn]));
        volRegime = volRegimeFromCloses(bars.map((bar) => bar.close));
      } catch {
        modelLeans = {};
      }
    }
    rows.push({
      id: `${date}:${quote.symbol}`,
      date,
      symbol: quote.symbol,
      name: quote.name,
      last: quote.last,
      targetPrice: quote.targetPrice,
      expectedReturn: quote.expectedReturn,
      signal: quote.signal,
      confidence: quote.confidence,
      horizon: scan.horizon,
      volRegime,
      modelLeans,
    });
  }
  return rows;
}
