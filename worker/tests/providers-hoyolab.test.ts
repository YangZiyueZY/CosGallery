import { describe, expect, it, vi } from "vitest";
import { HOYOLAB_GAMES, HOYOLAB_TOPIC_IDS, HoyolabProvider } from "../src/providers/hoyolab";
import type { FeedQuery, GameDescriptor } from "../src/providers/base";
import { UpstreamError } from "../src/lib/errors";

const NOW_MS = 1796634034000;
const YS = HOYOLAB_GAMES[0]!; // 原神 game_id=2
const ZZZ = HOYOLAB_GAMES[1]!; // 绝区零 game_id=8
const SR = HOYOLAB_GAMES[2]!; // 星穹铁道 game_id=6

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  signal: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeRoutedContext(routes: Array<[RegExp, unknown]>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      signal: init?.signal
    });
    for (const [pattern, body] of routes) {
      if (pattern.test(input)) return jsonResponse(body);
    }
    return jsonResponse({ retcode: 404, message: "unexpected" }, 404);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

function query(game: GameDescriptor, source: string, extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game, source, keyword: "", cursor: null, ...extra };
}

const provider = () => new HoyolabProvider();

/** 搜索列表样本（线上实测形状：data.list[].post / user / stat / image_list）。 */
const SEARCH_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    list: [
      {
        post: {
          post_id: "47065045",
          subject: "周末 <hoyolab>cosplay</hoyolab> 出图",
          content: JSON.stringify({ describe: "JSON 里的正文", imgs: [] }),
          game_id: 2,
          view_type: 2,
          created_at: 1791849283
        },
        user: { nickname: "旅行者" },
        stat: { like_num: 10, reply_num: 2, view_num: 300 },
        topics: [{ id: 1, name: "Cosplay" }, { id: 2, name: "cos正片" }],
        image_list: [
          { url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024, format: "WEBP" },
          { url: "https://upload-os-bbs.hoyolab.com/b.webp", width: 1080, height: 1440, format: "WEBP" }
        ]
      },
      {
        // 只有 post.images（纯 URL 数组）的兜底形态
        post: {
          post_id: "47065046",
          subject: "coser的日常",
          content: "纯文本正文",
          game_id: 2,
          view_type: 2,
          created_at: 1791849290,
          topics: [{ id: 3, name: "coser的日常" }],
          images: ["https://upload-os-bbs.hoyolab.com/c.webp"]
        },
        user: { nickname: "荧" },
        stat: {},
        image_list: []
      },
      {
        // YouTube 视频帖（view_type=5）→ 跳过
        post: {
          post_id: "47065047",
          subject: "视频帖",
          game_id: 2,
          view_type: 5,
          created_at: 1791849300,
          video: { url: "https://www.youtube.com/embed/abc" }
        },
        user: { nickname: "某人" },
        image_list: [{ url: "https://upload-os-bbs.hoyolab.com/cover.webp", width: 1280, height: 720 }]
      },
      {
        // 无图帖 → 跳过
        post: { post_id: "47065048", subject: "纯文本", game_id: 2, view_type: 2, created_at: 1791849400 },
        user: { nickname: "某人" }
      }
    ],
    is_last: false,
    next_offset: 2
  }
};

/** 话题列表样本：data.list / last_id 游标 / is_last。 */
const TOPIC_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    list: [
      {
        post: {
          post_id: "47065100",
          subject: "Cosplay 合集",
          game_id: 2,
          view_type: 2,
          created_at: 1791849500
        },
        user: { nickname: "刻晴" },
        image_list: [{ url: "https://upload-os-bbs.hoyolab.com/topic1.webp", width: 1200, height: 1600 }]
      }
    ],
    last_id: "4711",
    is_last: false
  }
};

