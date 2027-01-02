import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BILI_RELAY_PATH, biliFetch, biliRelayConfig, isBiliRelayTarget, isRelayInfraFailure, isRelayedResponse, readSetCookies, relayFinalUrl, signHmacSha256 } from "../src/lib/bili-relay";
import { MemoryStringCache } from "../src/lib/stringcache";
import { createProviders } from "../src/providers/catalog";
import { resolveProviders } from "../src/services";
import { BILIBILI_GAMES, BilibiliProvider } from "../src/providers/bilibili";
import { sharedHealth } from "../src/services";
import type { FetchLike, FeedQuery, GameDescriptor } from "../src/providers/base";
import type { Env } from "../src/env";

const NOW_MS = 1796634034000;
const NOW_SECONDS = 1796634034;
const RELAY_URL = "https://bilibili-proxy.sumuxi.cfd";
const RELAY_SECRET = "test-relay-secret";
const RELAY_HOST = "bilibili-proxy.sumuxi.cfd";
const CV_BASE = 300000001;
const cv = (index: number): string => String(CV_BASE + index);
const opusId = (index: number): string => "9000000000000000" + String(index);

const SPI_PATH = "/x/frontend/finger/spi";
const SEARCH_PATH = "/x/web-interface/search/type";
const OPUS_DETAIL_PATH = "/x/polymer/web-dynamic/v1/opus/detail";
const VIEWINFO_PATH = "/x/article/viewinfo";
/** 作者名片：专栏搜索 / viewinfo 都不带作者头像，provider 会按 mid 补一次。 */
const CARD_PATH = "/x/web-interface/card";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect?: RequestInit["redirect"];
  signal?: AbortSignal;
}

function flattenHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) out[String(pair[0]).toLowerCase()] = String(pair[1]);
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = String(value);
  return out;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

/** relay 中转成功的 JSON 响应（x-bili-relay: edgeone 标记）。 */
function relayedJson(body: unknown, extra: Record<string, string> = {}, status = 200): Response {
  return jsonResponse(body, status, { "x-bili-relay": "edgeone", ...extra });
}

/** relay 中转成功的 HTML 响应（带 x-bili-final-url，模拟 relay 已跟随重定向）。 */
function relayedHtml(html: string, finalUrl: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "x-bili-relay": "edgeone",
      "x-bili-final-url": encodeURIComponent(finalUrl)
    }
  });
}

/** relay 对 x-bili-sig 的期望值（与 relay.js 的 createHmac 完全一致）。 */
function expectedSig(secret: string, ts: string, target: string): string {
  return createHmac("sha256", secret).update(ts + "\n" + target).digest("hex");
}

function makeContext(respond: (url: URL, callIndex: number, init?: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const callIndex = calls.length;
    calls.push({
      url: input,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: flattenHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      signal: init?.signal ?? undefined
    });
    return respond(url, callIndex, init);
  });
  return { calls, ctx: { fetch: fetch as FetchLike, timeoutMs: 5000, now: () => NOW_MS } };
}

/** 只接受 relay 端点的假上游：按 x-bili-target 决定返回什么（relay 模式下不应直连）。 */
function makeRelayContext(respond: (target: URL, call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const call: Call = {
      url: input,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: flattenHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      signal: init?.signal ?? undefined
    };
    calls.push(call);
    if (url.hostname !== RELAY_HOST) throw new Error("relay 模式下不应直连：" + input);
    const target = call.headers["x-bili-target"] ?? "";
    if (!target) throw new Error("缺少 x-bili-target：" + input);
    return respond(new URL(target), call);
  });
  return { calls, ctx: { fetch: fetch as FetchLike, timeoutMs: 5000, now: () => NOW_MS } };
}

function spiBody(seq: number): Record<string, unknown> {
  return { code: 0, message: "0", data: { b_3: "B3-GUEST-" + seq, b_4: "B4-GUEST-" + seq } };
}

function searchBody(result: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    message: "OK",
    data: { page: 1, pagesize: 20, numResults: result.length, numPages: 1, result, ...extra }
  };
}

