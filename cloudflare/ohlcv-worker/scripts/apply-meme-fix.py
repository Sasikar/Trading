#!/usr/bin/env python3
"""Restore engine.js if stubbed, then apply meme-watch anchor-before-Telegram fix."""
from pathlib import Path
import urllib.request

GOOD = "https://raw.githubusercontent.com/Sasikar/Trading/024923d94b69658e8b0d4871b77c16cf20e1e63d/cloudflare/ohlcv-worker/src/engine.js"
path = Path(__file__).resolve().parent.parent / "src" / "engine.js"

t = path.read_text() if path.exists() else ""
if "async _checkMemeWatch" not in t:
    print("restoring engine.js from known-good commit")
    t = urllib.request.urlopen(GOOD, timeout=60).read().decode()
    path.write_text(t)

if "Persist anchor BEFORE Telegram" in t:
    print("meme-watch fix already present")
else:
    old = """      const send = async (dir, level, at) => {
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
      }"""
    new = """      const send = async (dir, level, at) => {
        // Persist anchor BEFORE Telegram so a bounce ladder cannot be lost if TG is slow/fails mid-send.
        coin.anchor = level;
        coin.armedAt = at || armedAt;
        this.saveMemeWatch(state);
        if (token && chat) {
          const text = (dir === 'down' ? '🔴 ' : '🟢 ') + String(coin.symbol || 'COIN').toUpperCase() + (dir === 'down' ? ' DOWN ↓ ' : ' UP ↑ ') + this.memeAlertPx(level);
          try {
            await sendTelegram(token, chat, text);
          } catch (e) {
            this._alertErr = String(e && e.message ? e.message : e).slice(0, 80);
          }
        }
      };
      try {
        for (let i = 0; i < seq.length; i++) {
          const bar = seq[i];
          if (!(bar.t > armedAt)) continue;
          const markUp = Number(bar.h) > 0 ? Number(bar.h) : quote.price;
          const markDown = Number(bar.l) > 0 ? Number(bar.l) : quote.price;
          // Custom fixed targets (one-shot)
          if (coin.upPx > 0 && markUp >= coin.upPx) {
            const level = coin.upPx;
            coin.upPx = 0;
            await send('up', level, bar.t);
            armedAt = bar.t;
          }
          if (coin.downPx > 0 && markDown <= coin.downPx) {
            const level = coin.downPx;
            coin.downPx = 0;
            await send('down', level, bar.t);
            armedAt = bar.t;
          }
          // Percent mode: allow BOTH directions on the same candle (volatile wicks).
          let guard = 0;
          const needDown = !(coin.downPx > 0) && downF > 0 && markDown <= coin.anchor * downF;
          const needUp = !(coin.upPx > 0) && markUp >= coin.anchor * upF;
          const downDist = needDown ? (coin.anchor - markDown) / coin.anchor : 0;
          const upDist = needUp ? (markUp - coin.anchor) / coin.anchor : 0;
          const order = downDist >= upDist ? ['down', 'up'] : ['up', 'down'];
          for (const side of order) {
            guard = 0;
            if (side === 'down' && !(coin.downPx > 0) && downF > 0) {
              while (markDown <= coin.anchor * downF && guard < 8) {
                await send('down', coin.anchor * downF, bar.t);
                armedAt = bar.t;
                guard += 1;
              }
            } else if (side === 'up' && !(coin.upPx > 0)) {
              while (markUp >= coin.anchor * upF && guard < 8) {
                await send('up', coin.anchor * upF, bar.t);
                armedAt = bar.t;
                guard += 1;
              }
            }
          }
        }
        if (bars) {
          const closed = Math.floor(Date.now() / 1000) - 90;
          const cur = Number(coin.armedAt) || 0;
          if (closed > cur) coin.armedAt = closed;
        }
      } catch (e) {
        this._alertErr = String(e && e.message ? e.message : e).slice(0, 80);
      }"""
    if old not in t:
        raise SystemExit("OLD meme-watch block not found in engine.js")
    path.write_text(t.replace(old, new, 1))
    print("applied meme-watch anchor fix")

assert "Persist anchor BEFORE Telegram" in path.read_text()
print("engine.js ok", path.stat().st_size)