const DETAIL_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    post: {
      post: {
        post_id: "47065045",
        subject: "周末 <hoyolab>cosplay</hoyolab> 出图",
        game_id: 2,
        view_type: 2,
        created_at: 1791849283,
        content: JSON.stringify({ describe: "今天出刻晴~", imgs: ["https://upload-os-bbs.hoyolab.com/a.webp"] })
      },
      user: { nickname: "旅行者" },
      stat: { like_num: 10, reply_num: 2, view_num: 300 },
      topics: [{ id: 1, name: "Cosplay" }, { id: 2, name: "cos正片" }],
      image_list: [{ url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024, format: "WEBP" }]
    }
  }
};

describe("HoYoLAB 游戏与来源配置", () => {
  it("id/name/imageHosts 与后端一致", () => {
    const instance = provider();
    expect(instance.id).toBe("hoyolab");
    expect(instance.name).toBe("HoYoLAB");
    expect(instance.imageHosts).toEqual(["upload-os-bbs.hoyolab.com", "*.hoyolab.com"]);
  });

  it("游戏顺序 原神 / 绝区零 / 星穹铁道，gameId 2 / 8 / 6", () => {
    expect(HOYOLAB_GAMES.map((game) => game.id)).toEqual(["原神", "绝区零", "星穹铁道"]);
    expect(HOYOLAB_GAMES.map((game) => game.gameId)).toEqual([2, 8, 6]);
    expect(HOYOLAB_GAMES.map((game) => game.aliases)).toEqual([
      ["Genshin Impact", "Genshin", "GI", "原"],
      ["Zenless Zone Zero", "ZZZ", "绝"],
      ["Honkai: Star Rail", "Star Rail", "HSR", "星铁"]
    ]);
  });

  it("来源：原神/星穹铁道有 Cos 话题，绝区零只有 cos + search", () => {
    expect(YS.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);
    expect(SR.sources.map((source) => source.id)).toEqual(["topic", "cos", "search"]);
    expect(ZZZ.sources.map((source) => source.id)).toEqual(["cos", "search"]);
    expect(YS.sources.map((source) => source.label)).toEqual(["Cos 话题", "Cos 搜索", "搜索"]);
    expect(HOYOLAB_TOPIC_IDS).toEqual({ 原神: [358, 942], 星穹铁道: [418333] });
  });

  it("绝区零不支持 topic 来源", async () => {
    const { ctx } = makeRoutedContext([[/topic\/post\/new/, TOPIC_SAMPLE]]);
    await expect(provider().fetchFeed(ctx, query(ZZZ, "topic"))).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("HoyolabProvider.fetchFeed 搜索 / cos", () => {
  it("GET 参数与请求头符合实测口径，解析帖子并去掉标题高亮标签", async () => {
    const { calls, ctx } = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    const page = await provider().fetchFeed(ctx, query(YS, "cos"));

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://bbs-api-os.hoyolab.com/community/search/wapi/search/post");
    expect(calls[0]!.method).toBe("GET");
    expect(url.searchParams.get("keyword")).toBe("cosplay");
    expect(url.searchParams.get("game_id")).toBe("2");
    expect(url.searchParams.get("page_size")).toBe("20");
    expect(url.searchParams.get("page_num")).toBe("1");
    expect(url.searchParams.get("scene")).toBe("SCENE_GENERAL");
    expect(url.searchParams.get("order_type")).toBe("2");
    expect(calls[0]!.signal).toBeDefined();

    const headers = calls[0]!.headers;
    expect(headers["User-Agent"]).toMatch(/^Mozilla\/5\.0 .*Chrome\/131/);
    expect(headers).toMatchObject({
      Accept: "application/json",
      Referer: "https://www.hoyolab.com/",
      Origin: "https://www.hoyolab.com",
      "x-rpc-language": "zh-cn"
    });

    expect(page.posts).toHaveLength(2);
    const first = page.posts[0]!;
    expect(first).toMatchObject({
      post_id: "47065045",
      provider: "hoyolab",
      post_url: "https://www.hoyolab.com/article/47065045",
      title: "周末 cosplay 出图",
      author: "旅行者",
      created_at: 1791849283,
      cover: "https://upload-os-bbs.hoyolab.com/a.webp",
      image_count: 2,
      post_type: 0,
      video: null
    });
    expect(first.images).toEqual([
      { url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024 },
      { url: "https://upload-os-bbs.hoyolab.com/b.webp", width: 1080, height: 1440 }
    ]);
    // 列表 tags 取 item.topics[].name；text 兼容 JSON describe。
    expect(first.tags).toEqual(["Cosplay", "cos正片"]);
    expect(first.text).toBe("JSON 里的正文");

    const second = page.posts[1]!;
    expect(second.images).toEqual([
      { url: "https://upload-os-bbs.hoyolab.com/c.webp", width: null, height: null }
    ]);
    // topics 只挂在 post 内层时也能兜底取到；纯文本正文原样作为 text。
    expect(second.tags).toEqual(["coser的日常"]);
    expect(second.text).toBe("纯文本正文");

    // 视频帖与无图帖都被跳过
    expect(page.posts.map((post) => post.post_id)).not.toContain("47065047");
    expect(page.posts.map((post) => post.post_id)).not.toContain("47065048");

    expect(page.next_cursor).toBe("2");
    expect(page.has_more).toBe(true);
  });

  it("search 源透传调用方 keyword，cursor 转 page_num", async () => {
    const { calls, ctx } = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    await provider().fetchFeed(ctx, query(YS, "search", { keyword: " 刻晴 ", cursor: "3" }));

    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("keyword")).toBe("刻晴");
    expect(url.searchParams.get("page_num")).toBe("3");
  });

  it("cos 源固定 keyword=cosplay（忽略调用方 keyword）", async () => {
    const { calls, ctx } = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    await provider().fetchFeed(ctx, query(YS, "cos", { keyword: "随便" }));
    expect(new URL(calls[0]!.url).searchParams.get("keyword")).toBe("cosplay");
  });

  it("按游戏透传 game_id：绝区零 8 / 星穹铁道 6", async () => {
    const { calls, ctx } = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    await provider().fetchFeed(ctx, query(ZZZ, "cos"));
    await provider().fetchFeed(ctx, query(SR, "search", { keyword: "cosplay" }));
    expect(new URL(calls[0]!.url).searchParams.get("game_id")).toBe("8");
    expect(new URL(calls[1]!.url).searchParams.get("game_id")).toBe("6");
  });

  it("is_last=true 时 next_cursor 为 null", async () => {
    const { ctx } = makeRoutedContext([
      [/search\/post/, { ...SEARCH_SAMPLE, data: { ...SEARCH_SAMPLE.data, is_last: true } }]
    ]);
    const page = await provider().fetchFeed(ctx, query(YS, "cos"));
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });

  it("next_offset 缺失时退回 page_num + 1", async () => {
    const { ctx } = makeRoutedContext([
      [/search\/post/, { retcode: 0, data: { list: SEARCH_SAMPLE.data.list, is_last: false } }]
    ]);
    const page = await provider().fetchFeed(ctx, query(YS, "cos", { cursor: "2" }));
    expect(page.next_cursor).toBe("3");
    expect(page.has_more).toBe(true);
  });

  it("整页都是无图视频帖时最多再翻 3 页，拿到内容就收尾", async () => {
    const videoOnly = (postId: string) => ({
      post: { post_id: postId, subject: "视频", game_id: 2, view_type: 5, created_at: 1791849300 },
      user: { nickname: "某人" },
      image_list: [{ url: `https://upload-os-bbs.hoyolab.com/${postId}.webp`, width: 1080, height: 1920 }]
    });
    const calls: Call[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        signal: init?.signal
      });
      const pageNum = Number(new URL(input).searchParams.get("page_num"));
      if (pageNum <= 3) {
        return jsonResponse({
          retcode: 0,
          data: { list: [videoOnly(`video-${pageNum}`)], is_last: false, next_offset: pageNum + 1 }
        });
      }
      return jsonResponse({
        retcode: 0,
        data: {
          list: [
            {
              post: { post_id: "47065999", subject: "终于有图", game_id: 2, view_type: 2, created_at: 1791849999 },
              user: { nickname: "旅行者" },
              image_list: [{ url: "https://upload-os-bbs.hoyolab.com/ok.webp", width: 100, height: 200 }]
            }
          ],
          is_last: false,
          next_offset: pageNum + 1
        }
      });
    });
    const ctx = { fetch, timeoutMs: 5000, now: () => NOW_MS };

    const page = await provider().fetchFeed(ctx as never, query(YS, "cos"));
    expect(calls).toHaveLength(4);
    expect(new URL(calls[3]!.url).searchParams.get("page_num")).toBe("4");
    expect(page.posts.map((post) => post.post_id)).toEqual(["47065999"]);
    expect(page.next_cursor).toBe("5");
    expect(page.has_more).toBe(true);
  });

  it("连续 4 页都无内容时返回空页（不再无限翻页）", async () => {
    const calls: Call[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        signal: init?.signal
      });
      const pageNum = Number(new URL(input).searchParams.get("page_num"));
      return jsonResponse({
        retcode: 0,
        data: { list: [], is_last: false, next_offset: pageNum + 1 }
      });
    });
    const ctx = { fetch, timeoutMs: 5000, now: () => NOW_MS };
    const page = await provider().fetchFeed(ctx as never, query(YS, "cos"));
    expect(calls).toHaveLength(4);
    expect(page.posts).toHaveLength(0);
    expect(page.next_cursor).toBe("5");
  });

  it("搜索 retcode≠0 抛 UpstreamError", async () => {
    const { ctx } = makeRoutedContext([[/search\/post/, { retcode: 10001, message: "系统错误" }]]);
    const error = await provider()
      .fetchFeed(ctx, query(YS, "cos"))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("10001");
  });
});

