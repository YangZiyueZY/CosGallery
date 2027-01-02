import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { UpstreamError } from "../src/lib/errors";
import { validateImageUrl } from "../src/lib/images";
import { MemoryStringCache } from "../src/lib/stringcache";
import type { FetchLike } from "../src/providers/base";
import { createProviders } from "../src/providers/catalog";
import { QQ_GAMES, QqProvider } from "../src/providers/qq";
import { ensureValidCursor } from "../src/routes/shared";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function feedItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "B_abc123_X60",
    title: { contents: [{ text_content: { text: "分享图片" } }] },
    contents: { contents: [{ text_content: { text: "刻晴 COS 正片一组" } }] },
    poster: { nick: "旅行者" },
    createTime: "1796634034",
    channelInfo: { guild_number: "yuanshen" },
    images: [
      { picUrl: "https://channel.qpic.cn/psc?/channel/a!/b=&bo=1", width: 1080, height: 1440 },
      { picUrl: "https://evil.example.com/x.jpg", width: 10, height: 10 }
    ],
    topic_contents: [{ topic_name: "#原神cos#" }, { topic_name: "刻晴" }],
    videos: [],
    total_like: { like_count: 12 },
    commentCount: 3,
    visitorInfo: { viewCount: 456 },
    ...overrides
  };
}

