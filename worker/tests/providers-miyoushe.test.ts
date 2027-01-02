import { describe, expect, it, vi } from "vitest";
import { MiyousheProvider, MIYOUSHE_GAMES, type MiyousheGame } from "../src/providers/miyoushe";
import type { FeedQuery, GameDescriptor } from "../src/providers/base";
import { UpstreamError } from "../src/lib/errors";

const NOW_MS = 1796634034000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeContext(body: unknown, status = 200) {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: string) => {
    calls.push(input);
    return jsonResponse(body, status);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

const FEED_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    last_id: 1796634034,
    is_last: false,
    list: [
      {
        post: {
          post_id: 80093960,
          subject: "心海兔兔",
          content: "列表正文（纯文本）",
          cover: "https://upload-bbs.miyoushe.com/cover.jpg",
          created_at: 1796634034,
          images: [
            "https://upload-bbs.miyoushe.com/a.jpg",
            "https://upload-bbs.miyoushe.com/b.jpg",
            "https://upload-bbs.miyoushe.com/a.jpg"
          ]
        },
        topics: [
          { id: 1, name: "Cosplay" },
          { id: 2, name: "cos正片" }
        ],
        user: { nickname: "白昼泠泠" }
      },
      { post: null, user: { nickname: "坏数据" } },
      {
        post: {
          post_id: 80093961,
          subject: "第二帖",
          cover: "",
          created_at: 1796634000,
          images: ["https://upload-bbs.miyoushe.com/c.jpg"]
        },
        user: { nickname: "作者2" }
      }
    ]
  }
};

const DETAIL_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    post: {
      post: {
        post_id: 80093960,
        subject: "心海兔兔",
        content: JSON.stringify({ describe: "今天的图" }),
        created_at: 1796634034,
        f_forum_id: 49,
        images: ["https://upload-bbs.miyoushe.com/a.jpg", "https://upload-bbs.miyoushe.com/b.jpg"]
      },
      forum: { id: 49, name: "原神" },
      user: { nickname: "白昼泠泠" },
      stat: { like_num: 12, reply_num: 3, view_num: 4567 },
      image_list: [
        { url: "https://upload-bbs.miyoushe.com/a.jpg", width: 2160, height: 3840 },
        { url: "https://upload-bbs.miyoushe.com/b.jpg", width: 1080, height: 1920 }
      ],
      topics: [
        { id: 1, name: "Cosplay" },
        { id: 2, name: "cos正片" },
        { id: 3, name: "坏灭肇始之时" },
        { id: 4, name: "安娜丝塔夏" }
      ]
    }
  }
};

/** 列表里的视频帖：view_type=5 + vod_list，post.images 为空。 */
const VIDEO_FEED_SAMPLE = {
  retcode: 0,
  data: {
    last_id: 1796634034,
    is_last: false,
    list: [
      {
        post: {
          post_id: 80180572,
          subject: "视频 Cosplay",
          content: "视频帖正文",
          created_at: 1796634034,
          view_type: 5,
          images: [],
          vod_list: [
            {
              id: "vod-80180572",
              duration: 17183,
              cover: "https://upload-bbs.miyoushe.com/video-cover.jpg",
              resolutions: [
                {
                  url: "https://prod-vod-sign.miyoushe.com/720p.mp4?auth_key=720",
                  definition: "720P",
                  height: 1280,
                  width: 720,
                  bitrate: 2000000,
                  size: 1000,
                  format: "MP4"
                },
                {
                  url: "https://prod-vod-sign.miyoushe.com/1080p.mp4?auth_key=1080",
                  definition: "1080P",
                  height: 1920,
                  width: 1080,
                  bitrate: 4000000,
                  size: 2000,
                  format: "MP4"
                },
                {
                  url: "https://prod-vod-sign.miyoushe.com/2k.mp4?auth_key=2k",
                  definition: "2K",
                  height: 2560,
                  width: 1440,
                  bitrate: 8000000,
                  size: 4000,
                  format: "MP4"
                }
              ]
            }
          ]
        },
        topics: [
          { name: "Cosplay" },
          { name: "cos正片" },
          { name: "坏灭肇始之时" },
          { name: "安娜丝塔夏" }
        ],
        image_list: [
          {
            url: "https://upload-bbs.miyoushe.com/video-cover.jpg",
            width: 1080,
            height: 1920,
            format: "png"
          }
        ],
        user: { nickname: "视频作者" }
      }
    ]
  }
};

