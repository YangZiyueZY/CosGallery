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
import {
  MAX_PAGE,
  MAX_REQUESTS_PER_FEED,
  MIN_PAGE_POSTS,
  WEIBO_GAMES,
  WEIBO_GUEST_CACHE_KEY,
  WeiboProvider,
  extractWeiboTopics,
  isSinaImageUrl,
  parseCreatedAt,
  postUrlOf,
  readImages,
  readVideo,
  statusId,
  stripHtml,
  videoUrlOf,
  weiboContent,
  weiboText,
  weiboTitle
} from "../src/providers/weibo";

const NOW_MS = 1796634034000;
const MID_BASE = 5380030777001000;
/** 样例 created_at = "Fri Jan 01 10:00:58 +0800 2027" 的秒级时间戳。 */
const CREATED_AT_SECONDS = Date.UTC(2027, 0, 1, 2, 0, 58) / 1000;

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

/** 游客凭证 JSONP 响应（实测形状）。 */
function guestResponse(seq: number): Response {
  const text =
    'window.visitor_gray_callback && visitor_gray_callback({"retcode":20000000,"msg":"succ","data":{"sub":"_2AkMguest' +
    String(seq) +
    '","subp":"0033WrS' +
    String(seq) +
    '","next":"cross_domain","alt":"","tid":"01AeGh"}});';
  return new Response(text, { status: 200, headers: { "Content-Type": "text/javascript" } });
}

/** PC /ajax/statuses/search 的实测响应形状。 */
function searchBody(statuses: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: 1, statuses, total_number: statuses.length * 10, ...extra };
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

const GUEST_HOST = "visitor.passport.weibo.cn";
const SEARCH_PATH = "/ajax/statuses/search";
const SHOW_PATH = "/ajax/statuses/show";

/** 固定返回同一页搜索结果（每次调用都会现铸一次游客 Cookie 时也成立）。 */
function feedContext(statuses: unknown[], extra: Record<string, unknown> = {}) {
  let guestSeq = 0;
  return makeContext((url) => {
    if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
    if (url.hostname === "weibo.com" && url.pathname === SEARCH_PATH) return jsonResponse(searchBody(statuses, extra));
    throw new Error("未预期的上游请求：" + url.toString());
  });
}

function detailContext(body: unknown, status = 200) {
  let guestSeq = 0;
  return makeContext((url) => {
    if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
    if (url.hostname === "weibo.com" && url.pathname === SHOW_PATH) return jsonResponse(body, status);
    throw new Error("未预期的上游请求：" + url.toString());
  });
}

function query(game: GameDescriptor, source = "hot", extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game, source, keyword: "", cursor: null, ...extra };
}

const game = (id: string): GameDescriptor => WEIBO_GAMES.find((item) => item.id === id)!;
const newProvider = () => new WeiboProvider({ store: new MemoryStringCache() });

function mid(index: number): string {
  return String(MID_BASE + index);
}

function picId(index: number, suffix = "a"): string {
  return "005Pmttsgy1ikhv79" + String(index).padStart(4, "0") + suffix;
}

/** pic_infos[pid]：largest 为原图，其余为降级规格。 */
function picInfo(pid: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    thumbnail: { url: "https://wx1.sinaimg.cn/thumbnail/" + pid + ".jpg", width: 100, height: 140 },
    original: { url: "https://wx2.sinaimg.cn/original/" + pid + ".jpg", width: 600, height: 800 },
    large: { url: "https://wx3.sinaimg.cn/large/" + pid + ".jpg", width: 1024, height: 1365 },
    mw2000: { url: "https://wx4.sinaimg.cn/mw2000/" + pid + ".jpg", width: 900, height: 1200 },
    largest: { url: "https://wx1.sinaimg.cn/large/" + pid + ".jpg", width: 1200, height: 1600 },
    ...overrides
  };
}

/** PC 搜索/详情里的 status 实测形状。 */
function status(index = 0, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const pid = picId(index);
  return {
    id: MID_BASE + index,
    idstr: mid(index),
    mid: mid(index),
    mblogid: "RyBUSs7" + String(index).padStart(2, "0"),
    created_at: "Fri Jan 01 10:00:58 +0800 2027",
    text_raw: "原神 cosplay 出图 #原神# #cosplay#",
    user: { id: 1234567890, screen_name: "Cos 玩家" },
    pic_ids: [pid],
    pic_infos: { [pid]: picInfo(pid) },
    topic_struct: [{ topic_title: "原神" }],
    attitudes_count: 2150,
    comments_count: 3,
    reposts_count: 5,
    isAd: 0,
    ...overrides
  };
}

function statusPage(count: number, overrides: Record<string, unknown> = {}): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = [];
  for (let index = 0; index < count; index += 1) list.push(status(index, overrides));
  return list;
}

/** 视频帖：page_info.type == "video" + media_info（PC 侧可能是 http:// 直链）。 */
function videoPageInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "video",
    object_type: "video",
    object_id: "1034:4980000000000001",
    page_pic: { url: "https://wx4.sinaimg.cn/orj480/006THKAHly1ikd53c2uqdj30u01hcq74.jpg", width: "1080", height: "1920" },
    media_info: {
      mp4_hd_url: "http://f.video.weibocdn.com/o0/abc.mp4?Expires=1",
      stream_url_hd: "https://f.video.weibocdn.com/o0/hd.mp4",
      stream_url: "https://f.video.weibocdn.com/o0/sd.mp4",
      mp4_sd_url: "https://f.video.weibocdn.com/o0/sd2.mp4",
      duration: 61,
      media_id: "4980000000000001"
    },
    ...overrides
  };
}

function videoStatus(index = 0, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return status(index, { pic_ids: [], pic_infos: {}, page_info: videoPageInfo(), ...overrides });
}

beforeEach(() => {
  sharedHealth().reset();
});