describe("HoyolabProvider.fetchFeed 话题", () => {
  it("首页 topic_id=358 且 last_id=0，返回 topicIndex:lastId 游标", async () => {
    const { calls, ctx } = makeRoutedContext([[/topic\/post\/new/, TOPIC_SAMPLE]]);
    const page = await provider().fetchFeed(ctx, query(YS, "topic"));

    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://bbs-api-os.hoyolab.com/community/painter/wapi/topic/post/new");
    expect(url.searchParams.get("topic_id")).toBe("358");
    expect(url.searchParams.get("page_size")).toBe("20");
    expect(url.searchParams.get("last_id")).toBe("0");

    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]).toMatchObject({
      post_id: "47065100",
      post_url: "https://www.hoyolab.com/article/47065100",
      title: "Cosplay 合集",
      author: "刻晴"
    });
    expect(page.posts[0]!.images).toEqual([
      { url: "https://upload-os-bbs.hoyolab.com/topic1.webp", width: 1200, height: 1600 }
    ]);
    expect(page.next_cursor).toBe("0:4711");
    expect(page.has_more).toBe(true);
  });

  it("游标 0:4711 → 同一话题翻页；is_last 时切到下一个话题（1:0）", async () => {
    const { calls, ctx } = makeRoutedContext([
      [/topic\/post\/new/, TOPIC_SAMPLE],
      [
        /last_id=4711/,
        { retcode: 0, data: { list: TOPIC_SAMPLE.data.list, last_id: "9999", is_last: true } }
      ]
    ]);
    const page = await provider().fetchFeed(ctx, query(YS, "topic", { cursor: "0:4711" }));
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("topic_id")).toBe("358");
    expect(url.searchParams.get("last_id")).toBe("4711");
    // 358 讲完切到 942，游标回到该话题首页（last_id=0）
    expect(page.next_cursor).toBe("1:0");
    expect(page.has_more).toBe(true);

    const { calls: calls2, ctx: ctx2 } = makeRoutedContext([[/topic\/post\/new/, TOPIC_SAMPLE]]);
    await provider().fetchFeed(ctx2, query(YS, "topic", { cursor: "1:0" }));
    const next = new URL(calls2[0]!.url);
    expect(next.searchParams.get("topic_id")).toBe("942");
    expect(next.searchParams.get("last_id")).toBe("0");
  });

  it("最后一页且没有下一个话题时 next_cursor 为 null", async () => {
    const { ctx } = makeRoutedContext([
      [
        /topic\/post\/new/,
        { retcode: 0, data: { list: TOPIC_SAMPLE.data.list, last_id: "9999", is_last: true } }
      ]
    ]);
    const page = await provider().fetchFeed(ctx, query(SR, "topic"));
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("星穹铁道话题 topic_id=418333", async () => {
    const { calls, ctx } = makeRoutedContext([[/topic\/post\/new/, TOPIC_SAMPLE]]);
    await provider().fetchFeed(ctx, query(SR, "topic"));
    expect(new URL(calls[0]!.url).searchParams.get("topic_id")).toBe("418333");
  });

  it("整页无图视频帖时同话题继续翻页（游标仍指向同话题）", async () => {
    const calls: Call[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        signal: init?.signal
      });
      const lastId = new URL(input).searchParams.get("last_id");
      if (lastId === "0") {
        return jsonResponse({
          retcode: 0,
          data: {
            list: [
              {
                post: { post_id: "video-1", subject: "视频帖", game_id: 2, view_type: 5, created_at: 1791849300 },
                user: { nickname: "某人" },
                image_list: [{ url: "https://upload-os-bbs.hoyolab.com/v.webp", width: 1080, height: 1920 }]
              }
            ],
            last_id: "2000",
            is_last: false
          }
        });
      }
      return jsonResponse({ retcode: 0, data: { list: TOPIC_SAMPLE.data.list, last_id: "3000", is_last: false } });
    });
    const ctx = { fetch, timeoutMs: 5000, now: () => NOW_MS };

    const page = await provider().fetchFeed(ctx as never, query(YS, "topic", { cursor: "1:0" }));
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!.url).searchParams.get("topic_id")).toBe("942");
    expect(new URL(calls[1]!.url).searchParams.get("last_id")).toBe("2000");
    expect(page.posts.map((post) => post.post_id)).toEqual(["47065100"]);
    expect(page.next_cursor).toBe("1:3000");
  });

  it("按 game_id 兜底过滤跨游戏帖", async () => {
    const list = [
      {
        post: { post_id: "zzz-1", subject: "绝区零 Cos", game_id: 8, view_type: 2, created_at: 1791849600 },
        user: { nickname: "绳匠" },
        image_list: [{ url: "https://upload-os-bbs.hoyolab.com/z.webp", width: 100, height: 100 }]
      },
      {
        post: { post_id: "ys-1", subject: "原神 Cos", game_id: 2, view_type: 2, created_at: 1791849700 },
        user: { nickname: "旅行者" },
        image_list: [{ url: "https://upload-os-bbs.hoyolab.com/y.webp", width: 100, height: 100 }]
      }
    ];
    const { ctx } = makeRoutedContext([
      [/topic\/post\/new/, { retcode: 0, data: { list, last_id: "4711", is_last: false } }]
    ]);
    const page = await provider().fetchFeed(ctx, query(YS, "topic"));
    expect(page.posts.map((post) => post.post_id)).toEqual(["ys-1"]);
  });
});

