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

async function tvBars(sym, n, res = "1", session = "extended") {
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
    ws.send(tvMsg("resolve_symbol", [cs, "sds_sym_1", `={"symbol":"${sym}","adjustment":"splits","session":"${session}"}`]));
    ws.send(tvMsg("create_series", [cs, "sds_1", "s1", "sds_sym_1", res, n, ""]));
  });
}

// GET /bars?sym=KRX:005930&tf=1D|1M|1Y  →  {"sym", "tf", "bars": [[unix초, 종가], ...]}
// 2026-12-10 마켓맵 종목 화면용. 1D 는 5분봉(정규장), 1M 은 1시간봉, 1Y 는 일봉, 3Y·5Y 는 주봉(2026-12-10 추가). 무료라 분봉은 한국 20분, 미국 15분 지연
const BARS_TF = { "1D": ["5", 300, 60], "1M": ["60", 300, 300], "1Y": ["1D", 260, 1800], "3Y": ["1W", 160, 3600], "5Y": ["1W", 265, 3600] };
async function stockBars(url, origin, ctx) {
  const sym = url.searchParams.get("sym") || "";
  const tf = url.searchParams.get("tf") || "1D";
  if (!/^(KRX|NASDAQ|NYSE|AMEX):[A-Z0-9.\-]{1,12}$/.test(sym) || !BARS_TF[tf])
    return new Response("bad sym/tf", { status: 400, headers: cors(origin) });
  const [res, n, ttl] = BARS_TF[tf];
  const cacheKey = new Request("https://cache.local/bars/" + encodeURIComponent(sym) + "/" + tf);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  }
  let bars;
  try { bars = await tvBars(sym, n, res, "regular"); } catch (e) {
    return new Response("upstream " + e.message, { status: 502, headers: cors(origin) });
  }
  const body = JSON.stringify({ at: new Date().toISOString(), sym, tf, bars });
  const resp = new Response(body, {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ttl}` },
  });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  const r = new Response(body, resp);
  Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
  return r;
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

// ---- 한국투자증권 KIS Open API (2026-11-28) ----
// 앱키·시크릿은 Worker secret(KIS_APPKEY, KIS_APPSECRET). 접근 토큰(24시간)은 하루 발급 횟수 제한이 있어 캐시에 6시간 둔다
const KIS = "https://openapi.koreainvestment.com:9443";

let MEM_TOKEN = null;   // 같은 인스턴스 안에서는 메모리, 인스턴스가 바뀌면 캐시
async function kisToken(env) {
  if (MEM_TOKEN && MEM_TOKEN.exp > Date.now()) return MEM_TOKEN.t;
  const key = new Request("https://cache.local/kis/token");
  const hit = await caches.default.match(key);
  if (hit) { const t = (await hit.json()).t; MEM_TOKEN = { t, exp: Date.now() + 3 * 3600e3 }; return t; }
  TOKEN_ISSUED++;
  const r = await fetch(KIS + "/oauth2/tokenP", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", appkey: env.KIS_APPKEY, appsecret: env.KIS_APPSECRET }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("token " + r.status + " " + (j.error_description || j.msg1 || ""));
  await caches.default.put(key, new Response(JSON.stringify({ t: j.access_token }), { headers: { "Cache-Control": "max-age=21600" } }));
  MEM_TOKEN = { t: j.access_token, exp: Date.now() + 3 * 3600e3 };
  return j.access_token;
}
let TOKEN_ISSUED = 0;

// GET /kisfut?mk=CM|F  →  {"bars": [[unix초, 종가], ...], "ref": 기준가, "live": 장중 여부, "src": "KIS"}
// 코스피200 선물 최근월물. CM = KRX 야간장(18:00~익일 06:00, 시각은 시작일 기준 18:00~30:00 으로 온다), F = 주간장.
// 분봉 API 는 한 번에 102개, 최신부터 거꾸로 온다. 지난 구간은 메모리에 두고 매번 최신 한 쪽만 새로 받는다
const KST = 9 * 3600e3;
const nap = (ms) => new Promise(r => setTimeout(r, ms));
function k200Code(now) {
  // 만기 = 3·6·9·12월 둘째 목요일. 만기일 장 마감 뒤에는 다음 분기물
  const d = new Date(now + KST);
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  for (;;) {
    const q = Math.ceil(m / 3) * 3;
    const first = new Date(Date.UTC(y, q - 1, 1)).getUTCDay();
    const expiry = Date.UTC(y, q - 1, 1 + ((4 - first + 7) % 7) + 7, 15, 45) - KST;
    if (now < expiry) return "A01" + (y % 10) + String(q).padStart(2, "0");
    m = q + 1; if (m > 12) { m = 1; y++; }
  }
}
const ymd = (t) => new Date(t + KST).toISOString().slice(0, 10).replace(/-/g, "");
function barTime(date, hhmmss) {
  const h = Number(hhmmss.slice(0, 2)), mi = Number(hhmmss.slice(2, 4));
  return (Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), h, mi) - KST) / 1000;
}
async function kisChart(env, mk, code, date, hour) {
  let c;
  for (let i = 0; i < 4; i++) {   // 초당 호출 한도에 걸리면 1초 쉬고 다시
    c = await kisChart1(env, mk, code, date, hour);
    if (c.rt_cd === "0" || !/초당/.test(c.msg1 || "")) break;
    await nap(1100);
  }
  if (c.rt_cd !== "0") throw new Error("chart " + c.msg1);
  return (c.output2 || []).filter(b => b.stck_bsop_date === date && Number(b.futs_prpr) > 0)
    .map(b => [barTime(b.stck_bsop_date, b.stck_cntg_hour), Number(b.futs_prpr), b.stck_cntg_hour]);
}
async function kisChart1(env, mk, code, date, hour) {
  return await kisGet(env, "/uapi/domestic-futureoption/v1/quotations/inquire-time-fuopchartprice", "FHKIF03020200",
    { FID_COND_MRKT_DIV_CODE: mk, FID_INPUT_ISCD: code, FID_HOUR_CLS_CODE: "60", FID_PW_DATA_INCU_YN: "Y",
      FID_FAKE_TICK_INCU_YN: "N", FID_INPUT_DATE_1: date, FID_INPUT_HOUR_1: hour });
}
const KIS_MEM = {};   // 세션별 분봉 {key: {bars, at}}
async function kisSession(env, mk, now) {
  const code = k200Code(now);
  const night = mk === "CM";
  const [open, close] = night ? ["180000", "300000"] : ["084500", "154500"];
  // 지금 진행 중이거나 가장 최근에 열린 세션의 날짜(야간은 시작일)를 찾는다
  const nowK = new Date(now + KST);
  let date = ymd(now), live = false;
  const hhmm = nowK.getUTCHours() * 100 + nowK.getUTCMinutes();
  if (night && hhmm < 600) date = ymd(now - 864e5);
  const sesOpen = barTime(date, open) * 1000, sesClose = barTime(date, close) * 1000;
  live = now >= sesOpen && now <= sesClose;
  if (now < sesOpen) date = ymd(now - 864e5);
  for (let tries = 0; tries < 5; tries++) {
    const key = mk + date;
    const mem = KIS_MEM[key];
    const first = await kisChart(env, mk, code, date, close);
    if (!first.length) { date = ymd(barTime(date, "120000") * 1000 - 864e5); live = false; continue; }
    let bars = first;
    if (mem && mem.bars.length && mem.bars[0][0] <= first[first.length - 1][0]) {
      // 메모리의 지난 구간 + 새로 받은 최신 쪽
      const cut = first[first.length - 1][0];
      bars = mem.bars.filter(b => b[0] < cut).concat(first.slice().reverse()).sort((a, b) => a[0] - b[0]);
    } else {
      // 처음이면 세션 시작까지 거꾸로 넘겨 가며 받는다(초당 호출 한도 때문에 쉬어 가며)
      let page = first, all = first.slice();
      while (page.length >= 100 && page[page.length - 1][2] > open) {
        await nap(700);
        const lt = page[page.length - 1];
        const prev = new Date((lt[0] - 60) * 1000 + KST);
        let h = prev.getUTCHours();
        if (night && ymd(lt[0] * 1000 - 60e3) !== date) h += 24;
        const hh = String(h).padStart(2, "0") + String(prev.getUTCMinutes()).padStart(2, "0") + "00";
        page = await kisChart(env, mk, code, date, hh);
        if (!page.length) break;
        all = all.concat(page);
      }
      const seen = new Set();
      bars = all.filter(b => !seen.has(b[0]) && seen.add(b[0])).sort((a, b) => a[0] - b[0]);
    }
    KIS_MEM[key] = { bars, at: now };
    // 기준가: 야간은 같은 날 주간 종가, 주간은 전일 주간 종가
    let ref = null;
    const rk = "ref" + mk + date;
    if (KIS_MEM[rk]) ref = KIS_MEM[rk];
    else {
      await nap(700);
      if (night) {
        const day = await kisChart(env, "F", code, date, "154500");
        ref = day.length ? day[0][1] : null;
      } else {
        for (let i = 0; i < 4 && !ref; i++) {
          if (i) await nap(1100);
          const p = await kisGet(env, "/uapi/domestic-futureoption/v1/quotations/inquire-price", "FHMIF10000000",
            { FID_COND_MRKT_DIV_CODE: "F", FID_INPUT_ISCD: code });
          ref = Number(p.output1?.futs_prdy_clpr) || null;
        }
      }
      if (ref) KIS_MEM[rk] = ref;
    }
    return { code, date, live, ref, bars: bars.map(b => [b[0], b[1]]) };
  }
  throw new Error("no session");
}
async function kisfut(url, env, origin, ctx) {
  const mk = url.searchParams.get("mk") === "F" ? "F" : "CM";
  const cacheKey = new Request("https://cache.local/kisfut/" + mk);
  const hit = await caches.default.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
    return r;
  }
  let s;
  try { s = await kisSession(env, mk, Date.now()); } catch (e) {
    return new Response("upstream " + e.message, { status: 502, headers: cors(origin) });
  }
  const body = JSON.stringify({ at: new Date().toISOString(), src: "KIS", mk, ...s, issued: TOKEN_ISSUED });
  const resp = new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=2" } });
  ctx.waitUntil(caches.default.put(cacheKey, resp.clone()));
  const r = new Response(body, resp);
  Object.entries(cors(origin)).forEach(([k, v]) => r.headers.set(k, v));
  return r;
}

async function kisGet(env, path, trId, params) {
  const tok = await kisToken(env);
  const r = await fetch(KIS + path + "?" + new URLSearchParams(params), {
    headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer " + tok,
      appkey: env.KIS_APPKEY, appsecret: env.KIS_APPSECRET, tr_id: trId, custtype: "P" },
  });
  const txt = await r.text();
  try { return JSON.parse(txt); } catch (e) { return { rt_cd: "http" + r.status, msg1: txt.slice(0, 200) }; }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (origin && !ALLOWED.includes(origin)) return new Response("forbidden", { status: 403 });
    if (url.pathname === "/us") return us(url, origin, ctx);
    if (url.pathname === "/fut") return fut(url, origin, ctx);
    if (url.pathname === "/bars") return stockBars(url, origin, ctx);
    if (url.pathname === "/kisfut") return kisfut(url, env, origin, ctx);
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