describe("Weibo provider 配置与 meta", () => {
  it("id / name / imageHosts / games 符合设计", () => {
    const provider = newProvider();
    expect(provider.id).toBe("weibo");
    expect(provider.name).toBe("微博");
    expect(provider.imageHosts).toEqual(["*.sinaimg.cn"]);
    expect(provider.games).toBe(WEIBO_GAMES);
  });

  it("10 个分区与 X 源一致（9 款游戏 + cosplay 综合在末尾），每个分区固定 [热门, 最新, 搜索]", () => {
    expect(WEIBO_GAMES.map((item) => item.id)).toEqual([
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
    expect(WEIBO_GAMES.map((item) => item.name)).toEqual([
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
    for (const item of WEIBO_GAMES) {
      expect(item.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(item.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }
    // 别名为 X 源同一份（拉丁别名 / 中日文别名都在）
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
// 游客 Cookie
// ---------------------------------------------------------------------------

describe("Weibo 游客 Cookie 铸造与缓存", () => {
  it("POST genvisitor2：表单字段、移动 UA、Origin/Referer，响应 JSONP 里取 sub/subp 拼 Cookie", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    const store = new MemoryStringCache();
    await new WeiboProvider({ store }).fetchFeed(ctx, query(game("原神")));

    const mint = calls[0]!;
    const url = new URL(mint.url);
    expect(url.origin).toBe("https://visitor.passport.weibo.cn");
    expect(url.pathname).toBe("/visitor/genvisitor2");
    expect(mint.method).toBe("POST");
    expect(mint.headers["content-type"]).toBe("application/x-www-form-urlencoded; charset=UTF-8");
    expect(mint.headers["origin"]).toBe("https://visitor.passport.weibo.cn");
    expect(mint.headers["referer"]).toBe(
      "https://visitor.passport.weibo.cn/visitor/visitor?entry=sinawap&a=enter&url=https%3A%2F%2Fm.weibo.cn%2F"
    );
    expect(mint.headers["user-agent"]).toContain("iPhone");
    expect(mint.headers["user-agent"]).toContain("Safari");

    const form = new URLSearchParams(mint.body);
    expect(form.get("cb")).toBe("visitor_gray_callback");
    expect(form.get("ver")).toBe("20250916");
    expect(form.get("from")).toBe("weibo");
    expect(form.get("webdriver")).toBe("false");
    expect(form.get("tid")).toBe("");
    expect(form.get("return_url")).toBe("https://m.weibo.cn/");
    expect(form.get("request_id")).toBe(String(NOW_MS));
    expect(form.get("rid")).toBe(String(NOW_MS));

    // 搜索请求带拼好的游客 Cookie
    expect(calls[1]!.headers["cookie"]).toBe("SUB=_2AkMguest1; SUBP=0033WrS1");
    // 缓存 6 小时
    expect(await store.get(WEIBO_GUEST_CACHE_KEY)).toBe("SUB=_2AkMguest1; SUBP=0033WrS1");
  });

  it("同一 store 复用缓存：第二次 feed 不再重铸", async () => {
    const store = new MemoryStringCache();
    const provider = new WeiboProvider({ store });
    const first = feedContext(statusPage(8));
    await provider.fetchFeed(first.ctx, query(game("原神")));
    expect(first.calls.filter((call) => new URL(call.url).hostname === GUEST_HOST)).toHaveLength(1);

    const second = feedContext(statusPage(8));
    await provider.fetchFeed(second.ctx, query(game("原神")));
    expect(second.calls.filter((call) => new URL(call.url).hostname === GUEST_HOST)).toHaveLength(0);
    expect(second.calls[0]!.headers["cookie"]).toBe("SUB=_2AkMguest1; SUBP=0033WrS1");
  });

  it("不传 store 时每次现铸（无缓存兜底）", async () => {
    const provider = new WeiboProvider();
    const first = feedContext(statusPage(8));
    await provider.fetchFeed(first.ctx, query(game("原神")));
    const second = feedContext(statusPage(8));
    await provider.fetchFeed(second.ctx, query(game("原神")));
    expect(first.calls.filter((call) => new URL(call.url).hostname === GUEST_HOST)).toHaveLength(1);
    expect(second.calls.filter((call) => new URL(call.url).hostname === GUEST_HOST)).toHaveLength(1);
  });

  it("ok=-100 时清缓存重铸并重试一次，第二次成功即返回", async () => {
    const store = new MemoryStringCache();
    let guestSeq = 0;
    let searchSeq = 0;
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
      if (url.pathname === SEARCH_PATH) {
        searchSeq += 1;
        if (searchSeq === 1) return jsonResponse({ ok: -100, url: "https://passport.weibo.com/sso/signin" });
        return jsonResponse(searchBody(statusPage(8)));
      }
      throw new Error("未预期的上游请求：" + url.toString());
    });

    const page = await new WeiboProvider({ store }).fetchFeed(ctx, query(game("原神")));
    expect(guestSeq).toBe(2);
    expect(searchSeq).toBe(2);
    expect(page.posts).toHaveLength(8);
    const cookies = calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH).map((call) => call.headers["cookie"]);
    expect(cookies[0]).toBe("SUB=_2AkMguest1; SUBP=0033WrS1");
    expect(cookies[1]).toBe("SUB=_2AkMguest2; SUBP=0033WrS2");
    expect(cookies[0]).not.toBe(cookies[1]);
  });

  it("重铸后仍然 ok=-100 时抛 UpstreamError（只重试一次）", async () => {
    const store = new MemoryStringCache();
    let guestSeq = 0;
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
      if (url.pathname === SEARCH_PATH) return jsonResponse({ ok: -100 });
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const error = await new WeiboProvider({ store })
      .fetchFeed(ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("-100");
    expect(guestSeq).toBe(2);
    expect(calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(2);
  });

  it("铸造失败（非 2xx / 缺 sub）抛 UpstreamError", async () => {
    const http500 = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return new Response("boom", { status: 500 });
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const first = await newProvider()
      .fetchFeed(http500.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(UpstreamError);
    expect((first as UpstreamError).detail).toContain("500");
    expect(http500.calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(0);

    const noSub = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return new Response("visitor_gray_callback({});", { status: 200 });
      throw new Error("未预期的上游请求：" + url.toString());
    });
    await expect(newProvider().fetchFeed(noSub.ctx, query(game("原神")))).rejects.toBeInstanceOf(UpstreamError);
  });
});


// ---------------------------------------------------------------------------
// 搜索请求参数
// ---------------------------------------------------------------------------

describe("Weibo fetchFeed 搜索请求", () => {
  it("hot：GET /ajax/statuses/search?q=<池首>&page=1&xsort=hot，带桌面 UA/Referer/Cookie", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));

    const search = calls[1]!;
    const url = new URL(search.url);
    expect(url.origin).toBe("https://weibo.com");
    expect(url.pathname).toBe(SEARCH_PATH);
    expect(url.searchParams.get("q")).toBe("#cosplay #原神");
    expect(url.searchParams.get("page")).toBe("1");
    expect(url.searchParams.get("xsort")).toBe("hot");
    expect(search.method).toBe("GET");
    expect(search.headers["accept"]).toBe("application/json");
    expect(search.headers["referer"]).toBe("https://weibo.com/");
    expect(search.headers["user-agent"]).toContain("Chrome");

    expect(page.posts).toHaveLength(MIN_PAGE_POSTS);
    expect(page.next_cursor).toBe("0|2");
    expect(page.has_more).toBe(true);
  });

  it("latest：不传 xsort（默认按时间），query 仍是该分区池的第一个", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    await newProvider().fetchFeed(ctx, query(game("原神"), "latest"));
    const url = new URL(calls[1]!.url);
    expect(url.searchParams.has("xsort")).toBe(false);
    expect(url.searchParams.get("q")).toBe("#cosplay #原神");
    expect(url.searchParams.get("page")).toBe("1");
  });

  it("latest 的第二页：cursor 0|2 → page=2 且仍不传 xsort", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    await newProvider().fetchFeed(ctx, query(game("原神"), "latest", { cursor: "0|2" }));
    const url = new URL(calls[1]!.url);
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.has("xsort")).toBe(false);
    expect(url.searchParams.get("q")).toBe("#cosplay #原神");
  });

  it("search：q 自动补 cosplay 与游戏名、不传 xsort、游标是页码", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", cursor: "3" })
    );
    const url = new URL(calls[1]!.url);
    expect(url.pathname).toBe(SEARCH_PATH);
    expect(url.searchParams.get("q")).toBe("胡桃 cosplay 原神");
    expect(url.searchParams.get("page")).toBe("3");
    expect(url.searchParams.has("xsort")).toBe(false);
    expect(page.next_cursor).toBe("4");
    expect(page.has_more).toBe(true);
  });

  it("search：cosplay 综合分区不补游戏名，关键词里的 # / 空格原样编码", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    await newProvider().fetchFeed(
      ctx,
      query(game("cosplay"), "search", { keyword: " #胡桃 原神 " })
    );
    expect(new URL(calls[1]!.url).searchParams.get("q")).toBe("#胡桃 原神 cosplay");
  });

  it("上游非 2xx / 非 JSON / 缺 statuses 都抛 UpstreamError", async () => {
    const http502 = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return jsonResponse({ ok: 1 }, 502);
    });
    const first = await newProvider()
      .fetchFeed(http502.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(UpstreamError);
    expect((first as UpstreamError).detail).toContain("502");

    const html = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return new Response("<html>oops</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    });
    await expect(newProvider().fetchFeed(html.ctx, query(game("原神")))).rejects.toBeInstanceOf(UpstreamError);

    const noStatuses = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return jsonResponse({ ok: 1 });
    });
    await expect(newProvider().fetchFeed(noStatuses.ctx, query(game("原神")))).rejects.toBeInstanceOf(UpstreamError);
  });

  it("不支持的来源 / 未知分区抛 UpstreamError", async () => {
    const { ctx } = feedContext(statusPage(8));
    const badSource = await newProvider()
      .fetchFeed(ctx, query(game("原神"), "daily"))
      .catch((err: unknown) => err);
    expect(badSource).toBeInstanceOf(UpstreamError);

    const unknownGame = { id: "不存在", name: "不存在", aliases: [], sources: game("原神").sources };
    const badGame = await newProvider()
      .fetchFeed(ctx, query(unknownGame))
      .catch((err: unknown) => err);
    expect(badGame).toBeInstanceOf(UpstreamError);
  });
});

