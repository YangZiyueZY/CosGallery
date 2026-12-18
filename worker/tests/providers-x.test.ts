import { describe, expect, it, vi } from "vitest";
import {
  MAX_SEARCH_REQUESTS,
  MIN_POSTS_PER_PAGE,
  X_GAMES,
  X_QUERY_POOLS,
  XProvider,
  absoluteMediaUrl,
  acceptsTweet,
  buildXSearchQuery,
  decodeHtmlEntities,
  extractHashtags,
  hasCosText,
  parseViews
} from "../src/providers/x";
import type { FeedQuery, GameDescriptor } from "../src/providers/base";
import { UpstreamError } from "../src/lib/errors";

const BASE = "https://x-proxy.example.com";
const NOW_MS = 1796634034000;
const BASE_ID = "2124455279358248";
/** 2026-12-10T16:01:46.000Z 的秒级时间戳。 */
const CREATED_AT_SECONDS = 1796918506;
const PHOTO_PATH = "/media/pbs.twimg.com/media/AAA?format=jpg&name=large";
const PHOTO_PATH_B = "/media/pbs.twimg.com/media/BBB?format=jpg&name=large";
const POSTER_PATH = "/media/pbs.twimg.com/amplify_video_thumb/1/img/bbb.jpg";
const VIDEO_PATH = "/media/video.twimg.com/ext_tw_video/1/pu/vid/720x1280/aaa.mp4";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  signal: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** X-Proxy /api/search 的实测响应形状。 */
function searchBody(tweets: unknown[], cursor: string | null = null): Record<string, unknown> {
  return { query: "#cosplay #原神", product: "Top", tweets, cursor, source: "graphql" };
}

function makeContext(respond: (url: URL, callIndex: number) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const callIndex = calls.length;
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      signal: init?.signal
    });
    return respond(url, callIndex);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

/** 固定返回同一页搜索结果（cursor 固定）。 */
function feedContext(tweets: unknown[], cursor: string | null = null) {
  return makeContext(() => jsonResponse(searchBody(tweets, cursor)));
}

function query(game: GameDescriptor, source = "hot", extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game, source, keyword: "", cursor: null, ...extra };
}

const game = (id: string): GameDescriptor => X_GAMES.find((item) => item.id === id)!;
const provider = (base: string = BASE) => new XProvider({ base });

function tweetId(index: number): string {
  return BASE_ID + String(index).padStart(4, "0");
}

function photo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "photo",
    src: PHOTO_PATH,
    poster: null,
    original: "https://pbs.twimg.com/media/AAA?format=jpg&name=orig",
    width: 1200,
    height: 1600,
    durationMs: null,
    alt: "刻晴",
    ...overrides
  };
}

function videoMedia(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "video",
    src: VIDEO_PATH,
    poster: POSTER_PATH,
    original: "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/aaa.mp4",
    width: 720,
    height: 1280,
    durationMs: 61000,
    alt: "",
    ...overrides
  };
}

function tweet(index = 0, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const id = tweetId(index);
  return {
    id,
    url: "https://x.com/coser/status/" + id,
    createdAt: "2026-12-10T16:01:46.000Z",
    text: "原神 cosplay 出图\n#原神 #cosplay",
    lang: "ja",
    author: { name: "Cos 玩家", screenName: "coser", avatar: "/media/pbs.twimg.com/a.jpg", verified: false },
    stats: { replies: 3, reposts: 12, likes: 2150, quotes: 1, bookmarks: 2, views: "64.6K" },
    media: [photo()],
    quoted: null,
    replyTo: null,
    sensitive: false,
    pinned: false,
    ...overrides
  };
}

function tweetPage(count: number, overrides: Record<string, unknown> = {}): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = [];
  for (let index = 0; index < count; index += 1) list.push(tweet(index, overrides));
  return list;
}

function detailContext(tweetBody: unknown, status = 200) {
  return makeContext(() => jsonResponse({ tweet: tweetBody, replies: [] }, status));
}

