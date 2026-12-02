"use client";

import { useEffect, useState } from "react";
import { AppNav } from "@/components/app-nav";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatMoney, formatPct } from "@/lib/format";
import { fetchPublishedAutoTrades, type PublishedAutoTrades } from "@/lib/published-data";
import type { Fill } from "@/lib/types";
import { cn } from "@/lib/utils";

const SCHEDULE = "05:20 HKT Tue–Sat, and 12:30 HKT Mon–Fri";

export function AutoTradePage() {
  const [book, setBook] = useState<PublishedAutoTrades | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    void fetchPublishedAutoTrades().then((next) => {
      setBook(next);
      setReady(true);
    });
  }, []);

  const fills = book?.fills ?? [];
  const positions = book?.positions ?? [];
  const pnl = book?.pnl;
  const autoBuy = book?.autoBuy ?? true;
  const autoSell = book?.autoSell ?? true;

  return (
    <div className="flex min-h-full flex-col">
      <AppNav subtitle="Paper auto trade" />
      <main className="mx-auto flex w-full max-w-[1100px] flex-1 flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Auto Trade</h1>
          <p className="text-sm text-white/45">
            Paper buys and sells run on a schedule ({SCHEDULE}). The shared book is shown here even when this
            browser has no local trades.
          </p>
        </div>

        <Card className="bg-[#10161d]">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Trading</CardTitle>
            <CardDescription>
              Last run {book ? new Date(book.generatedAt).toLocaleString() : ready ? "not published" : "…"}
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            <Control label="Auto buy" on={autoBuy} detail="BUY signals buy in the scheduled round." />
            <Control label="Auto sell" on={autoSell} detail="SELL signals sell the open paper position." />
          </CardContent>
        </Card>

        <Card className="bg-[#10161d]">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Overall P&L</CardTitle>
            <CardDescription>
              Equity against the $100,000 paper starting cash
              {pnl ? ` · cash ${formatMoney(pnl.cash)}` : ""}
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-4">
            <Stat label="Total P&L" value={pnl ? formatMoney(pnl.totalPnL) : "—"} tone={pnl?.totalPnL} />
            <Stat label="Return" value={pnl ? formatPct(pnl.totalPnLPct) : "—"} tone={pnl?.totalPnL} />
            <Stat label="Realized" value={pnl ? formatMoney(pnl.realizedPnL) : "—"} tone={pnl?.realizedPnL} />
            <Stat label="Unrealized" value={pnl ? formatMoney(pnl.unrealizedPnL) : "—"} tone={pnl?.unrealizedPnL} />
          </CardContent>
        </Card>

        <Card className="bg-[#10161d]">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Open positions · {positions.length}</CardTitle>
            <CardDescription>Shares still in the published paper book</CardDescription>
          </CardHeader>
          <CardContent>
            {positions.length === 0 ? (
              <p className="py-6 text-center text-sm text-white/45">
                {ready ? "No open paper positions." : "Loading published book…"}
              </p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="text-[10px] tracking-wide text-white/40 uppercase">
                  <tr className="border-b border-white/8">
                    <th className="py-2 pr-3 font-medium">Symbol</th>
                    <th className="py-2 pr-3 font-medium">Shares</th>
                    <th className="py-2 font-medium">Avg price</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((position) => (
                    <tr key={position.symbol} className="border-b border-white/6 last:border-0">
                      <td className="py-2 pr-3 font-medium">{position.symbol}</td>
                      <td className="py-2 pr-3 font-mono">{position.shares}</td>
                      <td className="py-2 font-mono">{formatMoney(position.avgPrice)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        <Card className="bg-[#10161d]">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Recent fills · {fills.length}</CardTitle>
            <CardDescription>Published buys and sells</CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {fills.length === 0 ? (
              <p className="py-6 text-center text-sm text-white/45">
                {ready ? "No fills yet." : "Loading published fills…"}
              </p>
            ) : (
              <FillTable fills={fills} />
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}

function Control({ label, on, detail }: { label: string; on: boolean; detail: string }) {
  return (
    <label className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/3 px-3 py-2 text-sm">
      <span>
        <span className="block">{label}</span>
        <span className="block text-xs text-white/45">{detail}</span>
      </span>
      <input type="checkbox" checked={on} onChange={() => undefined} aria-readonly="true" />
    </label>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: number }) {
  return (
    <div className="rounded-lg border border-white/10 bg-white/3 px-3 py-2">
      <div className="text-[10px] tracking-wide text-white/40 uppercase">{label}</div>
      <div
        className={cn(
          "font-mono text-sm sm:text-base",
          tone == null ? "text-white/90" : tone > 0 ? "text-emerald-300" : tone < 0 ? "text-rose-300" : "text-white/90",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function FillTable({ fills }: { fills: Fill[] }) {
  return (
    <table className="w-full min-w-[520px] text-left text-sm">
      <thead className="text-[10px] tracking-wide text-white/40 uppercase">
        <tr className="border-b border-white/8">
          <th className="py-2 pr-3 font-medium">When</th>
          <th className="py-2 pr-3 font-medium">Side</th>
          <th className="py-2 pr-3 font-medium">Symbol</th>
          <th className="py-2 pr-3 font-medium">Shares</th>
          <th className="py-2 font-medium">Price</th>
        </tr>
      </thead>
      <tbody>
        {fills.map((fill) => (
          <tr key={fill.id} className="border-b border-white/6 last:border-0">
            <td className="py-2 pr-3 text-xs text-white/50">{new Date(fill.at).toLocaleString()}</td>
            <td className="py-2 pr-3 font-medium">{fill.side}</td>
            <td className="py-2 pr-3">{fill.symbol}</td>
            <td className="py-2 pr-3 font-mono">{fill.shares}</td>
            <td className="py-2 font-mono">{formatMoney(fill.price)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