/** 详情视频帖：view_type / vod_list / image_list 在 data.post 外层，post.images 为空。 */
const VIDEO_DETAIL_SAMPLE = {
  retcode: 0,
  data: {
    post: {
      post: {
        post_id: 80180572,
        subject: "视频 Cosplay",
        content: JSON.stringify({ describe: "视频帖描述" }),
        created_at: 1796634034,
        f_forum_id: 49,
        images: []
      },
      forum: { id: 49, name: "原神" },
      user: { nickname: "视频作者" },
      stat: { like_num: 5, reply_num: 1, view_num: 100 },
      view_type: 5,
      cover: "https://upload-bbs.miyoushe.com/video-cover.jpg",
      image_list: [{ url: "https://upload-bbs.miyoushe.com/video-cover.jpg", width: 1000, height: 2000 }],
      topics: [{ name: "Cosplay" }, { name: "cos正片" }],
      vod_list: VIDEO_FEED_SAMPLE.data.list[0]!.post.vod_list
    }
  }
};

const GAME = MIYOUSHE_GAMES[0]!;

function query(source: string, extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game: GAME as GameDescriptor, source, keyword: "", cursor: null, ...extra };
}

describe("MiyousheProvider.fetchFeed", () => {
  it("热门：走 getForumPostList&is_hot=true，归一化帖子与游标", async () => {
    const { calls, ctx } = makeContext(FEED_SAMPLE);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));

    expect(calls[0]).toContain("https://bbs-api.mihoyo.com/post/wapi/getForumPostList");
    expect(calls[0]).toContain("forum_id=49");
    expect(calls[0]).toContain("is_hot=true");
    expect(calls[0]).toContain("page_size=50");

    expect(page.posts).toHaveLength(2);
    const first = page.posts[0]!;
    expect(first).toMatchObject({
      post_id: "80093960",
      provider: "miyoushe",
      post_url: "https://www.miyoushe.com/ys/article/80093960",
      title: "心海兔兔",
      author: "白昼泠泠",
      created_at: 1796634034,
      image_count: 2
    });
    expect(first.images.map((image) => image.url)).toEqual([
      "https://upload-bbs.miyoushe.com/a.jpg",
      "https://upload-bbs.miyoushe.com/b.jpg"
    ]);
    expect(first.images[0]).toEqual({ url: "https://upload-bbs.miyoushe.com/a.jpg", width: null, height: null });
    expect(first.tags).toEqual(["Cosplay", "cos正片"]);
    expect(first.text).toBe("列表正文（纯文本）");
    expect(first.post_type).toBe(0);
    expect(first.video).toBeNull();

    expect(page.next_cursor).toBe("1796634034");
    expect(page.has_more).toBe(true);
  });

  it("最新：sort_type=2（按发布时间）且 last_id 透传 cursor", async () => {
    const { calls, ctx } = makeContext(FEED_SAMPLE);
    await new MiyousheProvider().fetchFeed(ctx, query("latest", { cursor: "123456" }));
    expect(calls[0]).toContain("sort_type=2");
    expect(calls[0]).toContain("last_id=123456");
  });

  it("日榜：getImagePostList&type=1，一次性榜单不翻页", async () => {
    const { calls, ctx } = makeContext(FEED_SAMPLE);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("daily", { cursor: "999" }));
    expect(calls[0]).toContain("getImagePostList");
    expect(calls[0]).toContain("type=1");
    expect(calls[0]).not.toContain("last_id=");
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
  });

  it("搜索：searchPosts 带 keyword 与 size", async () => {
    const { calls, ctx } = makeContext({ retcode: 0, data: { posts: [], last_id: 5, is_last: true } });
    const page = await new MiyousheProvider().fetchFeed(ctx, query("search", { keyword: "心海" }));
    expect(calls[0]).toContain("searchPosts");
    expect(calls[0]).toContain("keyword=");
    expect(calls[0]).toContain("size=50");
    expect(page.posts).toEqual([]);
    expect(page.has_more).toBe(false);
  });

  it("游标未推进时判定到底，避免死循环", async () => {
    const { ctx } = makeContext({ retcode: 0, data: { last_id: 42, is_last: false, list: [] } });
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot", { cursor: "42" }));
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });

  it("上游 retcode != 0 抛 UpstreamError", async () => {
    const { ctx } = makeContext({ retcode: -1, message: "风控" });
    await expect(new MiyousheProvider().fetchFeed(ctx, query("hot"))).rejects.toBeInstanceOf(UpstreamError);
  });


  it("精品接口下线后所有游戏均不再支持 curated", async () => {
    const { ctx } = makeContext(FEED_SAMPLE);
    for (const game of MIYOUSHE_GAMES) {
      expect(game.sources.some((source) => source.id === "curated")).toBe(false);
      await expect(
        new MiyousheProvider().fetchFeed(ctx, { game, source: "curated", keyword: "", cursor: null })
      ).rejects.toBeInstanceOf(UpstreamError);
    }
  });

  it("星穹铁道与绝区零不暴露恒为空的日/周/月图榜，原神/崩坏3/大别野保留", () => {
    for (const id of ["星穹铁道", "绝区零"]) {
      const game = MIYOUSHE_GAMES.find((item) => item.id === id)!;
      expect(game.sources.map((s) => s.id)).toEqual(["hot", "latest", "search"]);
    }
    for (const id of ["原神", "崩坏3", "大别野"]) {
      const game = MIYOUSHE_GAMES.find((item) => item.id === id)!;
      expect(game.sources.map((s) => s.id)).toEqual(["hot", "latest", "daily", "weekly", "monthly", "search"]);
    }
  });
});