describe("X provider 配置与 meta", () => {
  it("id / name / imageHosts 符合设计（图片由浏览器直连 X-Proxy）", () => {
    const instance = provider();
    expect(instance.id).toBe("x");
    expect(instance.name).toBe("X (Twitter)");
    expect(instance.imageHosts).toEqual([]);
    expect(instance.games).toBe(X_GAMES);
  });

  it("10 个分区顺序固定，cosplay 综合在末尾", () => {
    expect(X_GAMES.map((item) => item.id)).toEqual([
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
    expect(X_GAMES.map((item) => item.name)).toEqual([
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
    expect(X_GAMES[9]!.id).toBe("cosplay");
    // 白银之城位于终末地之后、异环之前。
    expect(X_GAMES.map((item) => item.id).indexOf("白银之城")).toBe(
      X_GAMES.map((item) => item.id).indexOf("终末地") + 1
    );
    expect(X_GAMES.map((item) => item.id).indexOf("异环")).toBe(
      X_GAMES.map((item) => item.id).indexOf("白银之城") + 1
    );
    expect(game("白银之城").aliases).toEqual([
      "白银之城",
      "白银城",
      "白銀之城",
      "白銀の城",
      "silverpalace",
      "silver palace",
      "실버팰리스",
      "シルバーパレス"
    ]);
  });

  it("每个分区都是 [热门, 最新, 搜索] 三个来源，hot 在前（默认）", () => {
    for (const item of X_GAMES) {
      expect(item.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(item.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
    }
  });

  it("搜索 query 池与分区一一对应，按规格顺序", () => {
    expect(Object.keys(X_QUERY_POOLS)).toEqual(X_GAMES.map((item) => item.id));
    expect(X_QUERY_POOLS["原神"]).toEqual([
      "#cosplay #原神",
      "cosplay 原神",
      "#cosplay #GenshinImpact",
      "GenshinImpact cosplay",
      "原神 コスプレ"
    ]);
    expect(X_QUERY_POOLS["白银之城"]).toEqual([
      "#cosplay #白银之城",
      "cosplay 白银之城",
      "#cosplay #SilverPalace",
      "SilverPalace cosplay",
      "#cosplay #白銀の城",
      "#cosplay #실버팰리스"
    ]);
    expect(Object.keys(X_QUERY_POOLS).indexOf("白银之城")).toBe(
      Object.keys(X_QUERY_POOLS).indexOf("终末地") + 1
    );
    expect(Object.keys(X_QUERY_POOLS).indexOf("异环")).toBe(
      Object.keys(X_QUERY_POOLS).indexOf("白银之城") + 1
    );
    expect(X_QUERY_POOLS["cosplay"]).toEqual(["cosplay", "#cosplay", "cos", "#cos #cosplay", "#cosplay cos"]);
    for (const item of X_GAMES) {
      expect(X_QUERY_POOLS[item.id]!.length).toBeGreaterThan(0);
    }
  });
});

describe("XProvider.fetchFeed 搜索请求", () => {
  it("GET /api/search：q 原样透传（含 #）、f=top、Accept 与超时信号", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe("/api/search");
    expect(url.searchParams.get("q")).toBe("#cosplay #原神");
    expect(url.searchParams.get("f")).toBe("top");
    expect(url.searchParams.get("cursor")).toBeNull();
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers).toMatchObject({ Accept: "application/json" });
    expect(calls[0]!.signal).toBeDefined();

    expect(page.posts).toHaveLength(MIN_POSTS_PER_PAGE);
    expect(page.next_cursor).toBe("0|CURSOR1");
    expect(page.has_more).toBe(true);
  });

  it("latest 映射为 f=latest，query 仍是该分区池的第一个", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), "CURSOR1");
    await provider().fetchFeed(ctx, query(game("原神"), "latest"));
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("f")).toBe("latest");
    expect(url.searchParams.get("q")).toBe(X_QUERY_POOLS["原神"]![0]);
  });

  it("基址末尾带斜杠不会产生双斜杠", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), null);
    await provider(BASE + "/").fetchFeed(ctx, query(game("原神")));
    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe("/api/search");
  });

  it("未配置 X-Proxy 时抛 UpstreamError（不静默直连），且不发任何请求", async () => {
    const { calls, ctx } = feedContext(tweetPage(8));
    const error = await new XProvider()
      .fetchFeed(ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("COS_X_PROXY_BASE");
    expect(calls).toHaveLength(0);
  });

  it("复合游标里的 X cursor 原样带给 X-Proxy", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), null);
    const page = await provider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "0|DAADlongcursor" }));
    expect(new URL(calls[0]!.url).searchParams.get("cursor")).toBe("DAADlongcursor");
    // 该 query 的 cursor 用尽，切到下一个 query（空 cursor）
    expect(page.next_cursor).toBe("1|");
  });

  it("不支持的来源 / 未知分区抛 UpstreamError", async () => {
    const { ctx } = feedContext(tweetPage(8));
    const badSource = await provider()
      .fetchFeed(ctx, query(game("原神"), "daily"))
      .catch((err: unknown) => err);
    expect(badSource).toBeInstanceOf(UpstreamError);

    const unknownGame = { id: "不存在", name: "不存在", aliases: [], sources: game("原神").sources };
    const badGame = await provider()
      .fetchFeed(ctx, query(unknownGame))
      .catch((err: unknown) => err);
    expect(badGame).toBeInstanceOf(UpstreamError);
  });
});

