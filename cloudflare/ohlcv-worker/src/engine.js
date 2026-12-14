/**
 * Candle + breakout engine. Works in Cloudflare Workers and Node.
 * DexScreener is the quote tape. We own the candles.
 */
import { buildFomoEntry, takeState } from '../../../fomoentry-engine.mjs';
import { barsToKl, caEntryState } from './ca-gate.js';
import { decisionCheck, pickDecisionHit } from './decision-check.js';
import { applySignals } from './ew-signals.js';
import { GMGN_EVERY_MS, GMGN_MIN_GAP_MS, fetchGmgnHot, fetchGmgnTrending } from './gmgn.js';
import {
  FOMO_HOLD_MS,
  FOMO_LEADERS_MS,
  FOMO_MIN_GAP_MS,
  FOMO_TOP100,
  FOMO_API,
  SOL_RPC,
  TOKEN_PROGRAM,
  TOKEN_2022,
  parseFomoTop100,
  slimFomoApiTrader,
  mintsFromTokenAccounts,
  newMints,
  clusterBuys,
  signalOf
} from './fomo-wallets.js';
export const WATCHLIST_DEFAULT = 'https://sasikar.github.io/Trading/data/ca-recents.json';
export const WATCHLIST_FALLBACK =
  'https://raw.githubusercontent.com/Sasikar/Trading/master/data/ca-recents.json';

export const TF_SEC = {
  '1m': 60,
  '5m': 300,
  '10m': 600,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '2h': 7200,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
  '1M': 2592000
};
export const TAPE_TFS = Object.keys(TF_SEC);
export const AUTO_TFS = TAPE_TFS.filter((tf) => tf !== '1m');
export const LONG_TFS = ['1d', '1w', '1M'];
export const ALL_TFS = [...TAPE_TFS];
/** Auto tape writes 5m+. 1m is on-demand only (open 1m / /run / /candles?tf=1m). */
export const AUTO_EVERY_MS = 5 * 60e3;
export const ALIGN_TFS = ['5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'];
/** Timeframes Entry Window actually serves (UI chips + /entry-window?tf=). */
export const EW_SETUP_TFS = ['5m', '15m', '1h', '2h', '4h', '1d', '1w'];
/** Fail-closed open window. Same 20 minutes on every EW TF — not scaled to candle size. */
export const EW_OPEN_MS = 20 * 60e3;
/** Parabolic + WOW DIP rows stay on the OMG tab this long. */
export const OMG_KEEP_MS = 7 * 86400e3;
export const OMG_MERGE_MS = 6 * 3600e3;
export const ALIGN_MIN = 2;
export const KEEP_LONG_MS = 730 * 86400e3;
/** One Gecko 1D page per this interval. Auto Dex poll is 5m (1m on-demand). */
export const GECKO_EVERY_MS = 3600e3;
export const HOLDERS_EVERY_MS = 15 * 60e3;
export { GMGN_EVERY_MS } from './gmgn.js';
/** Hunter Dex discover + score. Not the 60s saved-CA tape. */
export const HUNTER_EVERY_MS = 20 * 60e3;
/** On-demand sentiment (CoinGecko + Binance listings). Not the 60s tape. */
export const SENTIMENT_EVERY_MS = 20 * 60e3;
export const CEX_MARKET_IDS = {
  binance: 'Binance',
  'binance-us': 'Binance US',
  gdax: 'Coinbase',
  coinbase: 'Coinbase',
  coinbase_exchange: 'Coinbase',
  kraken: 'Kraken',
  okex: 'OKX',
  okx: 'OKX',
  bybit_spot: 'Bybit',
  bybit: 'Bybit',
  kucoin: 'KuCoin',
  gate: 'Gate.io',
  mexc: 'MEXC',
  bitget: 'Bitget',
  huobi: 'HTX',
  crypto_com: 'Crypto.com',
  upbit: 'Upbit',
  bithumb: 'Bithumb'
};

/** Closed bars required before NEW BREAKOUT is allowed. */
export const MIN_BARS = {
  '1m': 20,
  '5m': 16,
  '10m': 12,
  '15m': 12,
  '30m': 10,
  '1h': 8,
  '2h': 6,
  '4h': 6,
  '1d': 20,
  '1w': 8,
  '1M': 4
};

export function chainIdOf(chain) {
  const c = String(chain || '').toLowerCase();
  if (c === 'sol' || c === 'solana') return 'solana';
  if (c === 'eth' || c === 'ethereum') return 'ethereum';
  if (c === 'robinhood' || c === 'hood' || c === 'rh') return 'robinhood';
  if (c === 'base') return 'base';
  if (c === 'bsc' || c === 'bnb') return 'bsc';
  return c || 'solana';
}


export function dexHref(ca, chain, dexUrl) {
  if (dexUrl && /^https?:\/\//i.test(String(dexUrl))) return String(dexUrl);
  const k = String(ca || '').trim();
  if (!k) return '';
  const id = chainIdOf(chain) || 'solana';
  return 'https://dexscreener.com/' + id + '/' + k;
}


export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function bucketMs(t, sec) {
  return Math.floor(t / (sec * 1000)) * sec * 1000;
}

export function utcDay(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function utcWeekMon(t) {
  const day0 = utcDay(t);
  const dow = new Date(day0).getUTCDay();
  return day0 - ((dow + 6) % 7) * 86400e3;
}

export function utcMonth(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function bucketForTf(tf, t) {
  if (tf === '1w') return utcWeekMon(t);
  if (tf === '1M') return utcMonth(t);
  const sec = TF_SEC[tf];
  if (!sec) return utcDay(t);
  return bucketMs(t, sec);
}

export function geckoNetworkOf(chain) {
  const c = chainIdOf(chain);
  if (c === 'ethereum') return 'eth';
  if (c === 'solana') return 'solana';
  if (c === 'base') return 'base';
  if (c === 'bsc') return 'bsc';
  if (c === 'robinhood') return 'robinhood';
  return c;
}

export function resampleBars(bars, tf) {
  const map = {};
  for (const b of bars || []) {
    const t = bucketForTf(tf, b.t);
    if (!map[t]) {
      map[t] = {
        t,
        o: +b.o,
        h: +b.h,
        l: +b.l,
        c: +b.c,
        vol: +b.vol || 0,
        buys: b.buys || 0,
        sells: b.sells || 0,
        n: 1
      };
    } else {
      const x = map[t];
      x.h = Math.max(x.h, +b.h);
      x.l = Math.min(x.l, +b.l);
      x.c = +b.c;
      x.vol += +b.vol || 0;
      x.n += 1;
    }
  }
  return Object.keys(map)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => map[k]);
}

export function median(nums) {
  const a = (nums || []).filter((n) => Number.isFinite(n)).slice().sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export async function fetchJSON(url, tries = 2) {
  let last;
  const host = (() => {
    try {
      return new URL(url).host;
    } catch (e) {
      return 'fetch';
    }
  })();
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'TradingOhlcv/1.0' },
        cache: 'no-store'
      });
      if (r.status === 429) {
        last = new Error('HTTP 429 ' + host);
        if (FAIL_SINK) {
          FAIL_SINK(
            'http429',
            host + ' try ' + (i + 1) + '/' + tries + (i + 1 < tries ? ' · retry wait' : ' · give up'),
            { host, n: i + 1 }
          );
        }
        // Do not retry-storm 429s — that is how 18 coins turns into a ban.
        if (i + 1 < tries) await sleep(1600);
        continue;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + host);
      return await r.json();
    } catch (e) {
      last = e;
      if (i + 1 < tries) await sleep(280 * (i + 1));
    }
  }
  throw last || new Error('fetch failed ' + host);
}

let FAIL_SINK = null;
export function setFailSink(fn) {
  FAIL_SINK = typeof fn === 'function' ? fn : null;
}

export function pickBestPair(pairs, chain, ca) {
  const want = chainIdOf(chain);
  const caL = String(ca || '').toLowerCase();
  let list = (pairs || []).filter((p) => p && p.chainId === want);
  if (caL) {
    const exact = list.filter(
      (p) =>
        String((p.baseToken && p.baseToken.address) || '').toLowerCase() === caL ||
        String((p.quoteToken && p.quoteToken.address) || '').toLowerCase() === caL
    );
    if (exact.length) list = exact;
  }
  if (!list.length && caL) {
    list = (pairs || []).filter(
      (p) =>
        String((p.baseToken && p.baseToken.address) || '').toLowerCase() === caL ||
        String((p.quoteToken && p.quoteToken.address) || '').toLowerCase() === caL
    );
  }
  list.sort(
    (a, b) => +(((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0))
  );
  return list[0] || null;
}
export function pickHunterPair(pairs, chain, ca) {
  const want = chainIdOf(chain);
  const caL = String(ca || '').toLowerCase();
  let list = (pairs || []).filter((p) => p && p.chainId === want);
  if (caL) {
    const exact = list.filter(
      (p) =>
        String((p.baseToken && p.baseToken.address) || '').toLowerCase() === caL ||
        String((p.quoteToken && p.quoteToken.address) || '').toLowerCase() === caL
    );
    if (exact.length) list = exact;
  }
  if (!list.length) list = pairs || [];
  list = list.slice().sort(function (a, b) {
    return +(((b.volume && b.volume.h24) || 0) - ((a.volume && a.volume.h24) || 0));
  });
  return list[0] || null;
}

export async function fetchWatchlist(url) {
  const urls = [url, WATCHLIST_DEFAULT, WATCHLIST_FALLBACK].filter((u) => u && /^https?:/i.test(u));
  let last;
  for (const u of [...new Set(urls)]) {
    try {
      const j = await fetchJSON(u, 2);
      const items = j.items || (Array.isArray(j) ? j : []);
      return items
        .map((e) => ({
          chain: chainIdOf(e.chain || e.poolNetwork),
          ca: String(e.ca || '').trim(),
          name: e.name || e.base || '',
          poolAddress: e.poolAddress || ''
        }))
        .filter((e) => e.ca);
    } catch (e) {
      last = e;
    }
  }
  throw last || new Error('watchlist failed');
}

export async function fetchDexPair(ca) {
  const path = '/latest/dex/tokens/' + encodeURIComponent(ca);
  const j = await fetchJSON('https://api.dexscreener.com' + path, 1);
  return j.pairs || [];
}

/** One Dex HTTP call per chunk (not per coin). Proxy is skipped — it 429s. */
export async function fetchDexPairsForCas(cas, chunkSize = 12) {
  const uniq = [...new Set((cas || []).map((c) => String(c || '').trim()).filter(Boolean))];
  const byCa = new Map();
  let calls = 0;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const path = '/latest/dex/tokens/' + chunk.map(encodeURIComponent).join(',');
    calls++;
    try {
      const j = await fetchJSON('https://api.dexscreener.com' + path, 1);
      const pairs = j.pairs || [];
      for (const ca of chunk) {
        const caL = ca.toLowerCase();
        const mine = pairs.filter((p) => {
          const b = String((p.baseToken && p.baseToken.address) || '').toLowerCase();
          const q = String((p.quoteToken && p.quoteToken.address) || '').toLowerCase();
          return b === caL || q === caL;
        });
        byCa.set(ca, mine);
      }
    } catch (e) {
      for (const ca of chunk) byCa.set(ca, e);
    }
    if (i + chunkSize < uniq.length) await sleep(450);
  }
  byCa.calls = calls;
  return byCa;
}

export function pairToTick(pair, row, now) {
  const pc = pair.priceChange || {};
  const vol = pair.volume || {};
  const tx = pair.txns || {};
  const t5 = tx.m5 || {};
  return {
    t: now,
    price: +pair.priceUsd || 0,
    vol5m: +vol.m5 || 0,
    vol1h: +vol.h1 || 0,
    vol24h: +vol.h24 || 0,
    buys5m: +t5.buys || 0,
    sells5m: +t5.sells || 0,
    buys1h: +(tx.h1 && tx.h1.buys) || 0,
    sells1h: +(tx.h1 && tx.h1.sells) || 0,
    liq: +((pair.liquidity && pair.liquidity.usd) || 0),
    mcap: +(pair.marketCap || pair.fdv || 0) || 0,
    m5: +pc.m5 || 0,
    h1: +pc.h1 || 0,
    h6: +pc.h6 || 0,
    h24: +pc.h24 || 0,
    pairAddress: pair.pairAddress || row.poolAddress || '',
    dexUrl: pair.url || '',
    chain: pair.chainId || row.chain,
    name: row.name || (pair.baseToken && pair.baseToken.symbol) || row.ca.slice(0, 8)
  };
}

export function hunterLinks(ca, chain) {
  const ch = chainIdOf(chain);
  const dexChain = ch === 'solana' ? 'solana' : ch === 'robinhood' ? 'robinhood' : 'ethereum';
  const bm = dexChain;
  const links = {
    bubblemaps: 'https://app.bubblemaps.io/' + bm + '/token/' + ca,
    scanner: 'https://sasikar.github.io/Trading/scanner.html',
    dex: 'https://dexscreener.com/' + dexChain + '/' + ca
  };
  if (ch === 'solana') {
    links.trench = 'https://trench.bot/clusters/' + encodeURIComponent(ca);
    links.rugcheck = 'https://rugcheck.xyz/tokens/' + encodeURIComponent(ca);
    links.defade = 'https://defade.org/token/' + encodeURIComponent(ca);
    links.solsniffer = 'https://solsniffer.com/tokens/' + encodeURIComponent(ca);
  } else if (ch === 'robinhood') {
    links.tokensniffer = 'https://tokensniffer.com/';
  } else {
    links.honeypot = 'https://honeypot.is/ethereum?address=' + encodeURIComponent(ca);
    links.goplus = 'https://gopluslabs.io/token-security/1/' + ca;
  }
  return links;
}

export function hunterBand(mcap) {
  const x = +mcap || 0;
  if (x >= 20000 && x < 100000) return 'micro';
  if (x >= 100000 && x < 1000000) return 'small';
  if (x >= 1000000 && x < 10000000) return 'mid';
  if (x >= 10000000) return 'large';
  return '';
}

export function netHoldersFromPct(nowN, pct) {
  const n = +nowN;
  const p = +pct;
  if (!(n > 0) || !Number.isFinite(p)) return null;
  const r = p / 100;
  if (r <= -0.999) return null;
  return Math.round(n - n / (1 + r));
}

export function holderDeltaFromSnaps(snaps, now, windowMs, nowN) {
  const n = +nowN;
  if (!(n > 0) || !snaps || !snaps.length || !(windowMs > 0)) {
    return { net: null, pct: null, ready: false };
  }
  const want = now - windowMs;
  let best = null;
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i];
    if (!s || !(+s.n > 0)) continue;
    if (+s.t <= want + 12 * 60e3) {
      if (!best || Math.abs(+s.t - want) < Math.abs(+best.t - want)) best = s;
    }
  }
  if (!best) return { net: null, pct: null, ready: false };
  if (now - +best.t < windowMs * 0.7) return { net: null, pct: null, ready: false };
  const net = Math.round(n - +best.n);
  const pct = +best.n > 0 ? (net / +best.n) * 100 : null;
  return { net, pct, ready: true, from: +best.t };
}


/** Keep 30m samples for 48h, 6h samples to 10d, daily to 35d. */
export function compactHolderSnaps(snaps, now) {
  const cut = now - 35 * 86400e3;
  const rows = (snaps || []).filter((s) => s && +s.t >= cut && +s.n > 0).sort((a, b) => +a.t - +b.t);
  const out = [];
  const seenDay = new Set();
  const seen6h = new Set();
  for (let i = rows.length - 1; i >= 0; i--) {
    const s = rows[i];
    const age = now - +s.t;
    if (age <= 48 * 3600e3) {
      out.push(s);
      continue;
    }
    if (age <= 10 * 86400e3) {
      const k = Math.floor(+s.t / (6 * 3600e3));
      if (seen6h.has(k)) continue;
      seen6h.add(k);
      out.push(s);
      continue;
    }
    const day = Math.floor(+s.t / 86400e3);
    if (seenDay.has(day)) continue;
    seenDay.add(day);
    out.push(s);
  }
  return out.sort((a, b) => +a.t - +b.t);
}

export function hunterPass(tick, pair, now) {
  const band = hunterBand(tick.mcap);
  if (!band) return false;
  const created = pair && pair.pairCreatedAt ? +pair.pairCreatedAt : 0;
  if (created && now - created < 5 * 60e3) return false;
  const mom = momentumFromTick(tick);
  if (mom.stretched) return false;
  const m5 = tick.m5 || 0;
  const h1 = tick.h1 || 0;
  const vol = tick.vol5m || 0;
  if (band === 'micro') return m5 >= 1 && vol >= 50;
  if (band === 'small') return (m5 >= 0.4 || h1 >= 1) && vol >= 150;
  if (band === 'mid') return (m5 >= 0.2 || h1 >= 0.6) && vol >= 400;
  if (band === 'large') return (m5 >= 0.1 || h1 >= 0.4) && vol >= 800;
  return false;
}

/** High 24h/1h volume in the same four market-cap bands. Not a momentum pass. */
export function hunterVolPass(tick, pair, now) {
  const band = hunterBand(tick.mcap);
  if (!band) return false;
  const created = pair && pair.pairCreatedAt ? +pair.pairCreatedAt : 0;
  if (created && now - created < 5 * 60e3) return false;
  const liq = +tick.liq || 0;
  const v24 = +tick.vol24h || 0;
  const v1 = +tick.vol1h || 0;
  if (!(liq > 0)) return false;
  let floor24 = 0, floor1 = 0;
  if (band === 'micro') { floor24 = 80000; floor1 = 15000; }
  else if (band === 'small') { floor24 = 250000; floor1 = 40000; }
  else if (band === 'mid') { floor24 = 800000; floor1 = 120000; }
  else if (band === 'large') { floor24 = 2000000; floor1 = 250000; }
  else return false;
  if (v24 < floor24 && v1 < floor1) return false;
  if (v24 < liq * 0.12 && v1 < liq * 0.03) return false;
  const mcap = +tick.mcap || 0;
  if (mcap >= 80e6 && v24 < mcap * 0.04 && v24 < liq * 8) return false;
  return true;
}

export async function fetchHunterSeeds(opts) {
  const volumeOnly = !!(opts && opts.volumeOnly);
  const seeds = [];
  const boosted = new Set();
  let calls = 0;
  const skipBase = new Set([
    'so11111111111111111111111111111111111111112',
    'epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v',
    'es9vmfrzacermjfrf4h2fyd4kconky11mcce8benwnyb',
    'usd1ttgy1n9kd0ha3m4vf4xtw6y9ydefb7niascszpc',
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    '0xdac17f958d2ee523a2206206994597c13d831ec7',
    '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'
  ]);
  const push = (ca, chain, src, isBoost, pair) => {
    const a = String(ca || '').trim();
    if (!a) return;
    if (skipBase.has(a.toLowerCase())) return;
    const ch = chainIdOf(chain);
    if (ch !== 'solana' && ch !== 'ethereum' && ch !== 'robinhood') return;
    if (isBoost) boosted.add(a.toLowerCase());
    seeds.push({ ca: a, chain: ch, boosted: !!isBoost, src, pair: pair || null });
  };
  const skipSym = new Set(['weth', 'usdg', 'usdc', 'usdt', 'sol', 'eth', 'wbtc']);
  for (const q of ['pumpswap', 'pump.fun', 'SOL', 'pepe', 'ETH', 'robinhood', 'raydium', 'meteora', 'uniswap']) {
    try {
      calls++;
      const s = await fetchJSON('https://api.dexscreener.com/latest/dex/search?q=' + encodeURIComponent(q), 1);
      const pairs = (s.pairs || []).slice().sort(function (a, b) {
        return +(((b.volume && b.volume.h24) || 0) - ((a.volume && a.volume.h24) || 0));
      });
      for (const p of pairs) {
        if (!p) continue;
        const ch = chainIdOf(p.chainId);
        if (ch !== 'solana' && ch !== 'ethereum' && ch !== 'robinhood') continue;
        const sym = String((p.baseToken && p.baseToken.symbol) || '').toLowerCase();
        if (skipSym.has(sym)) continue;
        const ca = p.baseToken && p.baseToken.address;
        push(ca, ch, 'search', false, p);
      }
    } catch (e) {}
  }
  if (!volumeOnly) {
    try {
      calls++;
      const prof = await fetchJSON('https://api.dexscreener.com/token-profiles/latest/v1', 1);
      for (const p of prof || []) {
        push(p.tokenAddress, p.chainId, 'profile', false, null);
      }
    } catch (e) {}
    try {
      calls++;
      const b = await fetchJSON('https://api.dexscreener.com/token-boosts/latest/v1', 1);
      for (const p of b || []) {
        push(p.tokenAddress, p.chainId, 'boost', true, null);
      }
    } catch (e) {}
    try {
      calls++;
      const top = await fetchJSON('https://api.dexscreener.com/token-boosts/top/v1', 1);
      for (const p of top || []) {
        push(p.tokenAddress, p.chainId, 'boost', true, null);
      }
    } catch (e) {}
    for (const net of ['solana', 'eth']) {
      try {
        calls++;
        const g = await fetchJSON(
          'https://api.geckoterminal.com/api/v2/networks/' + net + '/trending_pools?page=1',
          1
        );
        for (const d of g.data || []) {
          const rel = d.relationships && d.relationships.base_token && d.relationships.base_token.data;
          const id = rel && rel.id ? String(rel.id) : '';
          const ca = id.includes('_') ? id.slice(id.indexOf('_') + 1) : '';
          if (!ca) continue;
          push(ca, net === 'eth' ? 'ethereum' : 'solana', 'trend', false, null);
        }
      } catch (e) {}
    }
  }
  for (const s of seeds) if (boosted.has(s.ca.toLowerCase())) s.boosted = true;
  return { seeds, calls };
}

function volXOf(tick) {
  const vh1 = tick.vol1h || 0;
  const vm5 = tick.vol5m || 0;
  return vh1 / 12 > 0 ? vm5 / (vh1 / 12) : vm5 > 0 ? 2 : 0;
}

function buyROf(tick) {
  const n = (tick.buys5m || 0) + (tick.sells5m || 0);
  return n ? tick.buys5m / n : 0.5;
}

export function parabolicFromTick(tick) {
  const m5 = +(tick && tick.m5) || 0;
  const h1 = +(tick && tick.h1) || 0;
  const h6 = +(tick && tick.h6) || 0;
  const h24 = +(tick && tick.h24) || 0;
  if (!(h1 >= 10 || m5 >= 10)) return { on: false, m5, h1, h6, h24 };
  const bits = [];
  if (m5 >= 10) bits.push('5m ' + pctStr(m5));
  if (h1 >= 10) bits.push('1h ' + pctStr(h1));
  if (h6 >= 25) bits.push('6h ' + pctStr(h6));
  if (h24 >= 40) bits.push('24h ' + pctStr(h24));
  return { on: true, m5, h1, h6, h24, why: 'Parabolic Dex tape · ' + bits.join(' · ') };
}


export function positionObserve(args) {
  const tick = (args && args.tick) || {};
  const bars5 = (args && args.bars5) || [];
  const bars15 = (args && args.bars15) || [];
  const hit5 = (args && args.hit5) || {};
  const hit1h = (args && args.hit1h) || {};
  const mom = momentumFromTick(tick);
  const m5 = +tick.m5 || 0;
  const h1 = +tick.h1 || 0;
  const spot = +tick.price || 0;
  const volX = +mom.volX || 0;
  const stretched = !!mom.stretched;
  const last5 = bars5[bars5.length - 1];
  const last15 = bars15[bars15.length - 1];
  const ret15 =
    last15 && +last15.o > 0 ? ((+last15.c - +last15.o) / +last15.o) * 100 : 0;
  const high15 = rangeHighFromBars(bars15);
  const events = [];
  if (last5 && +last5.h > +last5.l) {
    const wick = (+last5.h - +last5.c) / (+last5.h - +last5.l);
    if ((m5 >= 8 || h1 >= 15) && volX >= 1.8 && wick >= 0.5 && +last5.c < +last5.h * 0.992) {
      events.push({
        type: 'EXHAUSTION',
        label: 'EXHAUSTION WATCH',
        why:
          'Fast move + volume ' +
          (Number.isFinite(volX) ? volX.toFixed(1) : '—') +
          'x + wick rejection on 5m. Not an entry.'
      });
    }
  }
  if (m5 >= 2 || h1 >= 8) {
    events.push({
      type: 'ACCELERATION',
      label: 'ACCELERATION',
      why:
        h1 >= 8 && m5 < 2
          ? (h1 >= 0 ? '+' : '') + h1.toFixed(1) + '% / 1h · 5m quiet. Dex hour expansion. Existing-position monitor only.'
          : (m5 >= 0 ? '+' : '') + m5.toFixed(1) + '% / 5m · volume ' + (Number.isFinite(volX) ? volX.toFixed(1) : '—') + 'x. Existing-position monitor only.'
    });
  }
  if (ret15 >= 3) {
    events.push({
      type: 'MOMENTUM',
      label: 'MOMENTUM',
      why: (ret15 >= 0 ? '+' : '') + ret15.toFixed(1) + '% / 15m candle. Not an entry signal.'
    });
  }
  if (high15 > 0 && spot >= high15 * 0.998 && volX >= 1.3 && m5 > 0) {
    events.push({
      type: 'CONTINUATION',
      label: 'BREAKOUT CONTINUATION',
      why: 'New local high ' + fmtPx(high15) + ' + volume expansion. Observation only.'
    });
  }
  function brokeHit(h) {
    const ev = String((h && h.event) || '');
    const sec = String((h && h.section) || '');
    return (
      ev === 'NEW BREAKOUT' ||
      ev === 'BREAKOUT HELD' ||
      sec === 'live' ||
      sec === 'matured'
    );
  }
  const src = brokeHit(hit1h) ? hit1h : brokeHit(hit5) ? hit5 : null;
  const level = src ? +src.level || 0 : 0;
  if (src && level > 0 && spot > 0) {
    const dist = ((spot - level) / level) * 100;
    const swing = Math.max(
      high15 || 0,
      ...bars5.map((b) => +b.h || 0),
      ...bars15.map((b) => +b.h || 0)
    );
    const left = swing >= level * 1.02;
    const back = dist >= -2 && dist <= 1.2;
    if (left && back) {
      events.push({
        type: 'RETEST',
        label: 'HOLD/RETEST WATCH',
        why:
          'Came back to ' +
          String(src.tf || '').toUpperCase() +
          ' break ' +
          fmtPx(level) +
          ' · spot ' +
          fmtPx(spot) +
          ' (' +
          dist.toFixed(1) +
          '%). Hold vs fail. Not an entry.'
      });
    }
  }
  const rank = { EXHAUSTION: 0, ACCELERATION: 1, CONTINUATION: 2, MOMENTUM: 3, RETEST: 4 };
  events.sort((a, b) => (rank[a.type] ?? 9) - (rank[b.type] ?? 9));
  const primary = events[0] || {
    type: stretched ? 'STRETCHED_WATCH' : 'QUIET',
    label: stretched ? 'STRETCHED · WATCH' : 'QUIET',
    why: stretched
      ? 'Already extended. Entry blocked. Position still watched.'
      : 'No acceleration on this poll.'
  };
  return {
    stretched,
    m5,
    h1,
    ret15: +ret15.toFixed(2),
    spot,
    volX,
    high15,
    level,
    events,
    primary,
    note: 'STRETCHED blocks entry, not observation. Not a buy signal.'
  };
}

/** Crash / breakdown surveillance. Not an entry. −40% is not a buy. */
export function crashObserve(args) {
  const tick = (args && args.tick) || {};
  const bars1h = (args && args.bars1h) || [];
  const bars15 = (args && args.bars15) || [];
  const bars5 = (args && args.bars5) || [];
  const prevLiq = +((args && args.prevLiq) || 0);
  const m5 = +tick.m5 || 0;
  const h1 = +tick.h1 || 0;
  const h6 = +tick.h6 || 0;
  const h24 = +tick.h24 || 0;
  const volX = volXOf(tick);
  const liq = +tick.liq || 0;
  const spot = +tick.price || 0;
  const buys = +tick.buys1h || +tick.buys5m || 0;
  const sells = +tick.sells1h || +tick.sells5m || 0;
  const nTx = buys + sells;
  const sellR = nTx ? sells / nTx : 0.5;
  const vol1h = +tick.vol1h || 0;
  const buyVol = nTx ? vol1h * (buys / nTx) : 0;
  const sellVol = nTx ? vol1h * (sells / nTx) : 0;
  const sellPressure = nTx >= 8 && sells >= buys * 1.15;
  const volShock = volX >= 2.2;
  const liqDropPct = prevLiq > 0 && liq > 0 ? ((liq - prevLiq) / prevLiq) * 100 : 0;
  const liqShock = liqDropPct <= -15;
  const last15 = bars15[bars15.length - 1];
  const ret15 =
    last15 && +last15.o > 0 ? ((+last15.c - +last15.o) / +last15.o) * 100 : 0;
  const prior1h = bars1h.length >= 2 ? bars1h.slice(0, -1) : bars1h;
  const lvl = rangeLowFromBars(prior1h, 20);
  const last1h = bars1h[bars1h.length - 1];
  const last1hC = last1h ? +last1h.c || 0 : 0;
  const structural = !!(lvl > 0 && last1hC > 0 && last1hC < lvl * 0.995);
  const reclaim = !!(lvl > 0 && spot >= lvl && last1hC >= lvl * 0.998);
  let severity = '';
  if (h1 <= -40 || h6 <= -50 || m5 <= -25) severity = 'EXTREME';
  else if (h1 <= -30 || h6 <= -40 || m5 <= -18) severity = 'SEVERE';
  else if (h1 <= -20 || h6 <= -30 || m5 <= -12 || ret15 <= -12) severity = 'CRASH';
  const deadCat = !!(severity && m5 >= 8 && !reclaim);
  let status = 'QUIET';
  if (severity === 'EXTREME' || severity === 'SEVERE') status = 'AVOID';
  else if (severity && (liqShock || structural || sellPressure)) status = 'AVOID';
  else if (severity && reclaim) status = 'RECOVERY_TEST';
  else if (severity) status = 'WATCH';
  if (severity && reclaim && (severity === 'EXTREME' || severity === 'SEVERE' || liqShock)) status = 'AVOID';
  if (deadCat && status === 'RECOVERY_TEST') status = 'WATCH';
  const flags = [];
  if (severity === 'EXTREME') flags.push({ id: 'EXTREME', label: 'Extreme crash', why: 'Emergency surveillance' });
  else if (severity === 'SEVERE') flags.push({ id: 'SEVERE', label: 'Severe crash', why: 'Major breakdown' });
  else if (severity === 'CRASH') flags.push({ id: 'CRASH', label: '1H crash', why: 'Abnormal hourly collapse' });
  if (volShock) flags.push({ id: 'VOL', label: 'Volume shock', why: (Number.isFinite(volX) ? volX.toFixed(1) : '—') + 'x usual 5m' });
  if (sellPressure) flags.push({ id: 'SELL', label: 'Sell pressure', why: 'Sells ' + Math.round(sellR * 100) + '% of 1h flow' });
  if (liqShock) flags.push({ id: 'LIQ', label: 'Liquidity shock', why: liqDropPct.toFixed(1) + '% liq vs last poll' });
  if (structural) flags.push({ id: 'BREAK', label: 'Level breakdown', why: '1H close under ' + fmtPx(lvl) });
  if (reclaim && severity) flags.push({ id: 'RECLAIM', label: 'Recovery test', why: 'Back over broken level ' + fmtPx(lvl) + ' — not a buy' });
  if (deadCat) flags.push({ id: 'BOUNCE', label: 'Dead-cat bounce', why: '5m ' + pctStr(m5) + ' while dump still active' });
  const whyBits = [
    'CRASH: ' + (severity ? pctStr(h1) + ' 1H' : 'no'),
    'STRUCTURAL BREAKDOWN: ' + (structural ? 'YES' : 'NO'),
    'LIQUIDITY SHOCK: ' + (liqShock ? 'YES' : 'NO'),
    'RECOVERY: ' + (reclaim ? 'YES' : deadCat ? 'NO (dead-cat bounce)' : 'NO'),
    'STATUS: ' + status
  ];
  return {
    severity: severity || 'NONE',
    status,
    m5,
    h1,
    h6,
    h24,
    ret15: +(+ret15).toFixed(2),
    spot,
    volX,
    liq,
    liqDropPct: +liqDropPct.toFixed(2),
    buyVol,
    sellVol,
    sellR,
    sellPressure,
    volShock,
    liqShock,
    structural,
    reclaim,
    deadCat,
    level: lvl,
    flags,
    why: whyBits.join('\n'),
    note: 'Not a buy. A 5m bounce after a dump is volatility, not an entry.'
  };
}