describe("MiyousheProvider 标签与视频帖", () => {
  it("列表 topics 挂在 post 内层也能兜底取到；text 兼容 JSON describe", async () => {
    const payload = {
      retcode: 0,
      data: {
        last_id: 1,
        is_last: true,
        list: [
          {
            post: {
              post_id: 80093962,
              subject: "JSON 正文帖",
              content: JSON.stringify({ describe: "JSON 里的正文" }),
              created_at: 1796634034,
              topics: [{ id: 8, name: "post 内层标签" }],
              images: ["https://upload-bbs.miyoushe.com/d.jpg"]
            },
            user: { nickname: "作者3" }
          }
        ]
      }
    };
    const { ctx } = makeContext(payload);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.tags).toEqual(["post 内层标签"]);
    expect(post.text).toBe("JSON 里的正文");
  });

  it("视频帖 feed：封面 + post_type=2 + video 元信息（优先 1080P，不选 2K）", async () => {
    const { ctx } = makeContext(VIDEO_FEED_SAMPLE);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    expect(page.posts).toHaveLength(1);
    const post = page.posts[0]!;
    const cover = "https://upload-bbs.miyoushe.com/video-cover.jpg";
    expect(post).toMatchObject({
      post_id: "80180572",
      post_type: 2,
      cover,
      image_count: 1,
      tags: ["Cosplay", "cos正片", "坏灭肇始之时", "安娜丝塔夏"],
      text: "视频帖正文"
    });
    // 封面图宽高来自 image_list[0]；video 元信息宽高取所选 resolution（1080P → 1080x1920）。
    expect(post.images).toEqual([{ url: cover, width: 1080, height: 1920 }]);
    expect(post.video).toEqual({ id: "80180572", cover, width: 1080, height: 1920 });
  });

  it("视频帖 feed：没有 1080P 时取最高可用（720P 优于 480P，2K 不选）", async () => {
    const sample = structuredClone(VIDEO_FEED_SAMPLE);
    const vod = sample.data.list[0]!.post.vod_list[0]!;
    vod.resolutions = vod.resolutions.filter((entry) => entry.definition !== "1080P");
    vod.resolutions.push({
      url: "https://prod-vod-sign.miyoushe.com/480p.mp4?auth_key=480",
      definition: "480P",
      height: 854,
      width: 480,
      bitrate: 800000,
      size: 400,
      format: "MP4"
    });
    const { ctx } = makeContext(sample);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.video).toEqual({
      id: "80180572",
      cover: "https://upload-bbs.miyoushe.com/video-cover.jpg",
      width: 720,
      height: 1280
    });
  });

  it("视频帖详情：返回 1080P video 块、时长四舍五入，images 不放封面", async () => {
    const { ctx } = makeContext(VIDEO_DETAIL_SAMPLE);
    const detail = await new MiyousheProvider().fetchPost(ctx, "80180572");
    expect(detail).not.toBeNull();
    const cover = "https://upload-bbs.miyoushe.com/video-cover.jpg";
    const url = "https://prod-vod-sign.miyoushe.com/1080p.mp4?auth_key=1080";
    expect(detail!.tags).toEqual(["Cosplay", "cos正片"]);
    // 封面宽高来自所选 resolution（1080x1920），不是 image_list（1000x2000）。
    expect(detail!.video).toEqual({
      id: "80180572",
      cover,
      width: 1080,
      height: 1920,
      url,
      duration: 17
    });
    expect(detail!.images).toEqual([]);
    expect(detail!.content).toEqual([
      { type: "text", text: "视频帖描述" },
      { type: "video", url, cover, width: 1080, height: 1920, duration: 17 }
    ]);
  });

  it("视频帖封面优先级：image_list[0] > 记录 cover > vod.cover", async () => {
    const sample = structuredClone(VIDEO_FEED_SAMPLE);
    const entry = sample.data.list[0]!;
    (entry.post as Record<string, unknown>).cover = "https://upload-bbs.miyoushe.com/post-cover.jpg";
    (entry as Record<string, unknown>).image_list = [
      { url: "https://upload-bbs.miyoushe.com/image-list-cover.jpg", width: 1000, height: 2000 }
    ];
    const { ctx } = makeContext(sample);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.cover).toBe("https://upload-bbs.miyoushe.com/image-list-cover.jpg");
    expect(post.images).toEqual([
      { url: "https://upload-bbs.miyoushe.com/image-list-cover.jpg", width: 1000, height: 2000 }
    ]);
    expect(post.video).toEqual({
      id: "80180572",
      cover: "https://upload-bbs.miyoushe.com/image-list-cover.jpg",
      width: 1080,
      height: 1920
    });
  });

  it("视频帖：只有 view_type=5、没有 vod_list 时仍按视频帖返回（无直链、宽高退回封面）", async () => {
    const sample = structuredClone(VIDEO_FEED_SAMPLE);
    const entry = sample.data.list[0]!;
    delete (entry.post as Record<string, unknown>).vod_list;
    delete (entry as Record<string, unknown>).image_list;
    (entry.post as Record<string, unknown>).cover = "https://upload-bbs.miyoushe.com/only-cover.jpg";
    const { ctx } = makeContext(sample);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.post_type).toBe(2);
    expect(post.cover).toBe("https://upload-bbs.miyoushe.com/only-cover.jpg");
    expect(post.images).toEqual([
      { url: "https://upload-bbs.miyoushe.com/only-cover.jpg", width: null, height: null }
    ]);
    expect(post.video).toEqual({
      id: "80180572",
      cover: "https://upload-bbs.miyoushe.com/only-cover.jpg",
      width: null,
      height: null
    });
  });

  it("视频帖详情：只有 2K 档位时不选 2K，url 为空串、宽高退回封面", async () => {
    const sample = structuredClone(VIDEO_DETAIL_SAMPLE);
    const vod = sample.data.post.vod_list[0]!;
    vod.resolutions = vod.resolutions.filter((entry) => entry.definition === "2K");
    const { ctx } = makeContext(sample);
    const detail = await new MiyousheProvider().fetchPost(ctx, "80180572");
    expect(detail!.video).toEqual({
      id: "80180572",
      cover: "https://upload-bbs.miyoushe.com/video-cover.jpg",
      width: 1000,
      height: 2000,
      url: "",
      duration: 17
    });
    expect(detail!.images).toEqual([]);
    expect(detail!.content.some((block) => block.type === "video")).toBe(true);
  });

  it("视频帖详情：没有 1080P 时选最高可用（排除 2K）", async () => {
    const sample = structuredClone(VIDEO_DETAIL_SAMPLE);
    const vod = sample.data.post.vod_list[0]!;
    vod.resolutions = vod.resolutions.filter((entry) => entry.definition !== "1080P");
    vod.resolutions.push({
      url: "https://prod-vod-sign.miyoushe.com/480p.mp4?auth_key=480",
      definition: "480P",
      height: 854,
      width: 480,
      bitrate: 800000,
      size: 400,
      format: "MP4"
    });
    const { ctx } = makeContext(sample);
    const detail = await new MiyousheProvider().fetchPost(ctx, "80180572");
    expect(detail!.video?.url).toBe("https://prod-vod-sign.miyoushe.com/720p.mp4?auth_key=720");
    expect(detail!.video?.width).toBe(720);
    expect(detail!.video?.height).toBe(1280);
    expect(detail!.content.some((block) => block.type === "image")).toBe(false);
  });
});