describe("HoyolabProvider.fetchPost", () => {
  it("详情：parses content JSON 的 describe、图片块与统计", async () => {
    const { calls, ctx } = makeRoutedContext([[/getPostFull/, DETAIL_SAMPLE]]);
    const detail = await provider().fetchPost(ctx, "47065045");

    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://bbs-api-os.hoyolab.com/community/post/wapi/getPostFull");
    expect(url.searchParams.get("post_id")).toBe("47065045");

    expect(detail).not.toBeNull();
    expect(detail!.post_id).toBe("47065045");
    expect(detail!.provider).toBe("hoyolab");
    expect(detail!.post_url).toBe("https://www.hoyolab.com/article/47065045");
    expect(detail!.title).toBe("周末 cosplay 出图");
    expect(detail!.author).toBe("旅行者");
    expect(detail!.created_at).toBe(1791849283);
    expect(detail!.content[0]).toEqual({ type: "text", text: "今天出刻晴~" });
    expect(detail!.content[1]).toEqual({
      type: "image",
      url: "https://upload-os-bbs.hoyolab.com/a.webp",
      width: 2268,
      height: 3024
    });
    expect(detail!.images).toEqual([
      { url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024 }
    ]);
    expect(detail!.stats).toEqual({ likes: 10, comments: 2, views: 300 });
    expect(detail!.video).toBeNull();
    // 详情 tags 取 data.post.topics[].name。
    expect(detail!.tags).toEqual(["Cosplay", "cos正片"]);
  });

  it("content 不是 JSON 时按原文去掉 HTML 标签", async () => {
    const body = {
      retcode: 0,
      data: {
        post: {
          post: {
            post_id: "47065045",
            subject: "无 JSON 正文",
            game_id: 2,
            view_type: 2,
            created_at: 1791849283,
            content: "<p>第一行</p><p>第二行&nbsp;结束</p>"
          },
          user: { nickname: "旅行者" },
          stat: {},
          image_list: [{ url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 10, height: 20 }]
        }
      }
    };
    const { ctx } = makeRoutedContext([[/getPostFull/, body]]);
    const detail = await provider().fetchPost(ctx, "47065045");
    expect(detail!.content[0]).toEqual({ type: "text", text: "第一行\n第二行 结束" });
  });

  it("content 是坏 JSON 时降级为原文（去标签）", async () => {
    const body = {
      retcode: 0,
      data: {
        post: {
          post: { post_id: "47065045", subject: "坏 JSON", game_id: 2, view_type: 2, created_at: 1, content: "{oops <b>粗体</b>" },
          user: { nickname: "旅行者" },
          stat: {},
          image_list: [{ url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 10, height: 20 }]
        }
      }
    };
    const { ctx } = makeRoutedContext([[/getPostFull/, body]]);
    const detail = await provider().fetchPost(ctx, "47065045");
    expect(detail!.content[0]).toEqual({ type: "text", text: "{oops 粗体" });
  });

  it("detail retcode=1034 帖子不存在返回 null；其它 retcode≠0 抛 UpstreamError", async () => {
    const { ctx } = makeRoutedContext([[/getPostFull/, { retcode: 1034, message: "帖子不存在" }]]);
    await expect(provider().fetchPost(ctx, "47065045")).resolves.toBeNull();
    const { ctx: ctxOther } = makeRoutedContext([[/getPostFull/, { retcode: 10001, message: "系统错误" }]]);
    const error = await provider()
      .fetchPost(ctx, "47065045")
      .then(() => provider().fetchPost(ctxOther, "47065045"))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).detail).toContain("10001");
  });

  it("data.post 缺失时返回 null；非法 ID 报错", async () => {
    const { ctx } = makeRoutedContext([[/getPostFull/, { retcode: 0, data: {} }]]);
    await expect(provider().fetchPost(ctx, "47065045")).resolves.toBeNull();

    const { ctx: ctx2 } = makeRoutedContext([[/getPostFull/, DETAIL_SAMPLE]]);
    await expect(provider().fetchPost(ctx2, "abc")).rejects.toMatchObject({ status: 400 });
  });

  it("HTTP 非 200 抛 UpstreamError", async () => {
    const fetch = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    const ctx = { fetch, timeoutMs: 5000, now: () => NOW_MS };
    await expect(provider().fetchPost(ctx as never, "47065045")).rejects.toBeInstanceOf(UpstreamError);
  });
});


