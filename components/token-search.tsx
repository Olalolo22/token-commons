"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Header token search.
 *
 * Resolves a symbol, name, or mint to a network + address and routes to the
 * token page. Results always show the network and a shortened mint: a bare
 * ticker is not an identifier, and two tokens can share one.
 */

interface Result {
  tokenId: string;
  network: string;
  address: string;
  symbol: string;
  name: string;
  coingeckoId: string | null;
  marketCapRank: number | null;
  isDemo: boolean;
  match: "registry" | "coingecko";
}

interface Payload {
  query: string;
  results: Result[];
  droppedUnresolved: number;
  degraded?: { source: string; error: string }[];
}

function abbreviate(addr: string) {
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

export function TokenSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [payload, setPayload] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 1) {
      setPayload(null);
      setError(null);
      setLoading(false);
      return;
    }
    const mySeq = ++seq.current;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/tokens/search?q=${encodeURIComponent(term)}`, {
          headers: { accept: "application/json" },
        });
        const body = (await res.json()) as Payload & { error?: string; detail?: string };
        if (mySeq !== seq.current) return;
        if (!res.ok) {
          setError(body.error ?? `search failed (${res.status})`);
          setPayload(null);
        } else {
          setError(null);
          setPayload(body);
          setActive(0);
        }
      } catch (err) {
        if (mySeq !== seq.current) return;
        setError(err instanceof Error ? err.message : "search failed");
        setPayload(null);
      } finally {
        if (mySeq === seq.current) setLoading(false);
      }
    }, 260);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const results = payload?.results ?? [];

  function go(r: Result) {
    setOpen(false);
    setQ("");
    router.push(`/token/${encodeURIComponent(r.network)}/${encodeURIComponent(r.address)}`);
  }

  return (
    <div ref={boxRef} className="relative">
      <div className="flex items-center gap-2 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-1.5 focus-within:border-violet-500/60">
        <svg
          viewBox="0 0 24 24"
          className="h-3.5 w-3.5 shrink-0 text-ink-400"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m16.5 16.5 4 4" strokeLinecap="round" />
        </svg>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            }
            if (e.key === "Enter") {
              const pick = results[active] ?? results[0];
              if (pick) go(pick);
            }
          }}
          placeholder="Search symbol or mint address"
          aria-label="Search tokens"
          className="w-40 bg-transparent text-[12.5px] text-ink-100 placeholder:text-ink-500 focus:outline-none sm:w-52"
        />
        {loading ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" /> : null}
      </div>

      {open && q.trim().length > 0 ? (
        <div className="absolute right-0 z-50 mt-2 w-[380px] overflow-hidden rounded-lg border border-ink-700 bg-ink-900 shadow-xl shadow-black/40">
          {error ? (
            <p className="px-3 py-3 text-[12px] text-amber-400">{error}</p>
          ) : loading && results.length === 0 ? (
            <p className="px-3 py-3 text-[12px] text-ink-400">Searching…</p>
          ) : results.length === 0 ? (
            <p className="px-3 py-3 text-[12px] text-ink-400">
              No Solana token resolves for “{q.trim()}”.
            </p>
          ) : (
            <ul className="max-h-[340px] overflow-y-auto">
              {results.map((r, i) => (
                <li key={r.address}>
                  <button
                    type="button"
                    onMouseEnter={() => setActive(i)}
                    onClick={() => go(r)}
                    className={`flex w-full flex-col gap-0.5 px-3 py-2.5 text-left transition ${
                      i === active ? "bg-ink-850" : ""
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-ink-100">{r.symbol}</span>
                      <span className="truncate text-[11.5px] text-ink-400">{r.name}</span>
                      {r.isDemo ? (
                        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1 text-[9.5px] uppercase tracking-wider text-amber-400">
                          demo
                        </span>
                      ) : null}
                    </span>
                    <span className="tnum flex items-center gap-1.5 text-[10.5px] text-ink-500">
                      <span className="text-ink-400">{r.network}</span>
                      <span>·</span>
                      <span>{abbreviate(r.address)}</span>
                      {r.match === "coingecko" ? (
                        <>
                          <span>·</span>
                          <span className="text-ink-400">CoinGecko</span>
                        </>
                      ) : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="border-t border-ink-800 px-3 py-2 text-[10.5px] text-ink-500">
            {payload?.degraded?.length ? (
              <p className="mb-1 text-amber-400">{payload.degraded[0].error}</p>
            ) : null}
            {payload && payload.droppedUnresolved > 0
              ? `${payload.droppedUnresolved} CoinGecko match${
                  payload.droppedUnresolved === 1 ? "" : "es"
                } hidden — no Solana mint to open. `
              : ""}
            Identity only. Prices load on the token page with their retrieval time.
          </div>
        </div>
      ) : null}
    </div>
  );
}