describe("MiyousheProvider.fetchPost", () => {
  it("归一化正文块、图片尺寸与统计", async () => {
    const { calls, ctx } = makeContext(DETAIL_SAMPLE);
    const detail = await new MiyousheProvider().fetchPost(ctx, "80093960");
    expect(calls[0]).toContain("getPostFull");
    expect(calls[0]).toContain("post_id=80093960");
    expect(detail).not.toBeNull();
    expect(detail!.post_url).toBe("https://www.miyoushe.com/ys/article/80093960");
    expect(detail!.title).toBe("心海兔兔");
    expect(detail!.author).toBe("白昼泠泠");
    expect(detail!.stats).toEqual({ likes: 12, comments: 3, views: 4567 });
    expect(detail!.content[0]).toEqual({ type: "text", text: "今天的图" });
    expect(detail!.tags).toEqual(["Cosplay", "cos正片", "坏灭肇始之时", "安娜丝塔夏"]);
    expect(detail!.video).toBeNull();
    expect(detail!.images).toEqual([
      { url: "https://upload-bbs.miyoushe.com/a.jpg", width: 2160, height: 3840 },
      { url: "https://upload-bbs.miyoushe.com/b.jpg", width: 1080, height: 1920 }
    ]);
    expect(detail!.content.filter((block) => block.type === "image")).toHaveLength(2);
  });

  it("retcode 1101/1102 视为帖子不存在", async () => {
    const { ctx } = makeContext({ retcode: 1101, message: "帖子不存在" });
    await expect(new MiyousheProvider().fetchPost(ctx, "80093960")).resolves.toBeNull();
  });

  it("帖子 ID 非数字时抛错", async () => {
    const { ctx } = makeContext(DETAIL_SAMPLE);
    await expect(new MiyousheProvider().fetchPost(ctx, "abc")).rejects.toBeInstanceOf(UpstreamError);
  });
});

