import { describe, expect, it, vi } from "vitest";
import { KuroProvider, KURO_GAMES } from "../src/providers/kuro";
import type { FeedQuery, GameDescriptor } from "../src/providers/base";
import { MemoryStringCache } from "../src/lib/stringcache";
import { UpstreamError } from "../src/lib/errors";

const NOW_MS = 1796634034000;
const GAME = KURO_GAMES[0]!;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const LIST_SAMPLE = {
  code: 200,
  msg: "OK",
  data: {
    hasNext: true,
    postList: [
      {
        postId: 123456789,
        postTitle: "鸣潮 Cosplay",
        imgContent: [{ url: "https://prod-alicdn-community.kurobbs.com/a.webp", imgWidth: 1200, imgHeight: 1600 }],
        imgCount: 1,
        userName: "漂泊者",
        createShowTimestamp: 1796634034
      },
      { postId: null }
    ]
  }
};

const DETAIL_SAMPLE = {
  code: 200,
  msg: "OK",
  data: {
    postDetail: {
      postTitle: "鸣潮 Cosplay",
      userName: "漂泊者",
      createTimestamp: 1796634034000,
      postContent: [
        { contentType: 1, textContent: "第一次出角" },
        { contentType: 2, url: "https://prod-alicdn-community.kurobbs.com/b.webp", imgWidth: 800, imgHeight: 600 }
      ],
      likeCount: 5,
      commentCount: 2,
      viewCount: 100
    }
  }
};

function makeContext(body: unknown, status = 200) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : ""
    });
    return jsonResponse(body, status);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

function query(source = "latest", extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game: GAME as GameDescriptor, source, keyword: "", cursor: null, ...extra };
}

const provider = () => new KuroProvider({ store: new MemoryStringCache() });

describe("KuroProvider.fetchFeed", () => {
  it("POST 表单 + devCode/distinct_id 头，解析帖子与图片尺寸", async () => {
    const { calls, ctx } = makeContext(LIST_SAMPLE);
    const page = await provider().fetchFeed(ctx, query("latest"));

    expect(calls[0]!.url).toBe("https://api.kurobbs.com/forum/list");
    expect(calls[0]!.method).toBe("POST");
    const headers = calls[0]!.headers;
    expect(headers.devCode).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(headers.distinct_id).toBe(headers.devCode);
    expect(headers).toMatchObject({
      source: "h5",
      version: "4.0.0",
      token: "",
      channelId: "10",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Origin: "https://www.kurobbs.com"
    });

    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get("gameId")).toBe("3");
    expect(body.get("forumId")).toBe("17");
    expect(body.get("searchType")).toBe("3");
    expect(body.get("pageIndex")).toBe("1");
    expect(body.get("pageSize")).toBe("20");

    expect(page.posts).toHaveLength(1);
    const post = page.posts[0]!;
    expect(post).toMatchObject({
      post_id: "123456789",
      provider: "kuro",
      post_url: "https://www.kurobbs.com/mc/post/123456789",
      title: "鸣潮 Cosplay",
      author: "漂泊者",
      created_at: 1796634034,
      image_count: 1
    });
    expect(post.images[0]).toEqual({
      url: "https://prod-alicdn-community.kurobbs.com/a.webp",
      width: 1200,
      height: 1600
    });

    expect(page.next_cursor).toBe("2");
    expect(page.has_more).toBe(true);
  });

  it("热门走 searchType=1，cursor 转 pageIndex", async () => {
    const { calls, ctx } = makeContext(LIST_SAMPLE);
    await provider().fetchFeed(ctx, query("hot", { cursor: "4" }));
    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get("searchType")).toBe("1");
    expect(body.get("pageIndex")).toBe("4");
  });

  it("devCode 复用同一设备串", async () => {
    const { calls, ctx } = makeContext(LIST_SAMPLE);
    const instance = provider();
    await instance.fetchFeed(ctx, query());
    await instance.fetchFeed(ctx, query());
    expect(calls[1]!.headers.devCode).toBe(calls[0]!.headers.devCode);
  });

  it("上游失败码抛 UpstreamError", async () => {
    const { ctx } = makeContext({ code: 102, msg: "服务器外部错误" });
    await expect(provider().fetchFeed(ctx, query())).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("KuroProvider.fetchPost", () => {
  it("解析正文块（文本 + 图片）与统计", async () => {
    const { calls, ctx } = makeContext(DETAIL_SAMPLE);
    const detail = await provider().fetchPost(ctx, "123456789");

    expect(calls[0]!.url).toBe("https://api.kurobbs.com/forum/getPostDetail");
    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get("postId")).toBe("123456789");
    expect(body.get("showOrderType")).toBe("2");

    expect(detail).not.toBeNull();
    expect(detail!.content[0]).toEqual({ type: "text", text: "第一次出角" });
    expect(detail!.images).toEqual([
      { url: "https://prod-alicdn-community.kurobbs.com/b.webp", width: 800, height: 600 }
    ]);
    expect(detail!.stats).toEqual({ likes: 5, comments: 2, views: 100 });
    expect(detail!.post_url).toBe("https://www.kurobbs.com/mc/post/123456789");
  });

  it("不存在文案的响应视为 404（返回 null）", async () => {
    const { ctx } = makeContext({ code: 404, msg: "帖子不存在" });
    await expect(provider().fetchPost(ctx, "123456789")).resolves.toBeNull();
  });

  it("非法帖子 ID 报错", async () => {
    const { ctx } = makeContext(DETAIL_SAMPLE);
    await expect(provider().fetchPost(ctx, "abc")).rejects.toBeInstanceOf(UpstreamError);
  });
});
