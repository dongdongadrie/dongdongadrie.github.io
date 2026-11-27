// 마켓맵 시세 중계(Cloudflare Worker).
// GET /kr?codes=005930,000660,...  →  {"at": "...", "d": {"005930": [현재가, 등락률%], ...}}
// 네이버 실시간 시세는 브라우저(GitHub Pages)에서 바로 부르면 막혀서 여기서 받아 넘긴다.
// 같은 종목 묶음은 5초 동안 캐시해서 네이버로 가는 요청 수를 일정하게 유지한다.

const ALLOWED = ["https://dongdongadrie.github.io", "http://127.0.0.1:8765"];
const CACHE_SEC = 5;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "Access-Control-Allow-Methods": "GET",
    "Vary": "Origin",
  };
}

// GET /us?syms=AAPL,NVDA,...  →  {"at": "...", "d": {"AAPL": [정규장 최근가, 등락률%, 장외 최근가], ...}}
// Robinhood 공개 시세(키 불필요, 전 거래소 통합 체결가). 한 번에 200종목씩
async function us(url, origin, ctx) {
  const syms = (url.searchParams.get("syms") || "").split(",").filter(s => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s)).slice(0, 600);
  if (!syms.length) return new Response("syms required", { status: 400, headers: cors(origin) });
  const cacheKey = new Request("https://cache.local/us/" + syms.join(","));
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  }
  const out = {};
  for (let i = 0; i < syms.length; i += 200) {
    const res = await fetch("https://api.robinhood.com/quotes/?symbols=" + syms.slice(i, i + 200).join(","), {
      headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
    });
    if (!res.ok) return new Response("upstream " + res.status, { status: 502, headers: cors(origin) });
    const j = await res.json();
    for (const q of j.results || []) {
      if (!q) continue;
      const last = Number(q.last_trade_price), prev = Number(q.adjusted_previous_close || q.previous_close);
      const ext = Number(q.last_extended_hours_trade_price || q.last_non_reg_trade_price || 0) || null;
      if (last && prev) out[q.symbol] = [last, Math.round((last / prev - 1) * 10000) / 100, ext];
    }
  }
  const body = JSON.stringify({ at: new Date().toISOString(), d: out });
  const resp = new Response(body, {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${CACHE_SEC}` },
  });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  const r = new Response(body, resp);
  Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
  return r;
}

// GET /fut?sym=KRX:K2I1!  →  {"sym": ..., "bars": [[unix초, 종가], ...]}  (1분봉, 최근 1500개)
// TradingView 차트 웹소켓(비로그인)에서 받는다. KRX 코스피200 선물은 20분, CME 지수선물은 10분 지연.
// 2026-11-27 야간선물 그래프용. 한투 Open API 를 붙이면 코스피200 야간은 그쪽으로 바꿀 예정
const FUT_SYMS = ["KRX:K2I1!", "CME_MINI:ES1!", "CME_MINI:NQ1!"];
const FUT_CACHE_SEC = 20;

function tvMsg(m, p) {
  const s = JSON.stringify({ m, p });
  return `~m~${s.length}~m~${s}`;
}

async function tvBars(sym, n) {
  const resp = await fetch("https://data.tradingview.com/socket.io/websocket?type=chart", {
    headers: { Upgrade: "websocket", Origin: "https://www.tradingview.com", "User-Agent": "Mozilla/5.0" },
  });
  const ws = resp.webSocket;
  if (!ws) throw new Error("websocket upgrade failed " + resp.status);
  ws.accept();
  const cs = "cs_" + Math.random().toString(36).slice(2, 14);
  return await new Promise((resolve, reject) => {
    let bars = null;
    const done = (err) => {
      clearTimeout(timer);
      try { ws.close(); } catch (e) { /* 이미 닫힘 */ }
      err ? reject(err) : resolve(bars || []);
    };
    const timer = setTimeout(() => done(bars ? null : new Error("timeout")), 9000);
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      for (const part of raw.split(/~m~\d+~m~/)) {
        if (!part) continue;
        if (part.startsWith("~h~")) { ws.send(`~m~${part.length}~m~${part}`); continue; }
        let j;
        try { j = JSON.parse(part); } catch (e) { continue; }
        // timescale_update 는 전체 봉, du 는 바뀐 봉 몇 개만 온다 → du 는 시각 기준으로 덮어쓰기
        const s = (j.m === "timescale_update" || j.m === "du") ? j.p?.[1]?.sds_1?.s : null;
        if (s && s.length) {
          const got = s.map((b) => [b.v[0], b.v[4]]);
          if (j.m === "timescale_update" || !bars) bars = got;
          else for (const g of got) {
            const k = bars.findIndex((b) => b[0] === g[0]);
            if (k >= 0) bars[k] = g; else if (g[0] > bars[bars.length - 1][0]) bars.push(g);
          }
        }
        if (j.m === "series_completed") return done(null);
        if (j.m === "symbol_error" || j.m === "critical_error") return done(new Error(j.m));
      }
    });
    ws.addEventListener("error", () => done(new Error("ws error")));
    ws.send(tvMsg("set_auth_token", ["unauthorized_user_token"]));
    ws.send(tvMsg("chart_create_session", [cs, ""]));
    ws.send(tvMsg("resolve_symbol", [cs, "sds_sym_1", `={"symbol":"${sym}","adjustment":"splits","session":"extended"}`]));
    ws.send(tvMsg("create_series", [cs, "sds_1", "s1", "sds_sym_1", "1", n, ""]));
  });
}

async function fut(url, origin, ctx) {
  const sym = url.searchParams.get("sym") || "";
  if (!FUT_SYMS.includes(sym)) return new Response("sym not allowed", { status: 400, headers: cors(origin) });
  const cacheKey = new Request("https://cache.local/fut/" + encodeURIComponent(sym));
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  }
  let bars;
  try { bars = await tvBars(sym, 1500); } catch (e) {
    return new Response("upstream " + e.message, { status: 502, headers: cors(origin) });
  }
  const body = JSON.stringify({ at: new Date().toISOString(), sym, bars });
  const resp = new Response(body, {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${FUT_CACHE_SEC}` },
  });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  const r = new Response(body, resp);
  Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
  return r;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (origin && !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
    if (url.pathname === "/us") return us(url, origin, ctx);
    if (url.pathname === "/fut") return fut(url, origin, ctx);
    if (url.pathname !== "/kr") return new Response("not found", { status: 404, headers: cors(origin) });

    const codes = (url.searchParams.get("codes") || "").split(",").filter(c => /^[0-9A-Z]{6}$/.test(c)).slice(0, 400);
    if (!codes.length) return new Response("codes required", { status: 400, headers: cors(origin) });

    // 캐시 키는 종목 목록 기준(Origin 과 무관)
    const cacheKey = new Request("https://cache.local/kr/" + codes.join(","));
    const cache = caches.default;
    let hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
      return r;
    }

    const out = {};
    // 한 번에 너무 길면 두 번에 나눠 부른다
    for (let i = 0; i < codes.length; i += 200) {
      const q = codes.slice(i, i + 200).join(",");
      const res = await fetch("https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:" + q, {
        headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://finance.naver.com/" },
      });
      if (!res.ok) return new Response("upstream " + res.status, { status: 502, headers: cors(origin) });
      const j = await res.json();
      for (const a of j.result?.areas || []) {
        for (const x of a.datas || []) {
          // rf: 1 상한, 2 상승, 3 보합, 4 하한, 5 하락. cr 은 부호 없이 올 때가 있어 rf 로 맞춘다
          let cr = Number(x.cr);
          if ((x.rf === "4" || x.rf === "5") && cr > 0) cr = -cr;
          out[x.cd] = [x.nv, cr];
        }
      }
    }
    const body = JSON.stringify({ at: new Date().toISOString(), d: out });
    const resp = new Response(body, {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${CACHE_SEC}` },
    });
    ctx.waitUntil(cache.put(cacheKey, resp.clone()));
    const r = new Response(body, resp);
    Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  },
};