export function momentumFromTick(tick) {
  const m5 = tick.m5 || 0,
    h1 = tick.h1 || 0,
    h6 = tick.h6 || 0,
    h24 = tick.h24 || 0;
  const volX = volXOf(tick);
  const buyR = buyROf(tick);
  const liq = tick.liq || 0;
  const stretched = h6 >= 80 || h24 >= 150 || m5 >= 35;
  let score = 0;
  if (m5 >= 8) score += 25;
  else if (m5 >= 4) score += 18;
  else if (m5 >= 2) score += 10;
  if (volX >= 4) score += 25;
  else if (volX >= 2) score += 16;
  else if (volX >= 1.4) score += 8;
  if (h1 >= 5 && m5 > 0) score += 16;
  else if (h1 >= 0 && m5 >= 2) score += 10;
  if (buyR >= 0.65 && tick.buys5m + tick.sells5m >= 20) score += 15;
  else if (buyR >= 0.55 && tick.buys5m + tick.sells5m >= 10) score += 9;
  if (liq >= 200000) score += 10;
  else if (liq >= 50000) score += 7;
  else if (liq >= 15000) score += 4;
  if (m5 > 0 && h1 > 0) score += 5;
  if (stretched) score -= 18;
  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    stretched,
    volX: +volX.toFixed(2),
    buyR: +buyR.toFixed(2)
  };
}

export function detectTapeBreakout(bars, tf, tick) {
  const need = MIN_BARS[tf] || 12;
  const mom = momentumFromTick(tick || {});
  const n = (bars || []).length;
  const level = rangeHighFromBars(bars);
  if (n < need) {
    return {
      state: 'WARMING',
      event: 'WARMING UP',
      fresh: false,
      held: false,
      age: 99,
      score: mom.score,
      bars: n,
      need,
      interesting: false,
      level,
      strict: false,
      barT: 0
    };
  }
  const last = bars[bars.length - 1];
  const prior = bars.slice(Math.max(0, bars.length - 1 - 20), bars.length - 1);
  const rangeHigh = level || Math.max(...prior.map((b) => b.h));
  const medVol = median(prior.map((b) => b.vol));
  const ret = last.o > 0 ? ((last.c - last.o) / last.o) * 100 : 0;
  const runup = rangeHigh > 0 ? ((last.c - rangeHigh) / rangeHigh) * 100 : 0;
  const volOk = medVol > 0 ? last.vol >= 1.5 * medVol : last.vol > 0;
  const broke = last.c > rangeHigh && last.c >= last.o && volOk;

  let heldBars = 0;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].c >= rangeHigh * 0.998) heldBars++;
    else break;
  }

  let event = '—',
    state = 'WATCH',
    fresh = false,
    held = false,
    age = 99;
  if (broke && heldBars <= 2) {
    event = 'NEW BREAKOUT';
    fresh = true;
    held = true;
    age = 0;
    state = 'EARLY';
  } else if (last.c > rangeHigh * 0.995 && heldBars >= 1) {
    event = 'BREAKOUT HELD';
    held = true;
    age = Math.min(heldBars, 8);
    fresh = age <= 2;
    state = age <= 2 && mom.volX >= 1.3 && mom.buyR >= 0.52 ? 'STRONG CONFIRMED' : 'EARLY';
  }
  const sittingOnHigh = rangeHigh > 0 && last.c >= rangeHigh * 0.975;
  const pushing = last.c >= last.o || ret > 0;
  const volBuilding = medVol > 0 ? last.vol >= 1.1 * medVol : last.vol > 0 || mom.volX >= 1.15;
  let near = false;
  if (!broke && !held && sittingOnHigh && pushing && volBuilding && !mom.stretched) {
    event = 'CLOSE TO BREAK';
    near = true;
  }
  if (mom.stretched || runup >= 18 || ret >= 22) {
    if (held || broke) state = 'STRETCHED';
  }
  let score = mom.score;
  if (broke) score = Math.max(score, 58);
  if (state === 'STRETCHED') score = Math.max(0, score - 12);
  const interesting = state !== 'WATCH' || fresh || held || near || score >= 55;
  return {
    state,
    event,
    fresh,
    held,
    age,
    score: Math.max(0, Math.min(100, Math.round(score))),
    bars: n,
    need,
    interesting,
    near,
    level: rangeHigh,
    ret: +ret.toFixed(2),
    runup: +runup.toFixed(2),
    strict: !!broke,
    barT: last ? +last.t || 0 : 0
  };
}

export function sizePctOf(state) {
  if (state === 'STRONG CONFIRMED') return 80;
  if (state === 'EARLY') return 35;
  return 0;
}

function pctStr(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return '—';
  return (x >= 0 ? '+' : '') + x.toFixed(1) + '%';
}

export function fmtPx(p) {
  const x = Number(p);
  if (!Number.isFinite(x) || x <= 0) return '';
  if (x >= 1) return String(+x.toFixed(4));
  if (x >= 0.01) return String(+x.toFixed(6));
  if (x >= 1e-6) return String(+x.toFixed(8));
  return x.toExponential(3);
}

/** Compact USD: $12.4M / $1.08B / $850k — not a raw dollar string. */
export function fmtUsdCompact(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0) return '—';
  if (x >= 1e9) {
    const n = x / 1e9;
    return '$' + (n >= 10 ? n.toFixed(1) : n.toFixed(2)) + 'B';
  }
  if (x >= 1e6) {
    const n = x / 1e6;
    return '$' + (n >= 10 ? n.toFixed(1) : n.toFixed(2)) + 'M';
  }
  if (x >= 1e3) {
    const n = x / 1e3;
    return '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + 'k';
  }
  return '$' + x.toFixed(2);
}

export function alertPxMcLine(src) {
  const price = +((src && (src.spot || src.price)) || 0);
  const mc = +((src && (src.mcap || src.mc)) || 0);
  return 'Price ' + (fmtPx(price) || '—') + ' · MC ' + fmtUsdCompact(mc);
}

export function pruneOmgLog(list, now) {
  now = +now || Date.now();
  return (list || []).filter((x) => now - (+x.at || 0) < OMG_KEEP_MS);
}

export function upsertOmgLog(list, entry, now) {
  now = +now || Date.now();
  const next = pruneOmgLog(list, now);
  const k = String((entry && entry.k) || '');
  if (!k) return next;
  const row = Object.assign({}, entry, { lastAt: now, at: +(entry.at || now) });
  const i = next.findIndex((x) => x.k === k && now - (+x.at || 0) < OMG_MERGE_MS);
  if (i >= 0) {
    const prev = next[i];
    const kind = String(row.kind || prev.kind || '');
    const peakH1 =
      kind === 'PARABOLIC'
        ? Math.max(+(prev.peakH1 != null ? prev.peakH1 : prev.h1) || -999, +row.h1 || -999)
        : Math.min(+(prev.peakH1 != null ? prev.peakH1 : prev.h1) || 999, +row.h1 || 999);
    const peakM5 =
      kind === 'PARABOLIC'
        ? Math.max(+(prev.peakM5 != null ? prev.peakM5 : prev.m5) || -999, +row.m5 || -999)
        : Math.min(+(prev.peakM5 != null ? prev.peakM5 : prev.m5) || 999, +row.m5 || 999);
    next[i] = Object.assign({}, prev, row, {
      at: prev.at,
      lastAt: now,
      n: (prev.n || 1) + 1,
      peakH1,
      peakM5
    });
    return next.slice(-200);
  }
  row.n = 1;
  row.peakH1 = +row.h1 || 0;
  row.peakM5 = +row.m5 || 0;
  next.push(row);
  return next.slice(-200);
}

export function rangeHighFromBars(bars) {
  if (!bars || bars.length < 2) return 0;
  const prior = bars.slice(Math.max(0, bars.length - 1 - 20), bars.length - 1);
  if (!prior.length) return 0;
  return Math.max(...prior.map((b) => b.h));
}

function nextBreakWait(tf, bars) {
  const nextClose = rangeHighFromBars(bars);
  const tfu = String(tf || '').toUpperCase();
  const line =
    nextClose > 0
      ? ' Next confirmation is a ' + tfu + ' CLOSE above ' + fmtPx(nextClose) + '. Touching the old high does not bring this setup back.'
      : ' Next confirmation is a new ' + tfu + ' CLOSE above the current range high. The old setup does not come back.';
  return { nextClose, line };
}

/** Plain-language reasons. Pages only display this; they do not compute it. */
export function describeWhy(tf, det, tick) {
  const mom = momentumFromTick(tick || {});
  const m5 = tick ? tick.m5 : 0;
  const h1 = tick ? tick.h1 : 0;
  const h6 = tick ? tick.h6 : 0;
  const h24 = tick ? tick.h24 : 0;
  const reasons = [];
  const tfu = String(tf || '').toUpperCase();
  const lvl = fmtPx(det && det.level);
  const lvlTag = lvl ? ' (' + lvl + ')' : '';
  const spot = tick && tick.price ? fmtPx(tick.price) : '';
  let distTxt = '';
  if (det && det.level > 0 && tick && tick.price > 0) {
    distTxt = pctStr(((tick.price - det.level) / det.level) * 100) + ' vs level';
  }

  if (det.state === 'WARMING') {
    return {
      why: 'Not a breakout yet. Need more ' + tfu + ' candles first (' + (det.bars || 0) + '/' + (det.need || 0) + ').',
      reasons: ['We only call a ' + tfu + ' break after enough closed candles, so one noisy print does not count.']
    };
  }

  reasons.push('This is our ' + tfu + ' candle vs the recent high — not a Dex 5m/24h %');
    if (det.ret != null) reasons.push('This ' + tfu + ' bar ' + pctStr(det.ret) + ' from open to close');
    if (det.runup != null) reasons.push('Vs recent ' + tfu + ' high: ' + pctStr(det.runup));
    if (lvl) reasons.push('Breakout level ' + lvl + (spot ? ' · spot ' + spot : '') + (distTxt ? ' · ' + distTxt : ''));
    reasons.push('Closed ' + tfu + ' bars ' + (det.bars || 0) + '/' + (det.need || 0) + ' needed');
    reasons.push('Dex snapshot: 5m ' + pctStr(m5) + ' · 1h ' + pctStr(h1) + ' · vol ' + mom.volX + 'x usual 5m');
    if ((m5 || 0) < 1 && det.event === 'NEW BREAKOUT') {
      reasons.push('Dex last 5m is weak (' + pctStr(m5) + ') — this fired on a range break, not a 5m pump. Treat as noisy');
    }

  if (mom.stretched) reasons.push('Caution: already stretched (6h ' + pctStr(h6) + ' · 24h ' + pctStr(h24) + ') — often late');
  else reasons.push('Not stretched yet (6h ' + pctStr(h6) + ' · 24h ' + pctStr(h24) + ')');

  let why;
  if (det.near || det.event === 'CLOSE TO BREAK') {
    why =
      'Not broken yet. Sitting close to the recent ' +
      tfu +
      ' high' +
      lvlTag +
      '. Volume building — EARLY watch, not a live break.' +
      (lvl ? ' Breaks if ' + tfu + ' closes above ' + lvl + '.' : '');
  } else if (det.event === 'NEW BREAKOUT') {
    why =
      'LIVE: the latest ' +
      tfu +
      ' candle closed above the recent high' +
      lvlTag +
      '. First push, not a guaranteed runner.' +
      (lvl ? ' Exit if ' + tfu + ' closes back under ' + lvl + '.' : '');
  } else if (det.event === 'BREAKOUT HELD') {
    why = lvl
      ? 'Still holding above the breakout level on ' +
        tfu +
        ' (' +
        lvl +
        ').' +
        (spot ? ' Spot now ' + spot + (distTxt ? ' (' + distTxt + ')' : '') + '.' : '') +
        ' Exit if a ' +
        tfu +
        ' candle closes back under (' +
        lvl +
        ').'
      : 'No printed ' + tfu + ' level yet — not a hold.';
  } else if (det.state === 'STRETCHED') {
    why =
      'Already extended on higher Dex windows. High chance this is late, not an early break.' +
      (lvl ? ' Invalidation still ' + tfu + ' close back under (' + lvl + ').' : '');
  } else {
    why = 'No breakout. Price is still inside the recent ' + tfu + ' range' + (lvlTag || '') + '.';
    if (!reasons.length) reasons.push('Dex 5m ' + pctStr(m5) + ' · 1h ' + pctStr(h1) + ' · vol ' + mom.volX + 'x');
  }
  if (lvl) reasons.push('Exit: ' + tfu + ' close back under ' + lvl);
  return { why, reasons };
}

/** Display buckets. Quiet coins get ''. Pages only paint non-empty sections. */
export function classifySection(det) {
  if (!det || det.state === 'WARMING') return '';
  const event = det.event || '';
  const state = det.state || '';
  const age = det.age == null ? 99 : det.age;
  if (det.near || event === 'CLOSE TO BREAK') return 'early';
  if (event === 'NEW BREAKOUT' && (det.fresh || age <= 1)) return 'live';
  if (state === 'STRETCHED') return 'matured';
  if (event === 'BREAKOUT HELD' || state === 'STRONG CONFIRMED' || event === 'NEW BREAKOUT') return 'matured';
  return '';
}

/** Entry vs printed breakout level. Tune in one place. */
export const ENTRY_EXT_PCT = 10;
export const ENTRY_THIN_1M = 8;

export function twoFiveMinClosesFailed(bars5m, level) {
  if (!(+level > 0) || !bars5m || bars5m.length < 2) return false;
  const a = bars5m[bars5m.length - 2];
  const b = bars5m[bars5m.length - 1];
  return +a.c < +level && +b.c < +level;
}

/**
 * Is this already-detected breakout enterable NOW?
 * Does not detect breakouts. Paint: WATCH | WINDOW | EXTENDED | FAILED (or '').
 */
export function entryQuality(args) {
  const tf = String((args && args.tf) || '').toLowerCase();
  const level = +((args && args.level) || 0);
  const tick = (args && args.tick) || {};
  const bars1m = (args && args.bars1m) || [];
  const bars5m = (args && args.bars5m) || [];
  const bars15m = (args && args.bars15m) || [];
  const open5m = (args && args.open5m) || null;
  const section = (args && args.section) || '';
  const event = (args && args.event) || '';
  const volX = +(args && args.volX);
  const buyR = +(args && args.buyR);
  const spot = +tick.price || 0;
  const tape = {
    pollSec: 60,
    bars1m: bars1m.length,
    bars5m: bars5m.length,
    bars15m: bars15m.length,
    thin: bars1m.length < ENTRY_THIN_1M
  };
  const broke =
    section === 'live' ||
    section === 'matured' ||
    event === 'NEW BREAKOUT' ||
    event === 'BREAKOUT HELD';
  if (!broke) return { state: '', paint: '', why: '', tape, internal: '' };

  if ((tf === '1d' || tf === '1w') && !(level > 0)) {
    return {
      state: 'n/a',
      paint: '',
      why: '1D/1W has no printed candle level — ENTRY not computed.',
      tape,
      internal: ''
    };
  }

  if (!(level > 0) || !(spot > 0)) {
    return {
      state: 'watch',
      paint: 'WATCH',
      why: 'WATCH: break exists but no printed level/spot yet. Not a sell.',
      tape,
      internal: ''
    };
  }

  if (twoFiveMinClosesFailed(bars5m, level)) {
    return {
      state: 'failed',
      paint: 'FAILED',
      why:
        'FAILED: two consecutive 5m closes under ' +
        fmtPx(level) +
        '. A 1m wick is not this.',
      tape,
      internal: ''
    };
  }

  if (spot >= level * (1 + ENTRY_EXT_PCT / 100)) {
    const dist = ((spot - level) / level) * 100;
    return {
      state: 'extended',
      paint: 'EXTENDED',
      why:
        'EXTENDED: spot ' +
        fmtPx(spot) +
        ' is +' +
        dist.toFixed(1) +
        '% vs level ' +
        fmtPx(level) +
        ' (≥' +
        ENTRY_EXT_PCT +
        '%). Break still valid — do not chase.',
      tape,
      internal: ''
    };
  }

  if (tape.thin) {
    return {
      state: 'watch',
      paint: 'WATCH',
      why:
        'WATCH: 1m tape thin (' +
        tape.bars1m +
        ' < ' +
        ENTRY_THIN_1M +
        ' bars at 60s poll). Not enough evidence for WINDOW.',
      tape,
      internal: ''
    };
  }

  const last6 = bars1m.slice(-6);
  const last3 = bars1m.slice(-3);
  const closesAbove = last6.filter((b) => +b.c >= level * 0.995).length;
  const green = last6.filter((b) => +b.c >= +b.o).length;
  const last = last6[last6.length - 1];
  const hold = !!(last && +last.c >= level * 0.995);
  const retesting = !!(open5m && +open5m.l < level && +open5m.c >= level);
  const formingOk = !open5m || +open5m.c >= level * 0.995 || retesting;
  const m5 = +tick.m5 || 0;
  const volAccept = volX >= 0.7 || buyR >= 1 || m5 >= 0.2;
  const continuation =
    last3.length >= 3 &&
    last3.every((b) => +b.c >= level * 0.995) &&
    last3.filter((b) => +b.c >= +b.o).length >= 2;
  const notSingle = green >= 2 || closesAbove >= 3;
  const accepting = hold && last6.length <= 3 && green <= 1;

  if (hold && formingOk && volAccept && notSingle && (continuation || closesAbove >= 3 || retesting)) {
    return {
      state: 'window',
      paint: 'WINDOW',
      why:
        'WINDOW: holding ' +
        fmtPx(level) +
        ' · 1m closes above ' +
        closesAbove +
        '/' +
        last6.length +
        ' · vol ' +
        (Number.isFinite(volX) ? volX : '—') +
        'x. Consider entry. Not a guarantee.',
      tape,
      internal: retesting ? 'retesting' : accepting ? 'accepting' : ''
    };
  }

  return {
    state: 'watch',
    paint: 'WATCH',
    why:
      'WATCH: near ' +
      fmtPx(level) +
      ' but not enough 1m/5m proof (closes above ' +
      closesAbove +
      '/' +
      last6.length +
      ', green ' +
      green +
      '). Not a sell.',
    tape,
    internal: accepting ? 'accepting' : retesting ? 'retesting' : ''
  };
}


export const EW_ZONE_HI_PCT = 5;
export const EW_IDEAL_PCT = 2;
export const EW_APPROACH_PCT = 3;

export function rangeLowFromBars(bars, n) {
  const s = (bars || []).slice(-(n || 20)).map((b) => +b.l).filter((x) => x > 0);
  if (!s.length) return 0;
  return Math.min.apply(null, s);
}

/**
 * WHERE to enter a setup that already exists. Does not detect breakouts.
 * Uses printed breakout level + entryQuality (WHEN) + stretch.
 */

export function ewEpisodeId(ca, tf, level, barT) {
  const lv = +level > 0 ? Number(level).toExponential(8) : '0';
  return (
    String(ca || '').toLowerCase() +
    '|' +
    String(tf || '').toLowerCase() +
    '|' +
    lv +
    '|' +
    String(barT || 0)
  );
}

export function ewBarClosedAgo(det, tf, now) {
  const tfMs = (TF_SEC[String(tf || '')] || 0) * 1000;
  const t = +((det && det.barT) || 0);
  if (!t || !tfMs) return 9e15;
  return now - (t + tfMs);
}

export function resolveEwEpisode(args) {
  const ca = String((args && args.ca) || '').toLowerCase();
  const tf = String((args && args.tf) || '').toLowerCase();
  const det = (args && args.det) || {};
  const prev = args && args.prev;
  const dead = (args && args.dead) || [];
  const now = +((args && args.now) || Date.now());
  const strictNew = !!(det.strict && det.event === 'NEW BREAKOUT');
  const barT = +det.barT || 0;
  const level = +det.level || 0;
  function open() {
    return {
      id: ewEpisodeId(ca, tf, level, barT),
      ca,
      tf,
      level,
      barT,
      invalidated: false,
      left: false,
      dipped: false,
      state: 'WAIT_RETEST'
    };
  }
  if (prev && !prev.invalidated) return { ep: prev, action: 'continue' };
  if (prev && prev.invalidated) {
    const newer = strictNew && barT && barT !== +prev.barT && barT > +prev.barT;
    if (newer) return { ep: open(), action: 'open' };
    return { ep: prev, action: 'keep-dead' };
  }
  const killed = dead.some(
    (d) =>
      String(d.ca || '').toLowerCase() === ca &&
      String(d.tf || '').toLowerCase() === tf &&
      (+d.barT === barT || String(d.id) === ewEpisodeId(ca, tf, level, barT))
  );
  if (killed) {
    const d = dead.find((x) => +x.barT === barT && String(x.ca).toLowerCase() === ca && String(x.tf).toLowerCase() === tf) || {
      id: ewEpisodeId(ca, tf, level, barT),
      ca,
      tf,
      level,
      barT,
      invalidated: true,
      state: 'INVALIDATED'
    };
    return { ep: Object.assign({}, d, { invalidated: true, state: 'INVALIDATED' }), action: 'keep-dead' };
  }
  if (strictNew && barT && level > 0 && ewBarClosedAgo(det, tf, now) <= EW_OPEN_MS) {
    return { ep: open(), action: 'open' };
  }
  if (strictNew && barT && level > 0) {
    return { ep: null, action: 'missed', level };
  }
  return { ep: null, action: 'none' };
}

export function entryWindow(args) {
  const hit = (args && args.hit) || {};
  const entry = hit.entry || {};
  const tf = String(hit.tf || '4h').toLowerCase();
  const level = +hit.level || 0;
  const spot = +hit.spot || 0;
  const bars5m = (args && args.bars5m) || [];
  const bars1h = (args && args.bars1h) || [];
  const bars4h = (args && args.bars4h) || [];
  const bars1d = (args && args.bars1d) || [];
  const barsTf = (args && args.barsTf) || [];
  const open5m = (args && args.open5m) || null;
  const ep = (args && args.episode) || null;
  const live = !!(ep && !ep.invalidated);
  const empty = {
    state: '',
    label: '',
    color: '#8491a1',
    why: '',
    spot,
    level,
    extPct: null,
    ideal: 0,
    zoneLo: 0,
    zoneHi: 0,
    distZonePct: null,
    sup5: 0,
    sup1h: 0,
    sup4h: 0,
    sup1d: 0,
    inval: 0,
    trigger: 0,
    execTf: '5m',
    volPass: false,
    momPass: false,
    confirm: false,
    left: false,
    dipped: false,
    reclaim: false,
    entryPaint: entry.paint || ''
  };
  empty.level = level;
  empty.spot = spot;
  empty.sup5 = rangeLowFromBars(bars5m, 24);
  empty.sup1h = rangeLowFromBars(bars1h, 24);
  empty.sup4h = rangeLowFromBars(bars4h.length ? bars4h : barsTf, 24);
  empty.sup1d = rangeLowFromBars(bars1d, 30);
  if (ep && +ep.level > 0) {
    empty.level = +ep.level;
  }
  empty.extPct = empty.level > 0 && spot > 0 ? +(((spot - empty.level) / empty.level) * 100).toFixed(2) : null;
  if (ep && ep.invalidated) {
    const lv = +ep.level || level;
    const ext = lv > 0 && spot > 0 ? ((spot - lv) / lv) * 100 : null;
    empty.state = 'INVALIDATED';
    empty.label = 'INVALIDATED';
    empty.color = '#ff6f7c';
    empty.level = lv;
    empty.trigger = lv;
    empty.inval = lv > 0 ? lv * 0.97 : 0;
    empty.extPct = ext != null ? +ext.toFixed(2) : null;
    const wait = nextBreakWait(tf, barsTf);
    empty.nextClose = wait.nextClose;
    empty.why =
      'Structure lost — setup cancelled. Current ' +
      fmtPx(spot) +
      (ext != null ? ' is ' + (ext >= 0 ? '+' : '') + ext.toFixed(1) + '% vs level ' + fmtPx(lv) : '') +
      '. Being above the old high is not a reclaim. Do not chase. Wait for a NEW ' +
      String(tf).toUpperCase() +
      ' breakout.' +
      wait.line;
    empty.entryPaint = 'FAILED';
    return empty;
  }
  if (!live) {
    const missed = (args && args.action) === 'missed';
    const near = !!(hit.near || hit.event === 'CLOSE TO BREAK');
    const warming = !!(hit.warming || hit.state === 'WARMING');
    if (missed) {
      const lv = +level || 0;
      empty.state = 'MISSED';
      empty.label = 'BREAKOUT MISSED';
      empty.color = '#f0a060';
      empty.trigger = lv;
      empty.why =
        String(tf).toUpperCase() +
        ' breakout confirmed' +
        (lv > 0 ? ' at ' + fmtPx(lv) : '') +
        ', but the Entry Window was not opened in time. Do not chase. Wait for a NEW ' +
        String(tf).toUpperCase() +
        ' breakout.';
      return empty;
    }
    empty.state = warming ? 'WARMING' : near ? 'NEAR' : 'NO_SETUP';
    empty.label = warming ? 'WARMING' : near ? 'CLOSE TO BREAK' : 'NO BREAKOUT';
    empty.color = near ? '#f0a060' : '#8491a1';
    empty.why = warming
      ? 'Not enough ' + String(tf).toUpperCase() + ' candles yet (' + (hit.bars || 0) + '/' + (hit.need || 0) + '). Still a saved coin.'
      : near
        ? 'Sitting near the ' + String(tf).toUpperCase() + ' high ' + (fmtPx(level) || '') + '. Not a break yet — no Entry Window.'
        : level > 0
          ? 'No ' + String(tf).toUpperCase() + ' breakout. Range high ' + fmtPx(level) + ' · spot ' + fmtPx(spot) + '. Saved — waiting for a break.'
          : 'No ' + String(tf).toUpperCase() + ' breakout on this saved CA yet.';
    return empty;
  }
  const level0 = +((ep && ep.level) || level);
  const zoneLo = level0 > 0 ? level0 * 0.995 : 0;
  const zoneHi = level0 > 0 ? level0 * 1.02 : 0;
  const ideal = level0 > 0 ? level0 : 0;
  const inval = level0 > 0 ? level0 * 0.97 : 0;
  const leaveAt = level0 > 0 ? level0 * 1.015 : 0;
  const extPct = level0 > 0 && spot > 0 ? ((spot - level0) / level0) * 100 : null;
  const distZonePct = zoneHi > 0 && spot > zoneHi ? ((spot - zoneHi) / zoneHi) * 100 : spot && zoneHi ? ((spot - zoneHi) / zoneHi) * 100 : null;
  const prev = (args && args.prev) || {};
  const swing = Math.max(
    spot || 0,
    ...bars5m.map((b) => +b.h || 0),
    ...bars1h.slice(-12).map((b) => +b.h || 0)
  );
  const left = (leaveAt > 0 && swing >= leaveAt) || !!prev.left || !!(ep && ep.left);
  const recent5 = bars5m.slice(-8);
  const dipped =
    recent5.some((b) => +b.l > 0 && +b.l < level0) ||
    !!(open5m && +open5m.l > 0 && +open5m.l < level0) ||
    !!prev.dipped ||
    !!(ep && ep.dipped);
  const last5 = recent5[recent5.length - 1];
  const reclaimBar = !!(
    (open5m && +open5m.l < level0 && +open5m.c >= level0) ||
    (last5 && +last5.l < level0 && +last5.c >= level0)
  );
  const reclaim = !!(level0 > 0 && dipped && spot >= level0 && (reclaimBar || (last5 && +last5.c >= level0)));
  const inZone = zoneLo > 0 && spot >= zoneLo && spot <= zoneHi;
  const volPass = (hit.volX || 0) >= 0.7 || (hit.buyR || 0) >= 1 || (hit.m5 || 0) >= 0.2;
  const momPass = (hit.m5 || 0) >= 0.2 || (hit.volX || 0) >= 1;
  const confirm = entry.paint === 'WINDOW';
  const stretched = hit.state === 'STRETCHED' || entry.paint === 'EXTENDED' || (extPct != null && extPct >= ENTRY_EXT_PCT);
  const sup5 = rangeLowFromBars(bars5m, 24);
  const sup1h = rangeLowFromBars(bars1h, 24);
  const sup4h = rangeLowFromBars(bars4h.length ? bars4h : barsTf, 24);
  const sup1d = rangeLowFromBars(bars1d, 30);
  let state = 'WAIT_RETEST';
  let label = 'WAIT FOR RETEST';
  let color = '#e6c878';
  let nextClose = 0;
  let why = 'Break confirmed. Do not buy the break candle. Wait for price to leave, pull back to ' + fmtPx(level0) + ', then reclaim.';
  if (entry.paint === 'FAILED') {
    state = 'INVALIDATED';
    label = 'INVALIDATED';
    color = '#ff6f7c';
    const wait = nextBreakWait(tf, barsTf);
    nextClose = wait.nextClose;
    why =
      'Structure lost — setup cancelled. Two 5m closes under ' +
      (fmtPx(level0) || 'level') +
      '. Current ' +
      fmtPx(spot) +
      (extPct != null ? ' is ' + (extPct >= 0 ? '+' : '') + extPct.toFixed(1) + '% vs level' : '') +
      '. Being above the old high is not a reclaim. Do not chase. Wait for a NEW ' +
      String(tf).toUpperCase() +
      ' breakout.' +
      wait.line;
  } else if (inval > 0 && spot > 0 && spot < inval) {
    state = 'INVALIDATED';
    label = 'INVALIDATED';
    color = '#ff6f7c';
    const wait = nextBreakWait(tf, barsTf);
    nextClose = wait.nextClose;
    why =
      'Structure lost — setup cancelled. Price under invalidation ' +
      fmtPx(inval) +
      '. Current ' +
      fmtPx(spot) +
      '. Do not chase. Wait for a NEW ' +
      String(tf).toUpperCase() +
      ' breakout.' +
      wait.line;
  } else if (stretched && !inZone && !reclaim) {
    state = 'NO_CHASE';
    label = 'NO CHASE';
    color = '#ff6f7c';
    why =
      'Price is ' +
      (extPct != null ? extPct.toFixed(1) + '%' : '') +
      ' above breakout. Break can stay valid — do not enter here. Wait retest of ' +
      fmtPx(level0) +
      '.';
  } else if (!left) {
    state = 'WAIT_RETEST';
    label = 'WAIT FOR RETEST';
    color = '#e6c878';
    why =
      String(tf).toUpperCase() +
      ' break is real. Price has not established above ' +
      fmtPx(leaveAt) +
      ' then returned. Not an entry.';
  } else if (left && !inZone && spot > zoneHi && distZonePct != null && distZonePct > EW_APPROACH_PCT) {
    state = 'NO_CHASE';
    label = 'NO CHASE';
    color = '#ff6f7c';
    why = 'Left the level, still extended. Wait pullback to ' + fmtPx(zoneLo) + '–' + fmtPx(zoneHi) + '.';
  } else if (left && !inZone && spot > zoneHi) {
    state = 'APPROACHING';
    label = 'APPROACHING';
    color = '#f0a060';
    why = 'Coming back toward the retest zone. Watch ' + fmtPx(zoneHi) + '.';
  } else if (left && inZone && reclaim && confirm && volPass) {
    state = 'ACTIVE';
    label = 'ENTRY WINDOW ACTIVE';
    color = '#62e3a0';
    why = 'Retest + reclaim of ' + fmtPx(level0) + ' and 1m/5m WINDOW passed. Only now is this an entry.';
  } else if (left && inZone && reclaim) {
    state = 'RECLAIM';
    label = 'RECLAIM';
    color = '#62e3a0';
    why = 'Dipped under/at ' + fmtPx(level0) + ' and closed back above. Wait 1m/5m WINDOW confirm. Not yet.';
  } else if (left && inZone) {
    state = 'RETEST';
    label = 'RETEST';
    color = '#e6c878';
    why = 'Pullback reached ' + fmtPx(zoneLo) + '–' + fmtPx(zoneHi) + '. Need a 5m reclaim close above ' + fmtPx(level0) + '.';
  } else if (hit.age >= 8 && zoneHi > 0 && spot > zoneHi) {
    state = 'EXPIRED';
    label = 'EXPIRED';
    color = '#8491a1';
    why = 'Setup aged out still extended. New break needed.';
  }
  return {
    state,
    label,
    color,
    why,
    spot,
    level: level0,
    extPct: extPct != null ? +extPct.toFixed(2) : null,
    ideal,
    zoneLo,
    zoneHi,
    distZonePct: distZonePct != null ? +distZonePct.toFixed(2) : null,
    sup5,
    sup1h,
    sup4h,
    sup1d,
    inval,
    trigger: level0,
    nextClose,
    execTf: '5m',
    volPass,
    momPass,
    confirm,
    left,
    dipped,
    reclaim,
    entryPaint: entry.paint || ''
  };
}