describe("hasCos 与分区别名过滤", () => {
  it("hasCos 覆盖 cosplay / cosplayer / cos（词边界）/ コスプレ", () => {
    for (const text of ["#cosplay", "COSPLAY 合集", "cosplayer", "cos 写真", "COS コスプレ", "コスプレイヤー"]) {
      expect(hasCosText(text)).toBe(true);
    }
    for (const text of ["costume", "acos", "コスチューム", "波斯猫"]) {
      expect(hasCosText(text)).toBe(false);
    }
  });

  it("游戏分区：hasCos 且命中该分区任一别名（大小写 / 空格 / 连字符均可）", () => {
    expect(acceptsTweet("#原神 cosplay 出图", "原神")).toBe(true);
    expect(acceptsTweet("#cosplay #GenshinImpact", "原神")).toBe(true);
    expect(acceptsTweet("Genshin Impact cosplay", "原神")).toBe(true);
    expect(acceptsTweet("Wuthering Waves cosplay", "鸣潮")).toBe(true);
    expect(acceptsTweet("neverness-to-everness cosplay", "异环")).toBe(true);
    expect(acceptsTweet("#cosplay #白银之城", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #白银城", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #白銀之城", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #白銀の城", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #SilverPalace", "白银之城")).toBe(true);
    expect(acceptsTweet("Silver Palace cosplay", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #실버팰리스", "白银之城")).toBe(true);
    expect(acceptsTweet("#cosplay #シルバーパレス", "白银之城")).toBe(true);
    expect(acceptsTweet("cosplay #白银之城", "异环")).toBe(false);
    expect(acceptsTweet("cosplay #SilverPalace", "原神")).toBe(false);
    expect(acceptsTweet("#ブルアカ cosplay", "蔚蓝档案")).toBe(true);
    expect(acceptsTweet("#崩坏星穹铁道 cosplay", "星穹铁道")).toBe(true);
    expect(acceptsTweet("cosplay 原神", "绝区零")).toBe(false);
    expect(acceptsTweet("周末写真 #cosplay", "原神")).toBe(false);
  });

  it("拉丁别名要词边界，子串不算", () => {
    expect(acceptsTweet("cosplay ariente", "异环")).toBe(false);
    expect(acceptsTweet("cosplay #NTE", "异环")).toBe(true);
    expect(acceptsTweet("cosplay zzzzz", "绝区零")).toBe(false);
    expect(acceptsTweet("cosplay #ZZZ", "绝区零")).toBe(true);
    expect(acceptsTweet("cosplay asilverpalace", "白银之城")).toBe(false);
  });

  it("cosplay 综合：排除任何一款游戏别名，其他游戏照收", () => {
    expect(acceptsTweet("cosplay 随手拍", "cosplay")).toBe(true);
    expect(acceptsTweet("cos 写真 #cosplay", "cosplay")).toBe(true);
    expect(acceptsTweet("cosplay #原神", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #Arknights", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #ブルアカ", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #WutheringWaves", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #白银之城", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #SilverPalace", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #白銀の城", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #실버팰리스", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #シルバーパレス", "cosplay")).toBe(false);
    expect(acceptsTweet("cosplay #Fate", "cosplay")).toBe(true);
  });
});

describe("XProvider.fetchFeed 过滤", () => {
  it("跳过 sensitive / 纯文字 / 其他游戏 / 重复 id，保留合规帖", async () => {
    const list = tweetPage(8).concat([
      tweet(20, { sensitive: true }),
      tweet(21, { media: [] }),
      tweet(22, { text: "cosplay #崩坏3" }),
      tweet(23, { text: "周末写真 #cosplay" }),
      tweet(24, { sensitive: "true" }),
      tweet(0)
    ]);
    const { calls, ctx } = feedContext(list, "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));

    expect(calls).toHaveLength(1);
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(tweetId));
  });

  it("白银之城：含该分区标签的 Cos 帖归入该分区，非 Cos 帖与其他游戏帖被过滤", async () => {
    const list = [
      tweet(0, { text: "白银之城 cosplay 出图" }),
      tweet(1, { text: "cosplay #SilverPalace" }),
      tweet(2, { text: "cosplay #白銀の城" }),
      tweet(3, { text: "cosplay #白銀之城" }),
      tweet(4, { text: "cosplay #실버팰리스" }),
      tweet(5, { text: "cosplay #シルバーパレス" }),
      tweet(6, { text: "Silver Palace cosplay" }),
      tweet(7, { text: "白银城 cos" }),
      tweet(10, { text: "白银之城 新情报" }),
      tweet(11, { text: "cosplay #原神" }),
      tweet(12, { text: "白银之城 cosplay", sensitive: true }),
      tweet(13, { text: "白银之城 cosplay", media: [] })
    ];
    const { calls, ctx } = feedContext(list, "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("白银之城")));

    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("#cosplay #白银之城");
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(tweetId));
  });

  it("cosplay 综合分区排除 9 款游戏的帖子", async () => {
    const list: Record<string, unknown>[] = [];
    for (let index = 0; index < 8; index += 1) {
      list.push(tweet(index, { text: "cosplay 随手拍 " + String(index) }));
    }
    list.push(tweet(30, { text: "cosplay #原神" }));
    list.push(tweet(31, { text: "cosplay #明日方舟" }));
    list.push(tweet(32, { text: "cosplay #白银之城" }));
    list.push(tweet(33, { text: "cosplay #SilverPalace" }));
    list.push(tweet(34, { text: "cosplay #白銀の城" }));
    list.push(tweet(35, { text: "cosplay #실버팰리스" }));
    list.push(tweet(36, { text: "cosplay #シルバーパレス" }));

    const { ctx } = feedContext(list, "CURSOR2");
    const page = await provider().fetchFeed(ctx, query(game("cosplay")));
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(tweetId));
  });
});

describe("hashtag 提取", () => {
  it("extractHashtags：去 #、去重、保序，支持 CJK / 下划线，标点终止", () => {
    expect(extractHashtags("原神 cosplay #原神 #cosplay #原神")).toEqual(["原神", "cosplay"]);
    expect(extractHashtags("#ブルアカ コスプレ、#Blue_Archive。")).toEqual(["ブルアカ", "Blue_Archive"]);
    expect(extractHashtags("没有标签 # 空白")).toEqual([]);
    expect(extractHashtags("")).toEqual([]);
    // HTML 实体先解码再提取（与后端一致）。
    expect(extractHashtags("cosplay #原&#x795E;")).toEqual(["原神"]);
  });
});

describe("XProvider.fetchFeed 映射", () => {
  function mappingPage(): Record<string, unknown>[] {
    return [
      tweet(0, { media: [photo()] }),
      tweet(1, { media: [photo(), photo({ src: PHOTO_PATH_B, width: 1080, height: 1440 })] }),
      tweet(2, { media: [videoMedia()] }),
      tweet(3, { media: [videoMedia(), photo()] }),
      tweet(4, { media: [videoMedia({ poster: null })] }),
      tweet(5, { author: { name: "", screenName: "onlyhandle" } }),
      tweet(6),
      tweet(7),
      tweet(8),
      tweet(9, {
        media: [
          {
            type: "gif",
            src: "/media/video.twimg.com/tweet_video/gif.mp4",
            poster: "/media/pbs.twimg.com/tweet_video_thumb/gif.jpg",
            original: "https://video.twimg.com/tweet_video/gif.mp4",
            width: 480,
            height: 480,
            durationMs: 3200,
            alt: ""
          }
        ]
      })
    ];
  }

  it("图片帖：photo 全部作为 images、post_type=0、媒体地址绝对化", async () => {
    const { calls, ctx } = feedContext(mappingPage(), "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));
    expect(calls).toHaveLength(1);

    const first = page.posts[0]!;
    expect(first).toMatchObject({
      post_id: tweetId(0),
      provider: "x",
      post_url: "https://x.com/coser/status/" + tweetId(0),
      title: "原神 cosplay 出图",
      author: "Cos 玩家",
      created_at: CREATED_AT_SECONDS,
      cover: BASE + PHOTO_PATH,
      image_count: 1,
      post_type: 0,
      video: null
    });
    expect(first.images).toEqual([{ url: BASE + PHOTO_PATH, width: 1200, height: 1600 }]);
    // tags = 正文 hashtag（去 #、去重、保序）；text 是 tweet.text 原文。
    expect(first.tags).toEqual(["原神", "cosplay"]);
    expect(first.text).toBe("原神 cosplay 出图\n#原神 #cosplay");

    const second = page.posts[1]!;
    expect(second.image_count).toBe(2);
    expect(second.images[1]).toEqual({ url: BASE + PHOTO_PATH_B, width: 1080, height: 1440 });
  });

  it("视频/GIF 帖：images 只有封面、post_type=2，不混入普通 photo", async () => {
    const { ctx } = feedContext(mappingPage(), "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));

    const videoPost = page.posts.find((post) => post.post_id === tweetId(2))!;
    expect(videoPost.post_type).toBe(2);
    expect(videoPost.image_count).toBe(1);
    expect(videoPost.images).toEqual([{ url: BASE + POSTER_PATH, width: 720, height: 1280 }]);
    expect(videoPost.cover).toBe(BASE + POSTER_PATH);
    expect(videoPost.video).toEqual({
      id: tweetId(2),
      cover: BASE + POSTER_PATH,
      width: 720,
      height: 1280
    });

    const mixed = page.posts.find((post) => post.post_id === tweetId(3))!;
    expect(mixed.images.map((image) => image.url)).toEqual([BASE + POSTER_PATH]);

    const gif = page.posts.find((post) => post.post_id === tweetId(9))!;
    expect(gif.post_type).toBe(2);
    expect(gif.images).toEqual([
      { url: BASE + "/media/pbs.twimg.com/tweet_video_thumb/gif.jpg", width: 480, height: 480 }
    ]);
  });

  it("video 帖没有封面时整帖跳过；作者名缺失回退 @screenName", async () => {
    const { ctx } = feedContext(mappingPage(), "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts.map((post) => post.post_id)).not.toContain(tweetId(4));

    const fallback = page.posts.find((post) => post.post_id === tweetId(5))!;
    expect(fallback.author).toBe("@onlyhandle");
    expect(fallback.title).toBe("原神 cosplay 出图");
  });
});

describe("XProvider.fetchFeed 标题与统计", () => {
  it("标题取正文第一行并解码 HTML 实体", async () => {
    const list = tweetPage(8);
    list[0] = tweet(0, { text: "周末 cosplay &amp; 原神出图\n#原神 #cosplay" });
    list[1] = tweet(1, { text: "&lt;cosplay&gt; &#39;quoted&#39; #原神" });
    const { ctx } = feedContext(list, "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));

    expect(page.posts[0]!.title).toBe("周末 cosplay & 原神出图");
    expect(page.posts[1]!.title).toBe("<cosplay> 'quoted' #原神");
  });

  it("created_at 是秒级 Unix 时间戳（Date.parse(createdAt)/1000）", async () => {
    const { ctx } = feedContext(tweetPage(8), "CURSOR1");
    const page = await provider().fetchFeed(ctx, query(game("原神")));
    expect(page.posts[0]!.created_at).toBe(CREATED_AT_SECONDS);
  });
});

describe("XProvider.fetchPost", () => {
  it("图片详情：text 块 + image 块、stats 解析（views 64.6K）、post_url", async () => {
    const { calls, ctx } = detailContext(tweet(0, { media: [photo(), photo({ src: PHOTO_PATH_B, width: 1080, height: 1440 })] }));
    const detail = await provider().fetchPost(ctx, tweetId(0));

    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe("/api/tweet/" + tweetId(0));
    expect(calls[0]!.headers).toMatchObject({ Accept: "application/json" });

    expect(detail).not.toBeNull();
    expect(detail!).toMatchObject({
      post_id: tweetId(0),
      provider: "x",
      post_url: "https://x.com/coser/status/" + tweetId(0),
      title: "原神 cosplay 出图",
      author: "Cos 玩家",
      created_at: CREATED_AT_SECONDS
    });
    expect(detail!.content).toEqual([
      { type: "text", text: "原神 cosplay 出图\n#原神 #cosplay" },
      { type: "image", url: BASE + PHOTO_PATH, width: 1200, height: 1600 },
      { type: "image", url: BASE + PHOTO_PATH_B, width: 1080, height: 1440 }
    ]);
    expect(detail!.images).toEqual([
      { url: BASE + PHOTO_PATH, width: 1200, height: 1600 },
      { url: BASE + PHOTO_PATH_B, width: 1080, height: 1440 }
    ]);
    expect(detail!.stats).toEqual({ likes: 2150, comments: 3, views: 64600 });
    expect(detail!.video).toBeNull();
    expect(detail!.tags).toEqual(["原神", "cosplay"]);
  });

  it("视频详情：video 块带 mp4 绝对地址、封面与整数秒时长", async () => {
    const { ctx } = detailContext(tweet(2, { media: [videoMedia()] }));
    const detail = await provider().fetchPost(ctx, tweetId(2));

    expect(detail!.images).toEqual([]);
    expect(detail!.content).toEqual([
      { type: "text", text: "原神 cosplay 出图\n#原神 #cosplay" },
      {
        type: "video",
        url: BASE + VIDEO_PATH,
        cover: BASE + POSTER_PATH,
        width: 720,
        height: 1280,
        duration: 61
      }
    ]);
    expect(detail!.video).toEqual({
      id: tweetId(2),
      cover: BASE + POSTER_PATH,
      width: 720,
      height: 1280,
      url: BASE + VIDEO_PATH,
      duration: 61
    });
  });

  it("视频帖同时带普通 photo 时：images 只有 photo，video 块排在图片之后", async () => {
    const { ctx } = detailContext(tweet(3, { media: [photo(), videoMedia()] }));
    const detail = await provider().fetchPost(ctx, tweetId(3));
    expect(detail!.images).toEqual([{ url: BASE + PHOTO_PATH, width: 1200, height: 1600 }]);
    expect(detail!.content.map((block) => block.type)).toEqual(["text", "image", "video"]);
  });

  it("正文为空时标题回退 @screenName", async () => {
    const { ctx } = detailContext(tweet(4, { text: "" }));
    const detail = await provider().fetchPost(ctx, tweetId(4));
    expect(detail!.title).toBe("@coser");
    expect(detail!.content.map((block) => block.type)).toEqual(["image"]);
  });

  it("404 返回 null（帖子不存在）", async () => {
    const { ctx } = makeContext(() => jsonResponse({ error: "not found" }, 404));
    await expect(provider().fetchPost(ctx, tweetId(0))).resolves.toBeNull();
  });

  it("tweet 缺失时返回 null", async () => {
    const { ctx } = makeContext(() => jsonResponse({ tweet: null, replies: [] }));
    await expect(provider().fetchPost(ctx, tweetId(0))).resolves.toBeNull();
  });

  it("非数字 ID 直接抛 UpstreamError（不发请求）", async () => {
    const { calls, ctx } = makeContext(() => jsonResponse({ tweet: tweet(0) }));
    await expect(provider().fetchPost(ctx, "abc")).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("HTTP 非 2xx / 非 JSON / retcode 非 0 都抛 UpstreamError", async () => {
    const httpError = makeContext(() => jsonResponse({ error: "search_requires_auth" }, 502));
    const first = await provider()
      .fetchPost(httpError.ctx, tweetId(0))
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(UpstreamError);
    expect((first as UpstreamError).detail).toContain("502");

    const notJson = makeContext(
      () => new Response("<html>oops</html>", { status: 200, headers: { "Content-Type": "text/html" } })
    );
    await expect(provider().fetchPost(notJson.ctx, tweetId(0))).rejects.toBeInstanceOf(UpstreamError);

    const retcode = makeContext(() => jsonResponse({ retcode: 40100, message: "Cookie 失效" }));
    const third = await provider()
      .fetchPost(retcode.ctx, tweetId(0))
      .catch((err: unknown) => err);
    expect(third).toBeInstanceOf(UpstreamError);
    expect((third as UpstreamError).detail).toContain("retcode=40100");
  });

  it("搜索侧非 2xx / retcode 非 0 抛 UpstreamError（路由层转 502）", async () => {
    const httpError = makeContext(() => jsonResponse({ error: "bad gateway" }, 502));
    const first = await provider()
      .fetchFeed(httpError.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(first).toBeInstanceOf(UpstreamError);
    expect((first as UpstreamError).detail).toContain("502");

    const failed = makeContext(() => jsonResponse({ error: "search_requires_auth" }, 401));
    const second = await provider()
      .fetchFeed(failed.ctx, query(game("原神")))
      .catch((err: unknown) => err);
    expect(second).toBeInstanceOf(UpstreamError);
    expect((second as UpstreamError).detail).toContain("search_requires_auth");

    const retcode = makeContext(() => jsonResponse({ retcode: 88, message: "rate limited" }));
    await expect(provider().fetchFeed(retcode.ctx, query(game("原神")))).rejects.toBeInstanceOf(UpstreamError);
  });

  it("tweets 字段缺失时抛 UpstreamError", async () => {
    const { ctx } = makeContext(() => jsonResponse({ cursor: null }));
    await expect(provider().fetchFeed(ctx, query(game("原神")))).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("XProvider.fetchFeed search（关键词搜索）", () => {
  it("search：q 自动补 cosplay 与游戏名、f=latest、游标用 X-Proxy 原始 cursor", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), "NEXT-CURSOR");
    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", cursor: "RAW-CURSOR" })
    );

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe("/api/search");
    expect(url.searchParams.get("q")).toBe("胡桃 cosplay 原神");
    expect(url.searchParams.get("f")).toBe("latest");
    expect(url.searchParams.get("cursor")).toBe("RAW-CURSOR");
    expect(page.posts).toHaveLength(8);
    // search 的 next_cursor 直接是 X-Proxy 原始 cursor，不是 "序号|cursor"。
    expect(page.next_cursor).toBe("NEXT-CURSOR");
    expect(page.has_more).toBe(true);
    // 帖子带 tags（hashtag）与 text。
    expect(page.posts[0]!.tags).toEqual(["原神", "cosplay"]);
    expect(page.posts[0]!.text).toBe("原神 cosplay 出图\n#原神 #cosplay");
  });

  it("buildXSearchQuery：缺 cos 词补 cosplay，缺游戏别名补分区 id，综合分区不补游戏", () => {
    expect(buildXSearchQuery("原神", "胡桃")).toBe("胡桃 cosplay 原神");
    expect(buildXSearchQuery("原神", "胡桃 原神")).toBe("胡桃 原神 cosplay");
    expect(buildXSearchQuery("原神", "cosplay 胡桃")).toBe("cosplay 胡桃 原神");
    expect(buildXSearchQuery("原神", "胡桃 Genshin Impact cosplay")).toBe("胡桃 Genshin Impact cosplay");
    expect(buildXSearchQuery("原神", "Genshin 胡桃 cos")).toBe("Genshin 胡桃 cos");
    expect(buildXSearchQuery("原神", "原神 胡桃 cosplay")).toBe("原神 胡桃 cosplay");
    expect(buildXSearchQuery("鸣潮", " 长离 ")).toBe("长离 cosplay 鸣潮");
    expect(buildXSearchQuery("cosplay", "胡桃")).toBe("胡桃 cosplay");
    expect(buildXSearchQuery("cosplay", "#cosplay 胡桃")).toBe("#cosplay 胡桃");
    expect(buildXSearchQuery("原神", "  ")).toBe("");
  });

  it("search：空 keyword 抛 UpstreamError（不发请求）", async () => {
    const { calls, ctx } = feedContext(tweetPage(8));
    const error = await provider()
      .fetchFeed(ctx, query(game("原神"), "search", { keyword: "   " }))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("搜索");
    expect(calls).toHaveLength(0);
  });

  it("search：关键词里的 # / 空格 / CJK 原样编码进 q", async () => {
    const { calls, ctx } = feedContext(tweetPage(8), "C1");
    await provider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: " #胡桃 原神 " })
    );
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("#胡桃 原神 cosplay");
  });

  it("search：结果仍按分区过滤（只留 cos + 该游戏别名；跳过 sensitive/无媒体/重复）", async () => {
    const list = [
      tweet(0),
      tweet(1, { text: "胡桃 cosplay #原神" }),
      tweet(2, { text: "胡桃 cosplay" }),
      tweet(3, { text: "cosplay #鸣潮" }),
      tweet(4, { sensitive: true }),
      tweet(5, { media: [] }),
      tweet(1)
    ];
    const { ctx, calls } = feedContext(list, "C1");
    const page = await provider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    expect(calls).toHaveLength(1);
    expect(page.posts.map((post) => post.post_id)).toEqual([tweetId(0), tweetId(1)]);
  });

  it("search：cosplay 综合分区仍排除 9 款游戏的帖子", async () => {
    const list = [
      tweet(0, { text: "cosplay 随手拍" }),
      tweet(1, { text: "cosplay #原神" }),
      tweet(2, { text: "cosplay #明日方舟" }),
      tweet(3, { text: "cosplay #Fate" }),
      tweet(4, { text: "cosplay #白银之城" }),
      tweet(5, { text: "cosplay #SilverPalace" }),
      tweet(6, { text: "cosplay #白銀の城" }),
      tweet(7, { text: "cosplay #실버팰리스" })
    ];
    const { ctx, calls } = feedContext(list, "C1");
    const page = await provider().fetchFeed(ctx, query(game("cosplay"), "search", { keyword: "胡桃" }));
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("胡桃 cosplay");
    expect(page.posts.map((post) => post.post_id)).toEqual([tweetId(0), tweetId(3)]);
  });

  it("search：过滤后为空继续往后翻，最多 3 页，cursor 原样串起来", async () => {
    const { calls, ctx } = makeContext((_url, callIndex) => {
      if (callIndex === 0) return jsonResponse(searchBody([tweet(20, { text: "cosplay #鸣潮" })], "C1"));
      if (callIndex === 1) return jsonResponse(searchBody([tweet(21, { media: [] })], "C2"));
      return jsonResponse(searchBody(tweetPage(8), "C3"));
    });
    const page = await provider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));

    expect(calls).toHaveLength(MAX_SEARCH_REQUESTS);
    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.searchParams.get("q")).toBe("胡桃 cosplay 原神");
      expect(url.searchParams.get("f")).toBe("latest");
    }
    expect(new URL(calls[0]!.url).searchParams.get("cursor")).toBeNull();
    expect(new URL(calls[1]!.url).searchParams.get("cursor")).toBe("C1");
    expect(new URL(calls[2]!.url).searchParams.get("cursor")).toBe("C2");
    expect(page.posts).toHaveLength(8);
    expect(page.next_cursor).toBe("C3");
    expect(page.has_more).toBe(true);
  });

  it("search：连续 3 页过滤后为空也停止，透出最后的上游 cursor 供前端续翻", async () => {
    const { calls, ctx } = makeContext((_url, callIndex) =>
      jsonResponse(searchBody([tweet(20 + callIndex, { text: "cosplay #鸣潮" })], "C" + String(callIndex + 1)))
    );
    const page = await provider().fetchFeed(ctx, query(game("原神"), "search", { keyword: "胡桃" }));
    expect(calls).toHaveLength(MAX_SEARCH_REQUESTS);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBe("C3");
    expect(page.has_more).toBe(true);
  });

  it("search：404 / 非 2xx 按现有错误口径抛 UpstreamError", async () => {
    const notFound = makeContext(() => jsonResponse({ error: "not found" }, 404));
    const error = await provider()
      .fetchFeed(notFound.ctx, query(game("原神"), "search", { keyword: "胡桃" }))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("404");
  });

  it("search：上游游标不推进时判定到底，避免死循环", async () => {
    const { calls, ctx } = makeContext(() => jsonResponse(searchBody([tweet(0, { text: "cosplay #鸣潮" })], "SAME")));
    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "胡桃", cursor: "SAME" })
    );
    expect(calls).toHaveLength(1);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });
});

describe("fetchFeed 分页与 query 轮换", () => {
  it("过滤后不足 8 条继续同 query 翻页，cursor 用尽后切下一个 query", async () => {
    const pool = X_QUERY_POOLS["原神"]!;
    const { calls, ctx } = makeContext((_url, callIndex) => {
      if (callIndex === 0) return jsonResponse(searchBody([tweet(0), tweet(1)], "P1"));
      if (callIndex === 1) return jsonResponse(searchBody([tweet(10, { text: "cosplay #崩坏3" })], null));
      return jsonResponse(searchBody([100, 101, 102, 103, 104, 105, 106, 107, 108, 109].map((index) => tweet(index)), "P2B"));
    });

    const page = await provider().fetchFeed(ctx, query(game("原神")));
    expect(calls).toHaveLength(MAX_SEARCH_REQUESTS);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe(pool[0]);
    expect(new URL(calls[0]!.url).searchParams.get("cursor")).toBeNull();
    expect(new URL(calls[1]!.url).searchParams.get("q")).toBe(pool[0]);
    expect(new URL(calls[1]!.url).searchParams.get("cursor")).toBe("P1");
    expect(new URL(calls[2]!.url).searchParams.get("q")).toBe(pool[1]);
    expect(new URL(calls[2]!.url).searchParams.get("cursor")).toBeNull();

    expect(page.posts.map((post) => post.post_id)).toEqual(
      [0, 1, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109].map(tweetId)
    );
    expect(page.next_cursor).toBe("1|P2B");
    expect(page.has_more).toBe(true);
  });

  it("每次 feed 最多打 3 次 X-Proxy，游标指向下一次的位置", async () => {
    const { calls, ctx } = makeContext((_url, callIndex) =>
      jsonResponse(searchBody([tweet(callIndex)], "C" + String(callIndex + 1)))
    );
    const page = await provider().fetchFeed(ctx, query(game("原神")));
    expect(calls).toHaveLength(MAX_SEARCH_REQUESTS);
    expect(page.posts).toHaveLength(3);
    expect(page.next_cursor).toBe("0|C3");
    expect(page.has_more).toBe(true);
  });

  it("query 池用尽后 next_cursor 为 null", async () => {
    const pool = X_QUERY_POOLS["原神"]!;
    const { ctx } = feedContext([tweet(0)], null);
    const page = await provider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: String(pool.length - 1) + "|" }));
    expect(page.posts).toHaveLength(1);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("游标越界时返回空页且不发请求", async () => {
    const { calls, ctx } = feedContext([tweet(0)]);
    const page = await provider().fetchFeed(ctx, query(game("原神"), "hot", { cursor: "99|" }));
    expect(calls).toHaveLength(0);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("428 字符的长 X cursor 原样往返（不截断、不 400）", async () => {
    const longCursor = "A".repeat(428);
    const first = makeContext(() => jsonResponse(searchBody(tweetPage(8), longCursor)));
    const page = await provider().fetchFeed(first.ctx, query(game("原神")));
    expect(page.next_cursor).toBe("0|" + longCursor);
    expect(page.next_cursor!.length).toBeGreaterThanOrEqual(128);
    expect(first.calls).toHaveLength(1);

    const second = makeContext(() => jsonResponse(searchBody(tweetPage(8), null)));
    const next = await provider().fetchFeed(second.ctx, query(game("原神"), "hot", { cursor: page.next_cursor }));
    expect(new URL(second.calls[0]!.url).searchParams.get("cursor")).toBe(longCursor);
    expect(new URL(second.calls[0]!.url).searchParams.get("q")).toBe(X_QUERY_POOLS["原神"]![0]);
    expect(next.next_cursor).toBe("1|");
  });
});

describe("媒体地址与 views 解析", () => {
  it("相对路径拼基址，绝对地址原样返回", () => {
    expect(absoluteMediaUrl("/media/pbs.twimg.com/a.jpg", BASE)).toBe(BASE + "/media/pbs.twimg.com/a.jpg");
    expect(absoluteMediaUrl("media/pbs.twimg.com/a.jpg", BASE + "/")).toBe(BASE + "/media/pbs.twimg.com/a.jpg");
    expect(absoluteMediaUrl("https://cdn.example.com/a.mp4", BASE)).toBe("https://cdn.example.com/a.mp4");
    expect(absoluteMediaUrl("http://127.0.0.1:8787/media/x.jpg", BASE)).toBe("http://127.0.0.1:8787/media/x.jpg");
    expect(absoluteMediaUrl("", BASE)).toBe("");
    expect(absoluteMediaUrl(null, BASE)).toBe("");
  });

  it("views 支持 64.6K / 1.2M / 3.4B / 1,234 / 数字 / 缺失", () => {
    expect(parseViews("64.6K")).toBe(64600);
    expect(parseViews("1.2M")).toBe(1200000);
    expect(parseViews("3.4B")).toBe(3400000000);
    expect(parseViews("1,234")).toBe(1234);
    expect(parseViews("5000")).toBe(5000);
    expect(parseViews(42)).toBe(42);
    expect(parseViews(null)).toBe(0);
    expect(parseViews("")).toBe(0);
    expect(parseViews("很多")).toBe(0);
  });

  it("标题实体解码", () => {
    expect(decodeHtmlEntities("a &amp; b")).toBe("a & b");
    expect(decodeHtmlEntities("&#39;quoted&#39;")).toBe("'quoted'");
    expect(decodeHtmlEntities("&#x4E2D;&#25991;")).toBe("中文");
    expect(decodeHtmlEntities("&lt;cosplay&gt;")).toBe("<cosplay>");
    expect(decodeHtmlEntities("&nbsp;x")).toBe(" x");
    expect(decodeHtmlEntities("&unknown;")).toBe("&unknown;");
  });
});


// ---------------------------------------------------------------------------
// 二步筛选 keywords
// ---------------------------------------------------------------------------

describe("XProvider 二步筛选 keywords", () => {
  function matchingTweet(index: number, text = "胡桃 kigurumi cosplay 出图 #原神 #胡桃 #kigurumi"): Record<string, unknown> {
    return tweet(index, { text });
  }

  function matchingPage(count = 8): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => matchingTweet(index));
  }

  it("hot / latest：每条 query 池 query 都追加 keywords（空格连接），f/游标不变", async () => {
    for (const source of ["hot", "latest"] as const) {
      const { calls, ctx } = feedContext(matchingPage(), "CURSOR1");
      const page = await provider().fetchFeed(
        ctx,
        query(game("原神"), source, { keywords: ["胡桃", "kigurumi"] })
      );

      expect(calls).toHaveLength(1);
      const url = new URL(calls[0]!.url);
      expect(url.searchParams.get("q")).toBe("#cosplay #原神 胡桃 kigurumi");
      expect(url.searchParams.get("f")).toBe(source === "hot" ? "top" : "latest");
      expect(url.searchParams.get("cursor")).toBeNull();

      expect(page.posts).toHaveLength(8);
      expect(page.next_cursor).toBe("0|CURSOR1");
      expect(page.has_more).toBe(true);
    }
  });

  it("query 池轮换时，每条池 query 都追加 keywords（不是只追加到第一条）", async () => {
    const pool = X_QUERY_POOLS["原神"]!;
    const { calls, ctx } = makeContext((_url, callIndex) => {
      if (callIndex === 0) return jsonResponse(searchBody([matchingTweet(0), matchingTweet(1)], "P1"));
      if (callIndex === 1) {
        return jsonResponse(searchBody([tweet(10, { text: "cosplay #崩坏3" })], null));
      }
      return jsonResponse(
        searchBody(
          [100, 101, 102, 103, 104, 105, 106, 107].map((index) => matchingTweet(index)),
          "P2B"
        )
      );
    });

    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "hot", { keywords: ["胡桃", "kigurumi"] })
    );

    expect(calls).toHaveLength(MAX_SEARCH_REQUESTS);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe(pool[0] + " 胡桃 kigurumi");
    expect(new URL(calls[0]!.url).searchParams.get("cursor")).toBeNull();
    expect(new URL(calls[1]!.url).searchParams.get("q")).toBe(pool[0] + " 胡桃 kigurumi");
    expect(new URL(calls[1]!.url).searchParams.get("cursor")).toBe("P1");
    expect(new URL(calls[2]!.url).searchParams.get("q")).toBe(pool[1] + " 胡桃 kigurumi");
    expect(new URL(calls[2]!.url).searchParams.get("cursor")).toBeNull();

    expect(page.posts).toHaveLength(10);
    expect(page.next_cursor).toBe("1|P2B");
    expect(page.has_more).toBe(true);
  });

  it("search + keywords：keyword 后追加 keywords 再走 buildXSearchQuery；f=latest、原始游标不变", async () => {
    const { calls, ctx } = feedContext(matchingPage(), "NEXT-CURSOR");
    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "search", {
        keyword: "胡桃",
        keywords: ["kigurumi"],
        cursor: "RAW-CURSOR"
      })
    );

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("q")).toBe("胡桃 kigurumi cosplay 原神");
    expect(url.searchParams.get("f")).toBe("latest");
    expect(url.searchParams.get("cursor")).toBe("RAW-CURSOR");

    expect(page.posts).toHaveLength(8);
    expect(page.next_cursor).toBe("NEXT-CURSOR");
    expect(page.has_more).toBe(true);
    expect(page.posts[0]!.tags).toEqual(["原神", "胡桃", "kigurumi"]);
    expect(page.posts[0]!.text).toBe("胡桃 kigurumi cosplay 出图 #原神 #胡桃 #kigurumi");
  });

  it("search + keywords：用户关键词全部 AND，命中 title / text / tags / author 任一即可", async () => {
    const list = [
      // title/text/tags 都命中
      matchingTweet(0),
      // 只命中 胡桃 → 丢弃
      tweet(1, { text: "胡桃 cosplay #原神" }),
      // 只命中 kigurumi → 丢弃
      tweet(2, { text: "kigurumi cosplay #原神" }),
      // 作者命中「Kigurumi 作者」+ 标题命中胡桃 → 保留
      tweet(3, {
        text: "胡桃 cosplay #原神",
        author: { name: "Kigurumi 作者", screenName: "kigurumi_author" }
      }),
      // tags 命中 #kigurumi，title 命中胡桃 → 保留
      tweet(4, { text: "胡桃 cosplay #原神 #kigurumi" })
    ];
    const { calls, ctx } = feedContext(list, "C1");
    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "search", { keyword: "cosplay", keywords: ["胡桃", "kigurumi"] })
    );

    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("cosplay 胡桃 kigurumi 原神");
    expect(page.posts.map((post) => post.post_id)).toEqual([0, 3, 4].map(tweetId));
  });

  it("保留 base 过滤（cos/game/sensitive/无媒体）；校验只看用户 keywords，不要求命中基础搜索词", async () => {
    // hot：8 条命中用户关键词（含 author 命中），外加 base 过滤应丢弃的帖
    const list = [
      tweet(0, { text: "kigurumi cosplay #原神" }),
      tweet(1, { text: "cosplay #原神", author: { name: "kigurumi 作者", screenName: "x" } }),
      ...Array.from({ length: 6 }, (_, index) =>
        tweet(index + 2, { text: "kigurumi cosplay #原神" })
      ),
      // base 过滤：sensitive / 纯文字 / 其他游戏
      tweet(20, { sensitive: true, text: "kigurumi cosplay #原神" }),
      tweet(21, { media: [], text: "kigurumi cosplay #原神" }),
      tweet(22, { text: "kigurumi cosplay #鸣潮" })
    ];
    const { calls, ctx } = feedContext(list, "C1");
    const page = await provider().fetchFeed(
      ctx,
      query(game("原神"), "hot", { keywords: ["kigurumi"] })
    );

    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("#cosplay #原神 kigurumi");
    expect(page.posts.map((post) => post.post_id)).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map(tweetId)
    );

    // search：基础搜索词是「胡桃」，但帖子都不含胡桃；只要命中用户关键词 kigurumi 就保留
    const search = feedContext(
      Array.from({ length: 8 }, (_, index) => tweet(index, { text: "kigurumi cosplay #原神" })),
      "NEXT"
    );
    const searchPage = await provider().fetchFeed(
      search.ctx,
      query(game("原神"), "search", { keyword: "胡桃", keywords: ["kigurumi"] })
    );
    expect(search.calls).toHaveLength(1);
    expect(new URL(search.calls[0]!.url).searchParams.get("q")).toBe("胡桃 kigurumi cosplay 原神");
    expect(searchPage.posts).toHaveLength(8);
  });

  it("校验在分页循环之后做：0 命中不额外翻页，next_cursor / has_more 不变", async () => {
    // search：预校验有 8 条（循环正常收尾），但都不命中用户关键词 → 空页 + 原游标
    const search = feedContext(matchingPage(8), "NEXT");
    const searchPage = await provider().fetchFeed(
      search.ctx,
      query(game("原神"), "search", { keyword: "胡桃", keywords: ["不存在"] })
    );
    expect(search.calls).toHaveLength(1);
    expect(searchPage.posts).toEqual([]);
    expect(searchPage.next_cursor).toBe("NEXT");
    expect(searchPage.has_more).toBe(true);

    // hot / latest：同理，不因 0 命中而继续翻页
    const hot = feedContext(matchingPage(8), "CURSOR1");
    const hotPage = await provider().fetchFeed(
      hot.ctx,
      query(game("原神"), "hot", { keywords: ["不存在"] })
    );
    expect(hot.calls).toHaveLength(1);
    expect(hotPage.posts).toEqual([]);
    expect(hotPage.next_cursor).toBe("0|CURSOR1");
    expect(hotPage.has_more).toBe(true);
  });

  it("keywords 为空（省略 / []）时保持原逻辑：q 不追加、search 仍按 keyword 补全", async () => {
    const hot = feedContext(tweetPage(8), "C1");
    await provider().fetchFeed(hot.ctx, query(game("原神"), "hot", { keywords: [] }));
    expect(new URL(hot.calls[0]!.url).searchParams.get("q")).toBe("#cosplay #原神");

    const search = feedContext([matchingTweet(0)], "C1");
    await provider().fetchFeed(
      search.ctx,
      query(game("原神"), "search", { keyword: "胡桃", keywords: [] })
    );
    expect(new URL(search.calls[0]!.url).searchParams.get("q")).toBe("胡桃 cosplay 原神");
  });
});