// ---------------------------------------------------------------------------
// B 档兼容加字段（v1.7）：author_info / copyright / is_ai / stats / forum
// ---------------------------------------------------------------------------

const COMPAT_USER = {
  uid: "274632377",
  nickname: "白昼泠泠",
  avatar: "",
  avatar_url: "https://upload-bbs.miyoushe.com/avatar.jpg",
  introduce: "自费为爱发电，禁转载",
  certification: { type: 2, label: "Coser" },
  level_exp: { level: 16, exp: 77565 }
};

const COMPAT_FEED_SAMPLE = {
  retcode: 0,
  message: "OK",
  data: {
    last_id: "1798781046",
    is_last: false,
    list: [
      {
        post: {
          post_id: 80656228,
          subject: "羊年当然是发甘雨啦",
          content: "大家新年快乐",
          cover: "https://upload-bbs.miyoushe.com/cover.jpg",
          created_at: 1798781046,
          images: ["https://upload-bbs.miyoushe.com/a.jpg"],
          f_forum_id: 49,
          is_original: 1,
          republish_authorization: 2,
          ai_content_type: "AI_CONTENT_TYPE_NONE"
        },
        forum: { id: 49, name: "COS" },
        user: COMPAT_USER,
        stat: { view_num: 1304, reply_num: 68, like_num: 331, bookmark_num: 36 },
        topics: [{ name: "Cosplay" }]
      }
    ]
  }
};