export function maturedKey(h) {
  return (
    String(h.chain || 'solana').toLowerCase() +
    ':' +
    String(h.ca || '').toLowerCase() +
    ':' +
    String(h.tf || '').toLowerCase()
  );
}

export function maturedTtlMs(tf) {
  const t = String(tf || '').toLowerCase();
  if (t === '1m') return 6 * 3600e3;
  if (t === '5m' || t === '10m' || t === '15m') return 24 * 3600e3;
  if (t === '30m' || t === '1h' || t === '2h') return 2 * 86400e3;
  return 3 * 86400e3;
}

export function matureStatusFrom(hit, rec) {
  if (hit && hit.section === 'matured') return 'held';
  const level = (hit && hit.level) || (rec && rec.level) || 0;
  const spot = hit && hit.spot;
  if (level > 0 && spot > 0 && spot < level) return 'broke';
  return 'failed';
}

export const VERDICT_HZ = [
  { id: 'short', label: 'Short', sub: '5m · 15m · 1h', tfs: ['5m', '15m', '1h'] },
  { id: 'medium', label: 'Medium', sub: '2h · 4h', tfs: ['2h', '4h'] },
  { id: 'long', label: 'Long', sub: '1d · 1w', tfs: ['1d', '1w'] }
];

export function verdictCall(hz, byTf, tick, hist) {
  const xs = (hz.tfs || []).map((tf) => byTf[tf]).filter(Boolean);
  const tags = xs.map((h) => {
    const rec = hist && hist[maturedKey(h)];
    const st = rec && rec.status && rec.status !== 'held' ? rec.status : h.section || h.state || 'WATCH';
    return String(h.tf).toUpperCase() + ' ' + String(st).toUpperCase();
  });
  const under = xs.find((h) => {
    if (!(h.level > 0 && h.spot > 0 && h.spot < h.level)) return false;
    const rec = hist && hist[maturedKey(h)];
    const hadBreak =
      h.section === 'live' ||
      h.section === 'matured' ||
      (rec && (rec.status === 'held' || rec.status === 'broke' || rec.status === 'failed'));
    return hadBreak;
  });
  if (under) {
    return {
      call: 'EXIT',
      why:
        'BROKE: spot back under the breakout level' +
        (under.levelTxt ? ' (' + under.levelTxt + ')' : '') +
        ' on ' +
        String(under.tf).toUpperCase() +
        '.',
      reasons: tags
    };
  }
  const failed = xs.filter((h) => {
    const rec = hist && hist[maturedKey(h)];
    return rec && (rec.status === 'failed' || rec.status === 'broke');
  });
  const live = xs.filter((h) => h.section === 'live');
  const held = xs.filter((h) => h.section === 'matured');
  const early = xs.filter((h) => h.section === 'early');
  const stretched = xs.some((h) => h.state === 'STRETCHED');
  if (failed.length && !live.length && !held.length) {
    return {
      call: 'EXIT',
      why:
        'FAILED: ' +
        failed.map((h) => String(h.tf).toUpperCase()).join(', ') +
        ' hold died. Not a hold.',
      reasons: tags
    };
  }
  if (live.length || held.length) {
    const rows = live.concat(held);
    const lines = rows
      .map((h) => {
        const tfu = String(h.tf).toUpperCase();
        const kind = h.section === 'live' ? 'LIVE' : 'HELD';
        if (!h.levelTxt) return null;
        const dist =
          h.distPct != null
            ? ' · spot ' + fmtPx(h.spot) + ' (' + pctStr(h.distPct) + ' vs level)'
            : h.spot
              ? ' · spot ' + fmtPx(h.spot)
              : '';
        return (
          tfu +
          ' ' +
          kind +
          ' above ' +
          h.levelTxt +
          dist +
          '. Exit: ' +
          tfu +
          ' close under ' +
          h.levelTxt +
          '.'
        );
      })
      .filter(Boolean);
    if (lines.length) {
      return {
        call: 'HOLD',
        why:
          (lines.length >= 2 ? lines.length + ' TFs agree. ' : '') +
          (stretched ? 'Stretched/late. ' : '') +
          lines.join(' '),
        reasons: tags
      };
    }
  }
  if (early.length) {
    return {
      call: 'EXIT',
      why:
        'Only EARLY on ' +
        early.map((h) => String(h.tf).toUpperCase()).join(', ') +
        ' — close to a break, not a hold. Do not treat this as an open trade.',
      reasons: tags
    };
  }
  return {
    call: 'EXIT',
    why:
      'No live/held break on ' +
      hz.label.toLowerCase() +
      ' (' +
      hz.sub +
      ').' +
      (tick && tick.price ? ' Spot ' + fmtPx(tick.price) + '.' : ''),
    reasons: tags
  };
}

export function hitFrom(row, tick, det, tf, focus) {
  const mom = momentumFromTick(tick || {});
  const expl = describeWhy(tf, det, tick);
  return {
    name: (tick && tick.name) || row.name || row.ca.slice(0, 8),
    chain: (tick && tick.chain) || row.chain,
    ca: row.ca,
    tf,
    focus: !!(focus && focus.toLowerCase() === String(row.ca).toLowerCase()),
    state: det.state,
    event: det.event,
    fresh: det.fresh,
    held: det.held,
    age: det.age,
    score: det.score,
    confirms: Math.min(8, Math.round((det.score || 0) / 12.5)),
    sizePct: sizePctOf(det.state),
    interesting: det.interesting,
    warming: det.state === 'WARMING',
    bars: det.bars || 0,
    need: det.need || 0,
    tapeMin: det.bars ? Math.round(((det.bars || 0) * (TF_SEC[tf] || 0)) / 60) : 0,
    spot: tick ? tick.price : 0,
    mcap: tick ? +tick.mcap || 0 : 0,
    liq: tick ? tick.liq : 0,
    m5: tick ? tick.m5 : 0,
    h1: tick ? tick.h1 : 0,
    h6: tick ? tick.h6 : 0,
    h24: tick ? tick.h24 : 0,
    volX: mom.volX,
    buyR: mom.buyR,
    dexUrl: tick ? tick.dexUrl : '',
    pairAddress: tick ? tick.pairAddress : row.poolAddress || '',
    live: !!det.live,
    near: !!det.near,
    section: classifySection(det),
    level: det.level || 0,
    levelTxt: fmtPx(det.level),
    distPct:
      det.level > 0 && tick && tick.price > 0
        ? +(((tick.price - det.level) / det.level) * 100).toFixed(2)
        : null,
    why: expl.why,
    reasons: expl.reasons
  };
}

export async function sendTelegram(token, chatId, text) {
  const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(text || '').slice(0, 3900),
      disable_web_page_preview: true
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.description || 'telegram HTTP ' + r.status);
  return j;
}

export async function telegramGetMe(token) {
  const r = await fetch('https://api.telegram.org/bot' + token + '/getMe');
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.description || 'bad telegram token');
  return j.result;
}

export async function telegramGetUpdates(token) {
  await fetch('https://api.telegram.org/bot' + token + '/deleteWebhook').catch(() => {});
  const r = await fetch('https://api.telegram.org/bot' + token + '/getUpdates?limit=20');
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.description || 'telegram getUpdates failed');
  return j.result || [];
}

export function firstPrivateChatId(updates) {
  for (const u of updates || []) {
    const chat = (u.message || u.edited_message || u.my_chat_member || {}).chat;
    if (chat && chat.type === 'private' && chat.id) return String(chat.id);
  }
  return '';
}

/* ---------- stores ---------- */

export class MemoryStore {
  constructor() {
    this.meta = new Map();
    this.ticks = new Map();
    this.open = new Map();
    this.ohlcv = [];
    this.alerts = new Map();
    this.watch = [];
  }
  getMeta(k) {
    return this.meta.get(k);
  }
  setMeta(k, v) {
    this.meta.set(k, v);
  }
  getTick(ca) {
    return this.ticks.get(ca.toLowerCase());
  }
  setTick(ca, tick) {
    this.ticks.set(ca.toLowerCase(), tick);
  }
  allTicks() {
    return [...this.ticks.values()];
  }
  setWatch(rows) {
    this.watch = rows || [];
  }
  getWatch() {
    return this.watch;
  }
  openBar(ca, tf) {
    return this.open.get(ca.toLowerCase() + '|' + tf);
  }
  setOpenBar(ca, tf, bar) {
    this.open.set(ca.toLowerCase() + '|' + tf, bar);
  }
  closeBar(ca, tf, bar) {
    const caL = ca.toLowerCase();
    this.ohlcv.push({ ca: caL, tf, ...bar });
    this.open.delete(caL + '|' + tf);
  }
  insertBar(ca, tf, bar) {
    const caL = ca.toLowerCase();
    if (this.ohlcv.some((b) => b.ca === caL && b.tf === tf && +b.t === +bar.t)) return false;
    this.ohlcv.push({
      ca: caL,
      tf,
      t: bar.t,
      o: bar.o,
      h: bar.h,
      l: bar.l,
      c: bar.c,
      vol: bar.vol || 0,
      buys: bar.buys || 0,
      sells: bar.sells || 0,
      n: bar.n || 1
    });
    return true;
  }
  bars(ca, tf, limit) {
    const caL = ca.toLowerCase();
    return this.ohlcv
      .filter((b) => b.ca === caL && b.tf === tf)
      .sort((a, b) => a.t - b.t)
      .slice(-(limit || 40));
  }
  prune(now) {
    const keep1m = now - 7 * 86400e3;
    const keep5 = now - 30 * 86400e3;
    const keepLong = now - KEEP_LONG_MS;
    this.ohlcv = this.ohlcv.filter((b) => {
      if (b.tf === '1m') return b.t >= keep1m;
      if (b.tf === '5m' || b.tf === '10m' || b.tf === '15m' || b.tf === '30m') return b.t >= keep5;
      if (b.tf === '1d' || b.tf === '1w' || b.tf === '1M') return b.t >= keepLong;
      return true;
    });
  }
  getAlert(key) {
    return this.alerts.get(key) || 0;
  }
  setAlert(key, t) {
    this.alerts.set(key, t);
  }
  dump() {
    return {
      meta: Object.fromEntries(this.meta),
      ticks: Object.fromEntries(this.ticks),
      open: Object.fromEntries(this.open),
      ohlcv: this.ohlcv.slice(-8000),
      alerts: Object.fromEntries(this.alerts),
      watch: this.watch
    };
  }
  load(d) {
    if (!d) return;
    this.meta = new Map(Object.entries(d.meta || {}));
    this.ticks = new Map(Object.entries(d.ticks || {}));
    this.open = new Map(Object.entries(d.open || {}));
    this.ohlcv = d.ohlcv || [];
    this.alerts = new Map(Object.entries(d.alerts || {}));
    this.watch = d.watch || [];
  }
}

export class Engine {
  constructor(store, env) {
    this.store = store;
    this.env = env || {};
    this.busy = false;
    this.lastErr = '';
    this.telegramErr = '';
    this.dexCallsMin = [];
    this.rateLimitedUntil = 0;
    this.geckoUntil = 0;
    this._failBuf = [];
    setFailSink((k, m, x) => this.logFail(k, m, x));
    try {
      const saved = JSON.parse(store.getMeta('dex_calls_min') || '[]');
      if (Array.isArray(saved)) this.dexCallsMin = saved.filter((t) => Number.isFinite(+t)).map(Number);
    } catch (e) {}
    try {
      this.rateLimitedUntil = +store.getMeta('rate_limited_until') || 0;
      this.lastErr = store.getMeta('last_err') || '';
      this.telegramErr = store.getMeta('telegram_err') || '';
    } catch (e) {}
    let lastPoll = 0;
    let lastScanned = 0;
    try {
      lastPoll = +store.getMeta('last_poll') || 0;
      lastScanned = +store.getMeta('last_scanned') || 0;
    } catch (e) {}
    if (lastScanned > 0 && Date.now() - lastPoll < 180000) this.rateLimitedUntil = 0;
    if (/ntfy/i.test(this.lastErr) || /NTFY_/.test(this.lastErr)) this.lastErr = '';
  }

  watchUrl() {
    return this.env.WATCHLIST_URL || WATCHLIST_DEFAULT;
  }
  telegramWantedUsername() {
    return String(this.env.TELEGRAM_BOT_USERNAME || 'MyTradingBreakoutBot').replace(/^@/, '');
  }
  telegramToken() {
    return String(this.env.TELEGRAM_BOT_TOKEN || this.store.getMeta('telegram_bot_token') || '').trim();
  }
  telegramChatId() {
    return String(this.env.TELEGRAM_CHAT_ID || this.store.getMeta('telegram_chat_id') || '').trim();
  }
  markTelegramFail(err) {
    this.telegramErr = String(err && err.message ? err.message : err);
    this.store.setMeta('telegram_err', this.telegramErr);
    this.logFail('telegram', this.telegramErr);
  }
  async resolveTelegramChat() {
    const saved = this.telegramChatId();
    if (saved) return saved;
    const token = this.telegramToken();
    if (!token) return '';
    const updates = await telegramGetUpdates(token);
    const id = firstPrivateChatId(updates);
    if (id) this.store.setMeta('telegram_chat_id', id);
    return id;
  }
  async bindTelegram(tokenIn) {
    const incoming = String(tokenIn || '').trim();
    const token = incoming || this.telegramToken();
    if (!token) throw new Error('no telegram token');
    const me = await telegramGetMe(token);
    const want = this.telegramWantedUsername();
    if (String(me.username || '') !== want) throw new Error('bot username mismatch');
    this.store.setMeta('telegram_bot_token', token);
    this.store.setMeta('telegram_bot_username', me.username || want);
    const chat = await this.resolveTelegramChat();
    this.telegramErr = chat ? '' : 'Open t.me/' + want + ' and tap Start, then send hi';
    this.store.setMeta('telegram_err', this.telegramErr);
    if (chat && this.store.getMeta('telegram_welcome_sent') !== '1') {
      try {
        await sendTelegram(
          token,
          chat,
          'Trading Breakouts linked.\nYou will get NEW BREAKOUT alerts here as a private DM.\nMute other Telegram groups — this chat is the only one that needs sound.'
        );
        this.store.setMeta('telegram_welcome_sent', '1');
      } catch (e) {
        this.markTelegramFail(e);
      }
    }
    return {
      ok: true,
      username: me.username || want,
      chatBound: !!chat,
      needStart: !chat
    };
  }
  async pingTelegram() {
    if (!this.telegramToken()) throw new Error('telegram token not stored yet');
    const chat = await this.resolveTelegramChat();
    if (!chat) {
      const want = this.telegramWantedUsername();
      throw new Error('Open t.me/' + want + ' and tap Start, then send hi');
    }
    await sendTelegram(this.telegramToken(), chat, 'Test ping from your trading worker. Alerts will arrive in this chat.');
    this.telegramErr = '';
    this.store.setMeta('telegram_err', '');
    return { ok: true, chatBound: true, username: this.telegramWantedUsername() };
  }

  dexCallsLastMin(now) {
    const cut = now - 60000;
    this.dexCallsMin = this.dexCallsMin.filter((t) => t >= cut);
    return this.dexCallsMin.length;
  }