// ---------------------------------------------------------------------------
// 过滤
// ---------------------------------------------------------------------------

describe("Weibo fetchFeed 过滤", () => {
  it("跳过广告帖 / 纯文字帖 / 其他游戏帖 / 重复 id，保留合规帖", async () => {
    const list = statusPage(8).concat([
      status(20, { isAd: 1 }),
      status(21, { isAd: true }),
      status(22, { pic_ids: [], pic_infos: {} }),
      status(23, { text_raw: "cosplay #崩坏3", topic_struct: [] }),
      status(24, { text_raw: "周末写真 #cosplay", topic_struct: [] }),
      status(0)
    ]);
    const { calls, ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(calls).toHaveLength(2);
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(mid));
  });

  it("cosplay 综合分区排除 9 款游戏的帖子", async () => {
    const list: Record<string, unknown>[] = [];
    for (let index = 0; index < 8; index += 1) {
      list.push(status(index, { text_raw: "cosplay 随手拍 " + String(index), topic_struct: [] }));
    }
    list.push(status(30, { text_raw: "cosplay #原神", topic_struct: [] }));
    list.push(status(31, { text_raw: "cosplay #明日方舟", topic_struct: [] }));
    list.push(status(32, { text_raw: "cosplay #白银之城", topic_struct: [] }));
    list.push(status(33, { text_raw: "cosplay #SilverPalace", topic_struct: [] }));
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("cosplay")));
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(mid));
  });

  it("分区判定用「正文 + 话题标签」：正文没写 cos 词，话题里有也算", async () => {
    const list = [
      // 正文只有「原神出图」，话题 topic_struct 里带 cosplay → 命中
      status(0, { text_raw: "原神出图", topic_struct: [{ topic_title: "cosplay" }] }),
      // 正文只有 #原神#（话题标签），话题里没有 cos → 不命中
      status(1, { text_raw: "原神出图", topic_struct: [{ topic_title: "原神" }] }),
      // 正文里 #cosplay# 是话题标签 → 命中
      status(2, { text_raw: "原神出图 #cosplay#" }),
      // 内层转发正文带 cosplay → 命中
      status(3, {
        text_raw: "原神出图",
        topic_struct: [],
        pic_ids: [],
        pic_infos: {},
        retweeted_status: status(90, { text_raw: "cosplay #原神" })
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 2, 3].map(mid));
  });
});

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