describe("MiyousheProvider B 档兼容加字段", () => {
  it("分区枚举（channels）为静态表", () => {
    expect(MIYOUSHE_GAMES[0]!.channels).toEqual([{ id: 49, label: "COS", name: "COS" }]);
    expect(MIYOUSHE_GAMES[1]!.channels).toEqual([{ id: 4, label: "同人图", name: "同人图" }]);
    expect(MIYOUSHE_GAMES[2]!.channels).toEqual([{ id: 62, label: "COS", name: "COS" }]);
    expect(MIYOUSHE_GAMES[3]!.channels).toEqual([{ id: 47, label: "COS", name: "COS" }]);
    expect(MIYOUSHE_GAMES[4]!.channels).toEqual([{ id: 65, label: "COS", name: "COS" }]);
  });

  it("feed 帖子透出 author_info / copyright / is_ai / stats / forum", async () => {
    const { ctx } = makeContext(COMPAT_FEED_SAMPLE);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.author).toBe("白昼泠泠");
    expect(post.author_info).toEqual({
      uid: "274632377",
      avatar: "https://upload-bbs.miyoushe.com/avatar.jpg",
      introduce: "自费为爱发电，禁转载",
      certification: "Coser",
      level: 16,
      nickname: "白昼泠泠"
    });
    expect(post.copyright).toEqual({ is_original: true, republish_authorization: 2 });
    expect(post.is_ai).toBe(false);
    expect(post.stats).toEqual({ likes: 331, bookmarks: 36, comments: 68, views: 1304 });
    expect(post.forum).toEqual({ id: 49, name: "COS" });
  });

  it("上游没有新字段时不写这些键（缺失 = 未知）", async () => {
    const { ctx } = makeContext(FEED_SAMPLE);
    const page = await new MiyousheProvider().fetchFeed(ctx, query("hot"));
    const post = page.posts[0]!;
    expect(post.author_info).toBeUndefined();
    expect(post.copyright).toBeUndefined();
    expect(post.is_ai).toBeUndefined();
    expect(post.stats).toBeUndefined();
    expect(post.forum).toBeUndefined();
    expect("author_info" in post).toBe(false);
    expect("stats" in post).toBe(false);
  });

  it("ai_content_type 映射：NONE=false，其它非空=true，缺失=未知", async () => {
    const none = makeContext(COMPAT_FEED_SAMPLE);
    const nonePost = (await new MiyousheProvider().fetchFeed(none.ctx, query("hot"))).posts[0]!;
    expect(nonePost.is_ai).toBe(false);

    const aiSample = structuredClone(COMPAT_FEED_SAMPLE);
    aiSample.data.list[0]!.post.ai_content_type = "AI_CONTENT_TYPE_AI";
    const ai = makeContext(aiSample);
    const aiPost = (await new MiyousheProvider().fetchFeed(ai.ctx, query("hot"))).posts[0]!;
    expect(aiPost.is_ai).toBe(true);

    const missingSample = structuredClone(COMPAT_FEED_SAMPLE);
    delete (missingSample.data.list[0]!.post as Record<string, unknown>).ai_content_type;
    const missing = makeContext(missingSample);
    const missingPost = (await new MiyousheProvider().fetchFeed(missing.ctx, query("hot"))).posts[0]!;
    expect(missingPost.is_ai).toBeUndefined();
    expect("is_ai" in missingPost).toBe(false);
  });

  it("详情透出 bookmarks 与档案字段，stats 仍保留三项", async () => {
    const sample = structuredClone(DETAIL_SAMPLE) as unknown as {
      data: { post: Record<string, unknown> };
    };
    const outer = sample.data.post;
    const post = outer.post as Record<string, unknown>;
    post.is_original = 1;
    post.republish_authorization = 1;
    post.ai_content_type = "AI_CONTENT_TYPE_AI";
    outer.forum = { id: 49, name: "COS" };
    outer.user = COMPAT_USER;
    outer.stat = { like_num: 12, reply_num: 3, view_num: 4567, bookmark_num: 88 };
    const { ctx } = makeContext(sample);
    const detail = await new MiyousheProvider().fetchPost(ctx, "80093960");
    expect(detail!.stats).toEqual({ likes: 12, comments: 3, views: 4567, bookmarks: 88 });
    expect(detail!.author_info).toEqual({
      uid: "274632377",
      avatar: "https://upload-bbs.miyoushe.com/avatar.jpg",
      introduce: "自费为爱发电，禁转载",
      certification: "Coser",
      level: 16,
      nickname: "白昼泠泠"
    });
    expect(detail!.copyright).toEqual({ is_original: true, republish_authorization: 1 });
    expect(detail!.is_ai).toBe(true);
    expect(detail!.forum).toEqual({ id: 49, name: "COS" });
  });
});