  logFail(kind, msg, extra) {
    const row = {
      t: Date.now(),
      k: String(kind || 'err').slice(0, 24),
      m: String(msg || '').slice(0, 180)
    };
    if (extra && extra.host) row.host = String(extra.host).slice(0, 48);
    if (extra && extra.n != null) row.n = extra.n;
    if (extra && extra.gapMs) row.gapMs = extra.gapMs;
    this._failBuf = this._failBuf || [];
    this._failBuf.push(row);
  }
  failLog() {
    try {
      const a = JSON.parse(this.store.getMeta('fail_log') || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    }
  }
  flushFails(now) {
    now = now || Date.now();
    const buf = this._failBuf || [];
    this._failBuf = [];
    if (!buf.length) return 0;
    const cut = now - 24 * 3600e3;
    const log = this.failLog()
      .concat(buf)
      .filter((x) => x && +x.t >= cut)
      .slice(-240);
    this.store.setMeta('fail_log', JSON.stringify(log));
    return buf.length;
  }
  failuresSnapshot(now) {
    now = now || Date.now();
    const hourCut = now - 3600e3;
    const all = this.failLog();
    const hour = all.filter((x) => +x.t >= hourCut && x.k !== 'ntfy');
    const older = all.filter((x) => +x.t < hourCut && x.k !== 'ntfy');
    const countsHour = {};
    for (const x of hour) countsHour[x.k] = (countsHour[x.k] || 0) + 1;
    const st = this.status();
    return {
      now,
      live: {
        health: st.health,
        lastPoll: st.lastPoll,
        pollMs: st.pollMs,
        error: st.error || '',
        telegramError: st.telegramError || '',
        dexCallsLastMin: st.dexCallsLastMin,
        rateLimitedUntil: this.rateLimitedUntil || 0,
        hunterErr: this.store.getMeta('hunter_err') || '',
        holdersErr: this.store.getMeta('holders_err') || '',
        backfillLast: st.backfillLast || null
      },
      hour,
      older,
      countsHour,
      nHour: hour.length,
      nOlder: older.length,
      note: 'Only real failures. Empty last hour means none were logged.'
    };
  }

  applyTick(ca, tick, tfs) {
    const prev = this.store.getTick(ca);
    const volPiece = prev && tick.vol24h >= 0 ? Math.max(0, tick.vol24h - (prev.vol24h || 0)) : 0;
    this.store.setTick(ca, tick);
    const closed = [];
    const list = tfs && tfs.length ? tfs : AUTO_TFS;
    for (const tf of list) {
      const bucket = bucketForTf(tf, tick.t);
      let open = this.store.openBar(ca, tf);
      if (open && open.t !== bucket) {
        this.store.closeBar(ca, tf, open);
        closed.push({ tf, bar: open });
        open = null;
      }
      if (!open) {
        open = {
          t: bucket,
          o: tick.price,
          h: tick.price,
          l: tick.price,
          c: tick.price,
          vol: volPiece,
          buys: tick.buys5m,
          sells: tick.sells5m,
          n: 1
        };
      } else {
        open.h = Math.max(open.h, tick.price);
        open.l = Math.min(open.l, tick.price);
        open.c = tick.price;
        open.vol += volPiece;
        open.buys = tick.buys5m;
        open.sells = tick.sells5m;
        open.n += 1;
      }
      this.store.setOpenBar(ca, tf, open);
    }
    return closed;
  }

  cooldownMs(tf) {
    const t = String(tf || '').toLowerCase();
    if (t === '1m') return 20 * 60e3;
    if (t === '5m' || t === '10m' || t === '15m' || t === '30m') return 20 * 60e3;
    return 30 * 60e3;
  }

  alertMode() {
    const m = String(this.store.getMeta('alert_mode') || 'all').toLowerCase();
    if (m === 'off' || m === 'picked') return m;
    return 'all';
  }
  alertTypes() {
    const ids = ['breakout', 'breakout1m', 'entry', 'entrywindow', 'fomoentry', 'bestpicks', 'parabolic', 'wowdip', 'position', 'decision', 'wallets'];
    let saved = {};
    try {
      saved = JSON.parse(this.store.getMeta('alert_types') || '{}') || {};
    } catch (e) {
      saved = {};
    }
    const out = {};
    for (const id of ids) out[id] = saved[id] !== false;
    return out;
  }
  typeOn(id) {
    return this.alertTypes()[id] !== false;
  }
  alertCas() {
    try {
      const a = JSON.parse(this.store.getMeta('alert_cas') || '[]');
      return Array.isArray(a) ? a.map((x) => String(x).toLowerCase()).filter(Boolean) : [];
    } catch (e) {
      return [];
    }
  }
  alertsAllowed(ca) {
    const mode = this.alertMode();
    if (mode === 'off') return false;
    if (mode === 'picked') {
      const k = String(ca || '').toLowerCase();
      return !!k && this.alertCas().indexOf(k) >= 0;
    }
    return true;
  }
  setAlertPrefs(body) {
    body = body || {};
    const watchList = (this.store.getWatch() || []).map((w) => String(w.ca).toLowerCase()).filter(Boolean);
    const watch = new Set(watchList);
    if (body.mode) {
      const m = String(body.mode).toLowerCase();
      if (m === 'all' || m === 'off' || m === 'picked') this.store.setMeta('alert_mode', m);
      if (m === 'all') this.store.setMeta('alert_cas', JSON.stringify(watchList));
      if (m === 'off') this.store.setMeta('alert_cas', '[]');
    }
    if (body.selectAll) this.store.setMeta('alert_cas', JSON.stringify(watchList));
    if (body.clearAll) this.store.setMeta('alert_cas', '[]');
    if (Array.isArray(body.cas)) {
      const cas = body.cas.map((x) => String(x).toLowerCase()).filter((x) => watch.has(x));
      this.store.setMeta('alert_cas', JSON.stringify(cas));
    }
    if (body.ca) {
      const k = String(body.ca).toLowerCase();
      if (!watch.has(k)) throw new Error('CA is not on the saved list');
      const set = new Set(this.alertCas());
      if (body.on === false) set.delete(k);
      else set.add(k);
      this.store.setMeta('alert_cas', JSON.stringify(Array.from(set)));
    }
    if (body.types && typeof body.types === 'object') {
      const cur = this.alertTypes();
      for (const id of Object.keys(cur)) {
        if (typeof body.types[id] === 'boolean') cur[id] = body.types[id];
      }
      this.store.setMeta('alert_types', JSON.stringify(cur));
    }
    if (body.typesAll === true || body.typesAll === false) {
      const cur = this.alertTypes();
      for (const id of Object.keys(cur)) cur[id] = body.typesAll === true;
      this.store.setMeta('alert_types', JSON.stringify(cur));
    }
    return {
      alertMode: this.alertMode(),
      alertCas: this.alertCas(),
      alertTypes: this.alertTypes()
    };
  }
  shouldAlert(hit, tf) {
    if (!this.alertsAllowed(hit && hit.ca)) return false;
    const tfn = String(tf || '').toLowerCase();
    if (tfn === '1m') {
      if (!this.typeOn('breakout1m')) return false;
      if (!hit.focus) return false;
      if (this.store.getMeta('focus_1m_alerts') !== 'on') return false;
      return hit.section === 'live' || (hit.fresh && hit.event === 'NEW BREAKOUT');
    }
    if (!this.typeOn('breakout')) return false;
    // Closed TF candle only. Do not ping LIVE if 5m already failed the level.
    if (hit.entry && hit.entry.paint === 'FAILED') return false;
    const live =
      hit.section === 'live' ||
      (hit.event === 'NEW BREAKOUT' && (hit.fresh || hit.age <= 1));
    if (!live) return false;
    // Short TF range-nicks with dead Dex 5m/vol are not the boom. Do not Telegram.
    if (tfn === '5m' || tfn === '10m' || tfn === '15m' || tfn === '30m') {
      const m5 = +(hit.m5 || 0);
      const volX = +(hit.volX || 0);
      if (m5 < 1 && volX < 1) return false;
    }
    return true;
  }

  tapeBars(ca, tf, n) {
    const closed = this.store.bars(ca, tf, n) || [];
    const open = this.store.openBar(ca, tf);
    if (!open || !(+open.c > 0)) return closed;
    const last = closed[closed.length - 1];
    if (last && +last.t === +open.t) return closed;
    return closed.concat([open]);
  }
  async maybeParabolicAlert(row, tick) {
    if (!this.typeOn('parabolic')) return false;
    if (this.alertMode() === 'off') return false;
    const p = parabolicFromTick(tick || {});
    if (!p.on) return false;
    const key = String(row.ca || '').toLowerCase() + '|parab';
    const now = Date.now();
    if (now - this.store.getAlert(key) < 30 * 60e3) return false;
    const name = (tick && tick.name) || row.name || 'coin';
    const chain = (tick && tick.chain) || row.chain || '';
    const title = '🚀 ' + name + ' · PARABOLIC';
    const msg = [
      name + ' (' + (chainIdOf(chain) === 'solana' ? 'SOL' : chainIdOf(chain) === 'ethereum' ? 'ETH' : String(chain).toUpperCase()) + ')',
      alertPxMcLine(tick),
      p.why,
      'Dex 5m ' + pctStr(p.m5) + ' · 1h ' + pctStr(p.h1) + ' · 6h ' + pctStr(p.h6) + ' · 24h ' + pctStr(p.h24),
      'Do not wait for a higher-TF close. This is the smash.',
      'CA: ' + row.ca,
      dexHref(row.ca, (tick && tick.chain) || row.chain, tick && tick.dexUrl)
    ].join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, title + '\n' + msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_alert',
      JSON.stringify({
        name,
        ca: row.ca,
        tf: 'dex',
        event: 'PARABOLIC',
        why: p.why,
        via: 'telegram',
        at: new Date(now).toISOString()
      })
    );
    return true;
  }
  async maybeAlert(hit, tf) {
    if (!this.shouldAlert(hit, tf)) return false;
    const now = Date.now();
    const tfn = String(tf || '').toLowerCase();
    const key = String(hit.ca || '').toLowerCase() + '|tf|' + tfn;
    if (now - this.store.getAlert(key) < this.cooldownMs(tfn)) return false;
    const tfu = String(tf).toUpperCase() + (hit.section === 'live' ? ' LIVE' : '');
    const title = '🚀 ' + hit.name + ' · ' + hit.event + ' (' + tfu + ')';
    const msg = [
      hit.name + ' (' + (hit.chain === 'solana' ? 'SOL' : 'ETH') + ')',
      hit.state + ' · score ' + hit.score + '/100 · TF (' + tfu + ')',
      alertPxMcLine(hit),
      '',
      'Why it fired',
      hit.why || 'Range break on ' + tf,
      '',
      ...(hit.reasons && hit.reasons.length ? hit.reasons.map((r) => '• ' + r) : []),
      '',
      'Dex 5m ' + pctStr(hit.m5) + ' · 1h ' + pctStr(hit.h1) + ' · vol ' + hit.volX + 'x',
      hit.levelTxt
        ? 'Level (' + String(tf).toUpperCase() + '): ' + hit.levelTxt +
          (hit.spot ? ' · spot ' + fmtPx(hit.spot) : '') +
          (hit.distPct != null ? ' · ' + pctStr(hit.distPct) + ' vs level' : '')
        : 'Level: not stored yet (tape filling)',
      hit.levelTxt ? 'Exit: ' + String(tf).toUpperCase() + ' close back under ' + hit.levelTxt : '',
      'CA: ' + hit.ca,
      dexHref(hit.ca, hit.chain, hit.dexUrl)
    ].join('\n');
    let via = '';
    const token = this.telegramToken();
    if (token) {
      try {
        let chat = this.telegramChatId();
        if (!chat) chat = await this.resolveTelegramChat();
        if (!chat) throw new Error('Open t.me/' + this.telegramWantedUsername() + ' and tap Start, then send hi');
        await sendTelegram(token, chat, title + '\n' + msg);
        this.telegramErr = '';
        this.store.setMeta('telegram_err', '');
        via = 'telegram';
      } catch (e) {
        this.markTelegramFail(e);
        const m = String(e && e.message ? e.message : e);
        if (/tap Start|not stored|no telegram token/i.test(m)) return false;
      }
    }
    if (!via) return false;
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_alert',
      JSON.stringify({
        name: hit.name,
        ca: hit.ca,
        tf,
        event: hit.event,
        state: hit.state,
        score: hit.score,
        why: hit.why || '',
        reasons: hit.reasons || [],
        via,
        at: new Date(now).toISOString()
      })
    );
    return true;
  }

  async maybeEntryAlert(hit) {
    if (!this.typeOn('entry')) return false;
    const e = hit && hit.entry;
    if (!this.alertsAllowed(hit && hit.ca)) return false;
    if (!e || (e.paint !== 'WINDOW' && e.paint !== 'EXTENDED' && e.paint !== 'FAILED')) return false;
    const tf = hit.tf;
    const key = String(hit.ca || '').toLowerCase() + '|' + String(tf || '').toLowerCase() + '|entry|' + e.state;
    if (this.store.getAlert(key)) return false;
    const now = Date.now();
    const icon = e.paint === 'WINDOW' ? '🟢' : e.paint === 'EXTENDED' ? '🟡' : '🔴';
    const tfu = String(tf).toUpperCase();
    const title = icon + ' ENTRY ' + e.paint + ' · ' + hit.name + ' (' + tfu + ')';
    const msg = [
      hit.name + ' · BREAKOUT: ' + tfu + ' ' + (hit.section || hit.state || ''),
      'ENTRY: ' + e.paint,
      alertPxMcLine(hit),
      '',
      e.why || '',
      e.internal ? 'Note: ' + e.internal : '',
      '',
      hit.levelTxt
        ? 'Level (' + tfu + '): ' + hit.levelTxt + (hit.spot ? ' · spot ' + fmtPx(hit.spot) : '')
        : 'Level: not stored',
      e.tape && e.tape.thin ? '1m tape thin (' + e.tape.bars1m + ' bars @ 60s)' : '',
      'CA: ' + hit.ca,
      dexHref(hit.ca, hit.chain, hit.dexUrl)
    ]
      .filter(Boolean)
      .join('\n');
    let via = '';
    const token = this.telegramToken();
    if (token) {
      try {
        let chat = this.telegramChatId();
        if (!chat) chat = await this.resolveTelegramChat();
        if (!chat) throw new Error('Open t.me/' + this.telegramWantedUsername() + ' and tap Start, then send hi');
        await sendTelegram(token, chat, title + '\n' + msg);
        this.telegramErr = '';
        this.store.setMeta('telegram_err', '');
        via = 'telegram';
      } catch (err) {
        this.markTelegramFail(err);
        const m = String(err && err.message ? err.message : err);
        if (/tap Start|not stored|no telegram token/i.test(m)) return false;
      }
    }
    if (!via) return false;
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_entry_alert',
      JSON.stringify({
        name: hit.name,
        ca: hit.ca,
        tf,
        entry: e.paint,
        why: e.why || '',
        via,
        at: new Date(now).toISOString()
      })
    );
    return true;
  }

  evaluateRow(row, tf, focus) {
    const tick = this.store.getTick(row.ca);
    if (!tick) {
      return hitFrom(row, null, {
        state: 'WARMING',
        event: 'NO TICK',
        fresh: false,
        held: false,
        age: 99,
        score: 0,
        bars: 0,
        need: MIN_BARS[tf] || 0,
        interesting: false
      }, tf, focus);
    }
    const det = detectTapeBreakout(this.store.bars(row.ca, tf, 40), tf, tick);
    const hit = hitFrom(row, tick, det, tf, focus);
    const resolved = resolveEwEpisode({
      ca: row.ca,
      tf,
      det,
      prev: this.ewEpisodeOf(row.ca, tf),
      dead: this.ewDeadOf(row.ca, tf),
      now: +tick.t || Date.now()
    });
    const ep = resolved.ep;
    const live = !!(ep && !ep.invalidated);
    if (ep && +ep.level > 0) {
      hit.level = +ep.level;
      hit.levelTxt = fmtPx(ep.level);
      if (hit.spot > 0) hit.distPct = +(((hit.spot - ep.level) / ep.level) * 100).toFixed(2);
    }
    hit.ewEp = ep;
    hit.ewAction = resolved.action;
    hit.entry = entryQuality({
      tf,
      level: hit.level,
      event: live ? hit.event : '',
      section: live ? hit.section : '',
      tick,
      bars1m: this.store.bars(row.ca, '1m', 12),
      bars5m: this.store.bars(row.ca, '5m', 8),
      bars15m: this.store.bars(row.ca, '15m', 6),
      open1m: this.store.openBar(row.ca, '1m'),
      open5m: this.store.openBar(row.ca, '5m'),
      volX: hit.volX,
      buyR: hit.buyR
    });
    if (ep && ep.invalidated) {
      hit.entry = Object.assign({}, hit.entry || {}, {
        state: 'failed',
        paint: 'FAILED',
        why:
          'FAILED (dead episode): wait a NEW ' +
          String(tf).toUpperCase() +
          ' close-above. Spot above the old high is not a reclaim.'
      });
    }
    this.persistEntry(hit);
    hit.ew = entryWindow({
      hit,
      episode: ep,
      action: resolved.action,
      bars5m: this.store.bars(row.ca, '5m', 30),
      bars1h: this.store.bars(row.ca, '1h', 30),
      bars4h: this.store.bars(row.ca, '4h', 30),
      bars1d: this.store.bars(row.ca, '1d', 40),
      barsTf: this.store.bars(row.ca, tf, 30),
      open5m: this.store.openBar(row.ca, '5m'),
      prev: ep || {}
    });
    this.commitEwEpisode(row.ca, tf, resolved, hit);
    this.touchEwPaper(hit);
    return hit;
  }

  async maybeHolders(now, force) {
    now = now || Date.now();
    const last = +this.store.getMeta('holders_at') || 0;
    if (!force && last && now - last < HOLDERS_EVERY_MS) return { skipped: 'wait', waitMs: HOLDERS_EVERY_MS - (now - last) };
    const rows = (this.store.getWatch() || []).filter((r) => chainIdOf(r.chain) === 'solana');
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('holders') || '{}') || {};
    } catch (e) {
      map = {};
    }
    for (const row of rows) {
      const ca = String(row.ca || '').toLowerCase();
      if (!ca) continue;
      try {
        const j = await fetchJSON(
          'https://lite-api.jup.ag/tokens/v2/search?query=' + encodeURIComponent(row.ca),
          1
        );
        const list = Array.isArray(j) ? j : [];
        const tok = list.find((x) => String(x.id || '').toLowerCase() === ca) || list[0];
        if (!tok || !(+tok.holderCount > 0)) {
          map[ca] = Object.assign({}, map[ca] || {}, {
            ca,
            name: row.name,
            error: 'no holderCount',
            at: now
          });
          continue;
        }
        const n = +tok.holderCount;
        const pct1h = (tok.stats1h || {}).holderChange;
        const pct6h = (tok.stats6h || {}).holderChange;
        const pct24h = (tok.stats24h || {}).holderChange;
        const prev = map[ca] || {};
        let snaps = Array.isArray(prev.snaps) ? prev.snaps.slice() : [];
        const lastSnap = snaps[snaps.length - 1];
        if (!lastSnap || now - +lastSnap.t >= 30 * 60e3) {
          snaps.push({ t: now, n });
        }
        snaps = compactHolderSnaps(snaps, now);
        const d4 = holderDeltaFromSnaps(snaps, now, 4 * 3600e3, n);
        const d7 = holderDeltaFromSnaps(snaps, now, 7 * 86400e3, n);
        const d30 = holderDeltaFromSnaps(snaps, now, 30 * 86400e3, n);
        map[ca] = {
          ca,
          name: tok.symbol || row.name,
          n,
          at: now,
          pct1h,
          net1h: netHoldersFromPct(n, pct1h),
          pct6h,
          net6h: netHoldersFromPct(n, pct6h),
          pct24h,
          net24h: netHoldersFromPct(n, pct24h),
          pct4h: d4.pct,
          net4h: d4.net,
          ready4h: !!d4.ready,
          pct1w: d7.pct,
          net1w: d7.net,
          ready1w: !!d7.ready,
          pct1M: d30.pct,
          net1M: d30.net,
          ready1M: !!d30.ready,
          topHoldPct: tok.audit && tok.audit.topHoldersPercentage,
          mcap: tok.mcap,
          solscan: 'https://solscan.io/token/' + row.ca + '#holders',
          solscanAnalytics: 'https://solscan.io/token/' + row.ca + '#analytics',
          snaps,
          error: ''
        };
      } catch (e) {
        map[ca] = Object.assign({}, map[ca] || {}, {
          ca,
          name: row.name,
          error: String(e && e.message ? e.message : e).slice(0, 80),
          at: now
        });
      }
    }
    this.store.setMeta('holders', JSON.stringify(map));
    this.store.setMeta('holders_at', String(now));
    return { ok: true, n: rows.length };
  }

  holdersSnapshot() {
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('holders') || '{}') || {};
    } catch (e) {
      map = {};
    }
    const watch = this.store.getWatch() || [];
    const cards = watch
      .filter((r) => chainIdOf(r.chain) === 'solana')
      .map((r) => {
        const ca = String(r.ca || '').toLowerCase();
        const h = map[ca] || {};
        return {
          ca: r.ca,
          name: h.name || r.name,
          n: h.n || 0,
          at: h.at || 0,
          pct1h: h.pct1h,
          net1h: h.net1h,
          pct6h: h.pct6h,
          net6h: h.net6h,
          pct24h: h.pct24h,
          net24h: h.net24h,
          pct4h: h.pct4h,
          net4h: h.net4h,
          ready4h: !!h.ready4h,
          pct1w: h.pct1w,
          net1w: h.net1w,
          ready1w: !!h.ready1w,
          pct1M: h.pct1M,
          net1M: h.net1M,
          ready1M: !!h.ready1M,
          topHoldPct: h.topHoldPct,
          mcap: h.mcap,
          solscan: h.solscan || 'https://solscan.io/token/' + r.ca + '#holders',
          solscanAnalytics: h.solscanAnalytics || 'https://solscan.io/token/' + r.ca + '#analytics',
          error: h.error || ''
        };
      })
      .sort((a, b) => (+b.net1h || -1e12) - (+a.net1h || -1e12));
    const ethN = watch.filter((r) => chainIdOf(r.chain) !== 'solana').length;
    return {
      cards,
      scannedAt: +this.store.getMeta('holders_at') || 0,
      ethSkipped: ethN,
      source: 'Jupiter 1h/6h/24h. 4h / 1w / 1M from our snaps. Whale mix is on Solscan Analytics. We do not compute it.'
    };
  }

  async holdersCardFromJup(row) {
    const ca = String(row.ca || '');
    const solscan = 'https://solscan.io/token/' + ca + '#holders';
    const solscanAnalytics = 'https://solscan.io/token/' + ca + '#analytics';
    try {
      const j = await fetchJSON(
        'https://lite-api.jup.ag/tokens/v2/search?query=' + encodeURIComponent(ca),
        1
      );
      const list = Array.isArray(j) ? j : [];
      const tok =
        list.find((x) => String(x.id || '').toLowerCase() === ca.toLowerCase()) || list[0];
      if (!tok || !(+tok.holderCount > 0)) {
        return { ca, name: row.name, n: 0, error: 'no holderCount', solscan, solscanAnalytics };
      }
      const n = +tok.holderCount;
      const pct1h = (tok.stats1h || {}).holderChange;
      const pct6h = (tok.stats6h || {}).holderChange;
      const pct24h = (tok.stats24h || {}).holderChange;
      return {
        ca,
        name: tok.symbol || row.name,
        n,
        at: Date.now(),
        pct1h,
        net1h: netHoldersFromPct(n, pct1h),
        pct6h,
        net6h: netHoldersFromPct(n, pct6h),
        pct24h,
        net24h: netHoldersFromPct(n, pct24h),
        pct4h: null,
        net4h: null,
        ready4h: false,
        pct1w: null,
        net1w: null,
        ready1w: false,
        pct1M: null,
        net1M: null,
        ready1M: false,
        topHoldPct: tok.audit && tok.audit.topHoldersPercentage,
        mcap: tok.mcap,
        solscan,
        solscanAnalytics,
        error: ''
      };
    } catch (e) {
      return {
        ca,
        name: row.name,
        n: 0,
        error: String(e && e.message ? e.message : e).slice(0, 80),
        solscan,
        solscanAnalytics
      };
    }
  }

  async holdersLive() {
    if (this._holdersLive && Date.now() - this._holdersLive.at < 45e3) return this._holdersLive.snap;
    const rec = await fetchJSON(this.watchUrl(), 1);
    const items = Array.isArray(rec) ? rec : (rec && rec.items) || [];
    const rows = items.filter((r) => r && r.ca);
    const sol = rows.filter((r) => chainIdOf(r.chain) === 'solana');
    const ethN = rows.length - sol.length;
    const cards = [];
    for (let i = 0; i < sol.length; i += 4) {
      const batch = sol.slice(i, i + 4);
      const part = await Promise.all(batch.map((row) => this.holdersCardFromJup(row)));
      cards.push.apply(cards, part);
    }
    cards.sort((a, b) => (+b.net1h || -1e12) - (+a.net1h || -1e12));
    const snap = {
      cards,
      scannedAt: Date.now(),
      ethSkipped: ethN,
      live: true,
      source: 'Jupiter live. Storage quota paused 4h/1w/1M snaps. Whale mix is on Solscan.'
    };
    this._holdersLive = { at: Date.now(), snap };
    return snap;
  }

  async maybeBackfill(now) {
    now = now || Date.now();
    const lastAt = +this.store.getMeta('bf_gecko_at') || 0;
    if (lastAt && now - lastAt < GECKO_EVERY_MS) {
      return { skipped: 'hourly', waitMs: GECKO_EVERY_MS - (now - lastAt) };
    }
    if (this.geckoUntil && now < this.geckoUntil) return { skipped: 'gecko-wait' };
    const rows = this.store.getWatch();
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('bf_long') || '{}') || {};
    } catch (e) {
      map = {};
    }
    const caOf = (r) => String(r.ca || '').toLowerCase();
    const needFirst = (r) => {
      const st = map[caOf(r)];
      if (!st) return true;
      if (st.status === 'err') {
        if (/429/.test(st.why || '')) return true;
        return now - (st.at || 0) >= 6 * 3600e3;
      }
      return false;
    };
    const needOlder = (r) => {
      const st = map[caOf(r)];
      if (!st) return false;
      if (st.pagedEnd) return false;
      if (st.status === 'partial') return true;
      const n = st.days || st.n1d || 0;
      return st.status === 'done' && n >= 170;
    };
    const row = (rows || []).find(needFirst) || (rows || []).find(needOlder);
    if (!row) return { skipped: 'all_done' };

    const ca = caOf(row);
    const tick = this.store.getTick(ca) || {};
    const pool = row.poolAddress || tick.pairAddress || '';
    if (!pool) {
      this.store.setMeta('bf_gecko_at', String(now));
      map[ca] = { status: 'err', why: 'no pool', at: now };
      this.store.setMeta('bf_long', JSON.stringify(map));
      this.logFail('gecko_nopool', (row.name || ca) + ' no pool');
      return { ca, error: 'no pool' };
    }
    const net = geckoNetworkOf(row.chain || tick.chain);
    const hist = this.store.bars(ca, '1d', 800);
    const oldest = hist.length ? +hist[0].t : 0;
    const paging = needOlder(row) && oldest > 0;
    let url =
      'https://api.geckoterminal.com/api/v2/networks/' +
      encodeURIComponent(net) +
      '/pools/' +
      encodeURIComponent(pool) +
      '/ohlcv/day?aggregate=1&limit=180&currency=usd&token=base';
    if (paging) url += '&before_timestamp=' + Math.floor(oldest / 1000);

    this.store.setMeta('bf_gecko_at', String(now));
    let j;
    try {
      j = await fetchJSON(url, 1);
    } catch (e) {
      const m = String(e && e.message ? e.message : e);
      if (/429/.test(m)) {
        this.geckoUntil = now + GECKO_EVERY_MS;
        this.store.setMeta(
          'bf_last',
          JSON.stringify({ ca, name: row.name, at: now, error: '429', waitMs: GECKO_EVERY_MS })
        );
        this.logFail('gecko429', (row.name || ca) + ' Gecko 429');
        return { ca, skipped: '429' };
      }
      map[ca] = { status: 'err', why: m.slice(0, 100), at: now };
      this.store.setMeta('bf_long', JSON.stringify(map));
      this.logFail('gecko_err', (row.name || ca) + ' ' + m.slice(0, 100));
      return { ca, error: m };
    }
    if (j && j.status && (j.status.error_code === 429 || /rate limit/i.test(String(j.status.error_message || '')))) {
      this.geckoUntil = now + GECKO_EVERY_MS;
      this.store.setMeta(
        'bf_last',
        JSON.stringify({ ca, name: row.name, at: now, error: '429-json', waitMs: GECKO_EVERY_MS })
      );
      this.logFail('gecko429', (row.name || ca) + ' Gecko 429-json');
      return { ca, skipped: '429' };
    }
    const list = (((j || {}).data || {}).attributes || {}).ohlcv_list || [];
    const cutoff = now - KEEP_LONG_MS;
    const today = utcDay(now);
    const days = list
      .map((x) => ({
        t: +x[0] * 1000,
        o: +x[1],
        h: +x[2],
        l: +x[3],
        c: +x[4],
        vol: +x[5] || 0,
        buys: 0,
        sells: 0,
        n: 1
      }))
      .filter((b) => b.t >= cutoff && b.t < today && b.c > 0)
      .sort((a, b) => a.t - b.t);
    if (!this.store.insertBar) {
      map[ca] = { status: 'err', why: 'no insertBar', at: now };
      this.store.setMeta('bf_long', JSON.stringify(map));
      return { ca, error: 'no insertBar' };
    }
    let n1d = 0;
    for (const b of days) if (this.store.insertBar(ca, '1d', b)) n1d++;
    let n1w = 0;
    for (const b of resampleBars(days, '1w')) {
      if (b.t < utcWeekMon(now) && this.store.insertBar(ca, '1w', b)) n1w++;
    }
    let n1M = 0;
    for (const b of resampleBars(days, '1M')) {
      if (b.t < utcMonth(now) && this.store.insertBar(ca, '1M', b)) n1M++;
    }
    const prev = map[ca] || {};
    const pages = (prev.pages || 0) + 1;
    const fullPage = days.length >= 170;
    const noMore = paging && n1d === 0;
    map[ca] = {
      status: noMore ? 'done' : fullPage ? 'partial' : 'done',
      n1d: (prev.n1d || 0) + n1d,
      n1w: (prev.n1w || 0) + n1w,
      n1M: (prev.n1M || 0) + n1M,
      days: days.length,
      pages,
      pagedEnd: !!noMore,
      at: now,
      pool
    };
    if (!days.length && !paging) map[ca].why = 'empty gecko 1d';
    this.store.setMeta('bf_long', JSON.stringify(map));
    this.store.setMeta(
      'bf_last',
      JSON.stringify({
        ca,
        name: row.name,
        n1d,
        n1w,
        n1M,
        days: days.length,
        pages,
        paging: !!paging,
        at: now
      })
    );
    return { ca, name: row.name, n1d, n1w, n1M, days: days.length, pages, paging: !!paging };
  }

  importGeckoDays(ca, list, now, name) {
    now = now || Date.now();
    ca = String(ca || '').toLowerCase();
    const watch = (this.store.getWatch() || []).some((r) => String(r.ca).toLowerCase() === ca);
    if (!watch) return { error: 'not on watch' };
    const cutoff = now - KEEP_LONG_MS;
    const today = utcDay(now);
    const days = (list || [])
      .map((x) => ({
        t: +x[0] * (x[0] > 1e12 ? 1 : 1000),
        o: +x[1],
        h: +x[2],
        l: +x[3],
        c: +x[4],
        vol: +x[5] || 0,
        buys: 0,
        sells: 0,
        n: 1
      }))
      .filter((b) => b.t >= cutoff && b.t < today && b.c > 0)
      .sort((a, b) => a.t - b.t);
    if (!this.store.insertBar) return { error: 'no insertBar' };
    let n1d = 0;
    for (const b of days) if (this.store.insertBar(ca, '1d', b)) n1d++;
    let n1w = 0;
    for (const b of resampleBars(days, '1w')) {
      if (b.t < utcWeekMon(now) && this.store.insertBar(ca, '1w', b)) n1w++;
    }
    let n1M = 0;
    for (const b of resampleBars(days, '1M')) {
      if (b.t < utcMonth(now) && this.store.insertBar(ca, '1M', b)) n1M++;
    }
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('bf_long') || '{}') || {};
    } catch (e) {
      map = {};
    }
    map[ca] = {
      status: days.length >= 170 ? 'partial' : days.length ? 'done' : 'err',
      n1d,
      n1w,
      n1M,
      at: now,
      days: days.length,
      via: 'import'
    };
    if (!days.length) map[ca].why = 'empty 1d';
    this.store.setMeta('bf_long', JSON.stringify(map));
    this.store.setMeta('bf_last', JSON.stringify({ ca, name, n1d, n1w, n1M, days: days.length, at: now, via: 'import' }));
    return { ok: true, ca, name, n1d, n1w, n1M, days: days.length };
  }

  persistEw(hit) {
    if (!hit) return;
    this.commitEwEpisode(hit.ca, hit.tf, { ep: hit.ewEp, action: hit.ewAction }, hit);
  }
  ewStateOf(hit) {
    return this.ewEpisodeOf(hit && hit.ca, hit && hit.tf);
  }
  ewEpisodeKey(ca, tf) {
    return String(ca || '').toLowerCase() + '|' + String(tf || '').toLowerCase();
  }
  ewEpisodeMap() {
    try {
      return JSON.parse(this.store.getMeta('ew_ep') || '{}') || {};
    } catch (e) {
      return {};
    }
  }
  ewDeadList() {
    try {
      const a = JSON.parse(this.store.getMeta('ew_dead') || '[]') || [];
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    }
  }
  ewEpisodeOf(ca, tf) {
    const map = this.ewEpisodeMap();
    return map[this.ewEpisodeKey(ca, tf)] || null;
  }
  ewDeadOf(ca, tf) {
    const caL = String(ca || '').toLowerCase();
    const tfL = String(tf || '').toLowerCase();
    return this.ewDeadList().filter(
      (d) => String(d.ca || '').toLowerCase() === caL && String(d.tf || '').toLowerCase() === tfL
    );
  }
  commitEwEpisode(ca, tf, resolved, hit) {
    const ew = hit && hit.ew;
    let ep = resolved && resolved.ep ? Object.assign({}, resolved.ep) : null;
    if (!ep) return;
    if (resolved && resolved.action === 'open') {
      const k = this.ewEpisodeKey(ca, tf);
      for (const s of ['NO_CHASE', 'APPROACHING', 'RETEST', 'RECLAIM', 'ACTIVE', 'INVALIDATED']) {
        this.store.setAlert(k + '|ew|' + s, 0);
      }
    }
    if (ew) {
      ep.state = ew.state || ep.state;
      ep.left = !!(ep.left || ew.left);
      ep.dipped = !!(ep.dipped || ew.dipped);
      if (ew.state === 'INVALIDATED') ep.invalidated = true;
    }
    ep.at = Date.now();
    const map = this.ewEpisodeMap();
    map[this.ewEpisodeKey(ca, tf)] = ep;
    const epJson = JSON.stringify(map);
    this.store.setMeta('ew_ep', epJson);
    try {
      this.store.setMeta('ew_ep', epJson);
    } catch (e) {}
    if (ep.invalidated) {
      let dead = this.ewDeadList();
      if (!dead.some((d) => d.id === ep.id)) {
        dead.push({
          id: ep.id,
          ca: ep.ca,
          tf: ep.tf,
          level: ep.level,
          barT: ep.barT,
          at: ep.at
        });
        if (dead.length > 400) dead = dead.slice(-400);
        const dj = JSON.stringify(dead);
        this.store.setMeta('ew_dead', dj);
        try {
          this.store.setMeta('ew_dead', dj);
        } catch (e) {}
      }
    }
  }
  entryStateOf(hit) {
    const k = String(hit.ca || '').toLowerCase() + '|' + String(hit.tf || '').toLowerCase();
    try {
      const map = JSON.parse(this.store.getMeta('entry_state') || '{}') || {};
      return map[k] || null;
    } catch (e) {
      return null;
    }
  }
  sameEwEpisode(hit, prev) {
    if (!prev) return false;
    const lvl = +hit.level || 0;
    const pl = +prev.level || 0;
    if (pl > 0 && lvl > 0 && Math.abs(lvl - pl) / pl > 0.01) return false;
    if (hit.fresh && hit.event === 'NEW BREAKOUT' && (prev.state === 'INVALIDATED' || prev.state === 'failed'))
      return false;
    return true;
  }
  latchFailedEntry(hit) {
    const prev = this.entryStateOf(hit);
    if (!prev || prev.state !== 'failed') return;
    if (!this.sameEwEpisode(hit, prev)) return;
    hit.entry = Object.assign({}, hit.entry || {}, {
      state: 'failed',
      paint: 'FAILED',
      why:
        'FAILED (latched): this break already printed two 5m closes under ' +
        fmtPx(hit.level) +
        '. Spot back above the high is not a new break. Wait a NEW ' +
        String(hit.tf || '').toUpperCase() +
        ' close-above.'
    });
  }
  latchInvalidatedEw(hit) {
    const prev = this.ewStateOf(hit);
    const ew = hit && hit.ew;
    if (!ew) return;
    const dead = (prev && prev.state === 'INVALIDATED') || (hit.entry && hit.entry.paint === 'FAILED');
    if (!dead) return;
    if (prev && !this.sameEwEpisode(hit, prev) && hit.event === 'NEW BREAKOUT' && hit.fresh) return;
    if (prev && !this.sameEwEpisode(hit, prev)) return;
    const ext =
      ew.extPct != null ? (ew.extPct >= 0 ? '+' : '') + Number(ew.extPct).toFixed(1) + '%' : '';
    const extra =
      +ew.nextClose > 0
        ? ' Next confirmation is a ' +
          String(hit.tf || '').toUpperCase() +
          ' CLOSE above ' +
          fmtPx(ew.nextClose) +
          '. Touching the old high does not bring this setup back.'
        : '';
    hit.ew = Object.assign({}, ew, {
      state: 'INVALIDATED',
      label: 'INVALIDATED',
      color: '#ff6f7c',
      latched: true,
      nextClose: +ew.nextClose || 0,
      why:
        'Structure lost — setup cancelled. Current ' +
        fmtPx(ew.spot) +
        (ext ? ' is ' + ext + ' vs level ' + fmtPx(ew.level) : '') +
        '. Being above the old high is not a reclaim. Do not chase. Wait for a NEW ' +
        String(hit.tf || '').toUpperCase() +
        ' breakout.' +
        extra
    });
  }
  touchEwPaper(hit) {
    const ew = hit && hit.ew;
    if (!ew || !ew.state) return;
    if (ew.state === 'NO_SETUP' || ew.state === 'WARMING' || ew.state === 'NEAR' || ew.state === 'MISSED') return;
    const k = String(hit.ca || '').toLowerCase() + '|' + String(hit.tf || '').toLowerCase();
    let list = [];
    try {
      list = JSON.parse(this.store.getMeta('ew_paper') || '[]') || [];
    } catch (e) {
      list = [];
    }
    let row = list.find((x) => x.k === k && !x.closed);
    const lvl = +hit.level || 0;
    if (row && lvl > 0 && row.level > 0 && Math.abs(lvl - row.level) / row.level > 0.01) {
      row.closed = true;
      row = null;
    }
    if (!row) {
      row = {
        k,
        ca: hit.ca,
        name: hit.name,
        tf: hit.tf,
        at: Date.now(),
        level: lvl,
        breakPx: +hit.spot || 0,
        zoneLo: ew.zoneLo,
        zoneHi: ew.zoneHi,
        hi: +hit.spot || 0,
        lo: +hit.spot || 0,
        chase: ew.state === 'NO_CHASE',
        windowAt: 0,
        windowPx: 0,
        invalidAt: 0,
        closed: false
      };
      list.push(row);
    }
    const px = +hit.spot || 0;
    if (px > 0) {
      row.hi = Math.max(row.hi || px, px);
      row.lo = Math.min(row.lo || px, px);
    }
    if (ew.state === 'NO_CHASE') row.chase = true;
    if (ew.state === 'ACTIVE' && !row.windowAt) {
      row.windowAt = Date.now();
      row.windowPx = px;
    }
    if (ew.state === 'INVALIDATED' && !row.invalidAt) {
      row.invalidAt = Date.now();
      row.closed = true;
    }
    if (row.breakPx > 0) {
      row.mfe = +((((row.hi - row.breakPx) / row.breakPx) * 100).toFixed(2));
      row.mae = +((((row.lo - row.breakPx) / row.breakPx) * 100).toFixed(2));
    }
    this.store.setMeta('ew_paper', JSON.stringify(list.slice(-40)));
  }
  async maybeEwAlert(hit) {
    if (!this.typeOn('entrywindow')) return false;
    const ew = hit && hit.ew;
    if (!ew || !ew.state) return false;
    if (!this.alertsAllowed(hit.ca)) return false;
    if (
      ew.state !== 'NO_CHASE' &&
      ew.state !== 'APPROACHING' &&
      ew.state !== 'RETEST' &&
      ew.state !== 'RECLAIM' &&
      ew.state !== 'ACTIVE' &&
      ew.state !== 'INVALIDATED'
    )
      return false;
    if (ew.state === 'INVALIDATED' && hit.entry && hit.entry.paint === 'FAILED') return false;
    const key = String(hit.ca || '').toLowerCase() + '|' + String(hit.tf || '').toLowerCase() + '|ew|' + ew.state;
    if (this.store.getAlert(key)) return false;
    const now = Date.now();
    const icon = ew.state === 'ACTIVE' ? '🟢' : ew.state === 'APPROACHING' ? '🟡' : '🛑';
    const title = icon + ' ENTRY WINDOW · ' + hit.name + ' · ' + ew.label;
    const msg = [
      hit.name + ' · ' + String(hit.tf).toUpperCase(),
      ew.label,
      alertPxMcLine({ spot: ew.spot || hit.spot, mcap: hit.mcap }),
      ew.why,
      '',
      'Breakout ' + fmtPx(ew.level) + ' · spot ' + fmtPx(ew.spot),
      ew.zoneLo
        ? 'Pullback ' + fmtPx(ew.zoneLo) + '–' + fmtPx(ew.zoneHi) + ' · inval ' + fmtPx(ew.inval)
        : '',
      'CA: ' + hit.ca,
      dexHref(hit.ca, hit.chain, hit.dexUrl)
    ]
      .filter(Boolean)
      .join('\n');
    let via = '';
    const token = this.telegramToken();
    if (token) {
      try {
        let chat = this.telegramChatId();
        if (!chat) chat = await this.resolveTelegramChat();
        if (!chat) throw new Error('Open t.me/' + this.telegramWantedUsername() + ' and tap Start, then send hi');
        await sendTelegram(token, chat, title + '\n' + msg);
        this.telegramErr = '';
        this.store.setMeta('telegram_err', '');
        via = 'telegram';
      } catch (err) {
        this.markTelegramFail(err);
        const m = String(err && err.message ? err.message : err);
        if (/tap Start|not stored|no telegram token/i.test(m)) return false;
      }
    }
    if (!via) return false;
    this.store.setAlert(key, now);
    return true;
  }
  observePosition(row) {
    const tick = this.store.getTick(row.ca) || {};
    const hit5 = this.evaluateRow(row, '5m', '');
    const hit1h = this.evaluateRow(row, '1h', '');
    const pm = positionObserve({
      tick,
      bars5: this.tapeBars(row.ca, '5m', 24),
      bars15: this.tapeBars(row.ca, '15m', 16),
      hit5,
      hit1h
    });
    return {
      name: tick.name || row.name,
      ca: row.ca,
      chain: tick.chain || row.chain,
      dexUrl: tick.dexUrl || '',
      stretched: pm.stretched,
      m5: pm.m5,
      h1: pm.h1,
      ret15: pm.ret15,
      spot: pm.spot,
      volX: pm.volX,
      events: pm.events,
      primary: pm.primary,
      note: pm.note,
      entryPaint: (hit5.entry && hit5.entry.paint) || '',
      section5: hit5.section || '',
      event5: hit5.event || ''
    };
  }
  snapshotPosition() {
    const cards = (this.store.getWatch() || []).map((r) => this.observePosition(r));
    const rank = { EXHAUSTION: 0, ACCELERATION: 1, CONTINUATION: 2, MOMENTUM: 3, RETEST: 4, STRETCHED_WATCH: 5, QUIET: 6 };
    cards.sort(
      (a, b) =>
        (rank[(a.primary && a.primary.type) || 'QUIET'] ?? 9) -
          (rank[(b.primary && b.primary.type) || 'QUIET'] ?? 9) || (b.m5 || 0) - (a.m5 || 0)
    );
    return { cards, saved: cards.length, updated: new Date().toISOString(), note: 'Position monitor. STRETCHED never blinds this. Not entry alerts.' };
  }
  observeCrash(row, opts) {
    const tick = this.store.getTick(row.ca) || {};
    let prevMap = {};
    try {
      prevMap = JSON.parse(this.store.getMeta('crash_liq') || '{}') || {};
    } catch (e) {
      prevMap = {};
    }
    const k = String(row.ca || '').toLowerCase();
    const prevLiq = +(prevMap[k] || 0);
    const out = crashObserve({
      tick,
      bars1h: this.store.bars(row.ca, '1h', 28),
      bars15: this.store.bars(row.ca, '15m', 16),
      bars5: this.store.bars(row.ca, '5m', 16),
      prevLiq
    });
    if (opts && opts.commitLiq && +tick.liq > 0) {
      prevMap[k] = +tick.liq;
      this.store.setMeta('crash_liq', JSON.stringify(prevMap));
    }
    return {
      name: tick.name || row.name || k.slice(0, 8),
      ca: row.ca,
      chain: tick.chain || row.chain,
      dexUrl: tick.dexUrl || '',
      mcap: +tick.mcap || 0,
      ...out
    };
  }
  snapshotCrash() {
    const all = (this.store.getWatch() || []).map((r) => this.observeCrash(r));
    const rank = { AVOID: 0, WATCH: 1, RECOVERY_TEST: 2 };
    const cards = all.filter((c) => c.status && c.status !== 'QUIET');
    cards.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || (a.h1 || 0) - (b.h1 || 0));
    return {
      cards,
      saved: all.length,
      hot: cards.length,
      updated: new Date().toISOString(),
      note: 'WOW DIP · crash surveillance. Quiet coins hidden. Not a buy. Entry Window suppressed on AVOID.'
    };
  }
  omgList() {
    try {
      const a = JSON.parse(this.store.getMeta('omg_log') || '[]') || [];
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    }
  }
  touchOmg(entry) {
    const now = Date.now();
    const list = upsertOmgLog(this.omgList(), entry, now);
    this.store.setMeta('omg_log', JSON.stringify(list));
    return list;
  }
  snapshotOmg() {
    const now = Date.now();
    const entries = pruneOmgLog(this.omgList(), now).slice().sort((a, b) => (+b.at || 0) - (+a.at || 0));
    if (entries.length !== this.omgList().length) this.store.setMeta('omg_log', JSON.stringify(entries));
    return {
      entries,
      n: entries.length,
      keepDays: 7,
      updated: new Date(now).toISOString(),
      note: 'Parabolic + WOW DIP log. Kept 7 days. Not a buy board.'
    };
  }
  snapshotPitfalls() {
    const watch = this.store.getWatch() || [];
    const cards = watch.map((r) => {
      const tick = this.store.getTick(r.ca) || {};
      const chain = chainIdOf(tick.chain || r.chain) || 'solana';
      const ca = r.ca;
      return {
        name: tick.name || r.name || String(ca).slice(0, 8),
        ca,
        chain,
        spot: +tick.price || 0,
        mcap: +tick.mcap || 0,
        dexUrl: 'https://dexscreener.com/' + chain + '/' + ca,
        pairUrl: tick.dexUrl || dexHref(ca, chain, '')
      };
    });
    cards.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return {
      cards,
      saved: cards.length,
      updated: new Date().toISOString(),
      note: 'Tap a coin → DexScreener token page (Website / Twitter).'
    };
  }
  observeDecision(row, opts) {
    const tick = (opts && opts.tick) || this.store.getTick(row.ca) || {};
    let hitsByTf = (opts && opts.hitsByTf) || null;
    if (!hitsByTf) {
      hitsByTf = {};
      const focus = this.store.getMeta('focus_ca') || '';
      for (const tf of ['5m', '15m', '1h', '2h', '4h', '1d']) {
        try {
          hitsByTf[tf] = this.evaluateRow(row, tf, focus);
        } catch (e) {}
      }
    }
    const hit = pickDecisionHit(hitsByTf);
    const crash = (opts && opts.crash) || this.observeCrash(row);
    let paper = [];
    try {
      paper = JSON.parse(this.store.getMeta('ew_paper') || '[]') || [];
    } catch (e) {
      paper = [];
    }
    const card = decisionCheck({
      hit,
      hitsByTf,
      tick,
      crash,
      parabolic: (opts && opts.parabolic) || parabolicFromTick(tick),
      bars5m: this.store.bars(row.ca, '5m', 40),
      paper,
      now: Date.now()
    });
    card.name = tick.name || row.name || String(row.ca || '').slice(0, 8);
    card.ca = row.ca;
    card.chain = tick.chain || row.chain;
    card.dexUrl = tick.dexUrl || '';
    card.mcap = +tick.mcap || 0;
    this.touchDecisionLog(row, card);
    return card;
  }
  decisionLog() {
    try {
      const a = JSON.parse(this.store.getMeta('dc_log') || '[]') || [];
      return Array.isArray(a) ? a : [];
    } catch (e) {
      return [];
    }
  }
  touchDecisionLog(row, card) {
    if (!card || !card.overall) return;
    const now = Date.now();
    const k = String((row && row.ca) || card.ca || '').toLowerCase();
    if (!k) return;
    let list = this.decisionLog().filter((x) => now - (+x.at || 0) < 14 * 86400e3);
    const last = list.filter((x) => x.ca === k).slice(-1)[0];
    if (card.overall === 'CLEAR' && (!last || last.overall === 'CLEAR')) return;
    if (last && last.overall === card.overall && now - (+last.at || 0) < 30 * 60e3) {
      last.lastAt = now;
      last.n = (last.n || 1) + 1;
      last.spot = card.spot;
      last.attention = card.attention;
      this.store.setMeta('dc_log', JSON.stringify(list.slice(-400)));
      return;
    }
    list.push({
      k: k + '|dc|' + card.overall,
      ca: k,
      name: card.name,
      overall: card.overall,
      action: card.action,
      tf: card.tf,
      ewState: card.ewState,
      caState: card.caState,
      attention: card.attention,
      internals: (card.checks || []).map((c) => c.internal).filter(Boolean),
      spot: card.spot,
      mcap: card.mcap,
      at: now,
      lastAt: now,
      n: 1
    });
    this.store.setMeta('dc_log', JSON.stringify(list.slice(-400)));
  }
  snapshotDecisionCheck() {
    const watch = this.store.getWatch() || [];
    const cards = watch.map((r) => this.observeDecision(r));
    const rank = { WAIT: 0, CHECK: 1, CLEAR: 2 };
    cards.sort((a, b) => (rank[a.overall] ?? 9) - (rank[b.overall] ?? 9) || String(a.name).localeCompare(String(b.name)));
    const nWait = cards.filter((c) => c.overall === 'WAIT').length;
    const nCheck = cards.filter((c) => c.overall === 'CHECK').length;
    const nClear = cards.filter((c) => c.overall === 'CLEAR').length;
    let board = 'CLEAR';
    if (nWait) board = 'WAIT';
    else if (nCheck) board = 'CHECK';
    return {
      board,
      nWait,
      nCheck,
      nClear,
      cards,
      saved: cards.length,
      history: this.snapshotDecisionHistory(),
      updated: new Date().toISOString(),
      note: 'Decision Check is not a buy or sell. Review execution conditions only.'
    };
  }
  snapshotGmgn() {
    let hot = [];
    let trending = [];
    try {
      hot = JSON.parse(this.store.getMeta('gmgn_hot') || '[]') || [];
    } catch (e) {
      hot = [];
    }
    try {
      trending = JSON.parse(this.store.getMeta('gmgn_trend') || '[]') || [];
    } catch (e) {
      trending = [];
    }
    const at = +this.store.getMeta('gmgn_at') || 0;
    const until = +this.store.getMeta('gmgn_until') || 0;
    const next = until && until > Date.now() ? until : at ? at + GMGN_EVERY_MS : 0;
    return {
      hot: Array.isArray(hot) ? hot : [],
      trending: Array.isArray(trending) ? trending : [],
      at,
      next,
      until,
      everyMin: Math.round(GMGN_EVERY_MS / 60000),
      err: this.store.getMeta('gmgn_err') || '',
      note: 'GMGN hot searches + trending. SOL, 1h, volume + quality filter. Auto scan every 20 min.'
    };
  }
  async refreshGmgn(now, force) {
    now = now || Date.now();
    const last = +this.store.getMeta('gmgn_at') || 0;
    const until = +this.store.getMeta('gmgn_until') || 0;
    if (!force && until && now < until) return { skipped: true, paused: true };
    if (!force && last && now - last < GMGN_EVERY_MS) return { skipped: true, age: now - last };
    if (force && last && now - last < GMGN_MIN_GAP_MS) return { skipped: true, gap: true, age: now - last };
    try {
      const trending = await fetchGmgnTrending(this.env, '1h');
      const hot = await fetchGmgnHot(this.env, '1h');
      this.store.setMeta('gmgn_trend', JSON.stringify(trending));
      this.store.setMeta('gmgn_hot', JSON.stringify(hot));
      this.store.setMeta('gmgn_at', String(now));
      this.store.setMeta('gmgn_until', '0');
      this.store.setMeta('gmgn_err', '');
      return { ok: true, trending: trending.length, hot: hot.length };
    } catch (e) {
      const m = String(e && e.message ? e.message : e).slice(0, 160);
      this.store.setMeta('gmgn_err', m);
      if (e && e.status === 429) this.store.setMeta('gmgn_until', String(now + GMGN_EVERY_MS));
      this.logFail('gmgn_err', m);
      return { ok: false, error: m };
    }
  }
  snapshotWallets() {
    let leaders = [];
    let buys = [];
    try {
      leaders = JSON.parse(this.store.getMeta('fomo_leaders') || '[]') || [];
    } catch (e) {
      leaders = [];
    }
    try {
      buys = JSON.parse(this.store.getMeta('fomo_buys') || '[]') || [];
    } catch (e) {
      buys = [];
    }
    const clustered = clusterBuys(buys);
    const signals = clustered.filter((c) => signalOf(c));
    const at = +this.store.getMeta('fomo_at') || 0;
    const leadAt = +this.store.getMeta('fomo_leaders_at') || 0;
    return {
      leaders: Array.isArray(leaders) ? leaders : [],
      buys: clustered.slice(0, 40),
      signals: signals.slice(0, 20),
      at,
      leadAt,
      next: at ? at + FOMO_HOLD_MS : 0,
      everyMin: Math.round(FOMO_HOLD_MS / 60000),
      source: this.store.getMeta('fomo_src') || 'top100',
      err: this.store.getMeta('fomo_err') || '',
      note: 'FOMO top wallets. No public FOMO API — leaders from the public top-100 list, buys from on-chain token accounts. CA / Entry Window overlay only on saved coins.'
    };
  }
  async fetchFomoLeaders() {
    const key = String(this.env.FOMO_API_KEY || '').trim();
    if (key) {
      const r = await fetch(FOMO_API + '/v2/leaderboard/24h?limit=50', {
        headers: { accept: 'application/json', authorization: 'Bearer ' + key }
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && (j.traders || j.leaderboard)) {
        const list = j.traders || j.leaderboard || [];
        this.store.setMeta('fomo_src', 'fomoapi');
        return list.map((t, i) => slimFomoApiTrader(t, i + 1));
      }
    }
    const r = await fetch(FOMO_TOP100, { headers: { accept: 'text/html', 'user-agent': 'MemeGateWalletTracker/1' } });
    const html = await r.text();
    if (!r.ok) throw new Error('top100 HTTP ' + r.status);
    const rows = parseFomoTop100(html);
    if (!rows.length) throw new Error('top100 parse empty');
    this.store.setMeta('fomo_src', 'top100');
    return rows;
  }
  async solTokenMints(wallet) {
    const out = [];
    for (const prog of [TOKEN_PROGRAM, TOKEN_2022]) {
      const r = await fetch(SOL_RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTokenAccountsByOwner',
          params: [wallet, { programId: prog }, { encoding: 'jsonParsed' }]
        })
      });
      const j = await r.json().catch(() => ({}));
      if (j.error) throw new Error(String((j.error && j.error.message) || 'rpc'));
      out.push.apply(out, mintsFromTokenAccounts(j));
    }
    return out;
  }
  overlaySaved(mint, row) {
    const watch = this.store.getWatch() || [];
    const hitRow = watch.find((w) => String(w.ca || '').toLowerCase() === String(mint || '').toLowerCase());
    if (!hitRow) return row;
    try {
      const hit = this.evaluateRow(hitRow, '1h', '');
      row.saved = true;
      row.ew = (hit.ew && (hit.ew.label || hit.ew.state)) || '';
      row.caState = hit.state || '';
      row.name = hit.name || row.name;
    } catch (e) {}
    return row;
  }
  async refreshFomo(now, force) {
    now = now || Date.now();
    const last = +this.store.getMeta('fomo_at') || 0;
    const leadAt = +this.store.getMeta('fomo_leaders_at') || 0;
    if (force && last && now - last < FOMO_MIN_GAP_MS) return { skipped: true, gap: true };
    const needLeaders = force || !leadAt || now - leadAt >= FOMO_LEADERS_MS;
    const needHold = force || !last || now - last >= FOMO_HOLD_MS;
    if (!needLeaders && !needHold) return { skipped: true, age: now - last };
    try {
      let leaders = [];
      try {
        leaders = JSON.parse(this.store.getMeta('fomo_leaders') || '[]') || [];
      } catch (e) {
        leaders = [];
      }
      if (needLeaders || !leaders.length) {
        leaders = await this.fetchFomoLeaders();
        this.store.setMeta('fomo_leaders', JSON.stringify(leaders));
        this.store.setMeta('fomo_leaders_at', String(now));
      }
      let nBuy = 0;
      if (needHold) {
        let prevHold = {};
        try {
          prevHold = JSON.parse(this.store.getMeta('fomo_hold') || '{}') || {};
        } catch (e) {
          prevHold = {};
        }
        let buys = [];
        try {
          buys = JSON.parse(this.store.getMeta('fomo_buys') || '[]') || [];
        } catch (e) {
          buys = [];
        }
        buys = buys.filter((b) => now - (+b.at || 0) < 7 * 86400e3);
        const wallets = leaders.filter((l) => l.sol).slice(0, 8);
        const fresh = [];
        for (let i = 0; i < wallets.length; i++) {
          const w = wallets[i];
          try {
            const held = await this.solTokenMints(w.sol);
            const prev = (prevHold[w.sol] && prevHold[w.sol].mints) || [];
            const added = prev.length ? newMints(prev, held) : [];
            prevHold[w.sol] = { mints: held.map((x) => x.mint).slice(0, 120), at: now };
            for (let k = 0; k < added.length && k < 8; k++) {
              fresh.push({ mint: added[k], handle: w.handle, wallet: w.sol, at: now });
            }
          } catch (e) {
            this.logFail('fomo_rpc', String(e && e.message ? e.message : e).slice(0, 80));
          }
        }
        if (fresh.length) {
          const byCa = await fetchDexPairsForCas(
            fresh.map((f) => f.mint),
            12
          );
          for (let i = 0; i < fresh.length; i++) {
            const f = fresh[i];
            const pairs = byCa.get(f.mint);
            if (pairs && !(pairs instanceof Error) && pairs[0]) {
              const p = pickBestPair(pairs, 'solana', f.mint) || pairs[0];
              f.name = (p.baseToken && p.baseToken.symbol) || f.mint.slice(0, 6);
              f.liq = +((p.liquidity && p.liquidity.usd) || 0);
              f.volume = +((p.volume && p.volume.h24) || 0);
              f.mcap = +(p.fdv || p.marketCap || 0);
              f.dexUrl = p.url || dexHref(f.mint, 'solana', '');
            } else {
              f.name = f.mint.slice(0, 6);
              f.dexUrl = dexHref(f.mint, 'solana', '');
            }
            this.overlaySaved(f.mint, f);
            buys.push(f);
            nBuy++;
          }
        }
        this.store.setMeta('fomo_hold', JSON.stringify(prevHold));
        this.store.setMeta('fomo_buys', JSON.stringify(buys.slice(-300)));
        this.store.setMeta('fomo_at', String(now));
        try {
          await this.maybeWalletAlert(clusterBuys(fresh.map((x) => this.overlaySaved(x.mint, x))));
        } catch (e) {}
      }
      this.store.setMeta('fomo_err', '');
      return { ok: true, leaders: leaders.length, buys: nBuy };
    } catch (e) {
      const m = String(e && e.message ? e.message : e).slice(0, 160);
      this.store.setMeta('fomo_err', m);
      this.logFail('fomo_err', m);
      return { ok: false, error: m };
    }
  }
  async maybeWalletAlert(clustered) {
    if (!this.typeOn('wallets')) return false;
    if (this.alertMode() === 'off') return false;
    const hits = (clustered || []).filter((c) => signalOf(c) === 'WATCHLIST' || signalOf(c) === 'CLUSTER');
    if (!hits.length) return false;
    const now = Date.now();
    let n = 0;
    const token = this.telegramToken();
    if (!token) return false;
    let chat = this.telegramChatId();
    if (!chat) chat = await this.resolveTelegramChat();
    if (!chat) return false;
    for (let i = 0; i < hits.length && i < 3; i++) {
      const c = hits[i];
      const key = 'fomo|' + String(c.mint || '').toLowerCase() + '|' + signalOf(c);
      if (now - this.store.getAlert(key) < 30 * 60e3) continue;
      if (!this.alertsAllowed(c.mint)) continue;
      const sig = signalOf(c);
      const msg = [
        'Wallet tracker — ' + (c.name || 'token') + ' · ' + sig,
        (c.handles || []).slice(0, 6).map((h) => '@' + h).join(' ') + ' · ' + (c.wallets || []).length + ' wallets',
        c.ew ? 'Entry Window ' + c.ew : '',
        c.caState ? 'CA ' + c.caState : '',
        alertPxMcLine({ spot: 0, mcap: c.mcap }),
        'Not a buy. CA / Entry Window still decide.',
        'CA: ' + c.mint,
        c.dexUrl || dexHref(c.mint, 'solana', '')
      ]
        .filter(Boolean)
        .join('\n');
      try {
        await sendTelegram(token, chat, msg);
        this.store.setAlert(key, now);
        n++;
      } catch (e) {
        this.markTelegramFail(e);
        break;
      }
    }
    return n > 0;
  }
  snapshotDecisionHistory() {
    const now = Date.now();
    const list = this.decisionLog();
    const byKind = {};
    let nCheck = 0,
      nWait = 0,
      nClear = 0;
    const after = { n: 0, plus20: 0, plus50: 0, minus20: 0 };
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.overall === 'CHECK') nCheck++;
      else if (e.overall === 'WAIT') nWait++;
      else if (e.overall === 'CLEAR') nClear++;
      (e.internals || []).forEach((k) => {
        if (!k) return;
        byKind[k] = (byKind[k] || 0) + 1;
      });
      (e.attention || []).forEach((a) => {
        const id = a && a.id;
        if (!id) return;
        byKind[id] = (byKind[id] || 0) + 1;
      });
      if (e.spot > 0 && now - (+e.at || 0) > 6 * 3600e3) {
        const tick = this.store.getTick(e.ca);
        const px = tick && +tick.price;
        if (px > 0) {
          const chg = ((px - e.spot) / e.spot) * 100;
          after.n++;
          if (chg >= 50) after.plus50++;
          else if (chg >= 20) after.plus20++;
          if (chg <= -20) after.minus20++;
        }
      }
    }
    return { nCheck, nWait, nClear, byKind, after, n: list.length };
  }
  async maybeDecisionAlert(row, card) {
    if (!this.typeOn('decision')) return false;
    if (this.alertMode() === 'off') return false;
    if (!this.alertsAllowed(row && row.ca)) return false;
    if (!card || !card.overall) return false;
    const k = String(row.ca || '').toLowerCase();
    const prevKey = k + '|dc|prev';
    const prev = this.store.getMeta(prevKey) || 'CLEAR';
    if (prev === card.overall) return false;
    const trans = prev + '→' + card.overall;
    if (!(trans === 'CLEAR→CHECK' || trans === 'CHECK→WAIT' || trans === 'WAIT→CLEAR' || trans === 'CLEAR→WAIT' || trans === 'WAIT→CHECK' || trans === 'CHECK→CLEAR')) {
      this.store.setMeta(prevKey, card.overall);
      return false;
    }
    const key = k + '|dc|' + trans;
    const now = Date.now();
    if (now - this.store.getAlert(key) < 30 * 60e3) {
      this.store.setMeta(prevKey, card.overall);
      return false;
    }
    const bits = (card.attention || []).slice(0, 3).map((a) => a.label + ': ' + a.why);
    const title = 'Decision Check — ' + (card.name || row.name);
    const msg = [
      title,
      card.overall + ' · ' + card.action,
      alertPxMcLine({ spot: card.spot, mcap: card.mcap }),
      bits.join('\n'),
      card.extPct != null ? 'Price from breakout: ' + (card.extPct >= 0 ? '+' : '') + Number(card.extPct).toFixed(1) + '%' : '',
      'Suggested action: ' + card.action,
      'Not a buy or sell. CA / Entry Window still decide.',
      'CA: ' + row.ca,
      dexHref(row.ca, card.chain || row.chain, card.dexUrl)
    ]
      .filter(Boolean)
      .join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, now);
    this.store.setMeta(prevKey, card.overall);
    return true;
  }
  strategyState() {
    let s = {};
    try {
      s = JSON.parse(this.store.getMeta('strategy_notes') || '{}') || {};
    } catch (e) {
      s = {};
    }
    const out = {};
    for (const k of ['fund', 'rotation', 'wallet']) {
      const b = s[k] || {};
      out[k] = {
        text: String(b.text || ''),
        history: Array.isArray(b.history) ? b.history.slice(0, 80) : []
      };
    }
    return out;
  }
  saveStrategy(body) {
    const tab = String((body && body.tab) || '').toLowerCase();
    if (tab !== 'fund' && tab !== 'rotation' && tab !== 'wallet') throw new Error('tab must be fund|rotation|wallet');
    const all = this.strategyState();
    const cur = all[tab];
    if (body && body.dropAt) {
      const at = +body.dropAt;
      cur.history = cur.history.filter((h) => +h.at !== at);
      all[tab] = cur;
      this.store.setMeta('strategy_notes', JSON.stringify(all));
      return all;
    }
    if (body && body.restoreAt) {
      const hit = cur.history.find((h) => +h.at === +body.restoreAt);
      if (hit) cur.text = String(hit.text || '');
      all[tab] = cur;
      this.store.setMeta('strategy_notes', JSON.stringify(all));
      return all;
    }
    const next = String(body && body.text != null ? body.text : cur.text).slice(0, 20000);
    if (body && body.snapshot) {
      const last = cur.history[0] && String(cur.history[0].text || '');
      if (next.trim() && next !== last) {
        let at = Date.now();
        if (cur.history[0] && +cur.history[0].at >= at) at = +cur.history[0].at + 1;
        cur.history = [{ at, text: next }].concat(cur.history).slice(0, 80);
      }
    }
    cur.text = next;
    all[tab] = cur;
    this.store.setMeta('strategy_notes', JSON.stringify(all));
    return all;
  }
  async maybeCrashAlert(row, card) {
    if (!this.typeOn('wowdip')) return false;
    if (this.alertMode() === 'off') return false;
    if (!this.alertsAllowed(row && row.ca)) return false;
    const c = card || {};
    if (!c.status || c.status === 'QUIET') return false;
    const key = String(row.ca || '').toLowerCase() + '|crash|' + c.status + '|' + (c.severity || '');
    const now = Date.now();
    if (now - this.store.getAlert(key) < 30 * 60e3) return false;
    const name = c.name || row.name || 'coin';
    const icon = c.status === 'AVOID' ? '💥' : c.status === 'RECOVERY_TEST' ? '🧱' : '⚠️';
    const title = icon + ' WOW DIP · ' + name + ' · ' + c.status;
    const msg = [
      name + ' (' + (chainIdOf(c.chain || row.chain) === 'solana' ? 'SOL' : 'ETH') + ')',
      alertPxMcLine({ spot: c.spot, mcap: c.mcap }),
      c.why || '',
      '',
      'Dex 5m ' + pctStr(c.m5) + ' · 1h ' + pctStr(c.h1) + ' · 6h ' + pctStr(c.h6) + ' · 24h ' + pctStr(c.h24),
      c.volX != null ? 'Vol ' + Number(c.volX).toFixed(1) + 'x usual 5m' : '',
      c.sellVol || c.buyVol
        ? 'Buy ~' + fmtUsdCompact(c.buyVol) + ' · sell ~' + fmtUsdCompact(c.sellVol) + ' (1h)'
        : '',
      'Liq ' + fmtUsdCompact(c.liq),
      'Not a buy. 5m bounce after a dump is volatility, not an entry. CA / Entry Window do not chase this.',
      'CA: ' + row.ca,
      dexHref(row.ca, c.chain || row.chain, c.dexUrl)
    ]
      .filter(Boolean)
      .join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, title + '\n' + msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_crash_alert',
      JSON.stringify({ name, ca: row.ca, status: c.status, severity: c.severity, via: 'telegram', at: new Date(now).toISOString() })
    );
    return true;
  }
  async maybePositionAlert(row, tick) {
    if (!this.typeOn('position')) return false;
    if (this.alertMode() === 'off') return false;
    const card = this.observePosition(row);
    const p = card.primary || {};
    if (!p.type || p.type === 'QUIET' || p.type === 'STRETCHED_WATCH') return false;
    const key = String(row.ca || '').toLowerCase() + '|pos|' + p.type;
    const now = Date.now();
    if (now - this.store.getAlert(key) < 20 * 60e3) return false;
    const name = card.name || row.name;
    const title = '👀 ' + name + ' · ' + p.label;
    const msg = [
      name + ' · POSITION MONITOR',
      p.label,
      alertPxMcLine({ spot: card.spot || (tick && tick.price), mcap: (tick && tick.mcap) || card.mcap }),
      p.why || '',
      'Dex 5m ' + pctStr(card.m5) + ' · 1h ' + pctStr(card.h1) + ' · vol ' + (card.volX != null ? Number(card.volX).toFixed(1) : '—') + 'x',
      card.stretched ? 'STRETCHED — existing-position monitor only.' : 'Existing-position monitor.',
      'Not an entry signal. CA / Entry Window decide entry.',
      'CA: ' + row.ca,
      dexHref(row.ca, card.chain || row.chain, card.dexUrl)
    ].join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, title + '\n' + msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_pos_alert',
      JSON.stringify({ name, ca: row.ca, type: p.type, why: p.why, via: 'telegram', at: new Date(now).toISOString() })
    );
    return true;
  }
  async maybeFomoEntryAlert(row, tick, hitsByTf) {
    if (!this.typeOn('fomoentry')) return false;
    if (this.alertMode() === 'off') return false;
    if (!this.alertsAllowed(row && row.ca)) return false;
    const ca = String((row && row.ca) || '').toLowerCase();
    if (!ca) return false;
    const now = Date.now();
    const bars = {
      '5m': this.store.bars(ca, '5m', 400),
      '1h': this.store.bars(ca, '1h', 220),
      '4h': this.store.bars(ca, '4h', 120),
      '1d': this.store.bars(ca, '1d', 90),
      '1w': this.store.bars(ca, '1w', 40)
    };
    const spot = +((tick && tick.price) || 0);
    const ew = (hitsByTf && (hitsByTf['1h'] || hitsByTf['4h'] || hitsByTf['5m']) || {}).ew || null;
    let setup;
    try {
      setup = buildFomoEntry({
        ca,
        lookback: 'ALL',
        bars,
        spot,
        now,
        entryWindow: ew,
        confirm: false
      });
    } catch (e) {
      return false;
    }
    if (takeState(setup) !== 'TAKE' || !setup.entryZone) return false;
    const zone = setup.entryZone;
    const key = ca + '|fomoentry|' + (setup.setupId || zone.low + '-' + zone.high);
    if (this.store.getAlert(key)) return false;
    const name = (tick && tick.name) || row.name || 'coin';
    const chain = (tick && tick.chain) || row.chain || '';
    const targets = (setup.targets || []).slice(0, 2).map((t) => fmtPx(t.price) + ' (' + (t.percent > 0 ? '+' : '') + t.percent + '%)');
    const title = 'TAKE · FomoEntry · ' + name;
    const msg = [
      name + ' (' + (chainIdOf(chain) === 'solana' ? 'SOL' : chainIdOf(chain) === 'ethereum' ? 'ETH' : String(chain || '').toUpperCase()) + ')',
      'Setup entered TAKE. Not a buy.',
      alertPxMcLine({ spot: setup.currentPrice || spot, mcap: tick && tick.mcap }),
      'Entry ' + fmtPx(zone.low) + ' – ' + fmtPx(zone.high),
      setup.invalidation ? 'Stop ' + fmtPx(setup.invalidation.price) + ' · ' + setup.invalidation.percentRisk + '% under the midpoint' : '',
      targets.length ? 'Targets ' + targets.join(' · ') : '',
      setup.reason || '',
      'CA: ' + (row.ca || ca),
      dexHref(row.ca || ca, chain, tick && tick.dexUrl)
    ]
      .filter(Boolean)
      .join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, title + '\n' + msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, now);
    this.store.setMeta(
      'last_fomoentry_alert',
      JSON.stringify({ name, ca, setupId: setup.setupId || '', via: 'telegram', at: new Date(now).toISOString() })
    );
    return true;
  }
  bestPickStates(row, tick) {
    const tfs = ['1m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'];
    const states = {};
    let bestTf = '';
    let bestState = '';
    for (const tf of tfs) {
      const st = caEntryState(barsToKl(this.store.bars(row.ca, tf, 120)), tf);
      states[tf] = st;
      if (!bestState && (st === 'EARLY' || st === 'STRONG CONFIRMED')) {
        bestState = st;
        bestTf = tf;
      }
    }
    return { states, bestTf, bestState };
  }
  async maybeBestPickAlert(row, tick, opts) {
    if (!row || !row.ca || !tick) return false;
    const picked = this.bestPickStates(row, tick);
    const key = String(row.ca).toLowerCase() + '|bestpicks';
    const qualify = !!picked.bestState;
    if (opts && opts.seed) {
      this.store.setAlert(key, qualify ? Date.now() : 0);
      return false;
    }
    if (!qualify) {
      if (this.store.getAlert(key)) this.store.setAlert(key, 0);
      return false;
    }
    if (!this.typeOn('bestpicks')) return false;
    if (this.alertMode() === 'off') return false;
    if (!this.alertsAllowed(row.ca)) return false;
    if (this.store.getAlert(key)) return false;
    const name = (tick && tick.name) || row.name || 'coin';
    const chain = (tick && tick.chain) || row.chain || '';
    const lines = ['1m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w']
      .filter((tf) => picked.states[tf] === 'EARLY' || picked.states[tf] === 'STRONG CONFIRMED')
      .map((tf) => tf.toUpperCase() + ' ' + (picked.states[tf] === 'STRONG CONFIRMED' ? 'STRONG' : 'EARLY'));
    const title = 'BEST PICK · ' + name;
    const msg = [
      name + ' (' + (chainIdOf(chain) === 'solana' ? 'SOL' : chainIdOf(chain) === 'ethereum' ? 'ETH' : String(chain || '').toUpperCase()) + ')',
      'New Best Pick. Not a buy.',
      'Same Early or Strong rule as the CA Best Picks tab.',
      lines.join(' · '),
      alertPxMcLine({ spot: tick.price, mcap: tick.mcap }),
      'CA: ' + row.ca,
      dexHref(row.ca, chain, tick.dexUrl),
      'https://sasikar.github.io/Trading/index.html?tab=coin'
    ]
      .filter(Boolean)
      .join('\n');
    const token = this.telegramToken();
    if (!token) return false;
    try {
      let chat = this.telegramChatId();
      if (!chat) chat = await this.resolveTelegramChat();
      if (!chat) return false;
      await sendTelegram(token, chat, title + '\n' + msg);
      this.telegramErr = '';
      this.store.setMeta('telegram_err', '');
    } catch (e) {
      this.markTelegramFail(e);
      return false;
    }
    this.store.setAlert(key, Date.now());
    this.store.setMeta(
      'last_bestpick_alert',
      JSON.stringify({ name, ca: row.ca, tf: picked.bestTf, state: picked.bestState, at: new Date().toISOString() })
    );
    return true;
  }
  async testBestPickAlert() {
    const token = this.telegramToken();
    if (!token) throw new Error('telegram token not stored yet');
    const chat = await this.resolveTelegramChat();
    if (!chat) throw new Error('Open t.me/' + this.telegramWantedUsername() + ' and tap Start, then send hi');
    await sendTelegram(
      token,
      chat,
      [
        'BEST PICK · test',
        'This is a test. Not a buy.',
        'A saved coin alerts when it newly becomes Early or Strong on at least one timeframe.',
        'Watch-only coins stay quiet.',
        'https://sasikar.github.io/Trading/index.html?tab=coin'
      ].join('\n')
    );
    this.telegramErr = '';
    this.store.setMeta('telegram_err', '');
    return { ok: true, chatBound: true };
  }
  async refreshSpotIfStale(maxAgeMs) {
    const now = Date.now();
    const last = +this.store.getMeta('spot_refresh') || 0;
    const age = last ? now - last : 9e9;
    if (age < (maxAgeMs || 20000)) return { skipped: true, age };
    if (now < this.rateLimitedUntil) return { skipped: true, paused: true };
    if (this.dexCallsLastMin(now) >= 26) return { skipped: true, budget: true };
    const rows = this.store.getWatch() || [];
    if (!rows.length) return { skipped: true };
    const byCa = await fetchDexPairsForCas(rows.map((r) => r.ca));
    for (let i = 0; i < (byCa.calls || 0); i++) this.dexCallsMin.push(now);
    let n = 0;
    for (const row of rows) {
      const got = byCa.get(row.ca);
      if (!got || got instanceof Error) continue;
      const pair = pickBestPair(got, row.chain, row.ca);
      if (!pair || !(+pair.priceUsd > 0)) continue;
      const fresh = pairToTick(pair, row, now);
      const prev = this.store.getTick(row.ca) || {};
      this.store.setTick(
        row.ca,
        Object.assign({}, prev, {
          t: now,
          price: fresh.price,
          m5: fresh.m5,
          h1: fresh.h1,
          h6: fresh.h6,
          h24: fresh.h24,
          vol5m: fresh.vol5m,
          vol1h: fresh.vol1h,
          vol24h: fresh.vol24h,
          liq: fresh.liq,
          mcap: fresh.mcap,
          dexUrl: fresh.dexUrl || prev.dexUrl,
          pairAddress: fresh.pairAddress || prev.pairAddress
        })
      );
      n++;
    }
    this.store.setMeta('spot_refresh', String(now));
    this.dexCallsLastMin(now);
    this.store.setMeta('dex_calls_min', JSON.stringify(this.dexCallsMin));
    return { ok: true, n };
  }

  async snapshotEntryWindow(tf) {
    const tfn = String(tf || 'all').toLowerCase();
    const watch = this.store.getWatch() || [];
    const focus = this.store.getMeta('focus_ca') || '';
    const pickTfs = tfn === 'all' ? EW_SETUP_TFS.slice() : [tfn];
    const rank = {
      ACTIVE: 0,
      RECLAIM: 1,
      RETEST: 2,
      WAIT_RETEST: 3,
      WAIT: 3,
      APPROACHING: 4,
      NO_CHASE: 5,
      MISSED: 6,
      NEAR: 7,
      INVALIDATED: 8,
      EXPIRED: 9,
      WARMING: 10,
      NO_SETUP: 11
    };
    const slim = (h) => ({
      name: h.name,
      ca: h.ca,
      chain: h.chain,
      tf: h.tf,
      dexUrl: h.dexUrl,
      section: h.section,
      event: h.event,
      state: h.state,
      bars: h.bars,
      need: h.need,
      mcap: +h.mcap || 0,
      ew: h.ew || { state: 'NO_SETUP', label: 'NO BREAKOUT', color: '#8491a1', why: 'No entry window yet.' }
    });
    const hits = [];
    const cards = watch.map((r) => {
      if (tfn !== 'all') {
        const h = this.evaluateRow(r, tfn, focus);
        hits.push(h);
        return slim(h);
      }
      let best = null;
      for (const tf0 of pickTfs) {
        const h = this.evaluateRow(r, tf0, focus);
        hits.push(h);
        const st = (h.ew && h.ew.state) || 'NO_SETUP';
        if (!best) {
          best = h;
          continue;
        }
        const a = rank[st] ?? 9;
        const b = rank[(best.ew && best.ew.state) || 'NO_SETUP'] ?? 9;
        if (a < b) best = h;
      }
      return slim(best);
    });
    cards.sort(
      (a, b) =>
        (rank[(a.ew && a.ew.state) || 'NO_SETUP'] ?? 9) - (rank[(b.ew && b.ew.state) || 'NO_SETUP'] ?? 9) ||
        (b.ew && b.ew.extPct ? b.ew.extPct : 0) - (a.ew && a.ew.extPct ? a.ew.extPct : 0)
    );
    for (const h of hits) {
      const st = h.ew && h.ew.state;
      if (st === 'ACTIVE' || st === 'RECLAIM' || st === 'RETEST' || st === 'INVALIDATED') {
        try {
          await this.maybeEwAlert(h);
        } catch (e) {}
      }
      if (st === 'ACTIVE') {
        try {
          await this.maybeEntryAlert(h);
        } catch (e) {}
      }
    }
    let paper = [];
    try {
      paper = JSON.parse(this.store.getMeta('ew_paper') || '[]') || [];
    } catch (e) {
      paper = [];
    }
    if (tfn !== 'all') paper = paper.filter((p) => String(p.tf || '').toLowerCase() === tfn);
    let signals = [];
    try {
      signals = this.recordEwSignals(
        hits.map((h) => ({ ca: h.ca, name: h.name, tf: h.tf, ew: h.ew || {} }))
      );
    } catch (e) {}
    return { tf: tfn, saved: watch.length, cards, paper: paper.slice(-40).reverse(), signals: signals, updated: new Date().toISOString() };
  }

  recordEwSignals(cards) {
    const now = Date.now();
    let book = {};
    try {
      book = JSON.parse(this.store.getMeta('ew_signals') || '{}') || {};
    } catch (e) {
      book = {};
    }
    const events = (cards || []).map((c) => {
      const e = c.ew || {};
      return {
        ca: c.ca,
        name: c.name,
        tf: c.tf,
        state: e.state || '',
        label: e.label || '',
        why: e.why || ''
      };
    });
    const next = applySignals(book, events, now);
    this.store.setMeta('ew_signals', JSON.stringify(next));
    return next.log;
  }
  persistEntry(hit) {
    const e = hit && hit.entry;
    if (!e || !e.state || e.state === 'n/a') return;
    const k = String(hit.ca || '').toLowerCase() + '|' + String(hit.tf || '').toLowerCase();
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('entry_state') || '{}') || {};
    } catch (err) {
      map = {};
    }
    const prev = map[k];
    const lvl = +hit.level || 0;
    const newEpisode =
      !!prev &&
      ((prev.level > 0 && lvl > 0 && Math.abs(lvl - prev.level) / prev.level > 0.01) ||
        (hit.fresh && hit.event === 'NEW BREAKOUT' && prev.state === 'failed'));
    if (newEpisode) {
      for (const s of ['window', 'extended', 'failed']) {
        this.store.setAlert(k + '|entry|' + s, 0);
      }
    }
    if (prev && prev.state === e.state && !newEpisode) return;
    map[k] = { state: e.state, at: Date.now(), level: lvl };
    this.store.setMeta('entry_state', JSON.stringify(map));
  }

  snapshot(tf) {
    const now = Date.now();
    const focus = this.store.getMeta('focus_ca') || '';
    const tfn = String(tf || '4h').toLowerCase();
    let all = this.store.getWatch().map((r) => this.evaluateRow(r, tfn, focus));
    if (tfn === '1m') all = all.filter((h) => h.focus);
    const extra = this.syncMatured(tfn, all, now);
    const live = all.filter((h) => h.section);
    const held = new Set(live.filter((h) => h.section === 'matured').map((h) => String(h.ca).toLowerCase()));
    const hits = live.concat(extra.filter((h) => !held.has(String(h.ca).toLowerCase())));
    const rank = { early: 0, live: 1, matured: 2 };
    const stRank = { held: 0, failed: 1, broke: 2 };
    hits.sort(
      (a, b) =>
        (rank[a.section] ?? 9) - (rank[b.section] ?? 9) ||
        (stRank[a.matureStatus] ?? 9) - (stRank[b.matureStatus] ?? 9) ||
        (b.maturedAt || 0) - (a.maturedAt || 0) ||
        (b.score || 0) - (a.score || 0)
    );
    const am = this.alignMap(focus);
    for (const h of hits) {
      const a = am[String(h.ca || '').toLowerCase()];
      if (!a) continue;
      h.align = a.n;
      h.alignTfs = a.tfs;
      h.alignParts = a.parts;
    }
    return hits;
  }

  alignMap(focus) {
    const map = {};
    const rows = this.store.getWatch();
    for (const row of rows) {
      const tfs = [];
      const parts = [];
      let best = null;
      for (const tf of ALIGN_TFS) {
        const h = this.evaluateRow(row, tf, focus);
        if (h.section !== 'early' && h.section !== 'live' && h.section !== 'matured') continue;
        tfs.push(tf);
        parts.push({ tf, section: h.section, state: h.state, event: h.event, score: h.score });
        if (
          !best ||
          (h.section === 'live' && best.section !== 'live') ||
          (h.section === 'early' && best.section === 'matured') ||
          (h.score || 0) > (best.score || 0)
        )
          best = h;
      }
      map[String(row.ca).toLowerCase()] = { n: tfs.length, tfs, parts, hit: best, name: row.name, ca: row.ca };
    }
    return map;
  }

  snapshotAlign() {
    const focus = this.store.getMeta('focus_ca') || '';
    const m = this.alignMap(focus);
    return Object.keys(m)
      .map((k) => m[k])
      .filter((x) => x.n >= ALIGN_MIN && x.hit)
      .map((x) =>
        Object.assign({}, x.hit, {
          section: 'align',
          align: x.n,
          alignTfs: x.tfs,
          alignParts: x.parts
        })
      )
      .sort((a, b) => (b.align || 0) - (a.align || 0) || (b.score || 0) - (a.score || 0));
  }

  verdictFor(ca) {
    const want = String(ca || '').toLowerCase();
    const watch = this.store.getWatch();
    const coins = watch.map((w) => ({ ca: w.ca, name: w.name, chain: w.chain }));
    if (!want) return { coins, verdict: null };
    const row = watch.find((w) => String(w.ca).toLowerCase() === want);
    if (!row) return { coins, verdict: null, error: 'not a saved coin' };
    const focus = this.store.getMeta('focus_ca') || '';
    const byTf = {};
    for (const tf of EW_SETUP_TFS) {
      byTf[tf] = this.evaluateRow(row, tf, focus);
    }
    let hist = {};
    try {
      hist = JSON.parse(this.store.getMeta('matured_hist') || '{}');
    } catch (e) {
      hist = {};
    }
    const tick = this.store.getTick(row.ca);
    const horizons = VERDICT_HZ.map((hz) => {
      const v = verdictCall(hz, byTf, tick, hist);
      return {
        id: hz.id,
        label: hz.label,
        sub: hz.sub,
        call: v.call,
        why: v.why,
        reasons: v.reasons,
        tfs: hz.tfs.map((tf) => {
          const h = byTf[tf] || {};
          return {
            tf,
            section: h.section || '',
            state: h.state,
            event: h.event,
            levelTxt: h.levelTxt || '',
            distPct: h.distPct
          };
        })
      };
    });
    return {
      coins,
      verdict: {
        name: (tick && tick.name) || row.name,
        ca: row.ca,
        chain: row.chain,
        spot: tick && tick.price,
        liq: tick && tick.liq,
        m5: tick && tick.m5,
        h1: tick && tick.h1,
        h6: tick && tick.h6,
        h24: tick && tick.h24,
        dexUrl: tick && tick.dexUrl,
        horizons
      }
    };
  }

  syncMatured(tf, all, now) {
    let map = {};
    try {
      map = JSON.parse(this.store.getMeta('matured_hist') || '{}');
    } catch (e) {
      map = {};
    }
    const ttl = maturedTtlMs(tf);
    for (const h of all) {
      if (h.section !== 'matured') continue;
      const k = maturedKey(h);
      const prev = map[k];
      const newCycle = prev && prev.status && prev.status !== 'held';
      const maturedAt = !prev || newCycle ? now : prev.maturedAt || now;
      map[k] = {
        ca: h.ca,
        chain: h.chain,
        name: h.name,
        tf,
        maturedAt,
        lastHeldAt: now,
        failedAt: null,
        level: h.level || (prev && prev.level) || 0,
        status: 'held',
        dexUrl: h.dexUrl || (prev && prev.dexUrl) || '',
        pairAddress: h.pairAddress || ''
      };
      h.matureStatus = 'held';
      h.maturedAt = maturedAt;
      h.history = false;
    }
    const extra = [];
    for (const k of Object.keys(map)) {
      const rec = map[k];
      if (String(rec.tf || '').toLowerCase() !== tf) continue;
      if (now - (rec.maturedAt || 0) > ttl) {
        delete map[k];
        continue;
      }
      const live = all.find((h) => String(h.ca).toLowerCase() === String(rec.ca || '').toLowerCase());
      if (live && live.section === 'matured') continue;
      const status = matureStatusFrom(live, rec);
      rec.status = status;
      rec.failedAt = rec.failedAt || now;
      rec.level = (live && live.level) || rec.level || 0;
      const tfu = String(tf).toUpperCase();
      const lvl = rec.level ? fmtPx(rec.level) : '';
      const why =
        status === 'broke'
          ? 'BROKE: spot back under the breakout level' +
            (lvl ? ' (' + lvl + ')' : '') +
            '. Old matured cycle kept as history.'
          : 'FAILED: no longer a hold on ' +
            tfu +
            '. Old matured cycle kept as history' +
            (lvl ? ' — last level (' + lvl + ')' : '') +
            '.';
      const base = live
        ? Object.assign({}, live)
        : {
            name: rec.name,
            ca: rec.ca,
            chain: rec.chain,
            tf,
            state: 'WATCH',
            event: '—',
            score: 0,
            spot: 0,
            level: rec.level || 0,
            levelTxt: lvl,
            dexUrl: rec.dexUrl || '',
            m5: 0,
            h1: 0,
            h6: 0,
            reasons: [],
            liq: 0
          };
      extra.push(
        Object.assign({}, base, {
          section: 'matured',
          history: true,
          matureStatus: status,
          maturedAt: rec.maturedAt,
          failedAt: rec.failedAt,
          event: status === 'broke' ? 'BROKE' : 'FAILED',
          state: status === 'broke' ? 'BROKE' : 'FAILED',
          why,
          reasons: [
            'First matured then — still showing as history',
            status === 'broke' ? 'Price lost the printed level' : 'Hold rule died (1h/6h or back in range)'
          ]
        })
      );
    }
    this.store.setMeta('matured_hist', JSON.stringify(map));
    extra.sort((a, b) => (b.maturedAt || 0) - (a.maturedAt || 0));
    return extra;
  }

  status(now) {
    now = now || Date.now();
    let lastAlert = null;
    try {
      lastAlert = JSON.parse(this.store.getMeta('last_alert') || 'null');
    } catch (e) {}
    const lastPoll = +this.store.getMeta('last_poll') || 0;
    const lastAll = +this.store.getMeta('last_all') || 0;
    const fresh = lastPoll && now - lastPoll < 120000;
    const health =
      !fresh && this.rateLimitedUntil > now
        ? 'RATE_LIMITED'
        : fresh
          ? 'LIVE'
          : lastPoll
            ? 'STALE'
            : 'STARTING';
    const watch = this.store.getWatch();
    const tops = watch
      .map((r) => this.evaluateRow(r, '4h', this.store.getMeta('focus_ca') || ''))
      .filter((h) => h.section)
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 8)
      .map((h) => ({
        name: h.name,
        ca: h.ca,
        state: h.state,
        score: h.score,
        event: h.event,
        section: h.section,
        ret1: h.m5
      }));
    let bf = {};
    try {
      bf = JSON.parse(this.store.getMeta('bf_long') || '{}') || {};
    } catch (e) {
      bf = {};
    }
    const bfVals = Object.values(bf);
    return {
      health,
      engine: 'cloudflare-ohlcv',
      source: 'DexScreener tape → our candles (1D/1W/1M from Gecko backfill + UTC close)',
      focus: this.store.getMeta('focus_ca') || '',
      focusName: this.store.getMeta('focus_name') || '',
      focus1mAlerts: this.store.getMeta('focus_1m_alerts') === 'on',
      alertMode: this.alertMode(),
      alertTypes: this.alertTypes(),
      alertCas: this.alertCas(),
      alertWatch: (watch || []).map((r) => ({
        ca: r.ca,
        name: r.name || (r.ca || '').slice(0, 8)
      })),
      lastPoll: lastPoll ? new Date(lastPoll).toISOString() : null,
      lastAll: lastAll ? new Date(lastAll).toISOString() : null,
      pollMs: now - lastPoll,
      candidates: watch.length,
      backfillDone: bfVals.filter((x) => x && (x.status === 'done' || x.status === 'partial')).length,
      backfillPartial: bfVals.filter((x) => x && x.status === 'partial').length,
      backfillErr: bfVals.filter((x) => x && x.status === 'err').length,
      geckoEveryMs: GECKO_EVERY_MS,
      backfillNextAt: (() => {
        const t = +this.store.getMeta('bf_gecko_at') || 0;
        return t ? new Date(t + GECKO_EVERY_MS).toISOString() : null;
      })(),
      backfillLast: (() => {
        try {
          return JSON.parse(this.store.getMeta('bf_last') || 'null');
        } catch (e) {
          return null;
        }
      })(),
      dexCallsLastMin: this.dexCallsLastMin(now),
      dexBudget: 30,
      error: this.lastErr || '',
      telegramBot: this.telegramWantedUsername(),
      telegramBound: !!this.telegramChatId(),
      telegramError: this.telegramErr || '',
      telegramReady: !!(this.telegramToken() && this.telegramChatId()),
      lastAlert,
      topScores: tops,
      watch: watch.map((w) => ({ ca: w.ca, name: w.name, chain: w.chain }))
    };
  }

  async refreshWatch() {
    const rows = await fetchWatchlist(this.watchUrl());
    this.migrateHunterWatch();
    this.store.setWatch(rows);
    return rows;
  }

  hunterHits() {
    try {
      return JSON.parse(this.store.getMeta('hunter_hits') || '[]');
    } catch (e) {
      return [];
    }
  }
  hunterGrow() {
    try {
      return JSON.parse(this.store.getMeta('hunter_grow') || '[]');
    } catch (e) {
      return [];
    }
  }
  hunterWatch() {
    try {
      return JSON.parse(this.store.getMeta('hunter_watch') || '[]');
    } catch (e) {
      return [];
    }
  }
  migrateHunterWatch() {
    let extra = [];
    try {
      extra = JSON.parse(this.store.getMeta('watch_extra') || '[]');
    } catch (e) {
      extra = [];
    }
    if (!extra.length) return this.hunterWatch();
    const hw = this.hunterWatch();
    const seen = new Set(hw.map((x) => String(x.ca || '').toLowerCase()));
    for (const e of extra) {
      const k = String(e && e.ca ? e.ca : '').toLowerCase();
      if (!k || seen.has(k)) continue;
      hw.push({
        ca: e.ca,
        chain: e.chain || 'solana',
        name: e.name || '',
        pairAddress: e.poolAddress || e.pairAddress || '',
        at: Date.now(),
        src: 'migrated'
      });
      seen.add(k);
    }
    this.store.setMeta('hunter_watch', JSON.stringify(hw));
    this.store.setMeta('watch_extra', '[]');
    return hw;
  }
  hunterVerifiedMap() {
    try {
      return JSON.parse(this.store.getMeta('hunter_verified') || '{}');
    } catch (e) {
      return {};
    }
  }
  markHunterVerified(ca, tool) {
    const t = String(tool || '').toLowerCase();
    if (!/^(bubblemaps|trench|rugcheck|defade|solsniffer|honeypot|goplus|tokensniffer|dex)$/.test(t)) throw new Error('bad tool');
    const m = this.hunterVerifiedMap();
    const k = String(ca || '').toLowerCase();
    if (!k) throw new Error('no ca');
    m[k] = m[k] || {};
    m[k][t] = Date.now();
    this.store.setMeta('hunter_verified', JSON.stringify(m));
    return { ca: k, verified: m[k] };
  }
  saveHunterCa(ca) {
    const k = String(ca || '').toLowerCase();
    if (!k) throw new Error('no ca');
    const hits = this.hunterHits();
    let hw = this.migrateHunterWatch();
    const idx = hw.findIndex((x) => String(x.ca).toLowerCase() === k);
    if (idx >= 0) {
      hw.splice(idx, 1);
      this.store.setMeta('hunter_watch', JSON.stringify(hw));
      return { ok: true, ca: k, saved: false, n: hw.length };
    }
    const h =
      hits.find((x) => String(x.ca).toLowerCase() === k) ||
      this.hunterGrow().find((x) => String(x.ca).toLowerCase() === k);
    if (!h) throw new Error('not on hunter list');
    hw.push({
      ca: h.ca,
      chain: h.chain || 'solana',
      name: h.name || h.ca.slice(0, 8),
      pairAddress: h.pairAddress || '',
      dexUrl: h.dexUrl || '',
      liq: h.liq,
      mcap: h.mcap,
      m5: h.m5,
      h1: h.h1,
      band: h.band,
      at: Date.now()
    });
    this.store.setMeta('hunter_watch', JSON.stringify(hw));
    return { ok: true, ca: h.ca, name: h.name, saved: true, n: hw.length };
  }
  decorateHunter(hits) {
    const vmap = this.hunterVerifiedMap();
    const watching = new Set(this.migrateHunterWatch().map((w) => String(w.ca).toLowerCase()));
    const breakout = new Set((this.store.getWatch() || []).map((w) => String(w.ca).toLowerCase()));
    return (hits || []).map((h) => {
      const v = vmap[String(h.ca).toLowerCase()] || {};
      const links = hunterLinks(h.ca, h.chain);
      if (h.dexUrl) links.dex = h.dexUrl;
      return Object.assign({}, h, {
        verified: {
          bubblemaps: !!v.bubblemaps,
          trench: !!v.trench,
          rugcheck: !!v.rugcheck,
          defade: !!v.defade,
          solsniffer: !!v.solsniffer,
          honeypot: !!v.honeypot,
          goplus: !!v.goplus,
          tokensniffer: !!v.tokensniffer,
          dex: !!v.dex
        },
        saved: watching.has(String(h.ca).toLowerCase()),
        onBreakout: breakout.has(String(h.ca).toLowerCase()),
        links
      });
    });
  }

  geckoPlatformOf(chain) {
    const c = chainIdOf(chain);
    if (c === 'solana') return 'solana';
    if (c === 'ethereum') return 'ethereum';
    if (c === 'base') return 'base';
    if (c === 'bsc') return 'binance-smart-chain';
    if (c === 'robinhood') return 'robinhood';
    return '';
  }

  sentimentLists() {
    const slim = (r) => ({
      ca: r.ca,
      name: r.name || r.base || (r.ca || '').slice(0, 6),
      chain: r.chain || 'solana'
    });
    const saved = (this.store.getWatch() || []).map(slim);
    const seen = new Set(saved.map((x) => String(x.ca).toLowerCase()));
    const hunter = [];
    for (const r of [...this.hunterWatch(), ...this.hunterHits()]) {
      const k = String(r.ca || '').toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      hunter.push(slim(r));
    }
    return { saved, hunter };
  }

  async fetchBinanceListings(now) {
    now = now || Date.now();
    try {
      const cached = JSON.parse(this.store.getMeta('sent_binance') || 'null');
      if (cached && cached.at && now - cached.at < 3600e3 && Array.isArray(cached.articles)) return cached.articles;
    } catch (e) {}
    const url =
      'https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=48&pageNo=1&pageSize=20';
    const j = await fetchJSON(url, 1);
    const arts = ((((j || {}).data || {}).catalogs || [])[0] || {}).articles || [];
    const articles = arts.map((a) => ({
      title: a.title || '',
      code: a.code || '',
      id: a.id,
      t: a.releaseDate || a.publishDate || 0,
      url: a.code ? 'https://www.binance.com/en/support/announcement/' + a.code : 'https://www.binance.com/en/support/announcement'
    }));
    this.store.setMeta('sent_binance', JSON.stringify({ at: now, articles }));
    return articles;
  }

  matchListingArticles(articles, name, symbol) {
    const n = String(name || '').trim().toLowerCase();
    const s = String(symbol || '').trim().toLowerCase();
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return (articles || []).filter((a) => {
      const t = String(a.title || '').toLowerCase();
      if (s && s.length >= 2 && new RegExp('\\b' + esc(s) + '\\b', 'i').test(t)) return true;
      if (n && n.length >= 3 && t.includes(n)) return true;
      return false;
    });
  }

  buildSentimentReport(row, listings, now) {
    const name = row.name || '';
    const symbol = String(name || '').replace(/^\$/, '');
    const q = ('$' + symbol + ' OR ' + symbol + ' solana').trim();
    const xUrl = 'https://x.com/search?q=' + encodeURIComponent(q) + '&src=typed_query&f=live';
    const upcoming = this.matchListingArticles(listings, name, symbol);
    const findings = [];
    if (upcoming.length) {
      findings.push(
        'Binance new-listing desk matched ' +
          upcoming.length +
          ' announcement(s). “Will List / Will Add” is upcoming; “Added” may already be live.'
      );
    } else {
      findings.push('No match in the latest 20 Binance New Cryptocurrency Listing posts for this name/ticker.');
    }
    const tick = this.store.getTick(String(row.ca || '').toLowerCase()) || {};
    if (tick.m5 != null || tick.h1 != null) {
      findings.push(
        'Dex tape (not social): 5m ' +
          (tick.m5 >= 0 ? '+' : '') +
          (tick.m5 != null ? Number(tick.m5).toFixed(1) : '—') +
          '% · 1h ' +
          (tick.h1 >= 0 ? '+' : '') +
          (tick.h1 != null ? Number(tick.h1).toFixed(1) : '—') +
          '%.'
      );
    }
    return {
      ca: row.ca,
      name,
      chain: row.chain || 'solana',
      symbol,
      xQuery: q,
      xUrl,
      upcoming,
      findings,
      at: now,
      source: 'X posts from your phone. Binance listing desk. No CoinGecko.'
    };
  }

  async sentimentFor(ca, force) {
    const now = Date.now();
    const k = String(ca || '').toLowerCase();
    if (!k) throw new Error('no ca');
    const lists = this.sentimentLists();
    const row =
      lists.saved.find((x) => x.ca.toLowerCase() === k) || lists.hunter.find((x) => x.ca.toLowerCase() === k);
    if (!row) throw new Error('CA is not on saved or hunter lists');
    let cache = {};
    try {
      cache = JSON.parse(this.store.getMeta('sent_cache') || '{}') || {};
    } catch (e) {
      cache = {};
    }
    const hit = cache[k];
    if (!force && hit && now - (hit.at || 0) < SENTIMENT_EVERY_MS && hit.xUrl) {
      return Object.assign({ cached: true }, hit);
    }
    let listings = [];
    let listErr = '';
    try {
      listings = await this.fetchBinanceListings(now);
    } catch (e) {
      listErr = 'Binance listings ' + String(e && e.message ? e.message : e);
    }
    const report = this.buildSentimentReport(row, listings, now);
    if (listErr) report.fetchError = listErr;
    cache[k] = report;
    const cut = now - 6 * 3600e3;
    for (const id of Object.keys(cache)) {
      if (!cache[id] || cache[id].at < cut) delete cache[id];
    }
    this.store.setMeta('sent_cache', JSON.stringify(cache));
    return Object.assign({ cached: false }, report);
  }

  async attachHunterGrow(hits, now) {
    const sol = (hits || [])
      .filter((h) => chainIdOf(h.chain) === 'solana' && h.ca)
      .sort((a, b) => (b.vol24h || 0) - (a.vol24h || 0) || (b.m5 || 0) - (a.m5 || 0))
      .slice(0, 24);
    const out = [];
    for (let i = 0; i < sol.length; i += 4) {
      const batch = sol.slice(i, i + 4);
      const part = await Promise.all(
        batch.map(async (h) => {
          try {
            const j = await fetchJSON(
              'https://lite-api.jup.ag/tokens/v2/search?query=' + encodeURIComponent(h.ca),
              1
            );
            const list = Array.isArray(j) ? j : [];
            const tok =
              list.find((x) => String(x.id || '').toLowerCase() === String(h.ca).toLowerCase()) || list[0];
            const n = +(tok && tok.holderCount) || 0;
            if (n < 2000) return null;
            const pct1h = tok && tok.stats1h ? tok.stats1h.holderChange : null;
            const pct6h = tok && tok.stats6h ? tok.stats6h.holderChange : null;
            const net1h = netHoldersFromPct(n, pct1h);
            const net6h = netHoldersFromPct(n, pct6h);
            const up1 = (net1h != null && net1h > 0) || (pct1h != null && +pct1h > 0);
            if (!up1) return null;
            const rapid = (net1h != null && net1h >= 40) || (pct1h != null && +pct1h >= 1);
            if (!rapid) return null;
            return Object.assign({}, h, {
              holders: n,
              holdPct1h: pct1h != null ? +pct1h : null,
              holdNet1h: net1h,
              holdPct6h: pct6h != null ? +pct6h : null,
              holdNet6h: net6h
            });
          } catch (e) {
            return null;
          }
        })
      );
      out.push.apply(out, part.filter(Boolean));
    }
    out.sort(
      (a, b) =>
        (b.holdNet1h || 0) - (a.holdNet1h || 0) || (b.holdPct1h || 0) - (a.holdPct1h || 0) || (b.holders || 0) - (a.holders || 0)
    );
    return out.slice(0, 12);
  }
  async refreshHunter(now, force) {
    now = now || Date.now();
    if (!force && now < this.rateLimitedUntil) {
      this.logFail('hunter_skip', 'rateLimited');
      this.flushFails(now);
      return { skipped: true, rateLimited: true };
    }
    if (!force && this.dexCallsLastMin(now) >= 22) {
      this.logFail('hunter_skip', 'dex budget ' + this.dexCallsLastMin(now));
      this.flushFails(now);
      return { skipped: true, budget: true };
    }
    const lastDisc = +this.store.getMeta('hunter_discover') || 0;
    const lastScore = +this.store.getMeta('hunter_at') || 0;
    const doDiscover = force || now - lastDisc >= HUNTER_EVERY_MS;
    const doScore = force || now - lastScore >= HUNTER_EVERY_MS;
    if (!doScore) return { skipped: true };
    let seeds = [];
    let calls = 0;
    const prevHits = this.hunterHits().map((h) => ({
      ca: h.ca,
      chain: h.chain,
      boosted: h.boosted,
      src: h.src || 'prev'
    }));
    try {
      const got = await fetchHunterSeeds(doDiscover ? {} : { volumeOnly: true });
      seeds = (got.seeds || []).concat(prevHits);
      calls += got.calls || 0;
      if (doDiscover) this.store.setMeta('hunter_discover', String(now));
    } catch (e) {
      this.store.setMeta('hunter_err', String(e && e.message ? e.message : e));
      seeds = prevHits;
    }
    if (!seeds.length) {
      this.store.setMeta('hunter_at', String(now));
      return { hits: 0, calls };
    }
    const volOf = (s) => +((s && s.pair && s.pair.volume && s.pair.volume.h24) || 0);
    const uniqMap = new Map();
    for (const s of seeds) {
      const k = String(s.ca || '').toLowerCase();
      if (!k) continue;
      const prev = uniqMap.get(k);
      if (!prev || volOf(s) > volOf(prev) || (!prev.pair && s.pair)) uniqMap.set(k, s);
    }
    const uniq = Array.from(uniqMap.values());
    const needFetch = uniq.filter((s) => !s.pair);
    const byCa = await fetchDexPairsForCas(
      needFetch.map((s) => s.ca),
      12
    );
    calls += byCa.calls || 0;
    for (let i = 0; i < (byCa.calls || 0); i++) this.dexCallsMin.push(now);
    const hits = [];
    let miss = 0;
    for (const s of uniq) {
      let pair = s.pair;
      if (!pair) {
        const got = byCa.get(s.ca);
        if (!got || got instanceof Error) {
          miss++;
          continue;
        }
        pair = pickHunterPair(got, s.chain || 'solana', s.ca) || pickBestPair(got, s.chain || 'solana', s.ca);
      }
      if (!pair) {
        miss++;
        continue;
      }
      const row = { ca: s.ca, chain: pair.chainId || 'solana', name: (pair.baseToken && pair.baseToken.symbol) || s.ca.slice(0, 6), poolAddress: pair.pairAddress || '' };
      const tick = pairToTick(pair, row, now);
      const isMom = hunterPass(tick, pair, now);
      const isVol = hunterVolPass(tick, pair, now);
      if (!isMom && !isVol) continue;
      const mom = momentumFromTick(tick);
      const created = pair.pairCreatedAt ? +pair.pairCreatedAt : 0;
      const band = hunterBand(tick.mcap);
      hits.push({
        name: tick.name,
        ca: s.ca,
        chain: tick.chain || 'solana',
        band,
        score: mom.score,
        m5: tick.m5,
        h1: tick.h1,
        h6: tick.h6,
        h24: tick.h24,
        volX: mom.volX,
        buyR: mom.buyR,
        vol24h: tick.vol24h,
        vol1h: tick.vol1h,
        liq: tick.liq,
        mcap: +(pair.marketCap || pair.fdv || 0) || null,
        spot: tick.price,
        ageMin: created ? Math.max(0, Math.round((now - created) / 60000)) : null,
        boosted: !!s.boosted,
        src: s.src || '',
        dexUrl: tick.dexUrl,
        pairAddress: tick.pairAddress,
        mom: !!isMom,
        highVol: !!isVol
      });
    }
    const perMom = { micro: 3, small: 3, mid: 3, large: 3 };
    const buckets = { micro: [], small: [], mid: [], large: [] };
    for (const h of hits) {
      if (buckets[h.band]) buckets[h.band].push(h);
    }
    const top = [];
    for (const k of ['micro', 'small', 'mid', 'large']) {
      const rows = buckets[k];
      const volRows = rows
        .filter((h) => h.highVol)
        .sort((a, b) => (b.vol24h || 0) - (a.vol24h || 0) || (b.vol1h || 0) - (a.vol1h || 0));
      const seen = new Set(volRows.map((h) => String(h.ca).toLowerCase()));
      const momRows = rows
        .filter((h) => h.mom && !seen.has(String(h.ca).toLowerCase()))
        .sort((a, b) => (b.m5 || 0) - (a.m5 || 0) || (b.score || 0) - (a.score || 0))
        .slice(0, perMom[k]);
      top.push.apply(top, volRows.concat(momRows));
    }
    const grow = await this.attachHunterGrow(hits, now);
    this.store.setMeta('hunter_hits', JSON.stringify(top));
    this.store.setMeta('hunter_grow', JSON.stringify(grow));
    this.store.setMeta('hunter_at', String(now));
    this.store.setMeta('hunter_err', '');
    this.dexCallsLastMin(now);
    this.store.setMeta('dex_calls_min', JSON.stringify(this.dexCallsMin));
    this.flushFails(now);
    return { hits: top.length, grow: grow.length, calls, discover: doDiscover, seeded: uniq.length, matched: hits.length, miss };
  }

  btcState() {
    let saved = {};
    try { saved = JSON.parse(this.store.getMeta('btc_points') || '{}') || {}; } catch (e) { saved = {}; }
    let step = Math.round(Number(saved.step));
    if (!isFinite(step) || step < 1) step = 200;
    return {
      step,
      on: saved.on !== false,
      anchor: Number(saved.anchor) || 0,
      lastPrice: Number(saved.lastPrice) || 0,
      lastAt: Number(saved.lastAt) || 0,
      lastDir: saved.lastDir === 'down' ? 'down' : (saved.lastDir === 'up' ? 'up' : ''),
      lastMove: Number(saved.lastMove) || 0,
      lastAlertAt: Number(saved.lastAlertAt) || 0,
      live: saved.live === true,
      upTarget: Number(saved.upTarget) || 0,
      downTarget: Number(saved.downTarget) || 0
    };
  }
  saveBtc(state) {
    this.store.setMeta('btc_points', JSON.stringify(state));
  }
  btcView(state, error) {
    const price = state.lastPrice || 0;
    const anchor = state.anchor || 0;
    const stepUp = anchor ? anchor + state.step : 0;
    const stepDown = anchor ? Math.max(0, anchor - state.step) : 0;
    const upTarget = Number(state.upTarget) || 0;
    const downTarget = Number(state.downTarget) || 0;
    return {
      ok: !error,
      error: error || '',
      price,
      step: state.step,
      on: state.on,
      anchor,
      up: upTarget > 0 ? upTarget : stepUp,
      down: downTarget > 0 ? downTarget : stepDown,
      upTarget,
      downTarget,
      lastDir: state.lastDir,
      lastMove: state.lastMove,
      lastAlertAt: state.lastAlertAt,
      lastAt: state.lastAt
    };
  }
  async btcPrice() {
    try {
      const r = await fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot', { headers: { accept: 'application/json' } });
      if (r.ok) {
        const body = await r.json();
        const n = Number(body && body.data && body.data.amount);
        if (n > 0) return n;
      }
    } catch (e) {}
    const r2 = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT');
    if (!r2.ok) throw new Error('BTC price ' + r2.status);
    const body2 = await r2.json();
    const n2 = Number(body2 && body2.price);
    if (!(n2 > 0)) throw new Error('BTC price missing');
    return n2;
  }
  async btcMinutes(sinceMs) {
    const end = Math.floor(Date.now() / 1000);
    const span = Math.min(Math.max(Date.now() - (sinceMs || Date.now() - 3 * 60 * 1000), 3 * 60 * 1000), 15 * 60 * 1000);
    const start = end - Math.ceil(span / 1000);
    try {
      const r = await fetch('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=' + start + '&end=' + end, { headers: { accept: 'application/json', 'user-agent': 'trading' } });
      if (r.ok) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows.length) {
          return rows.map((k) => ({ t: Number(k[0]) * 1000, low: Number(k[1]), high: Number(k[2]), open: Number(k[3]), close: Number(k[4]) }))
            .filter((k) => k.high > 0 && k.low > 0 && k.t > 0)
            .sort((a, b) => a.t - b.t);
        }
      }
    } catch (e) {}
    return [];
  }
  async checkBtcPoints(patch, livePrice) {
    if (this._btcRun) return this.btcView(this.btcState(), '');
    this._btcRun = true;
    try { return await this._btcPoints(patch, livePrice); }
    finally { this._btcRun = false; }
  }
  async _btcPoints(patch, livePrice) {
    const state = this.btcState();
    if (patch && patch.step != null) {
      let step = Math.round(Number(patch.step));
      if (!isFinite(step) || step < 1) step = 1;
      if (step !== state.step) state.anchor = 0;
      state.step = step;
    }
    if (patch && typeof patch.on === 'boolean' && patch.on !== state.on) {
      state.on = patch.on;
      state.anchor = 0;
    }
    if (patch && patch.up != null) state.upTarget = Number(patch.up) > 0 ? Math.round(Number(patch.up)) : 0;
    if (patch && patch.down != null) state.downTarget = Number(patch.down) > 0 ? Math.round(Number(patch.down)) : 0;
    let error = '';
    let price = Number(livePrice) || 0;
    if (!(price > 0)) {
      try { price = await this.btcPrice(); } catch (e) { error = String(e && e.message ? e.message : e).slice(0, 140); }
    }
    const fresh = this.btcState();
    if (!(patch && patch.step != null)) state.step = fresh.step;
    if (!(patch && typeof patch.on === 'boolean')) state.on = fresh.on;
    if (!patch) state.anchor = fresh.anchor;
    state.lastDir = fresh.lastDir;
    state.lastMove = fresh.lastMove;
    state.lastAlertAt = fresh.lastAlertAt;
    if (!fresh.live && !(patch && typeof patch.on === 'boolean')) state.on = true;
    state.live = true;
    if (!(price > 0)) {
      this.saveBtc(state);
      return this.btcView(state, error || 'BTC price missing');
    }
    state.lastPrice = price;
    state.lastAt = Date.now();
    const quiet = !fresh.lastAt || Date.now() - fresh.lastAt > 3 * 60 * 60 * 1000;
    if (!state.anchor || quiet) {
      state.anchor = price;
      this.saveBtc(state);
      return this.btcView(state, error);
    }
    const step = state.step;
    const token = this.telegramToken();
    const chat = this.telegramChatId();
    const usd = (n) => '$' + Math.round(n).toLocaleString('en-US');
    const walkTo = async (mark) => {
      let guard = 0;
      while (guard < 12 && state.on) {
        if (state.upTarget > 0 && mark >= state.upTarget) {
          const level = state.upTarget;
          const from = state.anchor;
          state.upTarget = 0;
          state.anchor = level;
          state.lastDir = 'up';
          state.lastMove = Math.round(level - from);
          state.lastAlertAt = Date.now();
          this.saveBtc(state);
          if (token && chat) {
            try { await sendTelegram(token, chat, '🟢 BTC UP ↑ ' + usd(level)); }
            catch (e) {
              state.upTarget = level;
              this.saveBtc(state);
              return false;
            }
          }
          return true;
        }
        if (state.downTarget > 0 && mark <= state.downTarget) {
          const level = state.downTarget;
          const from = state.anchor;
          state.downTarget = 0;
          state.anchor = level;
          state.lastDir = 'down';
          state.lastMove = Math.round(level - from);
          state.lastAlertAt = Date.now();
          this.saveBtc(state);
          if (token && chat) {
            try { await sendTelegram(token, chat, '🔴 BTC DOWN ↓ ' + usd(level)); }
            catch (e) {
              state.downTarget = level;
              this.saveBtc(state);
              return false;
            }
          }
          return true;
        }
        const up = state.upTarget > 0 ? Infinity : state.anchor + step;
        const down = state.downTarget > 0 ? -Infinity : state.anchor - step;
        let dir = 0;
        if (mark >= up) dir = 1;
        else if (mark <= down) dir = -1;
        else break;
        const from = state.anchor;
        const level = from + dir * step;
        state.anchor = level;
        state.lastDir = dir > 0 ? 'up' : 'down';
        state.lastMove = dir * step;
        state.lastAlertAt = Date.now();
        this.saveBtc(state);
        if (token && chat) {
          const text = (dir > 0 ? '🟢 BTC UP ↑ ' : '🔴 BTC DOWN ↓ ') + usd(level);
          try { await sendTelegram(token, chat, text); }
          catch (e) {
            state.anchor = from;
            this.saveBtc(state);
            return false;
          }
        }
        guard += 1;
      }
      return true;
    };
    let candles = [];
    try { candles = await this.btcMinutes(fresh.lastAt); } catch (e) { candles = []; }
    let ok = true;
    if (candles.length) {
      for (const c of candles) {
        const marks = c.close < c.open ? [c.high, c.low] : [c.low, c.high];
        for (const mark of marks) {
          ok = await walkTo(mark);
          if (!ok) break;
        }
        if (!ok) break;
      }
    } else {
      ok = await walkTo(price);
    }
    if (ok) this.saveBtc(state);
    return this.btcView(state, error);
  }

  memeWatchState() {
    let saved = {};
    try { saved = JSON.parse(this.store.getMeta('meme_watch_v1') || '{}') || {}; } catch (e) { saved = {}; }
    const coins = saved.coins && typeof saved.coins === 'object' ? saved.coins : {};
    let pct = Math.round(Number(saved.pct));
    if (!isFinite(pct) || pct < 1) pct = 10;
    if (pct > 100) pct = 100;
    return { on: saved.on !== false, pct, coins };
  }
  saveMemeWatch(state) {
    this.store.setMeta('meme_watch_v1', JSON.stringify(state));
  }
  memeAlertPx(n) {
    const v = Number(n);
    if (!(v > 0)) return '—';
    if (v >= 1) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (v >= 0.01) return '$' + v.toFixed(4);
    return '$' + v.toPrecision(4);
  }
  async memeWatchPrices(coins) {
    const out = {};
    const groups = { solana: [], ethereum: [], robinhood: [] };
    Object.keys(coins || {}).forEach((key) => {
      const row = coins[key] || {};
      const chain = row.chain === 'robinhood' || row.chain === 'ethereum' ? row.chain : 'solana';
      const mint = row.mint || String(key).split(':').pop();
      groups[chain].push(mint);
    });
    for (const chain of ['solana', 'ethereum', 'robinhood']) {
      const mints = groups[chain];
      for (let i = 0; i < mints.length; i += 30) {
        const part = mints.slice(i, i + 30);
        let rows = [];
        try {
          const r = await fetch('https://api.dexscreener.com/tokens/v1/' + chain + '/' + part.join(','));
          if (r.ok) {
            const body = await r.json();
            rows = Array.isArray(body) ? body : [];
          }
        } catch (e) {}
        rows.forEach((pair) => {
          const raw = pair && pair.baseToken && pair.baseToken.address;
          const px = Number(pair && pair.priceUsd);
          if (!raw || !(px > 0)) return;
          const mint = chain === 'solana' ? raw : String(raw).toLowerCase();
          const id = chain + ':' + mint;
          const liq = Number(pair.liquidity && pair.liquidity.usd) || 0;
          const prev = out[id];
          if (!prev || liq >= prev.liq) out[id] = { price: px, liq, symbol: pair.baseToken.symbol || '', pair: pair.pairAddress || '' };
        });
      }
    }
    return out;
  }
  async memeExtremes(quotes) {
    const keys = Object.keys(quotes || {});
    const ids = keys.filter((id) => id.indexOf('solana:') === 0);
    this._wickHits = 0;
    this._wickErr = '';
    if (!ids.length) return;
    const to = Date.now();
    let next = 0;
    const run = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        const quote = quotes[id];
        const mint = id.slice(id.indexOf(':') + 1);
        if (!quote || !mint) { this._wickErr = this._wickErr || 'bad-id'; continue; }
        const url = 'https://datapi.jup.ag/v2/charts/' + mint + '?interval=1_MINUTE&to=' + to + '&candles=240';
        try {
          const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'trading-ohlcv' } });
          if (!r.ok) { this._wickErr = this._wickErr || String(r.status); continue; }
          const body = await r.json();
          const list = (body && body.candles) || [];
          if (!list.length) { this._wickErr = this._wickErr || 'empty'; continue; }
          const bars = [];
          list.forEach((row) => {
            let t = Number(row && row.time) || 0;
            if (t > 1e12) t = Math.floor(t / 1000);
            const h = Number(row && row.high);
            const l = Number(row && row.low);
            if (!(t > 0) || !(h > 0)) return;
            bars.push({ t, h, l: l > 0 ? l : h });
          });
          if (!bars.length) { this._wickErr = this._wickErr || 'empty'; continue; }
          quote.bars = bars;
          this._wickHits += 1;
        } catch (e) {
          this._wickErr = this._wickErr || String(e && e.message ? e.message : e).slice(0, 60);
        }
      }
    };
    const width = Math.min(4, ids.length);
    await Promise.all(Array.from({ length: width }, () => run()));
  }
  async checkMemeWatch(patch) {
    if (this._memeWatchRun) {
      try { await this._memeWatchRun; } catch (e) {}
      if (!patch) return this.memeWatchView(this.memeWatchState());
    }
    const run = this._checkMemeWatch(patch);
    this._memeWatchRun = run;
    try { return await run; }
    finally { if (this._memeWatchRun === run) this._memeWatchRun = null; }
  }
  memeWatchView(state) {
    const mints = Object.keys(state.coins || {});
    return {
      ok: true,
      on: state.on,
      pct: state.pct || 10,
      coins: mints.map((key) => {
        const row = state.coins[key] || {};
        const cut = String(key).indexOf(':');
        return {
          mint: row.mint || (cut >= 0 ? String(key).slice(cut + 1) : key),
          chain: row.chain || (cut >= 0 ? String(key).slice(0, cut) : 'solana'),
          symbol: row.symbol,
          pct: row.pct,
          base: row.base || row.pct,
          extra: row.extra || 0,
          upPx: row.upPx || 0,
          downPx: row.downPx || 0,
          on: row.on !== false,
          anchor: row.anchor || 0,
          price: row.price || 0
        };
      })
    };
  }
  async _checkMemeWatch(patch) {
    const state = this.memeWatchState();
    if (patch && typeof patch.on === 'boolean') state.on = patch.on;
    if (patch && patch.pct != null) {
      let pct = Math.round(Number(patch.pct));
      if (isFinite(pct) && pct >= 1 && pct <= 100) state.pct = pct;
    }
    if (patch && Array.isArray(patch.drop)) {
      patch.drop.forEach((row) => {
        const raw = String(row && row.mint || '').trim();
        const eth = /^0x[a-fA-F0-9]{40}$/.test(raw);
        const mint = eth ? raw.toLowerCase() : raw;
        const chain = row && (row.chain === 'robinhood' || row.chain === 'ethereum' || row.chain === 'solana') ? row.chain : (eth ? 'ethereum' : 'solana');
        delete state.coins[chain + ':' + mint];
        delete state.coins[mint];
      });
    }
    if (patch && Array.isArray(patch.coins)) {
      const next = Object.assign({}, state.coins);
      patch.coins.slice(0, 40).forEach((row) => {
        const raw = String(row && row.mint || '').trim();
        const eth = /^0x[a-fA-F0-9]{40}$/.test(raw);
        const sol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw);
        if (!eth && !sol) return;
        const mint = eth ? raw.toLowerCase() : raw;
        let chain = row.chain === 'robinhood' || row.chain === 'ethereum' || row.chain === 'solana' ? row.chain : '';
        if (!chain) chain = eth ? 'ethereum' : 'solana';
        if (chain !== 'solana' && !eth) return;
        if (chain === 'solana' && !sol) return;
        const key = chain + ':' + mint;
        const prev = state.coins[key] || state.coins[mint] || {};
        let base = Math.round(Number(row.base));
        if (!isFinite(base) || base < 1) base = Math.round(Number(prev.base));
        if (!isFinite(base) || base < 1) base = Math.round(Number(prev.pct)) || state.pct || 10;
        let extra = Math.round(Number(row.extra));
        const hasExtra = row.extra !== '' && row.extra != null && isFinite(extra) && extra >= 1;
        const used = hasExtra ? extra : base;
        const alertOn = row.on !== false;
        const wasOn = prev.on !== false;
        const phone = Number(row.anchor);
        if (key !== mint) delete next[mint];
        next[key] = {
          mint,
          symbol: String(row.symbol || prev.symbol || 'COIN').slice(0, 24),
          chain,
          pct: used,
          base,
          extra: hasExtra ? extra : 0,
          upPx: row.upPx == null ? (Number(prev.upPx) || 0) : (Number(row.upPx) > 0 ? Number(row.upPx) : 0),
          downPx: row.downPx == null ? (Number(prev.downPx) || 0) : (Number(row.downPx) > 0 ? Number(row.downPx) : 0),
          on: alertOn,
          anchor: alertOn !== wasOn ? 0 : (Number(prev.anchor) > 0 ? Number(prev.anchor) : (phone > 0 ? phone : 0)),
          armedAt: alertOn !== wasOn ? 0 : (Number(prev.armedAt) || 0)
        };
      });
      const keys = Object.keys(next);
      if (keys.length > 40) keys.slice(40).forEach((key) => { delete next[key]; });
      state.coins = next;
    }
    if (patch && patch.applyAll) {
      const extra = Math.round(Number(patch.extra));
      const has = patch.extra !== '' && patch.extra != null && isFinite(extra) && extra >= 1;
      Object.keys(state.coins).forEach((key) => {
        const coin = state.coins[key];
        if (!(coin.base >= 1)) coin.base = coin.pct || state.pct || 10;
        coin.extra = has ? extra : 0;
        coin.pct = has ? extra : coin.base;
      });
    }
    const mints = Object.keys(state.coins);
    const quotes = mints.length ? await this.memeWatchPrices(state.coins) : {};
    this._alertErr = '';
    try { await this.memeExtremes(quotes); } catch (e) { this._wickErr = String(e && e.message ? e.message : e).slice(0, 60); }
    const token = this.telegramToken();
    const chat = this.telegramChatId();
    for (const mint of mints) {
      const coin = state.coins[mint];
      const quote = quotes[mint];
      if (!quote) continue;
      if (quote.symbol) coin.symbol = String(quote.symbol).slice(0, 24);
      coin.price = quote.price;
      if (!(coin.anchor > 0)) {
        coin.anchor = quote.price;
        coin.armedAt = Math.floor(Date.now() / 1000);
        continue;
      }
      if (state.on === false || coin.on === false) continue;
      const pct = coin.base || coin.pct || 10;
      const upF = 1 + pct / 100;
      const downF = 1 - pct / 100;
      const bars = Array.isArray(quote.bars) ? quote.bars : null;
      const seq = bars ? bars.slice() : [];
      seq.push({ t: Math.floor(Date.now() / 1000), h: quote.price, l: quote.price });
      seq.sort((a, b) => a.t - b.t);
      let armedAt = Number(coin.armedAt) || 0;
      if (!(armedAt > 0) && bars && bars.length) {
        let newest = 0;
        bars.forEach((bar) => { if (bar.t > newest) newest = bar.t; });
        armedAt = Math.max(0, newest - 60);
        coin.armedAt = armedAt;
      }
      const send = async (dir, level, at) => {
        if (token && chat) {
          const text = (dir === 'down' ? '🔴 ' : '🟢 ') + String(coin.symbol || 'COIN').toUpperCase() + (dir === 'down' ? ' DOWN ↓ ' : ' UP ↑ ') + this.memeAlertPx(level);
          await sendTelegram(token, chat, text);
        }
        coin.anchor = level;
        coin.armedAt = at || armedAt;
        this.saveMemeWatch(state);
      };
      try {
        for (let i = 0; i < seq.length; i++) {
          const bar = seq[i];
          if (!(bar.t > armedAt)) continue;
          const markUp = Number(bar.h) > 0 ? Number(bar.h) : quote.price;
          const markDown = Number(bar.l) > 0 ? Number(bar.l) : quote.price;
          let guard = 0;
          if (coin.upPx > 0 && markUp >= coin.upPx) {
            const level = coin.upPx;
            coin.upPx = 0;
            await send('up', level, bar.t);
            armedAt = bar.t;
          } else if (coin.downPx > 0 && markDown <= coin.downPx) {
            const level = coin.downPx;
            coin.downPx = 0;
            await send('down', level, bar.t);
            armedAt = bar.t;
          } else if (!(coin.downPx > 0) && downF > 0 && markDown <= coin.anchor * downF) {
            while (markDown <= coin.anchor * downF && guard < 8) {
              await send('down', coin.anchor * downF, bar.t);
              armedAt = bar.t;
              guard += 1;
            }
          } else if (!(coin.upPx > 0) && markUp >= coin.anchor * upF) {
            while (markUp >= coin.anchor * upF && guard < 8) {
              await send('up', coin.anchor * upF, bar.t);
              armedAt = bar.t;
              guard += 1;
            }
          }
        }
        if (bars) {
          const closed = Math.floor(Date.now() / 1000) - 90;
          if (closed > (Number(coin.armedAt) || 0)) coin.armedAt = closed;
        }
      } catch (e) {
        this._alertErr = String(e && e.message ? e.message : e).slice(0, 80);
      }
    }
    this.saveMemeWatch(state);
    return {
      ok: true,
      on: state.on,
      pct: state.pct || 10,
      coins: mints.map((key) => {
        const row = state.coins[key] || {};
        const cut = String(key).indexOf(':');
        return {
          mint: row.mint || (cut >= 0 ? String(key).slice(cut + 1) : key),
          chain: row.chain || (cut >= 0 ? String(key).slice(0, cut) : 'solana'),
          symbol: row.symbol,
          pct: row.pct,
          base: row.base || row.pct,
          extra: row.extra || 0,
          upPx: row.upPx || 0,
          downPx: row.downPx || 0,
          on: row.on !== false,
          anchor: row.anchor || 0,
          price: row.price || 0
        };
      })
    };
  }

  istParts(ms) {
    const t = new Date((Number(ms) || Date.now()) + 330 * 60 * 1000);
    const y = t.getUTCFullYear();
    const m = t.getUTCMonth() + 1;
    const d = t.getUTCDate();
    const hh = t.getUTCHours();
    const mm = t.getUTCMinutes();
    const pad = (n) => (n < 10 ? '0' : '') + n;
    return { y, m, d, hh, mm, key: y + '-' + pad(m) + '-' + pad(d), wd: t.getUTCDay(), mins: hh * 60 + mm };
  }
  lunchClock(text, fallback) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
    if (!m) return fallback;
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return fallback;
    return (h < 10 ? '0' : '') + h + ':' + (min < 10 ? '0' : '') + min;
  }
  lunchPretty(hhmm) {
    const h = Number(String(hhmm || '00:00').slice(0, 2));
    const min = String(hhmm || '00:00').slice(3, 5);
    return (h % 12 || 12) + ':' + min + ' ' + (h >= 12 ? 'PM' : 'AM');
  }
  lunchState() {
    let saved = {};
    try { saved = JSON.parse(this.store.getMeta('lunch_punch_v1') || '{}') || {}; } catch (e) { saved = {}; }
    const today = this.istParts().key;
    const old = saved.outBy === '13:30' && saved.inBy === '14:15';
    return {
      outBy: old ? '19:30' : this.lunchClock(saved.outBy, '19:30'),
      inBy: old ? '10:30' : this.lunchClock(saved.inBy, '10:30'),
      since: /^\d{4}-\d{2}-\d{2}$/.test(saved.since) ? saved.since : today,
      days: saved.days && typeof saved.days === 'object' ? saved.days : {},
      lastNag: old ? 0 : (Number(saved.lastNag) || 0)
    };
  }
  saveLunch(state) {
    this.store.setMeta('lunch_punch_v1', JSON.stringify({
      outBy: state.outBy,
      inBy: state.inBy,
      since: state.since,
      days: state.days,
      lastNag: state.lastNag || 0
    }));
  }
  lunchWhen(day, hhmm) {
    const p = String(day).split('-');
    const bits = String(hhmm).split(':');
    return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]), Number(bits[0]), Number(bits[1])) - 330 * 60 * 1000;
  }
  lunchMisses(state, now) {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const ist = this.istParts(now);
    const open = [];
    let y = Number(state.since.slice(0, 4));
    let m = Number(state.since.slice(5, 7));
    let d = Number(state.since.slice(8, 10));
    for (let n = 0; n < 400; n++) {
      const key = y + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
      if (key > ist.key) break;
      const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (wd !== 0 && wd !== 6) {
        const row = state.days[key] || {};
        const label = names[wd] + ' ' + d + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
        if (now >= this.lunchWhen(key, state.inBy) && !(row.in > 0)) open.push({ day: key, kind: 'in', label: label + ' · punch IN past ' + this.lunchPretty(state.inBy) });
        if (now >= this.lunchWhen(key, state.outBy) && !(row.out > 0)) open.push({ day: key, kind: 'out', label: label + ' · punch OUT past ' + this.lunchPretty(state.outBy) });
      }
      d += 1;
      if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) { d = 1; m += 1; if (m > 12) { m = 1; y += 1; } }
    }
    return open;
  }
  lunchView(state, now) {
    const ist = this.istParts(now || Date.now());
    const days = {};
    Object.keys(state.days || {}).forEach((key) => {
      const row = state.days[key] || {};
      days[key] = { out: row.out > 0 ? row.out : 0, in: row.in > 0 ? row.in : 0 };
    });
    return {
      ok: true,
      outBy: state.outBy,
      inBy: state.inBy,
      since: state.since,
      today: ist.key,
      now: now || Date.now(),
      days
    };
  }
  async checkLunch(patch) {
    if (this._lunchRun) {
      try { await this._lunchRun; } catch (e) {}
      if (!patch) return this.lunchView(this.lunchState(), Date.now());
    }
    const run = this._checkLunch(patch);
    this._lunchRun = run;
    try { return await run; }
    finally { if (this._lunchRun === run) this._lunchRun = null; }
  }
  async _checkLunch(patch) {
    const state = this.lunchState();
    const today = this.istParts().key;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(state.since)) state.since = today;
    if (patch && patch.outBy != null) state.outBy = this.lunchClock(patch.outBy, state.outBy);
    if (patch && patch.inBy != null) state.inBy = this.lunchClock(patch.inBy, state.inBy);
    if (patch && patch.mark) {
      const day = String(patch.mark.day || '');
      const kind = patch.mark.kind === 'in' ? 'in' : (patch.mark.kind === 'out' ? 'out' : '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && kind && day >= state.since && day <= today) {
        const wd = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)))).getUTCDay();
        if (wd !== 0 && wd !== 6) {
          if (!state.days[day] || typeof state.days[day] !== 'object') state.days[day] = {};
          if (!(state.days[day][kind] > 0)) state.days[day][kind] = Date.now();
        }
      }
    }
    const now = Date.now();
    const open = this.lunchMisses(state, now);
    const ist = this.istParts(now);
    const quiet = ist.mins < 8 * 60 || ist.mins >= 23 * 60 + 30;
    if (open.length && !quiet && now - state.lastNag >= 10 * 60 * 1000) {
      const token = this.telegramToken();
      const chat = this.telegramChatId();
      if (token && chat) {
        const lines = open.slice(0, 8).map((row) => row.label);
        const more = open.length > 8 ? '\n+' + (open.length - 8) + ' more' : '';
        try {
          await sendTelegram(token, chat, '🟡 PUNCH still open\n' + lines.join('\n') + more + '\nOpen the Punch tab to close. Repeats every 10 min.');
          state.lastNag = now;
        } catch (e) {}
      }
    }
    if (!open.length) state.lastNag = 0;
    this.saveLunch(state);
    return this.lunchView(state, now);
  }

  memeList() {
    return [{ id: 'CATE', name: 'CATE', ca: 'Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump' }];
  }
  memeState() {
    let saved = {};
    try { saved = JSON.parse(this.store.getMeta('meme_points') || '{}') || {}; } catch (e) { saved = {}; }
    let points = Math.round(Number(saved.points));
    if (!isFinite(points) || points < 1) points = 2;
    if (points > 20) points = 20;
    const coins = saved.coins && typeof saved.coins === 'object' ? saved.coins : {};
    return { points, on: saved.on !== false, coins };
  }
  saveMeme(state) {
    this.store.setMeta('meme_points', JSON.stringify(state));
  }
  memeUsd(n) {
    const v = Math.round(Number(n) * 1e6) / 1e6;
    return '$' + v.toFixed(5);
  }
  memeTicks(n) {
    return Math.round(Number(n) * 1e6);
  }
  async memePrice(ca) {
    const r = await fetch('https://api.dexscreener.com/tokens/v1/solana/' + ca);
    if (!r.ok) throw new Error('CATE price ' + r.status);
    const body = await r.json();
    const rows = Array.isArray(body) ? body : [];
    let best = 0;
    let price = 0;
    rows.forEach((pair) => {
      const liq = Number(pair && pair.liquidity && pair.liquidity.usd) || 0;
      const px = Number(pair && pair.priceUsd);
      if (px > 0 && liq >= best) { best = liq; price = px; }
    });
    if (!(price > 0)) throw new Error('CATE price missing');
    return price;
  }
  async checkMemePoints(patch, livePrice) {
    if (this._memeRun) return this.memeView(this.memeState(), '', 0);
    this._memeRun = true;
    try { return await this._memePoints(patch, livePrice); }
    finally { this._memeRun = false; }
  }
  async _memePoints(patch, livePrice) {
    const POINT = 1000;
    let state = this.memeState();
    if (patch && patch.points != null) {
      let points = Math.round(Number(patch.points));
      if (!isFinite(points) || points < 1) points = 1;
      if (points > 20) points = 20;
      if (points !== state.points) state.coins = {};
      state.points = points;
    }
    if (patch && typeof patch.on === 'boolean' && patch.on !== state.on) {
      state.on = patch.on;
      state.coins = {};
    }
    const spec = this.memeList()[0];
    let error = '';
    let price = Number(livePrice) || 0;
    if (!(price > 0)) {
      try { price = await this.memePrice(spec.ca); } catch (e) { error = String(e && e.message ? e.message : e).slice(0, 140); }
    }
    const fresh = this.memeState();
    if (!(patch && patch.points != null)) state.points = fresh.points;
    if (!(patch && typeof patch.on === 'boolean')) state.on = fresh.on;
    if (!patch) state.coins = fresh.coins;
    const bag = (state.coins && state.coins[spec.id]) || {};
    const row = {
      anchor: this.memeTicks(bag.anchor),
      lastDir: bag.lastDir === 'down' ? 'down' : (bag.lastDir === 'up' ? 'up' : ''),
      lastMove: Number(bag.lastMove) || 0,
      lastAlertAt: Number(bag.lastAlertAt) || 0
    };
    if (!(price > 0)) {
      this.saveMeme(state);
      return this.memeView(state, error || 'CATE price missing', 0);
    }
    const nowPx = this.memeTicks(price);
    if (!row.anchor) row.anchor = nowPx;
    if (!bag.stepped && Math.abs(row.lastMove) > state.points && bag.anchor) {
      row.anchor = this.memeTicks(Number(bag.anchor) - row.lastMove * 0.001);
    }
    const stepTicks = state.points * POINT;
    const steps = Math.trunc((nowPx - row.anchor) / stepTicks);
    if (state.on && steps !== 0) {
      const dir = steps > 0 ? 1 : -1;
      let left = Math.min(Math.abs(steps), 4);
      const token = this.telegramToken();
      const chat = this.telegramChatId();
      while (left > 0) {
        const from = row.anchor;
        const level = from + dir * stepTicks;
        row.anchor = level;
        row.lastDir = dir > 0 ? 'up' : 'down';
        row.lastMove = dir * state.points;
        row.lastAlertAt = Date.now();
        state.coins[spec.id] = {
          anchor: row.anchor / 1e6,
          lastPrice: price,
          lastAt: Date.now(),
          lastDir: row.lastDir,
          lastMove: row.lastMove,
          lastAlertAt: row.lastAlertAt,
          stepped: 1
        };
        this.saveMeme(state);
        if (token && chat) {
          const text = (dir > 0 ? '🟢 ' : '🔴 ') + String(spec.name || 'COIN').toUpperCase() + (dir > 0 ? ' UP ↑ ' : ' DOWN ↓ ') + this.memeUsd(level / 1e6);
          try { await sendTelegram(token, chat, text); }
          catch (e) {
            row.anchor = from;
            state.coins[spec.id].anchor = from / 1e6;
            this.saveMeme(state);
            break;
          }
        }
        left -= 1;
      }
    } else {
      state.coins[spec.id] = {
        anchor: row.anchor / 1e6,
        lastPrice: price,
        lastAt: Date.now(),
        lastDir: row.lastDir,
        lastMove: row.lastMove,
        lastAlertAt: row.lastAlertAt,
        stepped: 1
      };
      this.saveMeme(state);
    }
    return this.memeView(state, error, price);
  }
  memeView(state, error, price) {
    const spec = this.memeList()[0];
    const bag = (state.coins && state.coins[spec.id]) || {};
    const anchor = Number(bag.anchor) || 0;
    const step = state.points * 0.001;
    return {
      ok: !error,
      error: error || '',
      points: state.points,
      on: state.on,
      id: spec.id,
      name: spec.name,
      price: Number(bag.lastPrice) || price || 0,
      anchor,
      up: anchor ? anchor + step : 0,
      down: anchor ? Math.max(0, anchor - step) : 0,
      lastDir: bag.lastDir || '',
      lastMove: Number(bag.lastMove) || 0,
      lastAlertAt: Number(bag.lastAlertAt) || 0
    };
  }

  async tick(mode) {
    const now = Date.now();
    if (this.busy) return { skipped: true };
    const lastPoll0 = +this.store.getMeta('last_poll') || 0;
    if (lastPoll0 && now - lastPoll0 > 12 * 60e3) {
      this.logFail('stale', 'worker silent ' + Math.round((now - lastPoll0) / 60000) + 'm', {
        gapMs: now - lastPoll0
      });
    }
    if (now < this.rateLimitedUntil) {
      this.logFail(
        'paused',
        'tick skipped Dex pause ' + Math.round((this.rateLimitedUntil - now) / 1000) + 's'
      );
      this.flushFails(now);
      return { skipped: true, rateLimited: true };
    }
    this.busy = true;
    try {
      if (this.telegramToken() && !this.telegramChatId()) {
        await this.resolveTelegramChat().catch(() => {});
      }
    } catch (e) {}
    let nAlert = 0;
    let scanned = 0;
    let errors = 0;
    let n429 = 0;
    try {
      let rows = this.store.getWatch();
      const lastWatch = +this.store.getMeta('last_watch') || 0;
      if (!rows.length || now - lastWatch > 300000) {
        try {
          rows = await this.refreshWatch();
          this.store.setMeta('last_watch', String(now));
        } catch (e) {
          if (!rows.length) throw e;
        }
      }
      const focus = (this.store.getMeta('focus_ca') || '').toLowerCase();
      const lastAll = +this.store.getMeta('last_all') || 0;
      const want1m = mode === '1m' || mode === 'all';
      const doAll = mode === 'all' || mode === 'auto' || (!want1m && now - lastAll >= AUTO_EVERY_MS);
      let targets = rows;
      if (mode === '1m') {
        if (!focus) {
          this.busy = false;
          return { scanned: 0, error: 'Pick a 1m focus coin first' };
        }
        targets = rows.filter((r) => r.ca.toLowerCase() === focus);
      }
      if (!targets.length) {
        this.store.setMeta('last_poll', String(now));
        this.busy = false;
        return { scanned: 0, error: mode === '1m' ? 'Focus coin is not on the saved list' : '' };
      }
      const tfs = want1m ? TAPE_TFS : AUTO_TFS;
      const byCa = await fetchDexPairsForCas(targets.map((r) => r.ca));
      const nCalls = byCa.calls || 1;
      for (let i = 0; i < nCalls; i++) this.dexCallsMin.push(now);

      for (const row of targets) {
        const got = byCa.get(row.ca);
        if (!got || got instanceof Error) {
          errors++;
          if (got instanceof Error && /429/.test(got.message || '')) n429++;
          continue;
        }
        const pair = pickBestPair(got, row.chain, row.ca);
        if (!pair || !(+pair.priceUsd > 0)) {
          errors++;
          continue;
        }
        scanned++;
        const tick = pairToTick(pair, row, now);
        const closed = this.applyTick(row.ca, tick, tfs);
        const tfsToCheck = new Set(closed.map((c) => c.tf));
        if (want1m) {
          tfsToCheck.add('1m');
        } else {
          for (const tf of AUTO_TFS) tfsToCheck.add(tf);
        }
        const crash = this.observeCrash(row, { commitLiq: true });
        const avoid = crash.status === 'AVOID';
        const hitsByTf = {};
        for (const tf of tfsToCheck) {
          const hit = this.evaluateRow(row, tf, focus);
          hitsByTf[tf] = hit;
          const long = tf === '1d' || tf === '1w' || tf === '1M';
          const justClosed = closed.some((c) => c.tf === tf);
          if (long && !justClosed) continue;
          if (await this.maybeAlert(hit, tf)) nAlert++;
          if (!avoid && (await this.maybeEntryAlert(hit))) nAlert++;
          if (!avoid && (await this.maybeEwAlert(hit))) nAlert++;
        }
        if (!avoid && (await this.maybeFomoEntryAlert(row, tick, hitsByTf))) nAlert++;
        if (!avoid && (await this.maybeBestPickAlert(row, tick, { seed: !this.store.getMeta('bestpicks_seeded') }))) nAlert++;
        const p = parabolicFromTick(tick);
        if (p.on) {
          this.touchOmg({
            k: String(row.ca || '').toLowerCase() + '|parab',
            kind: 'PARABOLIC',
            name: tick.name || row.name,
            ca: row.ca,
            chain: tick.chain || row.chain,
            dexUrl: tick.dexUrl || '',
            spot: +tick.price || 0,
            mcap: +tick.mcap || 0,
            m5: p.m5,
            h1: p.h1,
            h6: p.h6,
            h24: p.h24,
            why: p.why
          });
        }
        if (crash.status && crash.status !== 'QUIET') {
          this.touchOmg({
            k: String(row.ca || '').toLowerCase() + '|crash|' + (crash.severity || crash.status),
            kind: 'WOWDIP',
            name: crash.name || row.name,
            ca: row.ca,
            chain: crash.chain || row.chain,
            dexUrl: crash.dexUrl || tick.dexUrl || '',
            spot: crash.spot,
            mcap: crash.mcap,
            m5: crash.m5,
            h1: crash.h1,
            h6: crash.h6,
            h24: crash.h24,
            status: crash.status,
            severity: crash.severity,
            structural: !!crash.structural,
            liqShock: !!crash.liqShock,
            deadCat: !!crash.deadCat,
            liq: crash.liq,
            why: crash.why
          });
        }
        if (await this.maybeParabolicAlert(row, tick)) nAlert++;
        if (await this.maybePositionAlert(row, tick)) nAlert++;
        if (await this.maybeCrashAlert(row, crash)) nAlert++;
        let dc = null;
        try {
          dc = this.observeDecision(row, { hitsByTf, tick, crash, parabolic: p });
        } catch (e) {
          this.lastErr = String(e && e.message ? e.message : e).slice(0, 180);
        }
        if (dc && (await this.maybeDecisionAlert(row, dc))) nAlert++;
      }
      if (!this.store.getMeta('bestpicks_seeded') && scanned > 0) {
        this.store.setMeta('bestpicks_seeded', String(now));
      }
      if (scanned > 0) {
        this.rateLimitedUntil = 0;
        this.lastErr = errors ? errors + ' without pool' : '';
      } else if (n429 && n429 >= Math.max(1, Math.ceil(targets.length / 2))) {
        this.rateLimitedUntil = now + 20000;
        this.lastErr = 'DexScreener 429 on ' + n429 + '/' + targets.length + ' (paused 20s)';
      } else {
        this.lastErr = errors ? errors + ' without pool' : this.lastErr;
      }
      if (n429) this.logFail('dex429', 'DexScreener 429 on ' + n429 + '/' + targets.length, { n: n429 });
      if (errors) this.logFail('nopool', errors + ' without pool', { n: errors });
      this.store.setMeta('last_poll', String(now));
      if (doAll) this.store.setMeta('last_all', String(now));
      this.store.setMeta('last_n_alert', String(nAlert));
      this.store.setMeta('last_scanned', String(scanned));
      this.store.setMeta('last_errors', String(errors));
      this.dexCallsLastMin(now);
      this.store.setMeta('dex_calls_min', JSON.stringify(this.dexCallsMin));
      this.store.setMeta('rate_limited_until', String(this.rateLimitedUntil || 0));
      this.store.setMeta('last_err', this.lastErr || '');
      try {
        if (this.store.flushOpens) this.store.flushOpens(now);
      } catch (e) {}
      try {
        await this.maybeBackfill(now);
      } catch (e) {
        const m = String(e && e.message ? e.message : e).slice(0, 120);
        this.store.setMeta('bf_err', m);
        this.logFail('gecko_err', m);
      }
      try {
        await this.refreshHunter(now);
      } catch (e) {
        const m = String(e && e.message ? e.message : e);
        this.store.setMeta('hunter_err', m);
        this.logFail('hunter_err', m.slice(0, 180));
      }
      try {
        await this.refreshGmgn(now);
      } catch (e) {
        const m = String(e && e.message ? e.message : e);
        this.store.setMeta('gmgn_err', m);
        this.logFail('gmgn_err', m.slice(0, 180));
      }
      try {
        await this.refreshFomo(now);
      } catch (e) {
        const m = String(e && e.message ? e.message : e);
        this.store.setMeta('fomo_err', m);
        this.logFail('fomo_err', m.slice(0, 180));
      }
      try {
        await this.maybeHolders(now);
      } catch (e) {
        const m = String(e && e.message ? e.message : e).slice(0, 120);
        this.store.setMeta('holders_err', m);
        this.logFail('holders_err', m);
      }
      if (now % 3600000 < 30000) this.store.prune(now);
      return { scanned, errors, n429, nAlert, doAll, targets: targets.length };
    } catch (e) {
      this.lastErr = String(e && e.message ? e.message : e);
      const dex429 = /429/.test(this.lastErr);
      if (dex429) this.rateLimitedUntil = now + 20000;
      this.store.setMeta('rate_limited_until', String(this.rateLimitedUntil || 0));
      this.store.setMeta('last_err', this.lastErr || '');
      this.logFail(dex429 ? 'dex429' : 'tick_err', this.lastErr);
      return { error: this.lastErr };
    } finally {
      try {
        this.flushFails(now);
      } catch (e) {}
      this.busy = false;
    }
  }

  setFocus(ca, alertsOn) {
    const rows = this.store.getWatch();
    const row = rows.find((r) => r.ca.toLowerCase() === String(ca || '').toLowerCase());
    if (!ca) {
      this.store.setMeta('focus_ca', '');
      this.store.setMeta('focus_name', '');
      return { focus: '', name: '' };
    }
    if (!row) throw new Error('CA is not on the saved list');
    this.store.setMeta('focus_ca', row.ca);
    this.store.setMeta('focus_name', row.name || row.ca.slice(0, 8));
    if (alertsOn === true) this.store.setMeta('focus_1m_alerts', 'on');
    if (alertsOn === false) this.store.setMeta('focus_1m_alerts', 'off');
    return { focus: row.ca, name: row.name, focus1mAlerts: this.store.getMeta('focus_1m_alerts') === 'on' };
  }
}

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

