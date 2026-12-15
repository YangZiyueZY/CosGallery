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
          // 线上实测：caption 是富文本块数组，拼成纯文本。
          caption: [
            { kind: "text", text: { text: "列表里的" } },
            { kind: "text", text: { text: "正文摘要" } }
          ],
          imageList: [{ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 }],
          publishedAtTs: 1796634034
        },
        user: { nickname: "画师甲" },
        tags: [{ id: 1, name: "Cosplay" }, { id: 2, name: "cos正片" }]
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
      caption: [
        { kind: "text", text: { text: "详情" } },
        { kind: "text", text: { text: "摘要" } }
      ],
      createAt: 1796634034000,
      imageList: [
        { url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 },
        { url: "https://bbs.hycdn.cn/2.webp", width: 1000, height: 1500 }
      ],
      user: { nickname: "画师甲" },
      likeCount: 7,
      commentCount: 2,
      viewCount: 321
    },
    tags: [{ id: 1, name: "Cosplay" }, { id: 2, name: "cos正片" }]
  }
};

/** 搜索列表样本：data.list[].{item,user,tags} + pageToken/hasMore。 */
const SEARCH_SAMPLE = {
  code: 0,
  message: "OK",
  data: {
    list: [
      {
        item: {
          id: "7000001",
          title: "搜索：终末地 Cos",
          caption: "搜索正文摘要",
          imageList: [{ url: "https://bbs.hycdn.cn/s1.webp", width: 1200, height: 1600 }],
          createAt: 1796634034000
        },
        user: { nickname: "搜索作者" },
        // 重复标签按出现顺序去重（与后端 clean_tags 一致）。
        tags: [{ name: "Cosplay" }, { name: "终末地" }, { name: "Cosplay" }]
      },
      {
        item: {
          id: "7000002",
          title: "无图搜索帖",
          caption: "没有图",
          imageList: [],
          createAt: 1796634034000
        },
        user: { nickname: "无图作者" }
      }
    ],
    pageToken: "2",
    hasMore: true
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
    expect(post.tags).toEqual(["Cosplay", "cos正片"]);
    expect(post.text).toBe("列表里的正文摘要");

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

  it("两款游戏都暴露 hot / latest / search（search 在最后）", () => {
    for (const game of SKLAND_GAMES) {
      expect(game.sources.map((source) => source.id)).toEqual(["hot", "latest", "search"]);
      expect(game.sources.map((source) => source.label)).toEqual(["热门", "最新", "搜索"]);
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

  it("search：走 /web/v2/search/item，参数与签名符合上游口径，pageToken 翻页", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(SEARCH_SAMPLE)
    );
    const instance = provider();
    const page = await instance.fetchFeed(ctx, query({ source: "search", keyword: " 终末地 cos " }));

    const searchCall = calls.find((call) => call.url.includes("/web/v2/search/item"))!;
    expect(searchCall).toBeDefined();
    const url = new URL(searchCall.url);
    expect(url.origin + url.pathname).toBe("https://zonai.skland.com/web/v2/search/item");
    expect(url.searchParams.get("keyword")).toBe("终末地 cos");
    expect(url.searchParams.get("gameId")).toBe("3");
    expect(url.searchParams.get("pageSize")).toBe("10");
    expect(url.searchParams.get("sortType")).toBe("2");
    // 首页不传 pageToken；搜索不传列表用的 cateId / listId。
    expect(url.searchParams.has("pageToken")).toBe(false);
    expect(url.searchParams.has("cateId")).toBe(false);
    expect(url.searchParams.has("listId")).toBe(false);

    const queryString = url.search.replace(/^\?/, "");
    expect(searchCall.headers.sign).toBe(
      await buildSklandSignature(TOKEN, "/web/v2/search/item", queryString, TS)
    );

    expect(page.posts).toHaveLength(2);
    const first = page.posts[0]!;
    expect(first).toMatchObject({
      post_id: "7000001",
      provider: "skland",
      post_url: "https://www.skland.com/article?id=7000001",
      title: "搜索：终末地 Cos",
      author: "搜索作者",
      tags: ["Cosplay", "终末地"],
      text: "搜索正文摘要"
    });
    expect(first.images).toEqual([
      { url: "https://bbs.hycdn.cn/s1.webp", width: 1200, height: 1600 }
    ]);
    // item 没有 tags 时回落为空数组（只有 tagIds 的搜索项也适用）。
    expect(page.posts[1]!.tags).toEqual([]);
    expect(page.next_cursor).toBe("2");
    expect(page.has_more).toBe(true);

    // 第二页：pageToken 透传；游标未推进时判定到底。
    await instance.fetchFeed(ctx, query({ source: "search", keyword: "终末地", cursor: "2" }));
    const secondCall = calls.filter((call) => call.url.includes("/web/v2/search/item"))[1]!;
    expect(new URL(secondCall.url).searchParams.get("pageToken")).toBe("2");
  });

  it("search：空 keyword 直接抛 UpstreamError（不发请求）", async () => {
    const { calls, ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(SEARCH_SAMPLE)
    );
    await expect(
      provider().fetchFeed(ctx, query({ source: "search", keyword: "   " }))
    ).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });

  it("search：hasMore=false 时 next_cursor 为 null", async () => {
    const { ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh")
        ? jsonResponse(TOKEN_SAMPLE)
        : jsonResponse({ ...SEARCH_SAMPLE, data: { ...SEARCH_SAMPLE.data, hasMore: false } })
    );
    const page = await provider().fetchFeed(ctx, query({ source: "search", keyword: "终末地" }));
    expect(page.next_cursor).toBeNull();
    expect(page.has_more).toBe(false);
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
    expect(detail!.tags).toEqual(["Cosplay", "cos正片"]);
    expect(detail!.images).toHaveLength(2);
    expect(detail!.images[0]).toEqual({ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 });
    expect(detail!.stats).toEqual({ likes: 7, comments: 2, views: 321 });
  });

  it("详情没有 content/summary 时用 caption 作为 text 块", async () => {
    const sample = structuredClone(DETAIL_SAMPLE);
    const item = sample.data.item as Record<string, unknown>;
    delete item.content;
    item.caption = [
      { kind: "text", text: { text: "只有" } },
      { kind: "text", text: { text: "摘要" } }
    ];
    const { ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(sample)
    );
    const detail = await provider().fetchPost(ctx, "6546680");
    expect(detail!.content[0]).toEqual({ type: "text", text: "只有摘要" });
  });

  it("详情兼容后端形状：data.user / itemRts / publishedAtTs / data.tags", async () => {
    const payload = {
      code: 0,
      message: "OK",
      data: {
        item: {
          id: "6546680",
          title: "后端形状详情",
          caption: [
            { kind: "text", text: { text: "后端" } },
            { kind: "text", text: { text: "正文" } }
          ],
          publishedAtTs: "1796500000",
          imageList: [{ url: "https://bbs.hycdn.cn/backend.webp", width: 1000, height: 1500 }]
        },
        user: { nickname: "后端作者" },
        tags: [{ id: 1, name: "标签A" }, { id: 2, name: "标签A" }, { id: 3, name: "标签B" }],
        itemRts: { liked: "949", commented: "8" }
      }
    };
    const { ctx } = makeContext((url) =>
      url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(payload)
    );
    const detail = await provider().fetchPost(ctx, "6546680");
    expect(detail).not.toBeNull();
    expect(detail!.title).toBe("后端形状详情");
    expect(detail!.author).toBe("后端作者");
    expect(detail!.created_at).toBe(1796500000);
    expect(detail!.content[0]).toEqual({ type: "text", text: "后端正文" });
    expect(detail!.tags).toEqual(["标签A", "标签B"]);
    expect(detail!.stats).toEqual({ likes: 949, comments: 8, views: 0 });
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


// ---------------------------------------------------------------------------
// 二步筛选 keywords
// ---------------------------------------------------------------------------

function keywordItem(
  id: string,
  title: string,
  options: { caption?: string; tags?: string[]; author?: string } = {}
): Record<string, unknown> {
  return {
    item: {
      id,
      title,
      caption: options.caption ?? "正文摘要",
      imageList: [{ url: `https://bbs.hycdn.cn/${id}.webp`, width: 1200, height: 1600 }],
      createAt: 1796634034000
    },
    user: { nickname: options.author ?? "作者" },
    tags: (options.tags ?? ["Cosplay"]).map((name) => ({ name }))
  };
}

function keywordPayload(list: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    message: "OK",
    data: { list, pageToken: "2", hasMore: true, ...extra }
  };
}

function searchContext(body: unknown) {
  return makeContext((url) =>
    url.includes("/web/v1/auth/refresh") ? jsonResponse(TOKEN_SAMPLE) : jsonResponse(body)
  );
}

describe("SklandProvider 二步筛选 keywords", () => {
  it("search + keywords：keyword = 用户搜索词 + keywords，签名覆盖拼接后的 query；校验只针对用户 keywords", async () => {
    const body = keywordPayload(
      [
        // 不含基础搜索词「终末地 cos」，但命中用户关键词 kigurumi 就保留
        keywordItem("1", "kigurumi 出图"),
        // 命中基础搜索词但不命中用户关键词 → 丢弃
        keywordItem("2", "终末地 cos 出图"),
        keywordItem("3", "普通出图", { caption: "kigurumi 正文" }),
        keywordItem("4", "普通出图", { author: "KIGURUMI 作者" }),
        keywordItem("5", "普通出图", { tags: ["#kigurumi"] }),
        keywordItem("6", "普通出图")
      ],
      { pageToken: "3" }
    );
    const { calls, ctx } = searchContext(body);
    const page = await provider().fetchFeed(
      ctx,
      query({ source: "search", keyword: " 终末地 cos ", keywords: ["kigurumi"], cursor: "2" })
    );

    const searchCall = calls.find((call) => call.url.includes("/web/v2/search/item"))!;
    const url = new URL(searchCall.url);
    expect(url.origin + url.pathname).toBe("https://zonai.skland.com/web/v2/search/item");
    expect(url.searchParams.get("keyword")).toBe("终末地 cos kigurumi");
    expect(url.searchParams.get("gameId")).toBe("3");
    expect(url.searchParams.get("pageSize")).toBe("10");
    expect(url.searchParams.get("sortType")).toBe("2");
    expect(url.searchParams.get("pageToken")).toBe("2");
    const queryString = url.search.replace(/^\?/, "");
    expect(searchCall.headers.sign).toBe(
      await buildSklandSignature(TOKEN, "/web/v2/search/item", queryString, TS)
    );

    expect(page.posts.map((post) => post.post_id)).toEqual(["1", "3", "4", "5"]);
    expect(page.posts[0]!.tags).toEqual(["Cosplay"]);
    expect(page.next_cursor).toBe("3");
    expect(page.has_more).toBe(true);
  });

  it("hot / latest + keywords 改走搜索接口：cosplay + keywords、保留 gameId、pageSize=10、sortType=2", async () => {
    for (const source of ["hot", "latest"] as const) {
      const { calls, ctx } = searchContext(keywordPayload([keywordItem("10", "kigurumi 出图")]));
      const page = await provider().fetchFeed(ctx, query({ source, keywords: ["kigurumi"] }));

      const searchCall = calls.find((call) => call.url.includes("/web/v2/search/item"))!;
      expect(searchCall).toBeDefined();
      const url = new URL(searchCall.url);
      expect(url.searchParams.get("keyword")).toBe("cosplay kigurumi");
      expect(url.searchParams.get("gameId")).toBe("3");
      expect(url.searchParams.get("pageSize")).toBe("10");
      expect(url.searchParams.get("sortType")).toBe("2");
      // 名单搜索不应带列表接口的参数
      expect(url.searchParams.has("cateId")).toBe(false);
      expect(url.searchParams.has("listId")).toBe(false);
      expect(url.searchParams.has("pageToken")).toBe(false);

      expect(page.posts.map((post) => post.post_id)).toEqual(["10"]);
      expect(page.next_cursor).toBe("2");
      expect(page.has_more).toBe(true);
    }
  });

  it("has_more / pageToken 沿用搜索逻辑：0 命中只丢帖子，不额外翻页、不改游标", async () => {
    const { calls, ctx } = searchContext(
      keywordPayload([keywordItem("21", "kigurumi 出图")], { pageToken: "3", hasMore: true })
    );
    const page = await provider().fetchFeed(
      ctx,
      query({ source: "latest", keywords: ["不存在"], cursor: "2" })
    );
    const searchCalls = calls.filter((call) => call.url.includes("/web/v2/search/item"));
    expect(searchCalls).toHaveLength(1);
    expect(new URL(searchCalls[0]!.url).searchParams.get("pageToken")).toBe("2");
    expect(page.posts).toEqual([]);
    expect(page.next_cursor).toBe("3");
    expect(page.has_more).toBe(true);

    // 上游 hasMore=false 时仍按原口径到底
    const last = searchContext(
      keywordPayload([keywordItem("22", "kigurumi 出图")], { pageToken: "9", hasMore: false })
    );
    const lastPage = await provider().fetchFeed(
      last.ctx,
      query({ source: "latest", keywords: ["不存在"] })
    );
    expect(lastPage.posts).toEqual([]);
    expect(lastPage.next_cursor).toBeNull();
    expect(lastPage.has_more).toBe(false);
  });

  it("keywords 为空时保持原逻辑：hot/latest 走 home/index，search 仍只带 keyword", async () => {
    for (const source of ["hot", "latest"] as const) {
      const { calls, ctx } = searchContext(LIST_SAMPLE);
      await provider().fetchFeed(ctx, query({ source, keywords: [] }));
      const listCall = calls.find((call) => call.url.includes("/web/v2/home/index"))!;
      expect(listCall).toBeDefined();
      const url = new URL(listCall.url);
      expect(url.searchParams.get("cateId")).toBe("33");
      expect(url.searchParams.get("sortType")).toBe(source === "hot" ? "1" : "2");
      expect(url.searchParams.has("keyword")).toBe(false);
    }

    const search = searchContext(SEARCH_SAMPLE);
    await provider().fetchFeed(
      search.ctx,
      query({ source: "search", keyword: " 终末地 cos ", keywords: [] })
    );
    const searchCall = search.calls.find((call) => call.url.includes("/web/v2/search/item"))!;
    expect(new URL(searchCall.url).searchParams.get("keyword")).toBe("终末地 cos");
  });

  it("source=search 缺 keyword 时即使有 keywords 也抛错（不发请求）", async () => {
    const { calls, ctx } = searchContext(SEARCH_SAMPLE);
    await expect(
      provider().fetchFeed(ctx, query({ source: "search", keyword: "   ", keywords: ["kigurumi"] }))
    ).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(0);
  });
});