// ---------------------------------------------------------------------------
// 二步筛选 keywords
// ---------------------------------------------------------------------------

function searchItem(
  postId: number,
  subject: string,
  options: { text?: string; topics?: string[]; author?: string } = {}
): Record<string, unknown> {
  return {
    post: {
      post_id: postId,
      subject,
      content: options.text ?? "正文",
      cover: `https://upload-bbs.miyoushe.com/${postId}-cover.jpg`,
      created_at: 1796634034,
      images: [`https://upload-bbs.miyoushe.com/${postId}.jpg`]
    },
    user: { nickname: options.author ?? "作者" },
    topics: (options.topics ?? ["Cosplay"]).map((name) => ({ name }))
  };
}

function searchPayload(posts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    retcode: 0,
    message: "OK",
    data: { posts, last_id: 1796635000, is_last: false, ...extra }
  };
}

describe("MiyousheProvider 二步筛选 keywords", () => {
  const provider = () => new MiyousheProvider();

  it("hot + keywords 改走 searchPosts：cosplay + keywords、保留 gids、last_id 翻页", async () => {
    const posts = [
      searchItem(1, "胡桃 kigurumi 出图"),
      searchItem(2, "胡桃 出图", { text: "kigurumi 正文" }),
      // tags 带 # + 作者命中
      searchItem(3, "普通出图", { topics: ["#胡桃"], author: "Kigurumi 作者" }),
      searchItem(4, "胡桃 出图"),
      searchItem(5, "kigurumi 出图")
    ];
    const { calls, ctx } = makeContext(searchPayload(posts));
    const page = await provider().fetchFeed(
      ctx,
      query("hot", { keywords: ["胡桃", "kigurumi"], cursor: "123" })
    );

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!);
    expect(url.pathname.endsWith("/searchPosts")).toBe(true);
    expect(url.searchParams.get("keyword")).toBe("cosplay 胡桃 kigurumi");
    expect(url.searchParams.get("forum_id")).toBe("49");
    expect(url.searchParams.get("gids")).toBe("2");
    expect(url.searchParams.get("size")).toBe("50");
    expect(url.searchParams.get("last_id")).toBe("123");
    expect(url.searchParams.has("is_hot")).toBe(false);

    expect(page.posts.map((post) => post.post_id)).toEqual(["1", "2", "3"]);
    // 校验用的 tags/text 仍随帖子返回
    expect(page.posts[0]!.tags).toEqual(["Cosplay"]);
    expect(page.posts[1]!.text).toBe("kigurumi 正文");
    expect(page.next_cursor).toBe("1796635000");
    expect(page.has_more).toBe(true);
  });

  it("latest / daily / weekly / monthly 带 keywords 也回退 searchPosts，不带原来源专属参数", async () => {
    const bh3 = MIYOUSHE_GAMES.find((game) => game.id === "崩坏3")!;
    const cases: Array<[GameDescriptor, string]> = [
      [GAME as GameDescriptor, "latest"],
      [GAME as GameDescriptor, "daily"],
      [GAME as GameDescriptor, "weekly"],
      [GAME as GameDescriptor, "monthly"]
    ];
    for (const [game, source] of cases) {
      const { calls, ctx } = makeContext(searchPayload([searchItem(10, "kigurumi 出图")]));
      const page = await provider().fetchFeed(ctx, {
        game,
        source,
        keyword: "",
        cursor: null,
        keywords: ["kigurumi"]
      });
      const url = new URL(calls[0]!);
      expect(url.pathname.endsWith("/searchPosts")).toBe(true);
      expect(url.searchParams.get("keyword")).toBe("cosplay kigurumi");
      expect(url.searchParams.get("gids")).toBe(String((game as MiyousheGame).gids));
      expect(url.searchParams.has("last_id")).toBe(false);
      expect(url.searchParams.has("sort_type")).toBe(false);
      expect(url.searchParams.has("is_hot")).toBe(false);
      expect(url.searchParams.has("type")).toBe(false);
      expect(page.posts.map((post) => post.post_id)).toEqual(["10"]);
      expect(page.next_cursor).toBe("1796635000");
    }
  });

  it("search + keywords：上游 keyword = 用户搜索词 + keywords；校验只针对用户 keywords", async () => {
    const posts = [
      // 不含基础搜索词「胡桃」，但只要命中用户 kigurumi 就保留
      searchItem(21, "kigurumi 出图"),
      searchItem(22, "胡桃 出图"),
      // 用户关键词从 tags / text 命中
      searchItem(23, "普通出图", { text: "kigurumi 正文" })
    ];
    const { calls, ctx } = makeContext(searchPayload(posts));
    const page = await provider().fetchFeed(
      ctx,
      query("search", { keyword: " 胡桃 ", keywords: ["kigurumi"], cursor: "55" })
    );

    const url = new URL(calls[0]!);
    expect(url.pathname.endsWith("/searchPosts")).toBe(true);
    expect(url.searchParams.get("keyword")).toBe("胡桃 kigurumi");
    expect(url.searchParams.get("last_id")).toBe("55");
    expect(page.posts.map((post) => post.post_id)).toEqual(["21", "23"]);
  });

  it("本页 0 命中不额外翻页：只丢帖子，游标与 has_more 仍按上游结果返回", async () => {
    const { calls, ctx } = makeContext(
      searchPayload([searchItem(31, "胡桃 出图"), searchItem(32, "kigurumi 出图")])
    );
    const page = await provider().fetchFeed(
      ctx,
      query("hot", { keywords: ["不存在"] })
    );
    expect(calls).toHaveLength(1);
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBe("1796635000");
    expect(page.has_more).toBe(true);

    // 上游 is_last=true 时仍按现有口径到底
    const last = makeContext(
      searchPayload([searchItem(33, "胡桃 出图")], { last_id: "9999", is_last: true })
    );
    const lastPage = await provider().fetchFeed(
      last.ctx,
      query("hot", { keywords: ["不存在"] })
    );
    expect(lastPage.posts).toEqual([]);
    expect(lastPage.next_cursor).toBeNull();
    expect(lastPage.has_more).toBe(false);
  });

  it("keywords 为空（省略 / []）时保持原逻辑", async () => {
    const hot = makeContext(FEED_SAMPLE);
    await provider().fetchFeed(hot.ctx, query("hot", { keywords: [] }));
    const hotUrl = new URL(hot.calls[0]!);
    expect(hotUrl.pathname.endsWith("/getForumPostList")).toBe(true);
    expect(hotUrl.searchParams.get("is_hot")).toBe("true");
    expect(hotUrl.searchParams.has("keyword")).toBe(false);

    const search = makeContext(searchPayload([searchItem(41, "kigurumi 出图")]));
    await provider().fetchFeed(search.ctx, query("search", { keyword: "胡桃", keywords: [] }));
    const searchUrl = new URL(search.calls[0]!);
    expect(searchUrl.pathname.endsWith("/searchPosts")).toBe(true);
    expect(searchUrl.searchParams.get("keyword")).toBe("胡桃");
  });
});