export function json(data, status = 200) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
    body: JSON.stringify(data)
  };
}

export async function handleApi(engine, request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method || 'GET';
  if (method === 'OPTIONS') return { status: 204, headers: CORS, body: '' };

  if (path === '/health' || path === '/api/health') {
    return json({ ok: true, engine: 'ohlcv', ts: new Date().toISOString() });
  }
  if (path === '/status' || path === '/api/status') {
    return json(engine.status());
  }
  if (path === '/breakouts' || path === '/api/breakouts') {
    const tf = (url.searchParams.get('tf') || '4h').toLowerCase();
    const hits = engine.snapshot(tf);
    const st = engine.status();
    const sections = {
      early: hits.filter((h) => h.section === 'early'),
      live: hits.filter((h) => h.section === 'live'),
      matured: hits.filter((h) => h.section === 'matured')
    };
    const align = engine.snapshotAlign();
    return json({
      tf,
      updated: new Date().toISOString(),
      status: st,
      hits,
      sections,
      align,
      count: hits.length
    });
  }
  if (path === '/verdict' || path === '/api/verdict') {
    const ca = url.searchParams.get('ca') || '';
    return json(engine.verdictFor(ca));
  }
  if (path === '/sentiment' || path === '/api/sentiment') {
    const ca = url.searchParams.get('ca') || '';
    const lists = engine.sentimentLists();
    if (!ca) return json({ saved: lists.saved, hunter: lists.hunter, report: null });
    try {
      const report = await engine.sentimentFor(ca, method === 'POST' || url.searchParams.get('force') === '1');
      engine.flushFails(Date.now());
      return json({ saved: lists.saved, hunter: lists.hunter, report });
    } catch (e) {
      engine.flushFails(Date.now());
      return json(
        {
          saved: lists.saved,
          hunter: lists.hunter,
          error: String(e && e.message ? e.message : e)
        },
        /429/.test(String(e && e.message ? e.message : e)) ? 429 : 400
      );
    }
  }
  if (path === '/failures' || path === '/api/failures') {
    return json(engine.failuresSnapshot());
  }
  if (path === '/holders' || path === '/api/holders') {
    if (method === 'POST') {
      try {
        await engine.maybeHolders(Date.now(), true);
      } catch (e) {}
    }
    try {
      const snap = engine.holdersSnapshot();
      if (snap && Array.isArray(snap.cards) && snap.cards.length) return json(snap);
    } catch (e) {}
    try {
      return json(await engine.holdersLive());
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e), cards: [] });
    }
  }
  if (path === '/hunter' || path === '/api/hunter') {
    if (method === 'POST') {
      try {
        const out = await engine.refreshHunter(Date.now(), true);
        engine.flushFails(Date.now());
        return json({
          ok: true,
          ...out,
          hits: engine.decorateHunter(engine.hunterHits()),
          watch: engine.decorateHunter(engine.hunterWatch()),
          grow: engine.decorateHunter(engine.hunterGrow()),
          scannedAt: engine.store.getMeta('hunter_at') || null,
          error: engine.store.getMeta('hunter_err') || ''
        });
      } catch (e) {
        return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
      }
    }
    return json({
      hits: engine.decorateHunter(engine.hunterHits()),
      watch: engine.decorateHunter(engine.hunterWatch()),
      grow: engine.decorateHunter(engine.hunterGrow()),
      scannedAt: engine.store.getMeta('hunter_at') || null,
      discoveredAt: engine.store.getMeta('hunter_discover') || null,
      error: engine.store.getMeta('hunter_err') || '',
      status: engine.status()
    });
  }
  if ((path === '/hunter/verify' || path === '/api/hunter/verify') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    try {
      const out = engine.markHunterVerified(body.ca || '', body.tool || '');
      return json({ ok: true, ...out });
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
    }
  }
  if ((path === '/hunter/save' || path === '/api/hunter/save') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    try {
      const out = engine.saveHunterCa(body.ca || '');
      return json(out);
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
    }
  }
  if ((path === '/alerts' || path === '/api/alerts') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    try {
      const out = engine.setAlertPrefs(body);
      return json({ ok: true, ...out, alertWatch: engine.status().alertWatch });
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
    }
  }
  if ((path === '/focus' || path === '/api/focus') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const out = engine.setFocus(body.ca || '', body.alerts1m);
    if (body.ca) {
      try {
        await engine.tick('1m');
      } catch (e) {}
    }
    return json(out);
  }
  if ((path === '/ping-telegram' || path === '/api/ping-telegram') && method === 'POST') {
    try {
      const out = await engine.pingTelegram();
      return json(out);
    } catch (e) {
      engine.markTelegramFail(e);
      return json({
        ok: false,
        needStart: /tap Start/i.test(String(e && e.message ? e.message : e)),
        error: String(e && e.message ? e.message : e)
      });
    }
  }
  if ((path === '/best-picks-test' || path === '/api/best-picks-test') && method === 'POST') {
    try {
      const out = await engine.testBestPickAlert();
      return json(out);
    } catch (e) {
      engine.markTelegramFail(e);
      return json({
        ok: false,
        needStart: /tap Start/i.test(String(e && e.message ? e.message : e)),
        error: String(e && e.message ? e.message : e)
      });
    }
  }
  if ((path === '/bind-telegram' || path === '/api/bind-telegram') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    try {
      const out = await engine.bindTelegram(body.token || '');
      return json(out);
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
    }
  }
  if ((path === '/run' || path === '/api/run') && (method === 'POST' || method === 'GET')) {
    return json({ ok: true, paused: true, mode: 'off' });
  }
  if ((path === '/backfill' || path === '/api/backfill') && method === 'POST') {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: 'bad json' }, 400);
    }
    const ca = body.ca || body.token || '';
    const list = body.ohlcv_list || body.days || body.bars || [];
    if (!ca || !Array.isArray(list) || !list.length) return json({ error: 'ca + ohlcv_list required' }, 400);
    try {
      return json(engine.importGeckoDays(ca, list, Date.now(), body.name || ''));
    } catch (e) {
      return json({ error: String(e && e.message ? e.message : e) }, 500);
    }
  }
  if (path === '/orderbook' || path === '/api/orderbook') {
    try {
      const r = await fetch('https://www.okx.com/api/v5/market/books?instId=BTC-USDT-SWAP&sz=400', {
        headers: { accept: 'application/json' }
      });
      const j = await r.json();
      const d = (j && j.data && j.data[0]) || {};
      const bids = (d.bids || []).map((x) => [+x[0], +x[1]]).filter((x) => x[0] > 0 && x[1] > 0);
      const asks = (d.asks || []).map((x) => [+x[0], +x[1]]).filter((x) => x[0] > 0 && x[1] > 0);
      if (!bids.length || !asks.length) return json({ ok: false, error: 'empty book' }, 502);
      return json({
        ok: true,
        source: 'OKX BTC-USDT-SWAP',
        ts: +(d.ts || Date.now()),
        bids,
        asks
      });
    } catch (err) {
      return json({ ok: false, error: String(err && err.message ? err.message : err) }, 502);
    }
  }
  if (path === '/position' || path === '/api/position') {
    return json(engine.snapshotPosition());
  }
  if (path === '/crash' || path === '/api/crash' || path === '/wow-dip' || path === '/api/wow-dip') {
    try {
      if (!(engine.store.getWatch() || []).length) await engine.refreshWatch();
    } catch (e) {}
    try {
      await engine.refreshSpotIfStale(20000);
    } catch (e) {}
    const out = engine.snapshotCrash();
    if (engine.lastErr) out.error = engine.lastErr;
    return json(out);
  }
  if (path === '/omg' || path === '/api/omg') {
    try {
      if (!(engine.store.getWatch() || []).length) await engine.refreshWatch();
    } catch (e) {}
    return json(engine.snapshotOmg());
  }
  if (path === '/pitfalls' || path === '/api/pitfalls') {
    try {
      if (!(engine.store.getWatch() || []).length) await engine.refreshWatch();
    } catch (e) {}
    return json(engine.snapshotPitfalls());
  }
  if (path === '/decision' || path === '/api/decision' || path === '/decision-check' || path === '/api/decision-check') {
    try {
      if (!(engine.store.getWatch() || []).length) await engine.refreshWatch();
    } catch (e) {}
    try {
      await engine.refreshSpotIfStale(20000);
    } catch (e) {}
    return json(engine.snapshotDecisionCheck());
  }
  if (path === '/gmgn' || path === '/api/gmgn') {
    const force = method === 'POST' || url.searchParams.get('force') === '1';
    try {
      await engine.refreshGmgn(Date.now(), force);
    } catch (e) {}
    return json(engine.snapshotGmgn());
  }
  if (path === '/wallets' || path === '/api/wallets' || path === '/wallet-tracker' || path === '/api/wallet-tracker') {
    const force = method === 'POST' || url.searchParams.get('force') === '1';
    try {
      if (force) {
        await engine.refreshFomo(Date.now(), true);
      } else if (!(+engine.store.getMeta('fomo_leaders_at') || 0)) {
        const rows = await engine.fetchFomoLeaders();
        engine.store.setMeta('fomo_leaders', JSON.stringify(rows));
        engine.store.setMeta('fomo_leaders_at', String(Date.now()));
      }
    } catch (e) {}
    return json(engine.snapshotWallets());
  }
  if (path === '/strategy' || path === '/api/strategy') {
    if (method === 'POST') {
      const body = await request.json().catch(() => ({}));
      try {
        return json({ ok: true, tabs: engine.saveStrategy(body) });
      } catch (e) {
        return json({ ok: false, error: String(e && e.message ? e.message : e) }, 400);
      }
    }
    return json({ ok: true, tabs: engine.strategyState() });
  }
  if (path === '/ew-signals' || path === '/api/ew-signals') {
    try {
      const log = engine.recordEwSignals([]);
      return json({ ok: true, n: log.length });
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 160) });
    }
  }
  if (path === '/entry-window' || path === '/api/entry-window') {
    const tf = (url.searchParams.get('tf') || '4h').toLowerCase();
    try {
      if (!(engine.store.getWatch() || []).length) {
        await engine.refreshWatch();
      }
    } catch (e) {
      engine.lastErr = String(e && e.message ? e.message : e);
    }
    try {
      await engine.refreshSpotIfStale(20000);
    } catch (e) {}
    const out = await engine.snapshotEntryWindow(tf);
    if (engine.lastErr) out.error = engine.lastErr;
    const sr = +engine.store.getMeta('spot_refresh') || 0;
    out.spotAgeMs = sr ? Date.now() - sr : null;
    return json(out);
  }
  if (path === '/candles' || path === '/api/candles') {
    const ca = url.searchParams.get('ca') || '';
    const tf = (url.searchParams.get('tf') || '15m').toLowerCase();
    const n = Math.min(800, Math.max(5, +(url.searchParams.get('n') || 50)));
    return json({ ca, tf, paused: true, bars: engine.store.bars(ca, tf, n) });
  }
  return json({ error: 'not found', path }, 404);
}
