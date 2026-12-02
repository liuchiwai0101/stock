import type { Fill, ModelId, Position } from "@/lib/types";

export type PublishedBookPnL = {
  startingCash: number;
  cash: number;
  equity: number;
  totalPnL: number;
  totalPnLPct: number;
  unrealizedPnL: number;
  realizedPnL: number;
};

export type PublishedAutoTrades = {
  generatedAt: string;
  scanGeneratedAt: string;
  autoBuy: boolean;
  autoSell: boolean;
  cash: number;
  positions: Position[];
  fills: Fill[];
  pnl: PublishedBookPnL;
};

export type PublishedScoredCall = {
  date: string;
  symbol: string;
  name: string;
  signal: string;
  expectedReturn: number;
  actualReturn: number;
  directionHit: boolean;
  horizonHit: boolean | null;
};

export type PublishedReview = {
  generatedAt: string;
  scanGeneratedAt: string;
  priorScanGeneratedAt: string;
  priorDate: string;
  scoredCalls: PublishedScoredCall[];
  liveHit: { hits: number; n: number; rate: number };
  horizonHit: { hits: number; n: number; rate: number };
  modelHits: Partial<Record<ModelId, { hits: number; n: number }>>;
  policy: {
    samples: number;
    liveHitRate: number;
    buyHurdleScale: number;
    confidenceScale: number;
    sizeScale: number;
    modelBoosts: Record<ModelId, number>;
  };
};

function publishedUrl(file: string): string {
  const base = (process.env.NEXT_PUBLIC_BASE_PATH ?? "").replace(/\/$/, "");
  return `${base}/data/${file}`;
}

async function fetchPublished<T>(file: string): Promise<T | null> {
  if (typeof window === "undefined") return null;
  try {
    const res = await fetch(publishedUrl(file), { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function fetchPublishedAutoTrades(): Promise<PublishedAutoTrades | null> {
  return fetchPublished<PublishedAutoTrades>("auto-trades.json");
}

export function fetchPublishedReview(): Promise<PublishedReview | null> {
  return fetchPublished<PublishedReview>("review.json");
}