describe("Weibo fetchFeed 映射", () => {
  it("图片帖：post_id=idstr、post_url、author、created_at、title、text、tags", async () => {
    const { ctx } = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const first = page.posts[0]!;
    expect(first).toMatchObject({
      post_id: mid(0),
      provider: "weibo",
      post_url: "https://weibo.com/1234567890/RyBUSs700",
      title: "原神 cosplay 出图 #原神# #cosplay#",
      author: "Cos 玩家",
      created_at: CREATED_AT_SECONDS,
      cover: "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg",
      image_count: 1,
      post_type: 0,
      video: null
    });
    expect(first.images).toEqual([
      { url: "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg", width: 1200, height: 1600 }
    ]);
    // tags = topic_struct + 正文 #话题#（去重保序）
    expect(first.tags).toEqual(["原神", "cosplay"]);
    expect(first.text).toBe("原神 cosplay 出图 #原神# #cosplay#");
  });

  it("多图：按 pic_ids 顺序取 pic_infos，largest 优先，缺 largest 时按 original/large/mw2000 降级", async () => {
    const firstPid = picId(0, "a");
    const secondPid = picId(0, "b");
    const thirdPid = picId(0, "c");
    const list = [
      status(0, {
        pic_ids: [firstPid, secondPid, thirdPid],
        pic_infos: {
          // dict 顺序故意与 pic_ids 不同
          [thirdPid]: { mw2000: { url: "https://wx4.sinaimg.cn/mw2000/" + thirdPid + ".jpg", width: 900, height: 1200 } },
          [secondPid]: picInfo(secondPid, { largest: undefined }),
          [firstPid]: picInfo(firstPid)
        }
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts[0]!;
    expect(post.image_count).toBe(3);
    expect(post.images).toEqual([
      { url: "https://wx1.sinaimg.cn/large/" + firstPid + ".jpg", width: 1200, height: 1600 },
      { url: "https://wx2.sinaimg.cn/original/" + secondPid + ".jpg", width: 600, height: 800 },
      { url: "https://wx4.sinaimg.cn/mw2000/" + thirdPid + ".jpg", width: 900, height: 1200 }
    ]);
    expect(post.cover).toBe(post.images[0]!.url);
  });

  it("只接受 https 的 sinaimg.cn 地址（其它图床 / http 一律忽略）", async () => {
    const goodPid = picId(0, "a");
    const badPid = picId(0, "b");
    const httpPid = picId(0, "c");
    const list = [
      status(0, {
        pic_ids: [badPid, httpPid, goodPid],
        pic_infos: {
          [badPid]: { largest: { url: "https://evil.example.com/" + badPid + ".jpg", width: 100, height: 100 } },
          [httpPid]: { largest: { url: "http://wx1.sinaimg.cn/large/" + httpPid + ".jpg", width: 100, height: 100 } },
          [goodPid]: picInfo(goodPid)
        }
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]!.images.map((image) => image.url)).toEqual([
      "https://wx1.sinaimg.cn/large/" + goodPid + ".jpg"
    ]);
    expect(isSinaImageUrl("https://wx1.sinaimg.cn/a.jpg")).toBe(true);
    expect(isSinaImageUrl("http://wx1.sinaimg.cn/a.jpg")).toBe(false);
    expect(isSinaImageUrl("https://sinaimg.cn.evil.com/a.jpg")).toBe(false);
    expect(isSinaImageUrl("https://notsinaimg.cn/a.jpg")).toBe(false);
  });

  it("标题取正文第一行并截断 80 字符；正文为空回退 @screen_name", async () => {
    const long = "cosplay 原神 " + "长".repeat(120);
    const list = [
      status(0, { text_raw: "第一行 cosplay 原神\n第二行 #原神" }),
      status(1, { text_raw: long }),
      status(2, {
        text_raw: "",
        text: "",
        topic_struct: [{ topic_title: "cosplay" }, { topic_title: "原神" }]
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]!.title).toBe("第一行 cosplay 原神");
    expect([...page.posts[1]!.title].length).toBe(80);
    expect(page.posts[2]!.title).toBe("@Cos 玩家");
  });

  it("text_raw 缺失时用 text：去 HTML 标签、br→换行、解码实体", async () => {
    const list = [
      status(0, {
        text_raw: "",
        text: '原神 cosplay &amp; 出图<br />第二行 <a href="https://weibo.com">#原神#</a>'
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts[0]!;
    expect(post.text).toBe("原神 cosplay & 出图\n第二行 #原神#");
    expect(post.title).toBe("原神 cosplay & 出图");
    expect(post.tags).toContain("原神");
    expect(stripHtml("<br />a&lt;b&gt;c")).toBe("\na<b>c");
  });

  it("清洗零宽字符与首尾空白", async () => {
    const list = [
      status(0, { text_raw: "  原神 cosplay\u200b 出图\ufeff  " })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]!.text).toBe("原神 cosplay 出图");
  });

  it("tags：topic_struct[].topic_title + 正文 #话题# 提取，去尾部 [超话]、去重、去空", () => {
    const record = {
      topic_struct: [
        { topic_title: "原神" },
        { topic_title: "cosplay" },
        { topic_title: "原神" },
        { topic_title: "" },
        { topic_title: "原神[超话]" }
      ]
    };
    expect(extractWeiboTopics(record, "正文 #原神# #绝区零[超话]# #cosplay# # 空 #")).toEqual([
      "原神",
      "cosplay",
      "绝区零"
    ]);
    expect(extractWeiboTopics({}, "没有话题标签")).toEqual([]);
    expect(extractWeiboTopics({}, "")).toEqual([]);
  });

  it("created_at 解析为 Unix 秒（含时区偏移与回退）", () => {
    expect(parseCreatedAt("Fri Jan 01 10:00:58 +0800 2027")).toBe(CREATED_AT_SECONDS);
    expect(parseCreatedAt("Fri Jan 01 02:00:58 +0000 2027")).toBe(CREATED_AT_SECONDS);
    expect(parseCreatedAt("Thu Dec 31 21:00:58 -0500 2026")).toBe(CREATED_AT_SECONDS);
    expect(parseCreatedAt("")).toBe(0);
    expect(parseCreatedAt("不是时间")).toBe(0);
  });

  it("post_url：mblogid 缺失时回退 /detail/{id}；author 取 screen_name", () => {
    expect(postUrlOf({ mblogid: "RyBUSs7VB", user: { id: 123 } }, "538")).toBe("https://weibo.com/123/RyBUSs7VB");
    expect(postUrlOf({ user: { id: 123 } }, "538")).toBe("https://weibo.com/detail/538");
    expect(postUrlOf({}, "538")).toBe("https://weibo.com/detail/538");
  });

  it("statusId 只认纯数字（idstr / mid / id），不转 Number 丢精度", () => {
    expect(statusId({ idstr: "5380030777001066" })).toBe("5380030777001066");
    expect(statusId({ mid: "5380030777001066" })).toBe("5380030777001066");
    expect(statusId({ id: 5380030777001066 })).toBe("5380030777001066");
    expect(statusId({ idstr: "RyBUSs7VB" })).toBe("");
    expect(statusId({})).toBe("");
  });
});


// ---------------------------------------------------------------------------
// 视频帖
// ---------------------------------------------------------------------------

describe("Weibo 视频帖", () => {
  it("列表：post_type=2、images 只有封面一张、video 带 id/cover/宽高", async () => {
    const list = statusPage(7).concat([videoStatus(7)]);
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const videoPost = page.posts.find((post) => post.post_id === mid(7))!;
    const cover = "https://wx4.sinaimg.cn/orj480/006THKAHly1ikd53c2uqdj30u01hcq74.jpg";
    expect(videoPost.post_type).toBe(2);
    expect(videoPost.image_count).toBe(1);
    expect(videoPost.cover).toBe(cover);
    // page_pic 的宽高是字符串，要转 int
    expect(videoPost.images).toEqual([{ url: cover, width: 1080, height: 1920 }]);
    expect(videoPost.video).toEqual({ id: mid(7), cover, width: 1080, height: 1920 });
  });

  it("同时有图片与视频时按视频帖处理（images 只有封面）", async () => {
    const list = statusPage(7).concat([
      status(7, { page_info: videoPageInfo(), pic_ids: [picId(7, "x")], pic_infos: { [picId(7, "x")]: picInfo(picId(7, "x")) } })
    ]);
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts.find((item) => item.post_id === mid(7))!;
    expect(post.post_type).toBe(2);
    expect(post.images).toHaveLength(1);
    expect(post.images[0]!.url).toContain("orj480");
  });

  it("详情：video 块带播放直链（http→https）、封面、宽高与整数秒时长", async () => {
    const { calls, ctx } = detailContext(videoStatus(0));
    const detail = await newProvider().fetchPost(ctx, mid(0));
    expect(new URL(calls[1]!.url).pathname).toBe(SHOW_PATH);
    expect(detail).not.toBeNull();
    expect(detail!.images).toEqual([]);
    expect(detail!.content).toEqual([
      { type: "text", text: "原神 cosplay 出图 #原神# #cosplay#" },
      {
        type: "video",
        url: "https://f.video.weibocdn.com/o0/abc.mp4?Expires=1",
        cover: "https://wx4.sinaimg.cn/orj480/006THKAHly1ikd53c2uqdj30u01hcq74.jpg",
        width: 1080,
        height: 1920,
        duration: 61
      }
    ]);
    expect(detail!.video).toEqual({
      id: mid(0),
      cover: "https://wx4.sinaimg.cn/orj480/006THKAHly1ikd53c2uqdj30u01hcq74.jpg",
      width: 1080,
      height: 1920,
      url: "https://f.video.weibocdn.com/o0/abc.mp4?Expires=1",
      duration: 61
    });
    expect(detail!.stats).toEqual({ likes: 2150, comments: 3, views: 0 });
  });

  it("播放直链优先级：mp4_hd_url > stream_url_hd > stream_url > mp4_sd_url，http 提升为 https", () => {
    expect(videoUrlOf({ mp4_hd_url: "http://a/1.mp4", stream_url_hd: "https://a/2.mp4" })).toBe("https://a/1.mp4");
    expect(videoUrlOf({ stream_url_hd: "https://a/2.mp4", stream_url: "https://a/3.mp4" })).toBe("https://a/2.mp4");
    expect(videoUrlOf({ stream_url: "https://a/3.mp4", mp4_sd_url: "https://a/4.mp4" })).toBe("https://a/3.mp4");
    expect(videoUrlOf({ mp4_sd_url: "https://a/4.mp4" })).toBe("https://a/4.mp4");
    expect(videoUrlOf({ mp4_hd_url: "" })).toBe("");
    expect(videoUrlOf(null)).toBe("");
  });

  it("视频识别：media_info / object_type=video / type=11 都算视频，普通 page_info 不算", () => {
    expect(readVideo({ page_info: { media_info: { duration: 3 } } })).not.toBeNull();
    expect(readVideo({ page_info: { object_type: "video", page_pic: "https://wx1.sinaimg.cn/a.jpg" } })).not.toBeNull();
    expect(readVideo({ page_info: { type: 11, media_info: { stream_url: "https://a/b.mp4" } } })).not.toBeNull();
    expect(readVideo({ page_info: { type: 0 } })).toBeNull();
    expect(readVideo({})).toBeNull();
  });

  it("封面：page_pic 是字符串时用字符串（宽高为 null）；缺失时回退第一张图", () => {
    const stringPic = readVideo({
      page_info: { type: "video", page_pic: "https://wx1.sinaimg.cn/orj480/x.jpg", media_info: { duration: 5 } }
    })!;
    expect(stringPic.cover).toBe("https://wx1.sinaimg.cn/orj480/x.jpg");
    expect(stringPic.width).toBeNull();
    expect(stringPic.height).toBeNull();
    expect(stringPic.duration).toBe(5);

    const pid = picId(0);
    const fallback = weiboContent(
      status(0, { page_info: videoPageInfo({ page_pic: null }) })
    );
    expect(fallback.video!.cover).toBe("https://wx1.sinaimg.cn/large/" + pid + ".jpg");
    expect(fallback.video!.width).toBe(1200);
    expect(fallback.video!.height).toBe(1600);
  });

  it("封面与图片都没有时整帖跳过", async () => {
    const list = statusPage(7).concat([
      videoStatus(7, { page_info: videoPageInfo({ page_pic: null }), pic_ids: [], pic_infos: {} })
    ]);
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).not.toContain(mid(7));
  });
});

// ---------------------------------------------------------------------------
// 转发帖
// ---------------------------------------------------------------------------

describe("Weibo 转发帖", () => {
  it("外层无媒体而内层有：展开内层图片，正文拼接 // @原博主: 原正文，tags 合并，id/url/author 保留外层", async () => {
    const innerPid = picId(90);
    const list = [
      status(0, {
        text_raw: "转发微博",
        pic_ids: [],
        pic_infos: {},
        topic_struct: [],
        retweeted_status: status(90, {
          text_raw: "cosplay 原帖 #原神# #cosplay#",
          user: { id: 222, screen_name: "原博主" },
          pic_ids: [innerPid],
          pic_infos: { [innerPid]: picInfo(innerPid) }
        })
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts[0]!;
    expect(post.post_id).toBe(mid(0));
    expect(post.post_url).toBe("https://weibo.com/1234567890/RyBUSs700");
    expect(post.author).toBe("Cos 玩家");
    expect(post.text).toBe("转发微博 // @原博主: cosplay 原帖 #原神# #cosplay#");
    expect(post.tags).toEqual(["原神", "cosplay"]);
    expect(post.images.map((image) => image.url)).toEqual([
      "https://wx1.sinaimg.cn/large/" + innerPid + ".jpg"
    ]);
  });

  it("外层有媒体时用外层，内层内容不混入", async () => {
    const list = [
      status(0, {
        retweeted_status: status(90, { text_raw: "内层 cosplay #鸣潮", user: { id: 222, screen_name: "原博主" } })
      })
    ];
    const { ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const post = page.posts[0]!;
    expect(post.text).toBe("原神 cosplay 出图 #原神# #cosplay#");
    expect(post.tags).toEqual(["原神", "cosplay"]);
    expect(post.images.map((image) => image.url)).toEqual([
      "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg"
    ]);
  });
});

// ---------------------------------------------------------------------------
// fetchPost
// ---------------------------------------------------------------------------

describe("Weibo fetchPost", () => {
  it("详情：GET /ajax/statuses/show?id=<数字 mid>，content = text + image，stats 取赞/评", async () => {
    const secondPid = picId(0, "b");
    const { calls, ctx } = detailContext(
      status(0, { pic_ids: [picId(0), secondPid], pic_infos: { [picId(0)]: picInfo(picId(0)), [secondPid]: picInfo(secondPid) } })
    );
    const detail = await newProvider().fetchPost(ctx, mid(0));
    const url = new URL(calls[1]!.url);
    expect(url.origin).toBe("https://weibo.com");
    expect(url.pathname).toBe(SHOW_PATH);
    expect(url.searchParams.get("id")).toBe(mid(0));
    expect(calls[1]!.headers["referer"]).toBe("https://weibo.com/");
    expect(calls[1]!.headers["cookie"]).toContain("SUB=");

    expect(detail).not.toBeNull();
    expect(detail!).toMatchObject({
      post_id: mid(0),
      provider: "weibo",
      post_url: "https://weibo.com/1234567890/RyBUSs700",
      title: "原神 cosplay 出图 #原神# #cosplay#",
      author: "Cos 玩家",
      created_at: CREATED_AT_SECONDS,
      video: null
    });
    expect(detail!.content).toEqual([
      { type: "text", text: "原神 cosplay 出图 #原神# #cosplay#" },
      { type: "image", url: "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg", width: 1200, height: 1600 },
      { type: "image", url: "https://wx1.sinaimg.cn/large/" + secondPid + ".jpg", width: 1200, height: 1600 }
    ]);
    expect(detail!.images).toHaveLength(2);
    expect(detail!.stats).toEqual({ likes: 2150, comments: 3, views: 0 });
    expect(detail!.tags).toEqual(["原神", "cosplay"]);
  });

  it("详情 ok=-100：清缓存重铸并重试一次", async () => {
    const store = new MemoryStringCache();
    let guestSeq = 0;
    let showSeq = 0;
    const { ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
      if (url.pathname === SHOW_PATH) {
        showSeq += 1;
        if (showSeq === 1) return jsonResponse({ ok: -100, url: "https://passport.weibo.com/sso/signin" });
        return jsonResponse(status(0));
      }
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const detail = await new WeiboProvider({ store }).fetchPost(ctx, mid(0));
    expect(detail).not.toBeNull();
    expect(guestSeq).toBe(2);
    expect(showSeq).toBe(2);
  });

  it("帖子不存在 / 缺 id 返回 null；其它 ok 抛 UpstreamError", async () => {
    const missingId = detailContext({ ok: 1 });
    await expect(newProvider().fetchPost(missingId.ctx, mid(0))).resolves.toBeNull();

    const zero = detailContext({ ok: 0, msg: "该微博不存在" });
    await expect(newProvider().fetchPost(zero.ctx, mid(0))).resolves.toBeNull();

    const http404 = detailContext({}, 404);
    await expect(newProvider().fetchPost(http404.ctx, mid(0))).resolves.toBeNull();

    const otherOk = detailContext({ ok: -99, msg: "风控" });
    await expect(newProvider().fetchPost(otherOk.ctx, mid(0))).rejects.toBeInstanceOf(UpstreamError);

    // 实测：id=1 → HTTP 400 {"ok":0,"message":"参数错误"}；id 不存在 → HTTP 200 {"ok":0,"message":"该微博不存在"}
    const badParam = detailContext({ ok: 0, message: "参数错误" }, 400);
    await expect(newProvider().fetchPost(badParam.ctx, "1")).resolves.toBeNull();

    // 没有 ok 字段但 HTTP 200 时按成功处理
    const noOkField = detailContext({ idstr: mid(0), mblogid: "RyBUSs700", user: { id: 1, screen_name: "a" } });
    const noOkDetail = await newProvider().fetchPost(noOkField.ctx, mid(0));
    expect(noOkDetail).not.toBeNull();
    expect(noOkDetail!.post_id).toBe(mid(0));
  });

  it("非数字 ID 直接抛 UpstreamError（不发任何请求）", async () => {
    const { calls, ctx } = detailContext(status(0));
    await expect(newProvider().fetchPost(ctx, "RyBUSs7VB")).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("上游非 2xx / 非 JSON 抛 UpstreamError", async () => {
    const http500 = detailContext({}, 500);
    await expect(newProvider().fetchPost(http500.ctx, mid(0))).rejects.toBeInstanceOf(UpstreamError);

    const html = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return new Response("<html>login</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    });
    await expect(newProvider().fetchPost(html.ctx, mid(0))).rejects.toBeInstanceOf(UpstreamError);
  });
});


// ---------------------------------------------------------------------------
// 分页
// ---------------------------------------------------------------------------

describe("Weibo fetchFeed 分页与 query 轮换", () => {
  it("过滤后 >= 8 条立即停：只打 1 次上游，next_cursor = {queryIndex}|{page+1}", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(1);
    expect(page.posts).toHaveLength(MIN_PAGE_POSTS);
    expect(page.next_cursor).toBe("0|2");
    expect(page.has_more).toBe(true);
  });

  it("过滤后不足 8 条继续同 query 翻页（page 递增），命中 8 条即停", async () => {
    let searchSeq = 0;
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      if (url.pathname !== SEARCH_PATH) throw new Error("未预期的上游请求：" + url.toString());
      searchSeq += 1;
      if (searchSeq === 1) return jsonResponse(searchBody([status(0), status(1)]));
      return jsonResponse(searchBody(Array.from({ length: 10 }, (_, index) => status(index + 100))));
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const searches = calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH);
    expect(searches).toHaveLength(2);
    expect(new URL(searches[0]!.url).searchParams.get("page")).toBe("1");
    expect(new URL(searches[1]!.url).searchParams.get("page")).toBe("2");
    expect(page.posts).toHaveLength(12);
    expect(page.next_cursor).toBe("0|3");
  });

  it("当前 query 的 statuses 为空则切下一个 query（{i+1}|1）", async () => {
    const pool = ["#cosplay #原神", "cosplay 原神", "#cosplay #GenshinImpact", "GenshinImpact cosplay", "原神 コスプレ"];
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      if (url.pathname === SEARCH_PATH) {
        const q = url.searchParams.get("q");
        if (q === pool[0]) return jsonResponse(searchBody([]));
        return jsonResponse(searchBody(statusPage(8)));
      }
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    const searches = calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH);
    expect(searches).toHaveLength(2);
    expect(new URL(searches[0]!.url).searchParams.get("q")).toBe(pool[0]);
    expect(new URL(searches[0]!.url).searchParams.get("page")).toBe("1");
    expect(new URL(searches[1]!.url).searchParams.get("q")).toBe(pool[1]);
    expect(new URL(searches[1]!.url).searchParams.get("page")).toBe("1");
    expect(page.next_cursor).toBe("1|2");
  });

  it("page=MAX_PAGE 时切下一个 query；池用尽则 next_cursor=null", async () => {
    const { ctx } = feedContext(statusPage(8));
    const switched = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "0|20" }));
    expect(switched.next_cursor).toBe("1|1");

    // 原神词池 5 条，index 4 是最后一个
    const last = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "4|20" }));
    expect(last.next_cursor).toBeNull();
    expect(last.has_more).toBe(false);

    const lastPage2 = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "4|2" }));
    expect(lastPage2.next_cursor).toBe("4|3");
  });

  it("游标越界（queryIndex >= 池长度）返回空页且不发任何请求", async () => {
    const { calls, ctx } = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "99|1" }));
    expect(calls).toHaveLength(0);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("一次 feed 最多打 MAX_REQUESTS_PER_FEED(3) 次上游", async () => {
    const { calls, ctx } = makeContext((url, callIndex) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return jsonResponse(searchBody([status(callIndex)]));
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神")));
    expect(calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(MAX_REQUESTS_PER_FEED);
    expect(page.posts).toHaveLength(3);
    expect(page.next_cursor).toBe("0|4");
    expect(page.has_more).toBe(true);
  });

  it("search：游标就是页码；空页继续翻最多 3 页，末页透出下一页页码", async () => {
    let searchSeq = 0;
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      if (url.pathname !== SEARCH_PATH) throw new Error("未预期的上游请求：" + url.toString());
      searchSeq += 1;
      if (searchSeq === 1) {
        return jsonResponse(searchBody([status(20, { text_raw: "cosplay #鸣潮", topic_struct: [] })]));
      }
      if (searchSeq === 2) return jsonResponse(searchBody([status(21, { pic_ids: [], pic_infos: {} })]));
      return jsonResponse(searchBody(statusPage(8)));
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    const searches = calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH);
    expect(searches).toHaveLength(MAX_REQUESTS_PER_FEED);
    expect(searches.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2", "3"]);
    for (const call of searches) {
      expect(new URL(call.url).searchParams.get("q")).toBe("胡桃 cosplay 原神");
    }
    expect(page.posts).toHaveLength(8);
    expect(page.next_cursor).toBe("4");
  });

  it("search：连续 3 页过滤后为空也停止，透出下一页页码", async () => {
    const { calls, ctx } = makeContext((url) => {
      if (url.hostname === GUEST_HOST) return guestResponse(1);
      return jsonResponse(searchBody([status(20, { text_raw: "cosplay #鸣潮", topic_struct: [] })]));
    });
    const page = await newProvider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    expect(calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(MAX_REQUESTS_PER_FEED);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBe("4");
    expect(page.has_more).toBe(true);
  });

  it("search：page=MAX_PAGE 时 next_cursor=null；空 keyword 抛 UpstreamError 不发请求", async () => {
    const lastPage = feedContext(statusPage(8));
    const page = await newProvider().fetchFeed(
      lastPage.ctx,
      query(game("原神"), "search", { keyword: "胡桃", cursor: String(MAX_PAGE) })
    );
    expect(page.posts).toHaveLength(8);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);

    const empty = feedContext(statusPage(8));
    const error = await newProvider()
      .fetchFeed(empty.ctx, query(game("原神"), "search", { keyword: "   " }))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(empty.calls).toHaveLength(0);
  });

  it("非法游标抛 UpstreamError（不发上游请求）", async () => {
    for (const bad of ["abc", "0|0", "0|", "|2", "-1|1"]) {
      const { calls, ctx } = feedContext(statusPage(8));
      const error = await newProvider()
        .fetchFeed(ctx, query(game("原神"), "hot", { cursor: bad }))
        .catch((err: unknown) => err);
      expect(error, bad).toBeInstanceOf(UpstreamError);
      expect(calls, bad).toHaveLength(0);
    }
    for (const bad of ["0", "abc", "0|2"]) {
      const { calls, ctx } = feedContext(statusPage(8));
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

describe("Weibo 二步筛选 keywords", () => {
  function matchingStatus(index: number, textRaw = "胡桃 kigurumi cosplay 出图 #原神 #胡桃 #kigurumi") {
    return status(index, { text_raw: textRaw });
  }

  it("hot / latest：每条 query 池 query 都追加 keywords（空格连接），排序参数不变", async () => {
    for (const source of ["hot", "latest"] as const) {
      const { calls, ctx } = feedContext(
        Array.from({ length: 8 }, (_, index) => matchingStatus(index))
      );
      const page = await newProvider().fetchFeed(
        ctx,
        query(game("原神"), source, { keywords: ["胡桃", "kigurumi"] })
      );
      const url = new URL(calls[1]!.url);
      expect(url.searchParams.get("q")).toBe("#cosplay #原神 胡桃 kigurumi");
      expect(url.searchParams.get("xsort")).toBe(source === "hot" ? "hot" : null);
      expect(page.posts).toHaveLength(8);
      expect(page.next_cursor).toBe("0|2");
    }
  });

  it("search + keywords：keyword 后追加 keywords 再走 buildXSearchQuery", async () => {
    const { calls, ctx } = feedContext(
      Array.from({ length: 8 }, (_, index) => matchingStatus(index))
    );
    const page = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", keywords: ["kigurumi"], cursor: "2" })
    );
    const url = new URL(calls[1]!.url);
    expect(url.searchParams.get("q")).toBe("胡桃 kigurumi cosplay 原神");
    expect(url.searchParams.get("page")).toBe("2");
    expect(page.next_cursor).toBe("3");
  });

  it("校验只看用户 keywords（AND，title/text/tags/author 任一命中）且在分页循环之后", async () => {
    const list = [
      matchingStatus(0),
      status(1, { text_raw: "胡桃 cosplay #原神" }),
      status(2, { text_raw: "kigurumi cosplay #原神" }),
      status(3, { text_raw: "胡桃 cosplay #原神", user: { id: 1, screen_name: "kigurumi 作者" } }),
      status(4, { text_raw: "胡桃 cosplay #原神 #kigurumi" })
    ];
    const { calls, ctx } = feedContext(list);
    const page = await newProvider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "cosplay", keywords: ["胡桃", "kigurumi"] })
    );
    expect(calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(1);
    expect(new URL(calls[1]!.url).searchParams.get("q")).toBe("cosplay 胡桃 kigurumi 原神");
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 3, 4].map(mid));
  });

  it("0 命中不额外翻页：next_cursor / has_more 不变", async () => {
    const hot = feedContext(Array.from({ length: 8 }, (_, index) => matchingStatus(index)));
    const hotPage = await newProvider().fetchFeed(
      hot.ctx,
      query(game("原神"), "hot", { keywords: ["不存在"] })
    );
    expect(hot.calls.filter((call) => new URL(call.url).pathname === SEARCH_PATH)).toHaveLength(1);
    expect(hotPage.posts).toEqual([]);
    expect(hotPage.next_cursor).toBe("0|2");
    expect(hotPage.has_more).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 白名单与游标校验
// ---------------------------------------------------------------------------

describe("微博媒体白名单与游标校验", () => {
  it("图片白名单：weibo 分组只允许 *.sinaimg.cn", () => {
    expect(validateImageUrl("https://wx1.sinaimg.cn/large/abc.jpg", "weibo").provider).toBe("weibo");
    // 不传 provider 时按 URL 命中（前端只传 url + stream=1）
    expect(validateImageUrl("https://wx4.sinaimg.cn/mw2000/abc.jpg").provider).toBe("weibo");
    expect(validateImageUrl("https://wx2.sinaimg.cn/original/abc.jpg").provider).toBe("weibo");
    expect(() => validateImageUrl("https://bbs.hycdn.cn/a.jpg", "weibo")).toThrowError();
    expect(() => validateImageUrl("https://sinaimg.cn.evil.com/a.jpg")).toThrowError();
    expect(() => validateImageUrl("https://evil.example.com/a.jpg", "weibo")).toThrowError();
  });

  it("ensureValidCursor：weibo hot/latest 为 {index}|{page}，search 为正整数页码", () => {
    expect(() => ensureValidCursor("weibo", "hot", null)).not.toThrow();
    expect(() => ensureValidCursor("weibo", "hot", "0|2")).not.toThrow();
    expect(() => ensureValidCursor("weibo", "latest", "4|20")).not.toThrow();
    for (const bad of ["0", "0|0", "0|", "|2", "abc", "0|2|x", "-1|1"]) {
      expect(() => ensureValidCursor("weibo", "hot", bad), bad).toThrow();
    }
    expect(() => ensureValidCursor("weibo", "search", "3")).not.toThrow();
    for (const bad of ["0", "0|2", "abc", "-1"]) {
      expect(() => ensureValidCursor("weibo", "search", bad), bad).toThrow();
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

interface RouteOptions {
  statuses?: unknown[];
  detail?: unknown;
}

/** 同时覆盖游客铸造 / 搜索 / 详情 / sinaimg 图片 / 微博视频 CDN 的假上游。 */
function routeFetcher(options: RouteOptions = {}) {
  const calls: Call[] = [];
  let guestSeq = 0;
  const fetcher: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({
      url: input,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: flattenHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : ""
    });
    if (url.hostname === GUEST_HOST) return guestResponse((guestSeq += 1));
    if (url.hostname === "weibo.com" && url.pathname === SEARCH_PATH) {
      return jsonResponse(searchBody(options.statuses ?? []));
    }
    if (url.hostname === "weibo.com" && url.pathname === SHOW_PATH) {
      return jsonResponse(options.detail ?? status(0));
    }
    if (url.hostname.endsWith("sinaimg.cn")) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": "4" }
      });
    }
    if (url.hostname === "f.video.weibocdn.com") {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { "Content-Type": "video/mp4", "Content-Length": "3", "Content-Range": "bytes 0-2/100" }
      });
    }
    throw new Error("未预期的上游请求：" + input);
  };
  return { fetcher, calls };
}

function buildApp(fetcher: FetchLike) {
  return createApp({
    providers: createProviders({ stringCache: new MemoryStringCache() }),
    store: new MemoryCache(),
    now: () => NOW_MS,
    limiter: new TokenBucketLimiter({ limit: 1000, windowSeconds: 60 }, () => NOW_MS),
    fetcher
  });
}

describe("微博路由集成", () => {
  it("/api/feed?provider=weibo 返回帖子与扁平图片、复合游标", async () => {
    const { fetcher } = routeFetcher({ statuses: statusPage(8) });
    const app = buildApp(fetcher);
    const response = await app.request("/api/feed?provider=weibo&game=" + encodeURIComponent("原神"), undefined, ENV);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      provider: "weibo",
      game: "原神",
      source: "hot",
      next_cursor: "0|2",
      has_more: true
    });
    expect(body.posts as unknown[]).toHaveLength(8);
    const images = body.images as { url: string; provider: string; post_type: number }[];
    expect(images).toHaveLength(8);
    expect(images[0]).toMatchObject({
      url: "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg",
      provider: "weibo",
      post_type: 0
    });
  });

  it("/api/feed?provider=weibo&source=search 走关键词搜索并返回页码游标", async () => {
    const { fetcher, calls } = routeFetcher({ statuses: statusPage(8) });
    const app = buildApp(fetcher);
    const response = await app.request(
      "/api/feed?provider=weibo&source=search&keyword=" + encodeURIComponent("胡桃"),
      undefined,
      ENV
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.next_cursor).toBe("2");
    const search = calls.find((call) => new URL(call.url).pathname === SEARCH_PATH)!;
    expect(new URL(search.url).searchParams.get("q")).toBe("胡桃 cosplay 原神");
    expect(new URL(search.url).searchParams.get("page")).toBe("1");
  });

  it("/api/feed 非法游标返回 400 bad_request（weibo）", async () => {
    const { fetcher, calls } = routeFetcher({ statuses: statusPage(8) });
    const app = buildApp(fetcher);
    for (const [source, cursor] of [
      ["hot", "0"],
      ["hot", "0|0"],
      ["latest", "abc"],
      ["search", "0"],
      ["search", "0|2"]
    ]) {
      const keyword = source === "search" ? "&keyword=" + encodeURIComponent("胡桃") : "";
      const response = await app.request(
        "/api/feed?provider=weibo&source=" + source + "&cursor=" + encodeURIComponent(cursor!) + keyword,
        undefined,
        ENV
      );
      expect(response.status, source + ":" + cursor).toBe(400);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.code).toBe("bad_request");
    }
    // 非法游标不触发上游请求（只有首次合法调用会铸游客 Cookie，这里一次都没有）
    expect(calls).toHaveLength(0);
  });

  it("/api/posts/{post_id}?provider=weibo：数字 mid 走 show，非数字 400", async () => {
    const { fetcher, calls } = routeFetcher({ detail: status(0) });
    const app = buildApp(fetcher);
    const ok = await app.request("/api/posts/" + mid(0) + "?provider=weibo", undefined, ENV);
    expect(ok.status).toBe(200);
    const detail = (await ok.json()) as Record<string, unknown>;
    expect(detail).toMatchObject({ post_id: mid(0), provider: "weibo", post_url: "https://weibo.com/1234567890/RyBUSs700" });
    expect(detail.stats).toEqual({ likes: 2150, comments: 3, views: 0 });
    expect(calls.some((call) => new URL(call.url).pathname === SHOW_PATH)).toBe(true);

    const bad = await app.request("/api/posts/abc?provider=weibo", undefined, ENV);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as Record<string, unknown>).code).toBe("bad_request");
  });

  it("/api/image：微博图片不传 provider / 不传 stream 也强制流式，并带 Referer: https://weibo.com/", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildApp(fetcher);
    const target = "https://wx4.sinaimg.cn/mw2000/" + picId(0) + ".jpg";
    const response = await app.request("/api/image?url=" + encodeURIComponent(target), undefined, ENV);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const upstream = calls.find((call) => new URL(call.url).hostname === "wx4.sinaimg.cn")!;
    expect(upstream.headers["referer"]).toBe("https://weibo.com/");

    // stream=1 + provider=weibo 同样走流式并带 Referer
    const streamed = await app.request(
      "/api/image?stream=1&provider=weibo&url=" + encodeURIComponent(target),
      undefined,
      ENV
    );
    expect(streamed.status).toBe(200);
    const upstreamAgain = calls.filter((call) => new URL(call.url).hostname === "wx4.sinaimg.cn");
    expect(upstreamAgain).toHaveLength(2);
    expect(upstreamAgain[1]!.headers["referer"]).toBe("https://weibo.com/");
  });

  it("/api/image：其它 provider 仍默认 302（不请求上游、不带 Referer）", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildApp(fetcher);
    const target = "https://upload-bbs.miyoushe.com/a.jpg";
    const response = await app.request("/api/image?url=" + encodeURIComponent(target), undefined, ENV);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(target);
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(calls).toHaveLength(0);
  });

  it("/api/download：微博图片走服务端 attachment 并带 Referer", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildApp(fetcher);
    const target = "https://wx1.sinaimg.cn/large/" + picId(0) + ".jpg";
    const response = await app.request("/api/download?url=" + encodeURIComponent(target), undefined, ENV);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain("attachment");
    expect(response.headers.get("Content-Disposition")).toContain(picId(0) + ".jpg");
    const upstream = calls.find((call) => new URL(call.url).hostname === "wx1.sinaimg.cn")!;
    expect(upstream.headers["referer"]).toBe("https://weibo.com/");
  });

  it("/api/video：f.video.weibocdn.com 在白名单内并带 Referer；其它主机仍 400", async () => {
    const { fetcher, calls } = routeFetcher();
    const app = buildApp(fetcher);
    const target = "https://f.video.weibocdn.com/o0/abc.mp4?Expires=1";
    const response = await app.request("/api/video?url=" + encodeURIComponent(target), undefined, ENV);
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(response.headers.get("Content-Range")).toBe("bytes 0-2/100");
    const upstream = calls.find((call) => new URL(call.url).hostname === "f.video.weibocdn.com")!;
    expect(upstream.headers["referer"]).toBe("https://weibo.com/");

    const rejected = await app.request(
      "/api/video?url=" + encodeURIComponent("https://evil.example.com/a.mp4"),
      undefined,
      ENV
    );
    expect(rejected.status).toBe(400);
  });
});