/** 搜索结果条目：image_urls 默认给 2 张（老专栏），可覆盖成 1 张触发详情抓取。 */
function article(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "article",
    id: Number(cv(index)),
    title: `<em class="keyword">原神</em> cosplay 图集 ${index}`,
    desc: "原神 cosplay 出图 #原神# #cosplay# [图片]",
    author: "Cos 玩家",
    mid: 1234567890,
    pubdate: NOW_SECONDS,
    image_urls: [`//i0.hdslb.com/bfs/c${index}a.jpg`, `//i0.hdslb.com/bfs/c${index}b.jpg`],
    view: 1200,
    like: 88,
    reply: 6,
    ...overrides
  };
}

function opusItem(index: number): Record<string, unknown> {
  return {
    id_str: opusId(index),
    basic: {
      rid_str: cv(index),
      comment_id_str: cv(index),
      uid: 1234567890,
      title: `原神 cosplay 图集 ${index} - 哔哩哔哩`
    },
    modules: [
      { module_type: "MODULE_TYPE_TITLE", module_title: { text: `原神 cosplay 图集 ${index}` } },
      { module_type: "MODULE_TYPE_AUTHOR", module_author: { name: "Cos 玩家", mid: 1234567890, pub_ts: String(NOW_SECONDS) } },
      {
        module_type: "MODULE_TYPE_CONTENT",
        module_content: {
          paragraphs: [
            { para_type: 1, text: { nodes: [{ word: { words: `原神 cosplay 正文 ${index}` } }] } },
            {
              para_type: 2,
              pic: { pics: [{ url: `https://i1.hdslb.com/bfs/d${index}a.jpg`, width: 1080, height: 1440 }] }
            },
            {
              para_type: 2,
              pic: { pics: [{ url: `https://i2.hdslb.com/bfs/d${index}b.jpg`, width: 1080, height: 1920 }] }
            }
          ]
        }
      },
      { module_type: "MODULE_TYPE_STAT", module_stat: { like: { count: 88 }, comment: { count: 6 } } }
    ]
  };
}

function articleHtml(item: Record<string, unknown>): string {
  return (
    '<html><head><link rel="canonical" href="https://www.bilibili.com/opus/' +
    String(item.id_str) +
    '"></head><body><script>window.__INITIAL_STATE__=' +
    JSON.stringify({ detail: item }) +
    ";window.__playinfo__={}</script></body></html>"
  );
}

/** 作者名片（x/web-interface/card）响应：作者头像在这里。 */
function cardBody(mid = "1234567890"): Record<string, unknown> {
  return {
    code: 0,
    message: "OK",
    data: { card: { mid, name: "Cos 玩家", face: "https://i0.hdslb.com/bfs/face/relay.jpg" } }
  };
}

function cvIndexFromPath(pathname: string): number {
  const matched = /^\/read\/cv(\d+)\/$/.exec(pathname);
  if (!matched) return -1;
  return Number(matched[1]) - CV_BASE;
}

function query(game: GameDescriptor, source = "hot", extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game, source, keyword: "", cursor: null, ...extra };
}

const game = (id: string): GameDescriptor => BILIBILI_GAMES.find((item) => item.id === id)!;
const relayConfig = { url: RELAY_URL, secret: RELAY_SECRET };
const relayProvider = (extra: { relayUrl?: string; relaySecret?: string } = {}) =>
  new BilibiliProvider({
    store: new MemoryStringCache(),
    relayUrl: extra.relayUrl ?? RELAY_URL,
    relaySecret: extra.relaySecret ?? RELAY_SECRET
  });

beforeEach(() => {
  sharedHealth().reset();
});

// ---------------------------------------------------------------------------
// 配置与签名
// ---------------------------------------------------------------------------

