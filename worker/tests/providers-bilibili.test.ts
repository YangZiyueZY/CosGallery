import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { MemoryCache } from "../src/lib/cache";
import { UpstreamError } from "../src/lib/errors";
import { validateImageUrl } from "../src/lib/images";
import { TokenBucketLimiter } from "../src/lib/ratelimit";
import { MemoryStringCache } from "../src/lib/stringcache";
import { createProviders } from "../src/providers/catalog";
import { ensureValidCursor } from "../src/routes/shared";
import { sharedHealth } from "../src/services";
import type { FetchLike, FeedQuery, GameDescriptor } from "../src/providers/base";
import type { Env } from "../src/env";
import { X_QUERY_POOLS } from "../src/providers/x";
import {
  BILIBILI_GAMES,
  BILIBILI_GUEST_CACHE_KEY,
  BilibiliProvider,
  MAX_PAGE,
  MAX_REQUESTS_PER_FEED,
  MIN_PAGE_POSTS,
  bilibiliDetailCacheKey,
  bilibiliPostUrl,
  cleanBilibiliTitle,
  extractBilibiliTopics,
  extractInitialState,
  isHdslbImageUrl,
  normalizeBilibiliImageUrl,
  parseOpusArticle,
  pickBilibiliTitle
} from "../src/providers/bilibili";

const NOW_MS = 1796634034000;
const NOW_SECONDS = 1796634034;
const CV_BASE = 300000001;
const cv = (index: number): string => String(CV_BASE + index);
const opusId = (index: number): string => "9000000000000000" + String(index);

const SPI_PATH = "/x/frontend/finger/spi";
const SEARCH_PATH = "/x/web-interface/search/type";
const OPUS_DETAIL_PATH = "/x/polymer/web-dynamic/v1/opus/detail";
const VIEWINFO_PATH = "/x/article/viewinfo";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** 带最终 URL 的 HTML 响应（模拟 fetch 跟随重定向后 response.url 指向 /opus/<id>）。 */
function htmlResponse(html: string, finalUrl: string): Response {
  const response = new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  Object.defineProperty(response, "url", { value: finalUrl, configurable: true });
  return response;
}

/** finger/spi 实测响应形状（b_3 / b_4 为游客 buvid）。 */
function spiResponse(seq: number): Response {
  return jsonResponse({ code: 0, message: "0", data: { b_3: "B3-GUEST-" + seq, b_4: "B4-GUEST-" + seq } });
}

/** search/type 实测响应形状。 */
function searchBody(result: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    message: "OK",
    data: { page: 1, pagesize: 20, numResults: result.length, numPages: 1, result, ...extra }
  };
}

/** 搜索结果里的专栏条目（实测字段）。 */
function article(index = 0, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "article",
    template_id: 4,
    id: Number(cv(index)),
    title: `<em class="keyword">原神</em> cosplay 图集 ${index}`,
    desc: "原神 cosplay 出图 #原神# #cosplay# [图片]",
    author: "Cos 玩家",
    mid: 1234567890,
    pubdate: NOW_SECONDS,
    image_urls: [`//i0.hdslb.com/bfs/new_dyn/cover${index}.jpg`],
    view: 1200,
    like: 88,
    reply: 6,
    category_id: 174,
    category_name: "原神",
    is_official: 0,
    ...overrides
  };
}

/** opus 详情对象（页面 state.detail 与 opus/detail 的 data.item 同结构）。 */
function opusItem(index = 0, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id_str: opusId(index),
    type: "DYNAMIC_TYPE_ARTICLE",
    basic: {
      comment_id_str: cv(index),
      rid_str: cv(index),
      uid: 1234567890,
      title: `原神 cosplay 图集 ${index} - 哔哩哔哩`
    },
    modules: [
      { module_type: "MODULE_TYPE_TITLE", module_title: { text: `原神 cosplay 图集 ${index}` } },
      {
        module_type: "MODULE_TYPE_AUTHOR",
        module_author: {
          name: "Cos 玩家",
          mid: 1234567890,
          face: "https://i0.hdslb.com/bfs/face/a.jpg",
          pub_ts: String(NOW_SECONDS),
          pub_time: "2027-01-01 18:20:34"
        }
      },
      {
        module_type: "MODULE_TYPE_TOP",
        module_top: {
          display: {
            album: {
              pics: [{ url: `https://i0.hdslb.com/bfs/new_dyn/cover${index}.jpg`, width: 1080, height: 1920 }]
            }
          }
        }
      },
      {
        module_type: "MODULE_TYPE_CONTENT",
        module_content: {
          paragraphs: [
            { para_type: 1, text: { nodes: [{ word: { words: "原神 cosplay 出图 第一段" } }] } },
            {
              para_type: 2,
              pic: { pics: [{ url: `http://i1.hdslb.com/bfs/new_dyn/p${index}a.jpg`, width: 1080, height: 1440 }] }
            },
            {
              para_type: 1,
              text: { nodes: [{ word: { words: "第二段 " } }, { word: { words: "#原神# #cosplay#" } }] }
            },
            {
              para_type: 2,
              pic: { pics: [{ url: `//i2.hdslb.com/bfs/new_dyn/p${index}b.jpg`, width: 1080, height: 1920 }] }
            }
          ]
        }
      },
      {
        module_type: "MODULE_TYPE_STAT",
        module_stat: {
          like: { count: 88 },
          comment: { count: 6 },
          favorite: { count: 12 },
          coin: { count: 3 },
          forward: { count: 2 }
        }
      },
      { module_type: "MODULE_TYPE_TOPIC", module_topic: { name: "原神" } }
    ],
    ...overrides
  };
}

/** cv 页面 HTML（含 window.__INITIAL_STATE__），最终 URL 指向 /opus/<id>。 */
function articlePage(item: Record<string, unknown>): Response {
  const id = String(item.id_str ?? "");
  const state = { detail: item, serverProps: { hasLogin: false } };
  const html =
    '<html><head><link rel="canonical" href="https://www.bilibili.com/opus/' +
    id +
    '"></head><body><script>window.__INITIAL_STATE__=' +
    JSON.stringify(state) +
    ";window.__playinfo__={}</script></body></html>";
  return htmlResponse(html, `https://www.bilibili.com/opus/${id}?from=search`);
}

function cvIndexFromPath(pathname: string): number {
  const matched = /^\/read\/cv(\d+)\/$/.exec(pathname);
  if (!matched) return -1;
  return Number(matched[1]) - CV_BASE;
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
      body: typeof init?.body === "string" ? init.body : ""
    });
    return respond(url, callIndex, init);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

interface Fixture {
  /** 默认搜索结果（search 回调返回 undefined 时用它）。 */
  results?: unknown[];
  /** search data 的额外字段（numPages 等）。 */
  extra?: Record<string, unknown>;
  /** 覆盖 cv 页面响应（默认按 cv id 生成正常详情页）。 */
  page?: (index: number, url: URL) => Response;
  /** 覆盖 opus/detail 响应。 */
  opus?: (id: string) => Response;
  /** 覆盖 article/viewinfo 响应。 */
  viewinfo?: (id: string) => Response;
  /** 覆盖 www.bilibili.com 首页（Set-Cookie buvid3 兜底）。 */
  home?: () => Response;
  /** 覆盖 search 响应。 */
  search?: (url: URL, seq: number) => Response | undefined;
  /** 覆盖 finger/spi 响应。 */
  spi?: (seq: number) => Response | undefined;
}