describe("QqProvider", () => {
  const provider = new QqProvider();
  const context = { fetch: vi.fn() as unknown as FetchLike, timeoutMs: 5000 };

  it("meta 暴露 4 个游戏与 hot/latest 来源，且注册顺序为 miyoushe/skland/kuro/qq/weibo/bilibili/hoyolab/x", () => {
    expect(provider.id).toBe("qq");
    expect(provider.name).toBe("QQ 频道");
    expect(provider.games.map((g) => g.id)).toEqual(["原神", "绝区零", "蔚蓝档案", "鸣潮"]);
    expect(provider.games.map((g) => g.aliases)).toEqual([["ys"], ["zzz"], ["碧蓝档案", "ba"], ["ww"]]);
    for (const g of provider.games) {
      expect(g.sources.map((s) => s.id)).toEqual(["hot", "latest"]);
    }
    const ids = createProviders({ stringCache: new MemoryStringCache() }).map((p) => p.id);
    expect(ids).toEqual(["miyoushe", "skland", "kuro", "qq", "weibo", "bilibili", "hoyolab", "x"]);
  });

  it("fetchFeed 发送 sortOption（hot=0/latest=1）、游标原样透传与正确 headers/body", async () => {
    const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
    const fetchMock: FetchLike = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url, init: init ?? {}, body });
      return jsonResponse({
        retcode: 0,
        data: {
          vecFeed: [feedItem()],
          feedAttchInfo: "pageNum=2&top=&feedIndexAttach=1798554527658616832",
          isFinish: 0
        }
      });
    };
    const ctx = { fetch: fetchMock, timeoutMs: 4000 };

    const hot = await provider.fetchFeed(ctx, { game: QQ_GAMES[0]!, source: "hot", keyword: "", cursor: null });
    expect(calls[0]!.url).toContain("GetChannelTimelineFeeds");
    expect(calls[0]!.body.sortOption).toBe(0);
    expect(calls[0]!.body.feedAttchInfo).toBe("");
    expect(calls[0]!.body.count).toBe(10);
    expect(calls[0]!.body.channelSign).toEqual({ guild_id: "89342641637123638", channel_id: "639769143" });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-oidb"]).toContain("0x10f2");
    expect(headers.Cookie).toContain("p_uin=o09000002");
    expect(hot.next_cursor).toBe("pageNum=2&top=&feedIndexAttach=1798554527658616832");
    expect(hot.has_more).toBe(true);

    await provider.fetchFeed(ctx, {
      game: QQ_GAMES[3]!,
      source: "latest",
      keyword: "",
      cursor: "pageNum=2&top=&feedIndexAttach=123"
    });
    expect(calls[1]!.body.sortOption).toBe(1);
    expect(calls[1]!.body.feedAttchInfo).toBe("pageNum=2&top=&feedIndexAttach=123");
    expect((calls[1]!.init.headers as Record<string, string>).Referer).toBe(
      "https://pd.qq.com/g/175g18elhs?subc=41475461&type=7"
    );

    expect(hot.posts).toHaveLength(1);
    const p = hot.posts[0]!;
    expect(p.post_id).toBe("B_abc123_X60");
    expect(p.post_url).toBe("https://pd.qq.com/g/yuanshen/post/B_abc123_X60");
    expect(p.title).toBe("刻晴 COS 正片一组");
    expect(p.author).toBe("旅行者");
    expect(p.created_at).toBe(1796634034);
    expect(p.tags).toEqual(["原神cos", "刻晴"]);
    expect(p.images).toHaveLength(1);
    expect(p.images[0]!.url).toBe("https://channel.qpic.cn/psc?/channel/a!/o=&bo=1");
    expect(p.post_type).toBe(0);
  });

  it("has_more 在 isFinish=1 或 next 为空时为 false，next_cursor 保持上游字符串", async () => {
    const fetchMock: FetchLike = async () =>
      jsonResponse({ retcode: 0, data: { vecFeed: [feedItem()], feedAttchInfo: "", isFinish: 1 } });
    const page = await provider.fetchFeed({ fetch: fetchMock, timeoutMs: 3000 }, { game: QQ_GAMES[0]!, source: "hot", keyword: "", cursor: null });
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);

    const fetchDone: FetchLike = async () =>
      jsonResponse({ retcode: 0, data: { vecFeed: [feedItem()], feedAttchInfo: "pageNum=3&x=1", isFinish: 1 } });
    const page2 = await provider.fetchFeed({ fetch: fetchDone, timeoutMs: 3000 }, { game: QQ_GAMES[0]!, source: "hot", keyword: "", cursor: null });
    expect(page2.next_cursor).toBe("pageNum=3&x=1");
    expect(page2.has_more).toBe(false);
  });

  it("视频帖解析：post_type=2、封面补图、video.id/duration，详情带 playUrl 与秒级 duration 与 stats", async () => {
    const videoFeed = feedItem({
      id: "B_vid999_X60",
      images: [],
      channelInfo: { guild_number: "unknown-slug" },
      videos: [
        {
          fileId: "50154_abc",
          playUrl: "https://qchannelvideo.photo.qq.com/abc.mp4",
          duration: 6988,
          width: 370,
          height: 658,
          cover: { picUrl: "https://channel.qpic.cn/cover!/b=&bo=2", width: 370, height: 658 }
        }
      ]
    });
    const fetchMock: FetchLike = async (url) => {
      if (String(url).includes("GetFeedDetail")) {
        return jsonResponse({ retcode: 0, data: { feed: videoFeed } });
      }
      return jsonResponse({ retcode: 0, data: { vecFeed: [videoFeed], feedAttchInfo: "", isFinish: 1 } });
    };
    const ctx = { fetch: fetchMock, timeoutMs: 3000 };
    const feed = await provider.fetchFeed(ctx, { game: QQ_GAMES[3]!, source: "hot", keyword: "", cursor: null });
    const vp = feed.posts[0]!;
    expect(vp.post_type).toBe(2);
    expect(vp.video).toEqual({
      id: "50154_abc",
      cover: "https://channel.qpic.cn/cover!/o=&bo=2",
      width: 370,
      height: 658
    });
    expect(vp.images).toHaveLength(1);
    expect(vp.images[0]!.url).toBe("https://channel.qpic.cn/cover!/o=&bo=2");
    expect(vp.post_url).toBe("https://pd.qq.com/g/175g18elhs/post/B_vid999_X60");

    const detail = await provider.fetchPost(ctx, "B_vid999_X60");
    expect(detail).not.toBeNull();
    expect(detail!.video).toEqual({
      id: "50154_abc",
      cover: "https://channel.qpic.cn/cover!/o=&bo=2",
      width: 370,
      height: 658,
      url: "https://qchannelvideo.photo.qq.com/abc.mp4",
      duration: 7
    });
    expect(detail!.stats).toEqual({ likes: 12, comments: 3, views: 456 });
    expect(detail!.content.some((b) => b.type === "video" && b.url === "https://qchannelvideo.photo.qq.com/abc.mp4")).toBe(true);
  });

  it("详情 retcode=10000 或非 0 返回 null；非 JSON / HTTP 502 重试 1 次后抛 UpstreamError", async () => {
    const nfFetch = vi.fn(async () => jsonResponse({ retcode: 10000, message: "not found" }));
    expect(await provider.fetchPost({ fetch: nfFetch, timeoutMs: 3000 }, "B_missing")).toBeNull();
    expect(nfFetch).toHaveBeenCalledTimes(1);

    const htmlFetch = vi.fn(async () => new Response("<html>challenge</html>", { status: 200 }));
    await expect(provider.fetchPost({ fetch: htmlFetch, timeoutMs: 3000 }, "B_x")).rejects.toBeInstanceOf(UpstreamError);
    expect(htmlFetch).toHaveBeenCalledTimes(2);

    const badFetch = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    await expect(provider.fetchFeed({ fetch: badFetch, timeoutMs: 3000 }, { game: QQ_GAMES[0]!, source: "hot", keyword: "", cursor: null })).rejects.toBeInstanceOf(UpstreamError);
    expect(badFetch).toHaveBeenCalledTimes(2);
  });

  it("keywords 二步筛选仅过滤 posts，不改 next_cursor / has_more", async () => {
    const fetchMock: FetchLike = async () =>
      jsonResponse({
        retcode: 0,
        data: {
          vecFeed: [
            feedItem({ id: "B_1", title: { contents: [{ text_content: { text: "胡桃 cos" } }] } }),
            feedItem({ id: "B_2", title: { contents: [{ text_content: { text: "刻晴 cos" } }] } })
          ],
          feedAttchInfo: "pageNum=2&top=",
          isFinish: 0
        }
      });
    const page = await provider.fetchFeed(
      { fetch: fetchMock, timeoutMs: 3000 },
      { game: QQ_GAMES[0]!, source: "hot", keyword: "", cursor: null, keywords: ["胡桃"] }
    );
    expect(page.posts.map((p) => p.post_id)).toEqual(["B_1"]);
    expect(page.next_cursor).toBe("pageNum=2&top=");
    expect(page.has_more).toBe(true);
  });

  it("ensureValidCursor('qq') 接受含 = & 的 ASCII 游标，拒绝空白/控制字符/非 ASCII", () => {
    expect(() => ensureValidCursor("qq", "hot", "pageNum=2&top=&feedIndexAttach=123")).not.toThrow();
    expect(() => ensureValidCursor("qq", "hot", "")).toThrow();
    expect(() => ensureValidCursor("qq", "hot", "abc def")).toThrow();
    expect(() => ensureValidCursor("qq", "hot", "abc\n")).toThrow();
    expect(() => ensureValidCursor("qq", "hot", "游标")).toThrow();
  });

  it("图片白名单支持 provider=qq 的 qpic.cn 与 channelr.photo.store.qq.com", () => {
    expect(validateImageUrl("https://channel.qpic.cn/psc?/channel/a!/o=", "qq").provider).toBe("qq");
    expect(validateImageUrl("https://channelr.photo.store.qq.com/psc?/channel/b", "qq").provider).toBe("qq");
    // 发帖人头像（poster.icon.iconUrl）在 thirdqq.qlogo.cn
    expect(validateImageUrl("https://thirdqq.qlogo.cn/g?b=oidb&k=x&s=100", "qq").provider).toBe("qq");
    expect(validateImageUrl("https://sub.qpic.cn/foo.jpg", "qq").provider).toBe("qq");
    expect(() => validateImageUrl("https://evil.example.com/a.jpg", "qq")).toThrow();
  });

  it("路由层 /api/feed 与 /api/posts/:id（含 B_ ID）贯通并返回 404 / 扁平视频字段", async () => {
    const fetchMock: FetchLike = async (url) => {
      if (String(url).includes("GetFeedDetail")) {
        return jsonResponse({ retcode: 10000 });
      }
      return jsonResponse({
        retcode: 0,
        data: {
          vecFeed: [
            feedItem({
              images: [],
              videos: [{ fileId: "vf1", playUrl: "https://qchannelvideo.photo.qq.com/v.mp4", duration: 5000, cover: { picUrl: "https://channel.qpic.cn/vc!/b=" } }]
            })
          ],
          feedAttchInfo: "pageNum=2&feedIndexAttach=1",
          isFinish: 0
        }
      });
    };
    const app = createApp({
      providers: createProviders({ stringCache: new MemoryStringCache() }),
      fetcher: fetchMock
    });
    const env = {
      APP_NAME: "Cos 画廊",
      APP_VERSION: "1.0.0",
      API_VERSION: "1",
      CORS_ORIGINS: "*",
      FEED_TTL: "600",
      POST_TTL: "1800",
      META_TTL: "600",
      RATE_LIMIT_MAX: "1000",
      RATE_LIMIT_WINDOW: "60",
      UPSTREAM_TIMEOUT_MS: "5000"
    };
    const feedRes = await app.request("/api/feed?provider=qq&game=ys&source=hot&refresh=1", {}, env);
    expect(feedRes.status).toBe(200);
    const feedBody = (await feedRes.json()) as { game: string; images: { video_id: string; post_type: number }[] };
    expect(feedBody.game).toBe("原神");
    expect(feedBody.images[0]).toMatchObject({ video_id: "vf1", post_type: 2 });

    const badCursor = await app.request("/api/feed?provider=qq&cursor=bad%20cursor", {}, env);
    expect(badCursor.status).toBe(400);

    const imgRes = await app.request("/api/image?provider=qq&url=https%3A%2F%2Fevil.example.com%2Fa.jpg", {}, env);
    expect(imgRes.status).toBe(400);

    const notFoundRes = await app.request("/api/posts/B_missing_123?provider=qq&refresh=1", {}, env);
    expect(notFoundRes.status).toBe(404);
  });
});
