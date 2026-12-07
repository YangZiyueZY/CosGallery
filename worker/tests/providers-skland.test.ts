import { describe, expect, it, vi } from "vitest";
import { SklandProvider, SKLAND_GAMES, buildSklandSignature } from "../src/providers/skland";
import type { FeedQuery, GameDescriptor } from "../src/providers/base";
import { MemoryStringCache } from "../src/lib/stringcache";
import { UpstreamError } from "../src/lib/errors";

const TOKEN = "0123456789abcdef0123456789abcdef";
const NOW_MS = 1796634034000;
const TS = Math.floor(NOW_MS / 1000);
const GAME = SKLAND_GAMES.find((game) => game.id === "终末地")!;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const TOKEN_SAMPLE = { code: 0, data: { token: TOKEN } };

const LIST_SAMPLE = {
  code: 0,
  message: "OK",
  data: {
    list: [
      {
        item: {
          id: "6546680",
          title: "管理员，我画的好看吗？",
          imageList: [{ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 }],
          user: { nickname: "画师甲" },
          createAt: 1796634034000
        }
      },
      { item: null }
    ],
    pageToken: "tok-3",
    hasMore: true
  }
};

const DETAIL_SAMPLE = {
  code: 0,
  message: "OK",
  data: {
    item: {
      id: "6546680",
      title: "管理员，我画的好看吗？",
      content: "正文内容",
      createAt: 1796634034000,
      imageList: [
        { url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 },
        { url: "https://bbs.hycdn.cn/2.webp", width: 1000, height: 1500 }
      ],
      user: { nickname: "画师甲" },
      likeCount: 7,
      commentCount: 2,
      viewCount: 321
    }
  }
};

function makeContext(resolver: (url: string) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>
    });
    return resolver(input);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

function query(extra: Partial<FeedQuery> = {}): FeedQuery {
  return { game: GAME as GameDescriptor, source: "latest", keyword: "", cursor: null, ...extra };
}

const provider = () => new SklandProvider({ store: new MemoryStringCache() });

describe("SklandProvider.fetchFeed", () => {
  it("先取游客 token，再签名请求列表并归一化", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(LIST_SAMPLE)
    );

    const page = await provider().fetchFeed(ctx, query());

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://zonai.skland.com/web/v1/auth/refresh");
    expect(calls[1]!.url).toContain("https://zonai.skland.com/web/v2/home/index?");

    const url = new URL(calls[1]!.url);
    expect(url.searchParams.get("gameId")).toBe("3");
    expect(url.searchParams.get("cateId")).toBe("33");
    expect(url.searchParams.get("sortType")).toBe("2");
    expect(url.searchParams.get("pageSize")).toBe("10");
    expect(url.searchParams.get("listId")).toMatch(/^[A-Za-z0-9]{16}$/);

    const queryString = url.search.replace(/^\?/, "");
    const expectedSign = await buildSklandSignature(TOKEN, "/web/v2/home/index", queryString, TS);
    expect(calls[1]!.headers.sign).toBe(expectedSign);
    expect(calls[1]!.headers).toMatchObject({
      platform: "3",
      timestamp: String(TS),
      dId: "",
      vName: "1.0.0",
      cred: TOKEN
    });

    expect(page.posts).toHaveLength(1);
    const post = page.posts[0]!;
    expect(post).toMatchObject({
      post_id: "6546680",
      provider: "skland",
      post_url: "https://www.skland.com/article?id=6546680",
      title: "管理员，我画的好看吗？",
      author: "画师甲",
      created_at: 1796634034,
      image_count: 1
    });
    expect(post.images[0]).toEqual({ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 });

    expect(page.next_cursor).toBe("tok-3");
    expect(page.has_more).toBe(true);
  });

  it("复用已缓存的 token，不重复申请", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(LIST_SAMPLE)
    );
    const instance = provider();
    await instance.fetchFeed(ctx, query());
    await instance.fetchFeed(ctx, query());
    const tokenCalls = calls.filter((call) => call.url.includes("/web/v1/auth/refresh"));
    expect(tokenCalls).toHaveLength(1);
  });

  it("401 时刷新 token 并重试一次", async () => {
    let listAttempts = 0;
    const { calls, ctx } = makeContext((url) => {
      if (url.includes("/web/v1/auth/refresh")) return jsonResponse(TOKEN_SAMPLE);
      listAttempts += 1;
      if (listAttempts === 1) return jsonResponse({ code: 401, message: "token 失效" }, 401);
      return jsonResponse(LIST_SAMPLE);
    });

    const page = await provider().fetchFeed(ctx, query());
    expect(page.posts).toHaveLength(1);
    const tokenCalls = calls.filter((call) => call.url.includes("/web/v1/auth/refresh"));
    expect(tokenCalls).toHaveLength(2);
  });

  it("两款游戏都暴露 hot 与 latest（顺序 [hot, latest]）", () => {
    for (const game of SKLAND_GAMES) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新"]);
    }
  });

  it("source 映射 sortType：hot=1、latest=2（均实测 200 且数据不同）", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(LIST_SAMPLE)
    );
    const instance = provider();
    await instance.fetchFeed(ctx, query({ source: "hot" }));
    await instance.fetchFeed(ctx, query({ source: "latest" }));
    const listCalls = calls.filter((call) => call.url.includes("/web/v2/home/index"));
    expect(new URL(listCalls[0]!.url).searchParams.get("sortType")).toBe("1");
    expect(new URL(listCalls[1]!.url).searchParams.get("sortType")).toBe("2");
  });

  it("pageToken 透传 cursor 并归一化下一页游标", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(LIST_SAMPLE)
    );
    const instance = provider();
    await instance.fetchFeed(ctx, query({ cursor: "tok-2" }));
    const listCall = calls.find((call) => call.url.includes("/web/v2/home/index"))!;
    expect(new URL(listCall.url).searchParams.get("pageToken")).toBe("tok-2");

    const page = await instance.fetchFeed(ctx, query({ cursor: "tok-3" }));
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });

  it("上游 code != 0 抛 UpstreamError", async () => {
    const { ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse({ code: 100, message: "参数错误" })
    );
    await expect(provider().fetchFeed(ctx, query())).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("SklandProvider.fetchPost", () => {
  it("解析详情：正文、图片尺寸、统计", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(DETAIL_SAMPLE)
    );
    const detail = await provider().fetchPost(ctx, "6546680");
    expect(calls[1]!.url).toContain("/web/v2/item?id=6546680");
    expect(detail).not.toBeNull();
    expect(detail!.title).toBe("管理员，我画的好看吗？");
    expect(detail!.content[0]).toEqual({ type: "text", text: "正文内容" });
    expect(detail!.images).toHaveLength(2);
    expect(detail!.images[0]).toEqual({ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 });
    expect(detail!.stats).toEqual({ likes: 7, comments: 2, views: 321 });
  });

  it("code=1 视为帖子不存在", async () => {
    const { ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse({ code: 1, message: "内容不存在" })
    );
    await expect(provider().fetchPost(ctx, "6546680")).resolves.toBeNull();
  });

  it("非法帖子 ID 直接报错", async () => {
    const { ctx } = makeContext(() => jsonResponse(DETAIL_SAMPLE));
    await expect(provider().fetchPost(ctx, "bad id!")).rejects.toBeInstanceOf(UpstreamError);
  });
});