/** 覆盖 SPI / 搜索 / 专栏页 / opus API / viewinfo 的假上游。 */
function fixtureContext(options: Fixture = {}) {
  let spiSeq = 0;
  let searchSeq = 0;
  return makeContext((url) => {
    if (url.hostname === "api.bilibili.com" && url.pathname === SPI_PATH) {
      spiSeq += 1;
      const custom = options.spi?.(spiSeq);
      if (custom) return custom;
      return spiResponse(spiSeq);
    }
    if (url.hostname === "api.bilibili.com" && url.pathname === SEARCH_PATH) {
      searchSeq += 1;
      const custom = options.search?.(url, searchSeq);
      if (custom) return custom;
      return jsonResponse(searchBody(options.results ?? [], options.extra ?? {}));
    }
    if (url.hostname === "www.bilibili.com" && url.pathname === "/") {
      if (options.home) return options.home();
      throw new Error("未预期的首页请求：" + url.toString());
    }
    if (url.hostname === "www.bilibili.com" && url.pathname.startsWith("/read/cv")) {
      const index = cvIndexFromPath(url.pathname);
      if (index < 0) throw new Error("未预期的专栏 ID：" + url.pathname);
      if (options.page) return options.page(index, url);
      return articlePage(opusItem(index));
    }
    if (url.hostname === "api.bilibili.com" && url.pathname === OPUS_DETAIL_PATH) {
      const id = url.searchParams.get("id") ?? "";
      if (options.opus) return options.opus(id);
      return jsonResponse({ code: -404, message: "啥都木有" });
    }
    if (url.hostname === "api.bilibili.com" && url.pathname === VIEWINFO_PATH) {
      const id = url.searchParams.get("id") ?? "";
      if (options.viewinfo) return options.viewinfo(id);
      return jsonResponse({ code: 62002, message: "稿件不可见" });
    }
    throw new Error("未预期的上游请求：" + url.toString());
  });
}

function searchCalls(calls: readonly Call[]): Call[] {
  return calls.filter((call) => {
    const url = new URL(call.url);
    return url.hostname === "api.bilibili.com" && url.pathname === SEARCH_PATH;
  });
}

function spiCalls(calls: readonly Call[]): Call[] {
  return calls.filter((call) => new URL(call.url).pathname === SPI_PATH);
}

function pageCalls(calls: readonly Call[]): Call[] {
  return calls.filter((call) => new URL(call.url).hostname === "www.bilibili.com");
}

function query(game: GameDescriptor, source = "hot", extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game, source, keyword: "", cursor: null, ...extra };
}

const game = (id: string): GameDescriptor => BILIBILI_GAMES.find((item) => item.id === id)!;
const newProvider = () => new BilibiliProvider({ store: new MemoryStringCache() });

beforeEach(() => {
  sharedHealth().reset();
});

// ---------------------------------------------------------------------------
// 配置与 meta
// ---------------------------------------------------------------------------