// ---------------------------------------------------------------------------
// 二步筛选 keywords
// ---------------------------------------------------------------------------

function keywordItem(
  postId: string,
  subject: string,
  options: { text?: string; topics?: string[]; author?: string } = {}
): Record<string, unknown> {
  return {
    post: {
      post_id: postId,
      subject,
      content: options.text ?? "正文",
      game_id: 2,
      view_type: 2,
      created_at: 1791849283
    },
    user: { nickname: options.author ?? "作者" },
    topics: (options.topics ?? ["Cosplay"]).map((name) => ({ name })),
    image_list: [
      { url: `https://upload-os-bbs.hoyolab.com/${postId}.webp`, width: 1200, height: 1600 }
    ]
  };
}

function keywordPayload(list: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { retcode: 0, message: "OK", data: { list, is_last: false, next_offset: 2, ...extra } };
}

describe("HoyolabProvider 二步筛选 keywords", () => {
  it("cos + keywords：上游 keyword = cosplay + keywords；保留 game_id / page_size / page_num；校验用户 keywords", async () => {
    const payload = keywordPayload(
      [
        keywordItem("1", "kigurumi 出图"),
        // 只命中基础词 cosplay，未命中用户关键词 → 丢弃
        keywordItem("2", "cosplay 出图"),
        keywordItem("3", "普通出图", { text: "kigurumi 正文" }),
        keywordItem("4", "普通出图", { author: "KIGURUMI 作者" }),
        keywordItem("5", "普通出图", { topics: ["#kigurumi"] }),
        keywordItem("6", "普通出图")
      ],
      { next_offset: 3 }
    );
    const { calls, ctx } = makeRoutedContext([[/search\/post/, payload]]);
    const page = await provider().fetchFeed(
      ctx,
      query(YS, "cos", { keywords: ["kigurumi"], cursor: "2" })
    );

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/community/search/wapi/search/post");
    expect(url.searchParams.get("keyword")).toBe("cosplay kigurumi");
    expect(url.searchParams.get("game_id")).toBe("2");
    expect(url.searchParams.get("page_size")).toBe("20");
    expect(url.searchParams.get("page_num")).toBe("2");
    expect(url.searchParams.get("scene")).toBe("SCENE_GENERAL");
    expect(url.searchParams.get("order_type")).toBe("2");

    expect(page.posts.map((post) => post.post_id)).toEqual(["1", "3", "4", "5"]);
    // 校验用的 tags/text 仍返回
    expect(page.posts[0]!.tags).toEqual(["Cosplay"]);
    expect(page.posts[1]!.text).toBe("kigurumi 正文");
    expect(page.next_cursor).toBe("3");
    expect(page.has_more).toBe(true);
  });

  it("search + keywords：上游 keyword = 用户搜索词 + keywords；校验只针对用户 keywords", async () => {
    const payload = keywordPayload([
      // 不含基础搜索词「胡桃」，但命中用户关键词 kigurumi 就保留
      keywordItem("11", "kigurumi 出图"),
      keywordItem("12", "胡桃 出图"),
      keywordItem("13", "普通出图", { topics: ["#kigurumi"] })
    ]);
    const { calls, ctx } = makeRoutedContext([[/search\/post/, payload]]);
    const page = await provider().fetchFeed(
      ctx,
      query(YS, "search", { keyword: " 胡桃 ", keywords: ["kigurumi"] })
    );

    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("keyword")).toBe("胡桃 kigurumi");
    expect(url.searchParams.get("game_id")).toBe("2");
    expect(url.searchParams.get("page_num")).toBe("1");
    expect(page.posts.map((post) => post.post_id)).toEqual(["11", "13"]);
    expect(page.next_cursor).toBe("2");
    expect(page.has_more).toBe(true);
  });

  it("topic + keywords 改走搜索接口：cosplay + keywords、保留 game_id、游标用 page_num", async () => {
    const payload = keywordPayload([
      keywordItem("21", "kigurumi 合集"),
      keywordItem("22", "普通合集"),
      keywordItem("23", "普通合集", { topics: ["#kigurumi"] })
    ]);
    const { calls, ctx } = makeRoutedContext([[/search\/post/, payload]]);
    const page = await provider().fetchFeed(ctx, query(YS, "topic", { keywords: ["kigurumi"] }));

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe(
      "https://bbs-api-os.hoyolab.com/community/search/wapi/search/post"
    );
    expect(url.searchParams.get("keyword")).toBe("cosplay kigurumi");
    expect(url.searchParams.get("game_id")).toBe("2");
    expect(url.searchParams.get("page_size")).toBe("20");
    expect(url.searchParams.get("page_num")).toBe("1");
    // 不再走话题接口参数
    expect(url.searchParams.has("topic_id")).toBe(false);
    expect(url.searchParams.has("last_id")).toBe(false);

    expect(page.posts.map((post) => post.post_id)).toEqual(["21", "23"]);
    expect(page.next_cursor).toBe("2");
    expect(page.has_more).toBe(true);

    // 第二页：topic 的复合游标不参与，直接按 search 的 page_num 解析
    await provider().fetchFeed(ctx, query(YS, "topic", { keywords: ["kigurumi"], cursor: "3" }));
    expect(new URL(calls[1]!.url).searchParams.get("page_num")).toBe("3");
  });

  it("topic / cos 带 keywords 时 0 命中只丢帖子，搜索游标与 has_more 仍按上游结果返回", async () => {
    const payload = keywordPayload([keywordItem("31", "kigurumi 出图")]);
    const topic = makeRoutedContext([[/search\/post/, payload]]);
    const topicPage = await provider().fetchFeed(topic.ctx, query(YS, "topic", { keywords: ["不存在"] }));
    expect(topic.calls).toHaveLength(1);
    expect(topicPage.posts).toEqual([]);
    expect(topicPage.next_cursor).toBe("2");
    expect(topicPage.has_more).toBe(true);

    const cos = makeRoutedContext([[/search\/post/, payload]]);
    const cosPage = await provider().fetchFeed(cos.ctx, query(YS, "cos", { keywords: ["不存在"] }));
    expect(cos.calls).toHaveLength(1);
    expect(cosPage.posts).toEqual([]);
    expect(cosPage.next_cursor).toBe("2");
    expect(cosPage.has_more).toBe(true);

    // 上游 is_last=true 时仍按原口径到底
    const last = makeRoutedContext([
      [/search\/post/, keywordPayload([keywordItem("32", "kigurumi 出图")], { is_last: true })]
    ]);
    const lastPage = await provider().fetchFeed(last.ctx, query(YS, "cos", { keywords: ["不存在"] }));
    expect(lastPage.posts).toEqual([]);
    expect(lastPage.next_cursor).toBeNull();
    expect(lastPage.has_more).toBe(false);
  });

  it("keywords 为空时保持原逻辑：topic 仍走话题接口，cos/search 的 keyword 不变", async () => {
    const topic = makeRoutedContext([[/topic\/post\/new/, TOPIC_SAMPLE]]);
    const topicPage = await provider().fetchFeed(topic.ctx, query(YS, "topic", { keywords: [] }));
    const topicUrl = new URL(topic.calls[0]!.url);
    expect(topicUrl.pathname).toBe("/community/painter/wapi/topic/post/new");
    expect(topicUrl.searchParams.get("topic_id")).toBe("358");
    expect(topicUrl.searchParams.get("last_id")).toBe("0");
    expect(topicPage.next_cursor).toBe("0:4711");

    const cos = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    await provider().fetchFeed(cos.ctx, query(YS, "cos", { keywords: [] }));
    expect(new URL(cos.calls[0]!.url).searchParams.get("keyword")).toBe("cosplay");

    const search = makeRoutedContext([[/search\/post/, SEARCH_SAMPLE]]);
    await provider().fetchFeed(search.ctx, query(YS, "search", { keyword: " 刻晴 ", keywords: [] }));
    expect(new URL(search.calls[0]!.url).searchParams.get("keyword")).toBe("刻晴");
  });
});
