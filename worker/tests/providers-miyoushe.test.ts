import { describe, expect, it, vi } from "vitest";
import { MiyousheProvider, MIYOUSHE_GAMES } from "../src/providers/miyoushe";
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
          cover: "https://upload-bbs.miyoushe.com/cover.jpg",
          created_at: 1796634034,
          images: [
            "https://upload-bbs.miyoushe.com/a.jpg",
            "https://upload-bbs.miyoushe.com/b.jpg",
            "https://upload-bbs.miyoushe.com/a.jpg"
          ]
        },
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
      ]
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

    expect(page.next_cursor).toBe("1796634034");
    expect(page.has_more).toBe(true);
  });

  it("最新：sort_type=1 且 last_id 透传 cursor", async () => {
    const { calls, ctx } = makeContext(FEED_SAMPLE);
    await new MiyousheProvider().fetchFeed(ctx, query("latest", { cursor: "123456" }));
    expect(calls[0]).toContain("sort_type=1");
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

  it("精品接口 404 给出专门文案（崩坏3，支持精品）", async () => {
    const { ctx } = makeContext({}, 404);
    const bh3 = MIYOUSHE_GAMES.find((item) => item.id === "崩坏3")!;
    await expect(
      new MiyousheProvider().fetchFeed(ctx, { game: bh3, source: "curated", keyword: "", cursor: null })
    ).rejects.toThrow("精品接口暂不可用");
  });

  it("精品不支持的游戏（原神/星穹铁道）直接拒绝", async () => {
    const { ctx } = makeContext(FEED_SAMPLE);
    for (const gameId of ["原神", "星穹铁道"]) {
      const game = MIYOUSHE_GAMES.find((item) => item.id === gameId)!;
      expect(game.sources.some((source) => source.id === "curated")).toBe(false);
      await expect(
        new MiyousheProvider().fetchFeed(ctx, { game, source: "curated", keyword: "", cursor: null })
      ).rejects.toBeInstanceOf(UpstreamError);
    }
    // 崩坏3 支持精品
    const bh3 = MIYOUSHE_GAMES.find((item) => item.id === "崩坏3")!;
    expect(bh3.sources.some((source) => source.id === "curated")).toBe(true);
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