describe("EdgeOne relay 配置与签名", () => {
  it("biliRelayConfig：URL 或 secret 缺失均为 null（= 直连），并去掉尾部斜杠", () => {
    expect(biliRelayConfig("", RELAY_SECRET)).toBeNull();
    expect(biliRelayConfig(RELAY_URL, "")).toBeNull();
    expect(biliRelayConfig(undefined, undefined)).toBeNull();
    expect(biliRelayConfig("   ", RELAY_SECRET)).toBeNull();
    expect(biliRelayConfig("  " + RELAY_URL + "/  ", " " + RELAY_SECRET + " ")).toEqual({
      url: RELAY_URL,
      secret: RELAY_SECRET
    });
  });

  it("只对 https 的 api.bilibili.com / www.bilibili.com 走 relay", () => {
    expect(isBiliRelayTarget("https://api.bilibili.com/x/web-interface/search/type?search_type=article")).toBe(true);
    expect(isBiliRelayTarget("https://www.bilibili.com/read/cv123/?from=search")).toBe(true);
    expect(isBiliRelayTarget("https://www.bilibili.com/")).toBe(true);
    expect(isBiliRelayTarget("http://api.bilibili.com/x/frontend/finger/spi")).toBe(false);
    expect(isBiliRelayTarget("https://i0.hdslb.com/bfs/a.jpg")).toBe(false);
    expect(isBiliRelayTarget("https://search.bilibili.com/")).toBe(false);
    expect(isBiliRelayTarget("not a url")).toBe(false);
  });

  it("signHmacSha256 与 relay 端 createHmac(secret, ts + \"\\n\" + target) 完全一致", async () => {
    const target = "https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=%E5%8E%9F%E7%A5%9E";
    const ts = String(NOW_MS);
    const signature = await signHmacSha256(RELAY_SECRET, ts + "\n" + target);
    expect(signature).toBe(expectedSig(RELAY_SECRET, ts, target));
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    // 换 secret / 换 ts / 换 target 都会变
    expect(await signHmacSha256(RELAY_SECRET + "x", ts + "\n" + target)).not.toBe(signature);
    expect(await signHmacSha256(RELAY_SECRET, "1" + ts + "\n" + target)).not.toBe(signature);
  });

  it("isRelayInfraFailure：edgeone 标记与 412 都不算 relay 故障", () => {
    expect(isRelayInfraFailure(relayedJson({ code: 0 }))).toBe(false);
    expect(isRelayInfraFailure(relayedJson({ code: -352 }, {}, 412))).toBe(false);
    expect(isRelayInfraFailure(new Response("precondition failed", { status: 412 }))).toBe(false);
    expect(isRelayInfraFailure(jsonResponse({ error: "bad signature" }, 401))).toBe(true);
    expect(isRelayInfraFailure(jsonResponse({ error: "target not allowed" }, 403))).toBe(true);
    expect(isRelayInfraFailure(jsonResponse({ error: "upstream fetch failed" }, 502))).toBe(true);
    expect(isRelayInfraFailure(new Response(null, { status: 302, headers: { location: "https://x" } }))).toBe(true);
    expect(
      isRelayInfraFailure(new Response(null, { status: 502, headers: { "x-bili-relay-error": "1" } }))
    ).toBe(true);
    expect(isRelayedResponse(relayedJson({ code: 0 }))).toBe(true);
    expect(isRelayedResponse(jsonResponse({ code: 0 }))).toBe(false);
  });

  it("relayFinalUrl：解码 x-bili-final-url，缺失/编码非法时退回 fallback", () => {
    const response = new Response("ok", {
      headers: { "x-bili-final-url": encodeURIComponent("https://www.bilibili.com/opus/123?from=search") }
    });
    expect(relayFinalUrl(response, "https://www.bilibili.com/read/cv1/")).toBe(
      "https://www.bilibili.com/opus/123?from=search"
    );
    expect(relayFinalUrl(new Response("ok"), "fallback")).toBe("fallback");
    expect(relayFinalUrl(new Response("ok", { headers: { "x-bili-final-url": "%E0%A4%A" } }), "fallback")).toBe(
      "fallback"
    );
  });

  it("readSetCookies：优先 x-bili-set-cookie（relay 精简数组），解析失败退回 Set-Cookie", () => {
    const compact = encodeURIComponent(JSON.stringify(["buvid3=RELAY-B3", "b_nut=1796634034"]));
    const fromRelay = new Headers({ "x-bili-set-cookie": compact, "set-cookie": "buvid3=PLAIN-B3; Path=/" });
    expect(readSetCookies(fromRelay)).toEqual(["buvid3=RELAY-B3", "b_nut=1796634034"]);

    const broken = new Headers({ "x-bili-set-cookie": "not-json", "set-cookie": "buvid3=PLAIN-B3; Path=/" });
    expect(readSetCookies(broken).join(";")).toContain("buvid3=PLAIN-B3");

    const emptyArray = new Headers({ "x-bili-set-cookie": "[]", "set-cookie": "buvid3=PLAIN-B3" });
    expect(readSetCookies(emptyArray).join(";")).toContain("buvid3=PLAIN-B3");

    expect(readSetCookies(new Headers())).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// biliFetch 层：relay 请求 / 回退 / 412
// ---------------------------------------------------------------------------

describe("biliFetch 经 EdgeOne relay 请求上游", () => {
  const target = "https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=%E5%8E%9F%E7%A5%9E";

  it("未配置 relay 时完全直连（不产生任何 relay 请求）", async () => {
    const { calls, ctx } = makeContext(() => jsonResponse({ code: 0, data: {} }));
    const response = await biliFetch(ctx, target, { headers: { "User-Agent": "UA-DIRECT" } }, null);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(target);
    expect(calls[0]!.headers["user-agent"]).toBe("UA-DIRECT");
    expect(calls[0]!.headers["x-bili-target"]).toBeUndefined();
  });

  it("配置 relay 时请求 {relayUrl}/api/relay，带 target/ts/sig 与转发头（Cookie 只走 x-bili-cookie）", async () => {
    const { calls, ctx } = makeContext(() => relayedJson({ code: 0, data: {} }));
    const response = await biliFetch(
      ctx,
      target,
      {
        headers: {
          "User-Agent": "UA-TEST",
          Accept: "application/json",
          "Accept-Language": "zh-CN,zh;q=0.9",
          Referer: "https://search.bilibili.com/",
          Origin: "https://search.bilibili.com",
          Cookie: "buvid3=B3-TEST; buvid4=B4-TEST"
        }
      },
      relayConfig
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe(RELAY_URL + BILI_RELAY_PATH);
    expect(call.method).toBe("GET");
    expect(call.redirect).toBe("manual");
    expect(call.headers["x-bili-target"]).toBe(target);
    expect(call.headers["x-bili-ts"]).toBe(String(NOW_MS));
    expect(call.headers["x-bili-sig"]).toBe(expectedSig(RELAY_SECRET, String(NOW_MS), target));
    expect(call.headers["x-bili-ua"]).toBe("UA-TEST");
    expect(call.headers["x-bili-referer"]).toBe("https://search.bilibili.com/");
    expect(call.headers["x-bili-origin"]).toBe("https://search.bilibili.com");
    expect(call.headers["x-bili-accept"]).toBe("application/json");
    expect(call.headers["x-bili-accept-language"]).toBe("zh-CN,zh;q=0.9");
    expect(call.headers["x-bili-cookie"]).toBe("buvid3=B3-TEST; buvid4=B4-TEST");
    // relay 请求本身不得再带 Cookie 头
    expect(call.headers["cookie"]).toBeUndefined();
    expect(response.headers.get("x-bili-relay")).toBe("edgeone");
  });

  it("无 Cookie 时不下发 x-bili-cookie；非白名单目标（图片 CDN）即使配置了 relay 也直连", async () => {
    const { calls, ctx } = makeContext(() => relayedJson({ code: 0 }));
    await biliFetch(ctx, target, { headers: { "User-Agent": "UA" } }, relayConfig);
    expect(calls[0]!.headers["x-bili-cookie"]).toBeUndefined();

    const image = makeContext(() => new Response(new Uint8Array([1]), { status: 200 }));
    await biliFetch(image.ctx, "https://i0.hdslb.com/bfs/a.jpg", {}, relayConfig);
    expect(image.calls).toHaveLength(1);
    expect(image.calls[0]!.url).toBe("https://i0.hdslb.com/bfs/a.jpg");
  });

  it("relay infra 失败（401/403/5xx/网络异常）回退直连一次并返回直连响应", async () => {
    for (const failure of [401, 403, 502, 503]) {
      const { calls, ctx } = makeContext((url) => {
        if (url.hostname === RELAY_HOST) return jsonResponse({ error: "relay failed" }, failure);
        if (url.hostname === "api.bilibili.com") return jsonResponse({ code: 0, data: { b_3: "B3" } });
        throw new Error("未预期的上游请求：" + url.toString());
      });
      const response = await biliFetch(ctx, target, { headers: { "User-Agent": "UA" } }, relayConfig);
      expect(response.status, String(failure)).toBe(200);
      expect((await response.json()) as Record<string, unknown>).toMatchObject({ code: 0 });
      expect(calls.map((call) => new URL(call.url).hostname), String(failure)).toEqual([
        RELAY_HOST,
        "api.bilibili.com"
      ]);
      expect(calls[1]!.url).toBe(target);
    }

    const network = makeContext((url) => {
      if (url.hostname === RELAY_HOST) throw new Error("relay 网络不可达");
      return jsonResponse({ code: 0, data: { b_3: "B3" } });
    });
    const response = await biliFetch(network.ctx, target, {}, relayConfig);
    expect(response.status).toBe(200);
    expect(network.calls.map((call) => new URL(call.url).hostname)).toEqual([RELAY_HOST, "api.bilibili.com"]);
  });

  it("回退直连时换新的超时信号（不复用 relay 那次的 signal）", async () => {
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === RELAY_HOST) return jsonResponse({ error: "boom" }, 502);
      return jsonResponse({ code: 0 });
    });
    await biliFetch(ctx, target, { signal: AbortSignal.timeout(1) }, relayConfig);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.signal).not.toBe(calls[0]!.signal);
  });

  it("B 站 412 风控不回退直连（带 edgeone 标记或无标记都不回退）", async () => {
    const relayed = makeContext(() => new Response("precondition failed", { status: 412, headers: { "x-bili-relay": "edgeone" } }));
    const r1 = await biliFetch(relayed.ctx, target, {}, relayConfig);
    expect(r1.status).toBe(412);
    expect(relayed.calls).toHaveLength(1);

    const bare = makeContext(() => new Response("precondition failed", { status: 412 }));
    const r2 = await biliFetch(bare.ctx, target, {}, relayConfig);
    expect(r2.status).toBe(412);
    expect(bare.calls).toHaveLength(1);
    expect(bare.calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);
  });

  it("direct: true 强制直连；directFallback: false 时 relay 失败原样返回", async () => {
    const { calls, ctx } = makeContext(() => jsonResponse({ code: 0 }));
    await biliFetch(ctx, target, {}, relayConfig, { direct: true });
    expect(calls.map((call) => new URL(call.url).hostname)).toEqual(["api.bilibili.com"]);

    const failing = makeContext(() => jsonResponse({ error: "bad signature" }, 401));
    const response = await biliFetch(failing.ctx, target, {}, relayConfig, { directFallback: false });
    expect(response.status).toBe(401);
    expect(failing.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// provider 集成
// ---------------------------------------------------------------------------

describe("BilibiliProvider 经 EdgeOne relay 访问上游", () => {
  it("finger/spi 与搜索都走 relay，签名 / target / Cookie 转发正确，且不泄露 secret", async () => {
    const results = Array.from({ length: 8 }, (_, index) => article(index));
    const { calls, ctx } = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) return relayedJson(spiBody(1));
      if (target.pathname === SEARCH_PATH) return relayedJson(searchBody(results));
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await relayProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(8);
    // 搜索结果 image_urls 已是 2 张 → 不额外抓详情页；8 条帖子同一作者（mid 相同）只补一次名片
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);

    const spi = calls[0]!;
    expect(spi.headers["x-bili-target"]).toBe("https://api.bilibili.com/x/frontend/finger/spi");
    expect(spi.headers["x-bili-ts"]).toBe(String(NOW_MS));
    expect(spi.headers["x-bili-sig"]).toBe(
      expectedSig(RELAY_SECRET, String(NOW_MS), spi.headers["x-bili-target"]!)
    );
    expect(spi.headers["x-bili-cookie"]).toBeUndefined();

    const search = calls[1]!;
    const searchTarget = search.headers["x-bili-target"]!;
    expect(new URL(searchTarget).pathname).toBe(SEARCH_PATH);
    expect(new URL(searchTarget).searchParams.get("keyword")).toBe("#cosplay #原神");
    expect(new URL(searchTarget).searchParams.get("order")).toBe("click");
    expect(search.headers["x-bili-sig"]).toBe(expectedSig(RELAY_SECRET, String(NOW_MS), searchTarget));
    expect(search.headers["x-bili-referer"]).toBe("https://search.bilibili.com/");
    expect(search.headers["x-bili-accept"]).toBe("application/json");
    expect(search.headers["x-bili-cookie"]).toContain("buvid3=B3-GUEST-1");
    expect(search.headers["x-bili-cookie"]).toContain("b_nut=" + String(NOW_SECONDS));
    expect(search.headers["cookie"]).toBeUndefined();

    // secret 只参与 HMAC，绝不出现在请求头 / URL 里
    expect(JSON.stringify(calls.map((call) => call.headers))).not.toContain(RELAY_SECRET);
    expect(JSON.stringify(calls.map((call) => call.url))).not.toContain(RELAY_SECRET);
  });

  it("详情页走 relay：用 x-bili-final-url 作为最终 URL（state 缺失时据此调 opus/detail）", async () => {
    const { calls, ctx } = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) return relayedJson(spiBody(1));
      if (target.pathname === SEARCH_PATH) {
        return relayedJson(searchBody([article(0, { image_urls: ["//i0.hdslb.com/bfs/c0a.jpg"] })]));
      }
      if (target.hostname === "www.bilibili.com" && target.pathname.startsWith("/read/cv")) {
        const index = cvIndexFromPath(target.pathname);
        // relay 已跟随重定向：返回的是壳页 + x-bili-final-url 指向 /opus/<id>
        return relayedHtml("<html><body></body></html>", `https://www.bilibili.com/opus/${opusId(index)}?from=search`);
      }
      if (target.pathname === OPUS_DETAIL_PATH) {
        const id = target.searchParams.get("id") ?? "";
        return relayedJson({ code: 0, data: { item: opusItem(Number(id.slice(-1))) } });
      }
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await relayProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    const post = page.posts[0]!;
    // 正文与多图来自 opus/detail —— 说明 x-bili-final-url 里的 opus id 被用上了
    expect(post.text).toBe("原神 cosplay 正文 0");
    expect(post.images.map((image) => image.url)).toEqual([
      "https://i1.hdslb.com/bfs/d0a.jpg",
      "https://i2.hdslb.com/bfs/d0b.jpg"
    ]);
    const opusCall = calls.find(
      (call) => new URL(call.headers["x-bili-target"]!).pathname === OPUS_DETAIL_PATH
    )!;
    expect(new URL(opusCall.headers["x-bili-target"]!).searchParams.get("id")).toBe(opusId(0));
    // 全程只走 relay，没有直连
    expect(calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);
  });

  it("详情页走 relay：正常 state 页面直接从 HTML 解析（不额外调 opus API）", async () => {
    const { calls, ctx } = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) return relayedJson(spiBody(1));
      if (target.pathname === SEARCH_PATH) {
        return relayedJson(searchBody([article(0, { image_urls: ["//i0.hdslb.com/bfs/c0a.jpg"] })]));
      }
      if (target.hostname === "www.bilibili.com" && target.pathname.startsWith("/read/cv")) {
        const index = cvIndexFromPath(target.pathname);
        return relayedHtml(articleHtml(opusItem(index)), `https://www.bilibili.com/opus/${opusId(index)}?from=search`);
      }
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await relayProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]!.text).toBe("原神 cosplay 正文 0");
    expect(calls.some((call) => new URL(call.headers["x-bili-target"]!).pathname === OPUS_DETAIL_PATH)).toBe(false);
    const pageCall = calls.find(
      (call) => new URL(call.headers["x-bili-target"]!).hostname === "www.bilibili.com"
    )!;
    expect(new URL(pageCall.headers["x-bili-target"]!).pathname).toBe("/read/cv" + cv(0) + "/");
    expect(pageCall.headers["x-bili-cookie"]).toContain("buvid3=B3-GUEST-1");
  });

  it("首页兜底：SPI 被风控（relayed 412）时读 x-bili-set-cookie 的 buvid3 并继续搜索", async () => {
    const { calls, ctx } = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) {
        return new Response("precondition failed", { status: 412, headers: { "x-bili-relay": "edgeone" } });
      }
      if (target.hostname === "www.bilibili.com" && target.pathname === "/") {
        return new Response("<html></html>", {
          status: 200,
          headers: {
            "Content-Type": "text/html",
            "x-bili-relay": "edgeone",
            "x-bili-final-url": encodeURIComponent("https://www.bilibili.com/"),
            "x-bili-set-cookie": encodeURIComponent(JSON.stringify(["buvid3=RELAY-HOME-B3", "b_nut=1796634034"]))
          }
        });
      }
      if (target.pathname === SEARCH_PATH) return relayedJson(searchBody([article(0)]));
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await relayProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    const search = calls.find((call) => new URL(call.headers["x-bili-target"]!).pathname === SEARCH_PATH)!;
    expect(search.headers["x-bili-cookie"]).toContain("buvid3=RELAY-HOME-B3");
    // 412 是 B 站风控：不触发直连回退
    expect(calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);
  });

  it("relay 端点故障（502）时回退直连一次，后续请求继续走 relay", async () => {
    const { calls, ctx } = makeContext((url, _index, init) => {
      const headers = flattenHeaders(init?.headers);
      if (url.hostname === RELAY_HOST) {
        const target = new URL(headers["x-bili-target"]!);
        if (target.pathname === SPI_PATH) return jsonResponse({ error: "upstream fetch failed" }, 502);
        if (target.pathname === SEARCH_PATH) return relayedJson(searchBody([article(0)]));
        if (target.pathname === CARD_PATH) return relayedJson(cardBody());
        throw new Error("未预期的 relay 目标：" + target.toString());
      }
      if (url.hostname === "api.bilibili.com" && url.pathname === SPI_PATH) return jsonResponse(spiBody(1));
      if (url.hostname === "api.bilibili.com" && url.pathname === CARD_PATH) return jsonResponse(cardBody());
      throw new Error("未预期的直连请求：" + url.toString());
    });
    const page = await relayProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    const hosts = calls.map((call) => new URL(call.url).hostname);
    expect(hosts[0]).toBe(RELAY_HOST);
    expect(hosts[1]).toBe("api.bilibili.com");
    expect(hosts.slice(2).every((host) => host === RELAY_HOST)).toBe(true);
    expect(calls[1]!.headers["x-bili-target"]).toBeUndefined();
  });

  it("未配置 relay（缺 URL 或 secret）时全部直连，与旧行为一致", async () => {
    for (const options of [
      { relayUrl: "", relaySecret: RELAY_SECRET },
      { relayUrl: RELAY_URL, relaySecret: "" },
      { relayUrl: "", relaySecret: "" }
    ]) {
      const { calls, ctx } = makeContext((url) => {
        if (url.hostname === "api.bilibili.com" && url.pathname === SPI_PATH) return jsonResponse(spiBody(1));
        if (url.hostname === "api.bilibili.com" && url.pathname === SEARCH_PATH) {
          return jsonResponse(searchBody([article(0)]));
        }
        throw new Error("未预期的上游请求：" + url.toString());
      });
      const page = await new BilibiliProvider({ store: new MemoryStringCache(), ...options }).fetchFeed(
        ctx,
        query(game("原神"))
      );
      expect(page.posts).toHaveLength(1);
      expect(calls.every((call) => new URL(call.url).hostname !== RELAY_HOST)).toBe(true);
      expect(calls[0]!.headers["x-bili-target"]).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// 配置注入：env -> ProviderOptions -> BilibiliProvider
// ---------------------------------------------------------------------------

describe("relay 配置注入（env → ProviderOptions → BilibiliProvider）", () => {
  it("createProviders({ biliRelayUrl, biliRelaySecret }) 的 bilibili provider 走 relay", async () => {
    const providers = createProviders({
      stringCache: new MemoryStringCache(),
      biliRelayUrl: RELAY_URL,
      biliRelaySecret: RELAY_SECRET
    });
    const bili = providers.find((provider) => provider.id === "bilibili")!;
    const { calls, ctx } = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) return relayedJson(spiBody(1));
      if (target.pathname === SEARCH_PATH) return relayedJson(searchBody([article(0)]));
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await bili.fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);
    const search = calls.find((call) => new URL(call.headers["x-bili-target"]!).pathname === SEARCH_PATH)!;
    expect(search.headers["x-bili-sig"]).toBe(
      expectedSig(RELAY_SECRET, String(NOW_MS), search.headers["x-bili-target"]!)
    );
  });

  it("resolveProviders 读取 env BILI_RELAY_URL / BILI_RELAY_SECRET，并在配置变更时重建 provider", async () => {
    const envWithRelay = { BILI_RELAY_URL: RELAY_URL, BILI_RELAY_SECRET: RELAY_SECRET } as unknown as Env;
    const providers = resolveProviders(envWithRelay, {});
    // 同样的配置复用同一组 provider
    expect(resolveProviders(envWithRelay, {})).toBe(providers);

    const bili = providers.find((provider) => provider.id === "bilibili")!;
    const relayed = makeRelayContext((target) => {
      if (target.pathname === SPI_PATH) return relayedJson(spiBody(1));
      if (target.pathname === SEARCH_PATH) return relayedJson(searchBody([article(0)]));
      if (target.pathname === CARD_PATH) return relayedJson(cardBody());
      throw new Error("未预期的目标：" + target.toString());
    });
    const page = await bili.fetchFeed(relayed.ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    expect(relayed.calls.every((call) => new URL(call.url).hostname === RELAY_HOST)).toBe(true);

    // 改了 relay 地址必须重建 provider（否则 isolate 会一直用旧地址）
    const changed = resolveProviders(
      { BILI_RELAY_URL: "https://other-relay.example.cfd", BILI_RELAY_SECRET: RELAY_SECRET } as unknown as Env,
      {}
    );
    expect(changed).not.toBe(providers);

    // 缺 secret（未 wrangler secret put）时回退直连，不影响现有行为
    const direct = resolveProviders({ BILI_RELAY_URL: RELAY_URL } as unknown as Env, {});
    expect(direct).not.toBe(changed);
    const directBili = direct.find((provider) => provider.id === "bilibili")!;
    const plain = makeContext((url) => {
      if (url.hostname === "api.bilibili.com" && url.pathname === SPI_PATH) return jsonResponse(spiBody(1));
      if (url.hostname === "api.bilibili.com" && url.pathname === SEARCH_PATH) {
        return jsonResponse(searchBody([article(0)]));
      }
      if (url.hostname === "api.bilibili.com" && url.pathname === CARD_PATH) return jsonResponse(cardBody());
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const directPage = await directBili.fetchFeed(plain.ctx, query(game("原神")));
    expect(directPage.posts).toHaveLength(1);
    expect(plain.calls.every((call) => new URL(call.url).hostname !== RELAY_HOST)).toBe(true);
  });
});