describe("Bilibili provider 配置与 meta", () => {
  it("id / name / imageHosts / games 符合设计", () => {
    const provider = newProvider();
    expect(provider.id).toBe("bilibili");
    expect(provider.name).toBe("Bilibili");
    expect(provider.imageHosts).toEqual([
      "i0.hdslb.com",
      "i1.hdslb.com",
      "i2.hdslb.com",
      "i3.hdslb.com",
      "*.hdslb.com"
    ]);
    expect(provider.games).toBe(BILIBILI_GAMES);
  });

  it("10 个分区与 X 源一致（9 款游戏 + cosplay 综合在末尾），每个分区固定 [热门, 最新, 搜索]", () => {
    expect(BILIBILI_GAMES.map((item) => item.id)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "白银之城",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "cosplay"
    ]);
    expect(BILIBILI_GAMES.map((item) => item.name)).toEqual([
      "原神",
      "绝区零",
      "星穹铁道",
      "鸣潮",
      "终末地",
      "白银之城",
      "异环",
      "蔚蓝档案",
      "明日方舟",
      "Cosplay 综合"
    ]);
    for (const item of BILIBILI_GAMES) {
      expect(item.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(item.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }
    // 别名与 X 源同一份
    expect(game("原神").aliases).toContain("genshin");
    expect(game("白银之城").aliases).toContain("silverpalace");
    expect(game("cosplay").aliases).toEqual(["cosplay", "Cosplay 综合", "综合"]);
  });

  it("注册顺序为 miyoushe/skland/kuro/qq/weibo/bilibili/hoyolab/x（共 8 个 provider）", () => {
    const ids = createProviders({ stringCache: new MemoryStringCache() }).map((provider) => provider.id);
    expect(ids).toEqual(["miyoushe", "skland", "kuro", "qq", "weibo", "bilibili", "hoyolab", "x"]);
    expect(ids).toHaveLength(8);
  });
});

// ---------------------------------------------------------------------------
// 游客凭证与搜索请求
// ---------------------------------------------------------------------------

describe("Bilibili 游客凭证与搜索请求", () => {
  it("finger/spi 取 b_3/b_4 拼 Cookie；搜索带桌面 UA、Referer、Accept 与 Cookie", async () => {
    const { calls, ctx } = fixtureContext({ results: [article(0)] });
    await newProvider().fetchFeed(ctx, query(game("原神")));

    const spi = spiCalls(calls)[0]!;
    const spiUrl = new URL(spi.url);
    expect(spiUrl.origin).toBe("https://api.bilibili.com");
    expect(spi.method).toBe("GET");
    expect(spi.headers["user-agent"]).toContain("Chrome/");
    expect(spi.headers["referer"]).toBe("https://search.bilibili.com/");
    expect(spi.headers["cookie"]).toBeUndefined();

    const search = searchCalls(calls)[0]!;
    const searchUrl = new URL(search.url);
    expect(searchUrl.searchParams.get("search_type")).toBe("article");
    expect(searchUrl.searchParams.get("keyword")).toBe("#cosplay #原神");
    expect(searchUrl.searchParams.get("page")).toBe("1");
    expect(searchUrl.searchParams.get("order")).toBe("click");
    expect(search.headers["referer"]).toBe("https://search.bilibili.com/");
    expect(search.headers["accept"]).toBe("application/json");
    expect(search.headers["cookie"]).toBe("buvid3=B3-GUEST-1; buvid4=B4-GUEST-1; b_nut=" + String(NOW_SECONDS));
  });

  it("凭证进 store 缓存（bilibili:guest，6h）：第二次 feed 不再请求 finger/spi", async () => {
    const { calls, ctx } = fixtureContext({ results: [article(0)] });
    const store = new MemoryStringCache();
    const provider = new BilibiliProvider({ store });
    await provider.fetchFeed(ctx, query(game("原神")));
    await provider.fetchFeed(ctx, query(game("原神")));
    expect(spiCalls(calls)).toHaveLength(1);
    expect(await store.get(BILIBILI_GUEST_CACHE_KEY)).toBe("buvid3=B3-GUEST-1; buvid4=B4-GUEST-1");
  });

  it("不传 store 时每次现取凭证", async () => {
    const results = Array.from({ length: 8 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({ results, extra: { numPages: 2 } });
    const provider = new BilibiliProvider();
    await provider.fetchFeed(ctx, query(game("原神")));
    await provider.fetchFeed(ctx, query(game("原神")));
    // 每次 feed 只打 1 次搜索；无 store 时每次搜索都现取一次凭证
    expect(searchCalls(calls)).toHaveLength(2);
    expect(spiCalls(calls)).toHaveLength(2);
  });

  it("搜索 code=-352（风控）时清缓存重铸凭证并重试一次", async () => {
    const results = Array.from({ length: 8 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({
      results,
      extra: { numPages: 2 },
      search: (_url, seq) => (seq === 1 ? jsonResponse({ code: -352, message: "风控校验失败" }) : undefined)
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(8);
    expect(spiCalls(calls)).toHaveLength(2);
    expect(searchCalls(calls)).toHaveLength(2);
    const cookies = searchCalls(calls).map((call) => call.headers["cookie"] ?? "");
    expect(cookies[0]).toContain("B3-GUEST-1");
    expect(cookies[1]).toContain("B3-GUEST-2");
  });

  it("重试后仍风控（-509）抛 UpstreamError", async () => {
    const { calls, ctx } = fixtureContext({
      search: () => jsonResponse({ code: -509, message: "请求过于频繁" })
    });
    const error = await newProvider()
      .fetchFeed(ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(searchCalls(calls)).toHaveLength(2);
  });

  it("HTTP 非 2xx 与返回非 JSON 各重试一次后抛 UpstreamError", async () => {
    const httpError = fixtureContext({ search: () => new Response("oops", { status: 500 }) });
    const httpFailure = await newProvider()
      .fetchFeed(httpError.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(httpFailure).toBeInstanceOf(UpstreamError);
    expect(searchCalls(httpError.calls)).toHaveLength(2);

    const notJson = fixtureContext({
      search: () => new Response("<html>3318 字节跳转壳</html>", { status: 200 })
    });
    const jsonFailure = await newProvider()
      .fetchFeed(notJson.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(jsonFailure).toBeInstanceOf(UpstreamError);
    expect(searchCalls(notJson.calls)).toHaveLength(2);
  });

  it("非风控 code（如 -404）不重试，直接抛 UpstreamError", async () => {
    const { calls, ctx } = fixtureContext({ search: () => jsonResponse({ code: -404, message: "啥都木有" }) });
    const error = await newProvider()
      .fetchFeed(ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(searchCalls(calls)).toHaveLength(1);
  });

  it("finger/spi HTTP 412 时用首页 Set-Cookie 的 buvid3 兜底并继续搜索", async () => {
    const { calls, ctx } = fixtureContext({
      results: [article(0)],
      spi: () => new Response("precondition failed", { status: 412 }),
      home: () =>
        new Response("<html></html>", {
          status: 200,
          headers: { "set-cookie": "buvid3=HOME-B3; Path=/; Domain=.bilibili.com, b_nut=123; Path=/" }
        })
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    expect(searchCalls(calls)[0]!.headers["cookie"]).toContain("buvid3=HOME-B3");
  });

  it("finger/spi 与首页都失败时仍尝试无 Cookie 搜索", async () => {
    const { calls, ctx } = fixtureContext({
      results: [article(0)],
      spi: () => new Response("precondition failed", { status: 412 }),
      home: () => new Response("precondition failed", { status: 412 })
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
    expect(searchCalls(calls)[0]!.headers["cookie"]).toBeUndefined();
  });

  it("finger/spi 缺 b_3 时抛 UpstreamError（不发搜索请求）", async () => {
    const { calls, ctx } = fixtureContext({
      results: [article(0)],
      spi: () => jsonResponse({ code: 0, message: "0", data: {} })
    });
    const error = await newProvider()
      .fetchFeed(ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(searchCalls(calls)).toHaveLength(0);
  });

  it("order 映射：hot=click、latest=pubdate、search=pubdate", async () => {
    for (const [source, order] of [
      ["hot", "click"],
      ["latest", "pubdate"]
    ] as const) {
      const { calls, ctx } = fixtureContext({ results: [article(0)] });
      await newProvider().fetchFeed(ctx, query(game("原神"), source));
      const search = searchCalls(calls)[0]!;
      expect(new URL(search.url).searchParams.get("order"), source).toBe(order);
    }
    const searchFeed = fixtureContext({ results: [article(0)] });
    await newProvider().fetchFeed(searchFeed.ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    const search = searchCalls(searchFeed.calls)[0]!;
    expect(new URL(search.url).searchParams.get("order")).toBe("pubdate");
    expect(new URL(search.url).searchParams.get("keyword")).toBe("胡桃 cosplay 原神");
  });
});

// ---------------------------------------------------------------------------
// 过滤
// ---------------------------------------------------------------------------

describe("Bilibili fetchFeed 过滤", () => {
  it("跳过非 article 条目（只搜 article）", async () => {
    const { ctx } = fixtureContext({ results: [article(0, { type: "video" }), article(1)] });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).toEqual([cv(1)]);
  });

  it("预筛选用 title + desc + #话题#：不含 cos 或分区别名的一律跳过", async () => {
    const { ctx } = fixtureContext({
      results: [
        article(0, { title: "今日份日常", desc: "没有关键词" }),
        article(1, { title: "cosplay 日常", desc: "只有 cos 没有游戏名" }),
        article(2)
      ]
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).toEqual([cv(2)]);
  });

  it("cosplay 综合分区：命中任一游戏别名即排除（判定只看搜索 title / desc）", async () => {
    const { ctx } = fixtureContext({
      results: [
        article(0),
        article(1, { title: "<em>cosplay</em> 图集", desc: "cosplay 出图 #cosplay# [图片]" })
      ]
    });
    const page = await newProvider().fetchFeed(ctx, query(game("cosplay")));
    expect(page.posts.map((post) => post.post_id)).toEqual([cv(1)]);
  });

  it("详情与封面都无图片时跳过该条", async () => {
    const { ctx } = fixtureContext({
      results: [article(0, { image_urls: [] }), article(1)],
      page: (index) =>
        index === 0
          ? articlePage(
              opusItem(0, {
                modules: [{ module_type: "MODULE_TYPE_TITLE", module_title: { text: "原神 cosplay 图集 0" } }]
              })
            )
          : articlePage(opusItem(index))
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).toEqual([cv(1)]);
  });

  it("重复 post_id 只保留一条", async () => {
    const { ctx } = fixtureContext({ results: [article(0), article(0)] });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(1);
  });

  it("详情拿不到时降级：用搜索封面 / desc / 标题 / 作者构造，不抛错", async () => {
    const results = Array.from({ length: 8 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({
      results,
      extra: { numPages: 2 },
      page: () => new Response("not found", { status: 404 })
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(8);
    const post = page.posts[0]!;
    expect(post.post_id).toBe(cv(0));
    expect(post.title).toBe("原神 cosplay 图集 0");
    expect(post.author).toBe("Cos 玩家");
    expect(post.created_at).toBe(NOW_SECONDS);
    expect(post.cover).toBe("https://i0.hdslb.com/bfs/new_dyn/cover0.jpg");
    expect(post.images).toEqual([{ url: "https://i0.hdslb.com/bfs/new_dyn/cover0.jpg", width: null, height: null }]);
    expect(post.text).toBe("原神 cosplay 出图 #原神# #cosplay# [图片]");
    expect(post.tags).toEqual(["原神", "cosplay"]);
    expect(post.post_type).toBe(0);
    expect(post.video).toBeNull();
    // 降级链：页面 404 -> 无 opus id -> viewinfo 兜底也失败
    expect(pageCalls(calls)).toHaveLength(8);
    expect(calls.some((call) => new URL(call.url).pathname === VIEWINFO_PATH)).toBe(true);
  });

  it("state 解析失败时用最终 URL 的 opus id 调 opus/detail API 兜底", async () => {
    const { calls, ctx } = fixtureContext({
      results: [article(0)],
      page: (index) =>
        htmlResponse(
          '<html><head><link rel="canonical" href="https://www.bilibili.com/opus/' + opusId(index) + '"></head><body></body></html>',
          "https://www.bilibili.com/opus/" + opusId(index) + "?from=search"
        ),
      opus: () => jsonResponse({ code: 0, message: "0", data: { item: opusItem(0) } })
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const opusCall = calls.find((call) => new URL(call.url).pathname === OPUS_DETAIL_PATH)!;
    const opusUrl = new URL(opusCall.url);
    expect(opusUrl.searchParams.get("id")).toBe(opusId(0));
    expect(opusUrl.searchParams.get("timezone_offset")).toBe("-480");
    expect(opusCall.headers["referer"]).toBe("https://www.bilibili.com/");
    expect(page.posts[0]!.text).toContain("原神 cosplay 出图 第一段");
    expect(page.posts[0]!.images).toHaveLength(2);
  });

  it("页面与 opus API 都不可用时退到 article/viewinfo（封面级）", async () => {
    const { ctx } = fixtureContext({
      results: [article(0)],
      page: () => new Response("not found", { status: 404 }),
      viewinfo: (id) =>
        jsonResponse({
          code: 0,
          data: {
            id: Number(id),
            title: "原神 cosplay 图集 0",
            author_name: "Cos 玩家",
            mid: 1234567890,
            image_urls: ["https://i0.hdslb.com/bfs/new_dyn/v0.jpg"],
            stats: { view: 1200, like: 88, reply: 6 }
          }
        })
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts[0]!;
    expect(post.images).toEqual([{ url: "https://i0.hdslb.com/bfs/new_dyn/v0.jpg", width: null, height: null }]);
    expect(post.author).toBe("Cos 玩家");
    // 无正文时 text 用 desc 降级
    expect(post.text).toBe("原神 cosplay 出图 #原神# #cosplay# [图片]");
    expect(post.created_at).toBe(NOW_SECONDS);
  });
});

// ---------------------------------------------------------------------------
// 映射
// ---------------------------------------------------------------------------

describe("Bilibili fetchFeed 映射", () => {
  it("feed 帖子：post_id=cv id、post_url=/read/cv<id>、images 来自详情、post_type=0、video=null", async () => {
    const { ctx } = fixtureContext({ results: [article(0)] });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]).toEqual({
      post_id: cv(0),
      provider: "bilibili",
      post_url: bilibiliPostUrl(cv(0)),
      title: "原神 cosplay 图集 0",
      author: "Cos 玩家",
      created_at: NOW_SECONDS,
      cover: "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg",
      images: [
        { url: "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg", width: 1080, height: 1440 },
        { url: "https://i2.hdslb.com/bfs/new_dyn/p0b.jpg", width: 1080, height: 1920 }
      ],
      image_count: 2,
      post_type: 0,
      video: null,
      tags: ["原神", "cosplay"],
      text: "原神 cosplay 出图 第一段\n第二段 #原神# #cosplay#",
      // v1.8：作者档案（uid = mid、头像取 opus module_author.face）
      author_info: {
        uid: "1234567890",
        nickname: "Cos 玩家",
        avatar: "https://i0.hdslb.com/bfs/face/a.jpg"
      }
    });
    expect(bilibiliPostUrl(cv(0))).toBe("https://www.bilibili.com/read/cv" + cv(0));
  });

  it("标题清洗：去 <em> 高亮、解 HTML 实体、去 \" - 哔哩哔哩\" 后缀", () => {
    expect(cleanBilibiliTitle('<em class="keyword">原神</em> cosplay &amp; 出图')).toBe("原神 cosplay & 出图");
    expect(cleanBilibiliTitle("原神 cosplay 图集 - 哔哩哔哩")).toBe("原神 cosplay 图集");
    expect(cleanBilibiliTitle("原神&#39;s cosplay")).toBe("原神's cosplay");
    expect(cleanBilibiliTitle("   ")).toBe("");
  });

  it("pickBilibiliTitle：clean title 优先，空则正文第一行，再空则 @author，截断 80 码点", () => {
    expect(pickBilibiliTitle(" 原神 cosplay ", "正文", "作者")).toBe("原神 cosplay");
    expect(pickBilibiliTitle("", "\n第一行\n第二行", "作者")).toBe("第一行");
    expect(pickBilibiliTitle("", "   ", "作者")).toBe("@作者");
    expect(pickBilibiliTitle("", "", "")).toBe("");
    expect([...pickBilibiliTitle("原".repeat(100), "", "")]).toHaveLength(80);
  });

  it("图片地址归一化：// 与 http:// 统一成 https，非 *.hdslb.com 丢弃", () => {
    expect(normalizeBilibiliImageUrl("//i0.hdslb.com/bfs/a.jpg")).toBe("https://i0.hdslb.com/bfs/a.jpg");
    expect(normalizeBilibiliImageUrl("http://i3.hdslb.com/bfs/a.jpg")).toBe("https://i3.hdslb.com/bfs/a.jpg");
    expect(normalizeBilibiliImageUrl("https://i2.hdslb.com/bfs/a.jpg")).toBe("https://i2.hdslb.com/bfs/a.jpg");
    expect(normalizeBilibiliImageUrl("https://evil.example.com/a.jpg")).toBe("");
    expect(normalizeBilibiliImageUrl("https://hdslb.com.evil.com/a.jpg")).toBe("");
    expect(normalizeBilibiliImageUrl("ftp://i0.hdslb.com/a.jpg")).toBe("");
    expect(normalizeBilibiliImageUrl("")).toBe("");
    expect(isHdslbImageUrl("https://i0.hdslb.com/a.jpg")).toBe(true);
    expect(isHdslbImageUrl("http://i0.hdslb.com/a.jpg")).toBe(false);
  });

  it("#话题# 提取：去尾部 [超话]、去空、去重保序（与微博一致）", () => {
    expect(extractBilibiliTopics("原神 cosplay #原神# #cosplay[超话]# # #原神#")).toEqual(["原神", "cosplay"]);
    expect(extractBilibiliTopics("没有话题标签")).toEqual([]);
    expect(extractBilibiliTopics("")).toEqual([]);
  });

  it("extractInitialState：括号配对取 JSON，容忍字符串里的花括号与 undefined", () => {
    const html =
      '<script>window.__INITIAL_STATE__={"detail":{"title":"a } b","text":"c { d"},"flag":undefined};window.__x__={};</script>';
    const state = extractInitialState(html);
    expect(state).not.toBeNull();
    const detail = state!.detail as Record<string, unknown>;
    expect(detail.title).toBe("a } b");
    expect(detail.text).toBe("c { d");
    expect(extractInitialState("<html></html>")).toBeNull();
  });

  it("parseOpusArticle：按段落顺序收集文本与图片，统计与 tags", () => {
    const parsed = parseOpusArticle(opusItem(0), cv(0))!;
    expect(parsed.cv_id).toBe(cv(0));
    expect(parsed.opus_id).toBe(opusId(0));
    expect(parsed.title).toBe("原神 cosplay 图集 0");
    expect(parsed.author).toBe("Cos 玩家");
    expect(parsed.mid).toBe("1234567890");
    expect(parsed.created_at).toBe(NOW_SECONDS);
    expect(parsed.text).toBe("原神 cosplay 出图 第一段\n第二段 #原神# #cosplay#");
    expect(parsed.images.map((image) => image.url)).toEqual([
      "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg",
      "https://i2.hdslb.com/bfs/new_dyn/p0b.jpg"
    ]);
    expect(parsed.cover?.url).toBe("https://i0.hdslb.com/bfs/new_dyn/cover0.jpg");
    expect(parsed.stats).toEqual({ likes: 88, comments: 6, views: 0 });
    expect(parsed.tags).toEqual(["原神", "cosplay"]);
  });

  it("parseOpusArticle：无 MODULE_TYPE_TOP 用正文首图作 cover；无 TITLE 模块回退 basic.title", () => {
    const modules = (opusItem(1).modules as Record<string, unknown>[]).filter(
      (module) => module.module_type !== "MODULE_TYPE_TOP" && module.module_type !== "MODULE_TYPE_TITLE"
    );
    const parsed = parseOpusArticle(opusItem(1, { modules }), cv(1))!;
    expect(parsed.title).toBe("原神 cosplay 图集 1");
    expect(parsed.cover?.url).toBe("https://i1.hdslb.com/bfs/new_dyn/p1a.jpg");
  });
});

// ---------------------------------------------------------------------------
// 详情（/api/posts）
// ---------------------------------------------------------------------------

describe("Bilibili fetchPost", () => {
  it("搜索已带多图时跳过详情页，并缓存搜索级详情供 fetchPost 使用", async () => {
    const results = Array.from({ length: 8 }, (_, index) =>
      article(index, {
        image_urls: [
          `//i0.hdslb.com/bfs/new_dyn/a${index}.jpg`,
          `//i1.hdslb.com/bfs/new_dyn/b${index}.jpg`
        ]
      })
    );
    const { calls, ctx } = fixtureContext({ results });
    const store = new MemoryStringCache();
    const provider = new BilibiliProvider({ store });
    const page = await provider.fetchFeed(ctx, query(game("原神")));
    expect(page.posts).toHaveLength(8);
    expect(page.posts[0]!.images).toHaveLength(2);
    expect(pageCalls(calls)).toHaveLength(0);
    const detail = await provider.fetchPost(ctx, cv(0));
    expect(detail?.images).toHaveLength(2);
    expect(pageCalls(calls)).toHaveLength(0);
  });
  it("数字 cv id 走 cv 页面 state：正文块 / 图片 / 统计 / tags 正确", async () => {
    const { calls, ctx } = fixtureContext();
    const detail = await newProvider().fetchPost(ctx, cv(0));
    expect(detail).toEqual({
      post_id: cv(0),
      provider: "bilibili",
      post_url: bilibiliPostUrl(cv(0)),
      title: "原神 cosplay 图集 0",
      author: "Cos 玩家",
      created_at: NOW_SECONDS,
      content: [
        { type: "text", text: "原神 cosplay 出图 第一段\n第二段 #原神# #cosplay#" },
        { type: "image", url: "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg", width: 1080, height: 1440 },
        { type: "image", url: "https://i2.hdslb.com/bfs/new_dyn/p0b.jpg", width: 1080, height: 1920 }
      ],
      images: [
        { url: "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg", width: 1080, height: 1440 },
        { url: "https://i2.hdslb.com/bfs/new_dyn/p0b.jpg", width: 1080, height: 1920 }
      ],
      stats: { likes: 88, comments: 6, views: 0 },
      video: null,
      tags: ["原神", "cosplay"],
      // v1.8：作者档案（uid = mid、头像取 opus module_author.face）
      author_info: {
        uid: "1234567890",
        nickname: "Cos 玩家",
        avatar: "https://i0.hdslb.com/bfs/face/a.jpg"
      }
    });
    const page = pageCalls(calls)[0]!;
    const pageUrl = new URL(page.url);
    expect(pageUrl.origin).toBe("https://www.bilibili.com");
    expect(pageUrl.pathname).toBe("/read/cv" + cv(0) + "/");
    expect(pageUrl.searchParams.get("from")).toBe("search");
    expect(page.headers["referer"]).toBe("https://search.bilibili.com/");
    expect(page.headers["user-agent"]).toContain("Chrome/");
    // 详情不需要游客 Cookie
    expect(spiCalls(calls)).toHaveLength(0);
  });

  it("页面与 API 都失败时用搜索 cv<id> 反查专栏", async () => {
    const { calls, ctx } = fixtureContext({
      results: [article(0)],
      page: () => new Response("not found", { status: 404 })
    });
    const detail = await newProvider().fetchPost(ctx, cv(0));
    expect(detail?.post_id).toBe(cv(0));
    expect(detail?.images).toEqual([
      { url: "https://i0.hdslb.com/bfs/new_dyn/cover0.jpg", width: null, height: null }
    ]);
    const searches = searchCalls(calls);
    expect(searches).toHaveLength(1);
    const last = new URL(searches[0]!.url);
    expect(last.searchParams.get("keyword")).toBe("cv" + cv(0));
    expect(last.searchParams.get("order")).toBe("totalrank");
  });

  it("非数字 ID 抛 UpstreamError 且不发请求", async () => {
    const { calls, ctx } = fixtureContext();
    const error = await newProvider().fetchPost(ctx, "cv123").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("页面与 API 都拿不到详情时返回 null（路由 404）", async () => {
    const { ctx } = fixtureContext({ page: () => new Response("not found", { status: 404 }) });
    expect(await newProvider().fetchPost(ctx, cv(0))).toBeNull();
  });

  it("详情 JSON 进 store 缓存（bilibili:detail:<cv>），第二次不再请求上游", async () => {
    const { calls, ctx } = fixtureContext();
    const store = new MemoryStringCache();
    const provider = new BilibiliProvider({ store });
    await provider.fetchPost(ctx, cv(0));
    expect(pageCalls(calls)).toHaveLength(1);
    expect(await store.get(bilibiliDetailCacheKey(cv(0)))).toBeTruthy();
    const again = await provider.fetchPost(ctx, cv(0));
    expect(again?.post_id).toBe(cv(0));
    expect(again?.title).toBe("原神 cosplay 图集 0");
    expect(pageCalls(calls)).toHaveLength(1);
  });

  it("页面 state 缺失时用最终 URL 的 opus id 调 opus/detail 兜底", async () => {
    const { calls, ctx } = fixtureContext({
      page: (index) =>
        htmlResponse(
          '<html><head><link rel="canonical" href="https://www.bilibili.com/opus/' + opusId(index) + '"></head><body></body></html>',
          "https://www.bilibili.com/opus/" + opusId(index) + "?from=search"
        ),
      opus: () => jsonResponse({ code: 0, message: "0", data: { item: opusItem(0) } })
    });
    const detail = await newProvider().fetchPost(ctx, cv(0));
    expect(detail?.title).toBe("原神 cosplay 图集 0");
    expect(detail?.images).toHaveLength(2);
    const opusCall = calls.find((call) => new URL(call.url).pathname === OPUS_DETAIL_PATH)!;
    expect(new URL(opusCall.url).searchParams.get("id")).toBe(opusId(0));
  });

  it("页面与 opus API 都不可用时退到 article/viewinfo 构造封面级详情", async () => {
    const { calls, ctx } = fixtureContext({
      page: () => new Response("not found", { status: 404 }),
      viewinfo: (id) =>
        jsonResponse({
          code: 0,
          data: {
            id: Number(id),
            title: "原神 cosplay 图集 0",
            author_name: "Cos 玩家",
            mid: 1234567890,
            image_urls: ["https://i0.hdslb.com/bfs/new_dyn/v0.jpg"],
            origin_image_urls: ["https://i0.hdslb.com/bfs/new_dyn/v0.jpg"],
            ctime: NOW_SECONDS,
            stats: { view: 1200, like: 88, reply: 6 }
          }
        })
    });
    const detail = await newProvider().fetchPost(ctx, cv(0));
    expect(detail).toMatchObject({
      post_id: cv(0),
      provider: "bilibili",
      title: "原神 cosplay 图集 0",
      author: "Cos 玩家",
      created_at: NOW_SECONDS,
      stats: { likes: 88, comments: 6, views: 1200 }
    });
    expect(detail?.images).toEqual([{ url: "https://i0.hdslb.com/bfs/new_dyn/v0.jpg", width: null, height: null }]);
    expect(detail?.content).toEqual([
      { type: "image", url: "https://i0.hdslb.com/bfs/new_dyn/v0.jpg", width: null, height: null }
    ]);
    expect(calls.some((call) => new URL(call.url).pathname === VIEWINFO_PATH)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 分页
// ---------------------------------------------------------------------------

describe("Bilibili fetchFeed 分页与游标", () => {
  it("凑够 8 条立即停：只打 1 次搜索，next_cursor 指向同页剩余 offset", async () => {
    const results = Array.from({ length: 20 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({ results, extra: { numPages: 1 } });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(searchCalls(calls)).toHaveLength(1);
    expect(page.posts).toHaveLength(MIN_PAGE_POSTS);
    expect(page.next_cursor).toBe("0|1|8");
    expect(page.has_more).toBe(true);
    // 只对通过预筛选的 8 条取详情
    expect(pageCalls(calls)).toHaveLength(8);
  });

  it("同页 offset 续传：从 offset 开始处理，搜索仍请求同一页", async () => {
    const results = Array.from({ length: 20 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({ results, extra: { numPages: 1 } });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "0|1|8" }));
    const search = searchCalls(calls)[0]!;
    expect(new URL(search.url).searchParams.get("page")).toBe("1");
    expect(page.posts.map((post) => post.post_id)).toEqual(
      Array.from({ length: 8 }, (_, index) => cv(index + 8))
    );
    expect(page.next_cursor).toBe("0|1|16");
  });

  it("不足 8 条继续翻下一页（page 递增），凑够即停", async () => {
    const { calls, ctx } = fixtureContext({
      search: (url) => {
        if (url.searchParams.get("page") === "1") {
          return jsonResponse(searchBody([article(0), article(1), article(2)], { numPages: 3 }));
        }
        return jsonResponse(searchBody(Array.from({ length: 8 }, (_, index) => article(10 + index)), { numPages: 3 }));
      }
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const searches = searchCalls(calls);
    expect(searches).toHaveLength(2);
    expect(searches.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);
    // 第 2 页处理到第 5 条时凑够 8 条即停：next_cursor 指向同页剩余 offset
    expect(page.posts).toHaveLength(MIN_PAGE_POSTS);
    expect(page.next_cursor).toBe("0|2|5");
  });

  it("当前 query 页耗尽（无下一页）时切下一个 query（{i+1}|1|0）", async () => {
    const pool = X_QUERY_POOLS["原神"]!;
    const { calls, ctx } = fixtureContext({
      search: (url) => {
        const keyword = url.searchParams.get("keyword");
        if (keyword === pool[0]) return jsonResponse(searchBody([], { numPages: 1 }));
        return jsonResponse(searchBody(Array.from({ length: 8 }, (_, index) => article(index)), { numPages: 1 }));
      }
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const searches = searchCalls(calls);
    expect(searches).toHaveLength(2);
    expect(new URL(searches[0]!.url).searchParams.get("keyword")).toBe(pool[0]);
    expect(new URL(searches[1]!.url).searchParams.get("keyword")).toBe(pool[1]);
    expect(new URL(searches[1]!.url).searchParams.get("page")).toBe("1");
    expect(page.posts).toHaveLength(8);
    expect(page.next_cursor).toBe("2|1|0");
  });

  it("page=MAX_PAGE 时不再翻页而切下一个 query；词池用尽则 next_cursor=null", async () => {
    const pool = X_QUERY_POOLS["原神"]!;
    const { calls, ctx } = fixtureContext({ results: [], extra: { numPages: 50 } });
    const switched = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "hot", { cursor: `0|${MAX_PAGE}|0` })
    );
    const searches = searchCalls(calls);
    expect(searches).toHaveLength(MAX_REQUESTS_PER_FEED);
    // 第 50 页（MAX_PAGE）之后不再翻第 51 页，而是切到下一个 query 的第 1 页
    expect(searches.map((call) => new URL(call.url).searchParams.get("page"))).toEqual([
      String(MAX_PAGE),
      "1",
      "2"
    ]);
    expect(searches.map((call) => new URL(call.url).searchParams.get("keyword"))).toEqual([pool[0], pool[1], pool[1]]);
    expect(switched.next_cursor).toBe("1|3|0");
    expect(switched.posts).toEqual([]);

    // 原神词池 5 条，index 4 是最后一个：无下一页、无下一个 query -> next_cursor=null
    const exhausted = fixtureContext({ results: [], extra: { numPages: 1 } });
    const last = await newProvider().fetchFeed(
      exhausted.ctx,
      query(game("原神"), "hot", { cursor: `4|${MAX_PAGE}|0` })
    );
    expect(searchCalls(exhausted.calls)).toHaveLength(1);
    expect(last.posts).toEqual([]);
    expect(last.next_cursor).toBeNull();
    expect(last.has_more).toBe(false);
  });

  it("queryIndex 越界（>= 词池长度）返回空页且不发任何请求", async () => {
    const { calls, ctx } = fixtureContext({ results: [article(0)] });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "99|1|0" }));
    expect(calls).toHaveLength(0);
    expect(page).toEqual({ posts: [], next_cursor: null, has_more: false });
  });

  it("一次 feed 最多打 MAX_REQUESTS_PER_FEED(3) 次搜索", async () => {
    const { calls, ctx } = fixtureContext({
      search: (_url, seq) => jsonResponse(searchBody([article(seq)], { numPages: 50 }))
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(searchCalls(calls)).toHaveLength(MAX_REQUESTS_PER_FEED);
    expect(page.posts).toHaveLength(3);
    expect(page.next_cursor).toBe("0|4|0");
    expect(page.has_more).toBe(true);
  });

  it("search 源：keyword 补 cosplay + 游戏名，游标为 {page}|{offset}", async () => {
    const results = Array.from({ length: 20 }, (_, index) => article(index));
    const { calls, ctx } = fixtureContext({ results, extra: { numPages: 5 } });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    const search = searchCalls(calls)[0]!;
    expect(new URL(search.url).searchParams.get("keyword")).toBe("胡桃 cosplay 原神");
    expect(new URL(search.url).searchParams.get("order")).toBe("pubdate");
    expect(page.posts).toHaveLength(MIN_PAGE_POSTS);
    expect(page.next_cursor).toBe("1|8");

    const next = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", cursor: "1|8" })
    );
    expect(next.posts.map((post) => post.post_id)).toEqual(Array.from({ length: 8 }, (_, index) => cv(index + 8)));
    expect(next.next_cursor).toBe("1|16");
  });

  it("search 源：本页耗尽按 numPages 翻页；末页 next_cursor=null", async () => {
    const { calls, ctx } = fixtureContext({
      search: (_url, seq) =>
        seq === 1
          ? jsonResponse(searchBody([], { numPages: 2 }))
          : jsonResponse(searchBody([article(0)], { numPages: 2 }))
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    const searches = searchCalls(calls);
    expect(searches).toHaveLength(2);
    expect(searches.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(page.posts).toHaveLength(1);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("search 源：空 keyword 抛 UpstreamError 且不发请求", async () => {
    const { calls, ctx } = fixtureContext({ results: [article(0)] });
    const error = await newProvider()
      .fetchFeed(ctx, query(game("原神"), "search", { keyword: "   " }))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("不支持的 source（如 daily）抛 UpstreamError 且不发请求", async () => {
    const { calls, ctx } = fixtureContext({ results: [article(0)] });
    const error = await newProvider()
      .fetchFeed(ctx, query(game("原神"), "daily"))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("非法游标抛 UpstreamError（不发上游请求）", async () => {
    for (const bad of ["abc", "0|0|0", "0|1", "0|1|", "|1|0", "-1|1|0", "0|1|2|x"]) {
      const { calls, ctx } = fixtureContext({ results: [article(0)] });
      const error = await newProvider()
        .fetchFeed(ctx, query(game("原神"), "hot", { cursor: bad }))
        .catch((err: unknown) => err);
      expect(error, bad).toBeInstanceOf(UpstreamError);
      expect(calls, bad).toHaveLength(0);
    }
    for (const bad of ["0", "abc", "0|1|2", "0|", "|1"]) {
      const { calls, ctx } = fixtureContext({ results: [article(0)] });
      const error = await newProvider()
        .fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃", cursor: bad }))
        .catch((err: unknown) => err);
      expect(error, bad).toBeInstanceOf(UpstreamError);
      expect(calls, bad).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// 二步筛选 keywords
// ---------------------------------------------------------------------------

/** 覆盖 TITLE 模块的 opus 详情（验证 keywords 能命中详情标题）。 */
function opusItemWithTitle(index: number, title: string): Record<string, unknown> {
  const modules = (opusItem(index).modules as Record<string, unknown>[]).map((module) =>
    module.module_type === "MODULE_TYPE_TITLE"
      ? { module_type: "MODULE_TYPE_TITLE", module_title: { text: title } }
      : module
  );
  return opusItem(index, { modules });
}

describe("Bilibili 二步筛选 keywords", () => {
  it("hot / latest：query 池 query 后追加 keywords（空格连接），order 不变", async () => {
    for (const source of ["hot", "latest"] as const) {
      const results = Array.from({ length: 8 }, (_, index) =>
        article(index, { desc: "胡桃 kigurumi 出图 #原神# #cosplay#" })
      );
      const { calls, ctx } = fixtureContext({
        results,
        extra: { numPages: 2 }
      });
      const page = await newProvider().fetchFeed(
        ctx,
        query(game("原神"), source, { keywords: ["胡桃", "kigurumi"] })
      );
      const search = searchCalls(calls)[0]!;
      expect(new URL(search.url).searchParams.get("keyword"), source).toBe("#cosplay #原神 胡桃 kigurumi");
      expect(new URL(search.url).searchParams.get("order"), source).toBe(source === "hot" ? "click" : "pubdate");
      expect(page.posts).toHaveLength(8);
      expect(page.next_cursor).toBe("0|2|0");
    }
  });

  it("search + keywords：keyword 后追加 keywords 再走 buildXSearchQuery", async () => {
    const { calls, ctx } = fixtureContext({
      results: Array.from({ length: 8 }, (_, index) => article(index)),
      extra: { numPages: 3 }
    });
    const page = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", keywords: ["kigurumi"], cursor: "2|0" })
    );
    const search = searchCalls(calls)[0]!;
    expect(new URL(search.url).searchParams.get("keyword")).toBe("胡桃 kigurumi cosplay 原神");
    expect(new URL(search.url).searchParams.get("page")).toBe("2");
    expect(page.next_cursor).toBe("3|0");
  });

  it("校验只看用户 keywords（AND）：desc / tags / 详情标题任一命中，且在分页循环之后", async () => {
    const results = [
      article(0, { desc: "胡桃 kigurumi 出图 #原神# #cosplay#" }),
      article(1, { desc: "胡桃 出图 #原神# #cosplay# #kigurumi#" }),
      article(2, { desc: "只有胡桃 #原神# #cosplay#" }),
      article(3, { desc: "无关键词 #原神# #cosplay#" }),
      article(4, { desc: "无关键词 #原神# #cosplay#" })
    ];
    const { calls, ctx } = fixtureContext({
      results,
      extra: { numPages: 1 },
      page: (index) =>
        index === 4 ? articlePage(opusItemWithTitle(4, "胡桃 kigurumi cosplay 原神 图集")) : articlePage(opusItem(index))
    });
    const page = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "cosplay", keywords: ["胡桃", "kigurumi"] })
    );
    expect(searchCalls(calls)).toHaveLength(1);
    expect(new URL(searchCalls(calls)[0]!.url).searchParams.get("keyword")).toBe("cosplay 胡桃 kigurumi 原神");
    expect(page.posts.map((post) => post.post_id)).toEqual([cv(0), cv(1), cv(4)]);
  });

  it("0 命中不额外翻页：next_cursor / has_more 不变", async () => {
    const { calls, ctx } = fixtureContext({
      results: Array.from({ length: 8 }, (_, index) => article(index)),
      extra: { numPages: 2 }
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { keywords: ["不存在"] }));
    expect(searchCalls(calls)).toHaveLength(1);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBe("0|2|0");
    expect(page.has_more).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 白名单与游标校验
// ---------------------------------------------------------------------------

describe("Bilibili 媒体白名单与游标校验", () => {
  it("图片白名单：bilibili 分组允许 i0..i3.hdslb.com 与 *.hdslb.com", () => {
    expect(validateImageUrl("https://i0.hdslb.com/bfs/new_dyn/a.jpg", "bilibili").provider).toBe("bilibili");
    expect(validateImageUrl("https://i3.hdslb.com/bfs/a.png", "bilibili").provider).toBe("bilibili");
    // 不传 provider 时按 URL 命中（前端只传 url + stream=1）
    expect(validateImageUrl("https://i1.hdslb.com/bfs/new_dyn/a.jpg@640w.webp").provider).toBe("bilibili");
    expect(validateImageUrl("https://archive.hdslb.com/a.jpg").provider).toBe("bilibili");
    expect(() => validateImageUrl("https://i0.hdslb.com/a.jpg", "weibo")).toThrowError();
    expect(() => validateImageUrl("https://i0.hdslb.com/a.jpg", "miyoushe")).toThrowError();
    expect(() => validateImageUrl("https://hdslb.com.evil.com/a.jpg")).toThrowError();
    expect(() => validateImageUrl("https://evil.example.com/a.jpg", "bilibili")).toThrowError();
    expect(() => validateImageUrl("http://i0.hdslb.com/a.jpg", "bilibili")).toThrowError();
  });

  it("ensureValidCursor：hot/latest 为 {index}|{page}|{offset}，search 为 {page}|{offset}", () => {
    expect(() => ensureValidCursor("bilibili", "hot", null)).not.toThrow();
    expect(() => ensureValidCursor("bilibili", "hot", "0|1|0")).not.toThrow();
    expect(() => ensureValidCursor("bilibili", "latest", "4|20|19")).not.toThrow();
    for (const bad of ["0", "0|2", "0|0|0", "0|1|", "|1|0", "abc", "0|1|2|x", "-1|1|0"]) {
      expect(() => ensureValidCursor("bilibili", "hot", bad), bad).toThrow();
    }
    expect(() => ensureValidCursor("bilibili", "search", "1|0")).not.toThrow();
    expect(() => ensureValidCursor("bilibili", "search", "3|19")).not.toThrow();
    for (const bad of ["0", "0|0", "0|1|2", "abc", "-1|0", "1"]) {
      expect(() => ensureValidCursor("bilibili", "search", bad), bad).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// 路由集成
// ---------------------------------------------------------------------------

const ENV = {
  APP_NAME: "Cos 画廊",
  APP_VERSION: "1.0.0",
  API_VERSION: "1",
  CORS_ORIGINS: "*",
  FEED_TTL: "600",
  POST_TTL: "1800",
  META_TTL: "600",
  RATE_LIMIT_MAX: "1000",
  RATE_LIMIT_WINDOW: "60",
  UPSTREAM_TIMEOUT_MS: "5000",
  IMAGE_MAX_BYTES: "20971520"
} as unknown as Env;

/** 同时覆盖 finger/spi / 搜索 / 专栏页 / hdslb 图片的假上游。 */
function routeFetcher(options: { results?: unknown[]; extra?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  let spiSeq = 0;
  const fetcher: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({
      url: input,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: flattenHeaders(init?.headers),
      body: ""
    });
    if (url.hostname === "api.bilibili.com" && url.pathname === SPI_PATH) {
      return spiResponse((spiSeq += 1));
    }
    if (url.hostname === "api.bilibili.com" && url.pathname === SEARCH_PATH) {
      return jsonResponse(searchBody(options.results ?? [article(0)], options.extra ?? {}));
    }
    if (url.hostname === "www.bilibili.com" && url.pathname.startsWith("/read/cv")) {
      const index = cvIndexFromPath(url.pathname);
      if (index < 0) throw new Error("未预期的专栏 ID：" + url.pathname);
      return articlePage(opusItem(index));
    }
    if (url.hostname.endsWith("hdslb.com")) {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg", "Content-Length": "3" }
      });
    }
    throw new Error("未预期的上游请求：" + input);
  };
  return { fetcher, calls };
}

function buildRouteApp(fetcher: FetchLike) {
  return createApp({
    providers: createProviders({ stringCache: new MemoryStringCache() }),
    store: new MemoryCache(),
    now: () => NOW_MS,
    limiter: new TokenBucketLimiter({ limit: 1000, windowSeconds: 60 }, () => NOW_MS),
    fetcher
  });
}

describe("Bilibili 路由集成", () => {
  it("/api/feed?provider=bilibili 返回帖子、扁平图片与复合游标", async () => {
    const results = Array.from({ length: 20 }, (_, index) => article(index));
    const { fetcher } = routeFetcher({ results, extra: { numPages: 1 } });
    const app = buildRouteApp(fetcher);
    const response = await app.request(
      "/api/feed?provider=bilibili&game=" + encodeURIComponent("原神"),
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      provider: "bilibili",
      game: "原神",
      source: "hot",
      next_cursor: "0|1|8",
      has_more: true
    });
    expect(body.posts as unknown[]).toHaveLength(8);
    const images = body.images as { url: string; provider: string; post_type: number; video_id: string | null }[];
    expect(images).toHaveLength(16);
    expect(images[0]).toMatchObject({
      url: "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg",
      provider: "bilibili",
      post_type: 0,
      video_id: null
    });
  });

  it("/api/feed?provider=bilibili&source=search 走关键词搜索并返回 {page}|{offset} 游标", async () => {
    const results = Array.from({ length: 20 }, (_, index) => article(index));
    const { fetcher, calls } = routeFetcher({ results, extra: { numPages: 3 } });
    const app = buildRouteApp(fetcher);
    const response = await app.request(
      "/api/feed?provider=bilibili&source=search&keyword=" + encodeURIComponent("胡桃"),
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.next_cursor).toBe("1|8");
    const search = calls.find((call) => new URL(call.url).pathname === SEARCH_PATH)!;
    expect(new URL(search.url).searchParams.get("keyword")).toBe("胡桃 cosplay 原神");
  });

  it("/api/feed 非法游标返回 400 bad_request（bilibili）", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildRouteApp(fetcher);
    for (const [source, cursor] of [
      ["hot", "0"],
      ["hot", "0|1"],
      ["latest", "abc"],
      ["search", "0"],
      ["search", "0|1|2"]
    ]) {
      const keyword = source === "search" ? "&keyword=" + encodeURIComponent("胡桃") : "";
      const response = await app.request(
        "/api/feed?provider=bilibili&source=" + source + "&cursor=" + encodeURIComponent(cursor!) + keyword,
        undefined,
        ENV
      );
      expect(response.status, source + ":" + cursor).toBe(400);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.code).toBe("bad_request");
    }
    // 非法游标在回源之前就 400，不触发任何上游请求
    expect(calls).toHaveLength(0);
  });

  it("/api/posts/{post_id}?provider=bilibili：数字 cv id 走详情页，非数字 400", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildRouteApp(fetcher);
    const ok = await app.request("/api/posts/" + cv(0) + "?provider=bilibili", undefined, ENV);
    expect(ok.status).toBe(200);
    const detail = (await ok.json()) as Record<string, unknown>;
    expect(detail).toMatchObject({
      post_id: cv(0),
      provider: "bilibili",
      post_url: bilibiliPostUrl(cv(0)),
      title: "原神 cosplay 图集 0",
      stats: { likes: 88, comments: 6, views: 0 }
    });
    expect(calls.some((call) => new URL(call.url).hostname === "www.bilibili.com")).toBe(true);

    const bad = await app.request("/api/posts/abc?provider=bilibili", undefined, ENV);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as Record<string, unknown>).code).toBe("bad_request");
  });

  it("/api/image：bilibili 图片默认 302 回源站（无需 Referer），stream=1 走流式透传", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildRouteApp(fetcher);
    const target = "https://i0.hdslb.com/bfs/new_dyn/p0a.jpg";
    const redirected = await app.request("/api/image?url=" + encodeURIComponent(target), undefined, ENV);
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("Location")).toBe(target);
    expect(calls).toHaveLength(0);

    const streamed = await app.request(
      "/api/image?stream=1&provider=bilibili&url=" + encodeURIComponent(target),
      undefined,
      ENV
    );
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("Content-Type")).toBe("image/jpeg");
    const upstream = calls.find((call) => new URL(call.url).hostname === "i0.hdslb.com")!;
    expect(upstream.headers["referer"]).toBeUndefined();
  });

  it("/api/download：bilibili 图片走服务端 attachment 且不带 Referer", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildRouteApp(fetcher);
    const target = "https://i1.hdslb.com/bfs/new_dyn/p0a.jpg";
    const response = await app.request(
      "/api/download?url=" + encodeURIComponent(target) + "&provider=bilibili",
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain("attachment");
    expect(response.headers.get("Content-Disposition")).toContain("p0a.jpg");
    const upstream = calls.find((call) => new URL(call.url).hostname === "i1.hdslb.com")!;
    expect(upstream.headers["referer"]).toBeUndefined();
  });

  it("bilibili 图片不在 /api/video 白名单内（专栏无视频）", async () => {
    const { fetcher } = routeFetcher();
    const app = buildRouteApp(fetcher);
    const rejected = await app.request(
      "/api/video?url=" + encodeURIComponent("https://i0.hdslb.com/bfs/new_dyn/p0a.mp4"),
      undefined,
      ENV
    );
    expect(rejected.status).toBe(400);
  });
});
