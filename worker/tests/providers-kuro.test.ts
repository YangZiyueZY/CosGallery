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
    // 线上实测：hasNext 是数字 1，不是布尔 true
    hasNext: 1,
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

/** 视频帖列表样本（线上实测：imgContent 为空，只有 coverImages + videoId）。 */
const LIST_VIDEO_SAMPLE = {
  code: 200,
  data: {
    hasNext: 0,
    postList: [
      {
        postId: 1581439916041670656,
        postTitle: "chuchuchu",
        postType: 2,
        imgContent: [],
        imgCount: 0,
        coverImages: [
          {
            url: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg",
            imgWidth: 1080,
            imgHeight: 1920
          }
        ],
        videoId: "00d9067ff63971f1816ce7e6d47b0102",
        userName: "DODGE",
        createShowTimestamp: 1797086224245
      },
      {
        postId: 1570000000000000001,
        postTitle: "普通图文帖",
        postType: 0,
        imgContent: [
          { url: "https://prod-alicdn-community.kurobbs.com/forum/a.webp", imgWidth: 1200, imgHeight: 1600 }
        ],
        userName: "漂泊者",
        createShowTimestamp: 1797086224000
      }
    ]
  }
};

const PLAY_AUTH_JSON = {
  SecurityToken: "test-security-token",
  AccessKeyId: "STS.test-key-id",
  AccessKeySecret: "test-access-key-secret",
  Region: "cn-shanghai",
  PlayDomain: "prod-community-vod.kurobbs.com",
  VideoMeta: {
    VideoId: "00d9067ff63971f1816ce7e6d47b0102",
    CoverURL: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg",
    Duration: 17.183
  }
};

function base64Utf8(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}

const PLAY_AUTH = base64Utf8(JSON.stringify(PLAY_AUTH_JSON));

const DETAIL_VIDEO_SAMPLE = {
  code: 200,
  data: {
    postDetail: {
      id: "1581439916041670656",
      postTitle: "chuchuchu",
      postType: 2,
      videoId: "00d9067ff63971f1816ce7e6d47b0102",
      videoWidth: "360",
      videoHeight: "640",
      coverImages: [
        { url: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg", imgWidth: 0, imgHeight: 0 }
      ],
      postContent: [{ contentType: 1, content: "马上就要复刻啦" }],
      userName: "DODGE",
      createTimestamp: 1797086224000,
      likeCount: 12,
      commentCount: 3,
      browseCount: "456"
    }
  }
};

const ALIYUN_SAMPLE = {
  VideoBase: { VideoId: "00d9067ff63971f1816ce7e6d47b0102", Status: "Normal" },
  PlayInfoList: {
    PlayInfo: [
      {
        Format: "mp4",
        PlayURL: "https://prod-community-vod.kurobbs.com/vod-7d106a/sv/abc/abc.mp4",
        Width: "1080",
        Height: "1920",
        Duration: "17.183"
      }
    ]
  }
};

/** 只有 HLS 转码的视频（线上约两成）：mp4 取不到，PlayInfoList 全是 m3u8。 */
const HLS_ONLY_SAMPLE = {
  RequestId: "fake-vod-request",
  PlayInfoList: {
    PlayInfo: [
      {
        Format: "m3u8",
        PlayURL: "https://prod-community-vod.kurobbs.com/vod-7d106a/sd/index-sd.m3u8",
        Width: "720",
        Height: "1280",
        Duration: "16.3664"
      },
      {
        Format: "m3u8",
        PlayURL: "https://prod-community-vod.kurobbs.com/vod-7d106a/hd/index-hd.m3u8",
        Width: "1080",
        Height: "1920",
        Duration: "16.3664"
      }
    ]
  }
};

/** 按 URL 路由的假上游。 */
function makeRoutedContext(routes: Array<[RegExp, unknown]>) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : ""
    });
    for (const [pattern, body] of routes) {
      if (pattern.test(input)) return jsonResponse(body);
    }
    return jsonResponse({ code: 500, msg: "unexpected" }, 500);
  });
  return { calls, ctx: { fetch, timeoutMs: 5000, now: () => NOW_MS } };
}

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

  it("hasNext 各种形态都按宽松布尔归一化（线上是 1 / \"1\"）", async () => {
    const cases: Array<[unknown, boolean]> = [
      [1, true],
      ["1", true],
      [true, true],
      ["true", true],
      [0, false],
      ["0", false],
      [false, false],
      [null, false],
      [undefined, false]
    ];
    for (const [raw, expected] of cases) {
      const body = { ...LIST_SAMPLE, data: { ...LIST_SAMPLE.data, hasNext: raw } };
      const { ctx } = makeContext(body);
      const page = await provider().fetchFeed(ctx, query("latest"));
      expect(page.has_more).toBe(expected);
      expect(page.next_cursor).toBe(expected ? "2" : null);
    }
  });

  it("空列表即使 hasNext=1 也收尾，防止无限翻页", async () => {
    const { ctx } = makeContext({ ...LIST_SAMPLE, data: { hasNext: 1, postList: [] } });
    const page = await provider().fetchFeed(ctx, query("latest"));
    expect(page.posts).toHaveLength(0);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });

  it("翻页游标透传 pageIndex，且第二页仍然 has_more=true", async () => {
    const { calls, ctx } = makeContext(LIST_SAMPLE);
    const page = await provider().fetchFeed(ctx, query("latest", { cursor: "2" }));
    expect(new URLSearchParams(calls[0]!.body).get("pageIndex")).toBe("2");
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).toBe("3");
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

// ---------------------------------------------------------------------------
// 视频帖
// ---------------------------------------------------------------------------
describe("KuroProvider 视频帖", () => {
  it("列表里 imgContent 为空的视频帖用 coverImages 补封面，并带 video 元信息", async () => {
    const { ctx } = makeContext(LIST_VIDEO_SAMPLE);
    const page = await provider().fetchFeed(ctx, query("latest"));

    expect(page.posts).toHaveLength(2);
    const videoPost = page.posts[0]!;
    expect(videoPost.post_type).toBe(2);
    expect(videoPost.images).toEqual([
      {
        url: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg",
        width: 1080,
        height: 1920
      }
    ]);
    expect(videoPost.cover).toBe("https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg");
    expect(videoPost.video).toEqual({
      id: "00d9067ff63971f1816ce7e6d47b0102",
      cover: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg",
      width: 1080,
      height: 1920
    });

    const normalPost = page.posts[1]!;
    expect(normalPost.post_type).toBe(0);
    expect(normalPost.video).toBeNull();
    expect(normalPost.images).toHaveLength(1);
  });

  it("视频详情：refreshPlayCode + 阿里云 GetPlayInfo 换出 mp4 直链", async () => {
    const { calls, ctx } = makeRoutedContext([
      [/\/forum\/getPostDetail/, DETAIL_VIDEO_SAMPLE],
      [/\/forum\/video\/refreshPlayCode/, { code: 200, data: { playAuth: PLAY_AUTH } }],
      [/vod\.cn-shanghai\.aliyuncs\.com/, ALIYUN_SAMPLE]
    ]);
    const detail = await provider().fetchPost(ctx, "1581439916041670656");

    expect(detail).not.toBeNull();
    expect(detail!.video).toEqual({
      id: "00d9067ff63971f1816ce7e6d47b0102",
      cover: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg",
      width: 1080,
      height: 1920,
      url: "https://prod-community-vod.kurobbs.com/vod-7d106a/sv/abc/abc.mp4",
      duration: 17
    });
    const videoBlock = detail!.content.find((block) => block.type === "video");
    expect(videoBlock).toMatchObject({
      type: "video",
      url: "https://prod-community-vod.kurobbs.com/vod-7d106a/sv/abc/abc.mp4",
      cover: "https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg"
    });
    expect(detail!.content[0]).toEqual({ type: "text", text: "马上就要复刻啦" });

    const authCall = calls.find((call) => call.url.includes("/forum/video/refreshPlayCode"))!;
    expect(new URLSearchParams(authCall.body).get("videoId")).toBe("00d9067ff63971f1816ce7e6d47b0102");

    const aliyunUrl = new URL(calls.find((call) => call.url.includes("aliyuncs.com"))!.url);
    expect(aliyunUrl.host).toBe("vod.cn-shanghai.aliyuncs.com");
    expect(aliyunUrl.searchParams.get("Action")).toBe("GetPlayInfo");
    expect(aliyunUrl.searchParams.get("VideoId")).toBe("00d9067ff63971f1816ce7e6d47b0102");
    expect(aliyunUrl.searchParams.get("SecurityToken")).toBe("test-security-token");
    expect(aliyunUrl.searchParams.get("Formats")).toBe("mp4");
    expect(aliyunUrl.searchParams.get("Signature")).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(aliyunUrl.searchParams.get("Timestamp")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const keys = [...aliyunUrl.searchParams.keys()];
    expect(keys.slice(1)).toEqual([...keys.slice(1)].sort());
  });

  it("只有 HLS 的视频帖：mp4 取不到时回退 m3u8（前端用 hls.js 播）", async () => {
    const calls: Call[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : ""
      });
      if (url.pathname.endsWith("/forum/getPostDetail")) return jsonResponse(DETAIL_VIDEO_SAMPLE);
      if (url.pathname.endsWith("/forum/video/refreshPlayCode")) {
        return jsonResponse({ code: 200, data: { playAuth: PLAY_AUTH } });
      }
      if (url.hostname === "vod.cn-shanghai.aliyuncs.com") {
        return url.searchParams.get("Formats") === "mp4"
          ? jsonResponse({ Code: "InvalidVideo.NotFound" }, 404)
          : jsonResponse(HLS_ONLY_SAMPLE);
      }
      return jsonResponse({}, 500);
    });
    const ctx = { fetch, timeoutMs: 5000, now: () => NOW_MS };
    const detail = await provider().fetchPost(ctx as never, "1581439916041670656");

    expect(detail).not.toBeNull();
    expect(detail!.video?.url).toBe("https://prod-community-vod.kurobbs.com/vod-7d106a/hd/index-hd.m3u8");
    expect(detail!.video?.width).toBe(1080);
    expect(detail!.video?.height).toBe(1920);
    expect(detail!.video?.duration).toBe(16);
    const formats = calls
      .filter((call) => call.url.includes("aliyuncs.com"))
      .map((call) => new URL(call.url).searchParams.get("Formats"));
    expect(formats).toEqual(["mp4", "hls"]);
  });

  it("播放地址解析失败时详情仍返回，video.url 为空串（可回退到封面/原帖）", async () => {
    const { ctx } = makeRoutedContext([
      [/\/forum\/getPostDetail/, DETAIL_VIDEO_SAMPLE],
      [/\/forum\/video\/refreshPlayCode/, { code: 200, data: { playAuth: "not-base64!!" } }]
    ]);
    const detail = await provider().fetchPost(ctx, "1581439916041670656");
    expect(detail).not.toBeNull();
    expect(detail!.video?.url).toBe("");
    expect(detail!.video?.cover).toBe("https://prod-alicdn-community.kurobbs.com/forum/video-cover.jpg");
    expect(detail!.content.some((block) => block.type === "video")).toBe(true);
  });

  it("refreshPlayCode 上游报错也不影响详情", async () => {
    const { ctx } = makeRoutedContext([
      [/\/forum\/getPostDetail/, DETAIL_VIDEO_SAMPLE],
      [/\/forum\/video\/refreshPlayCode/, { code: 220, msg: "服务器外部错误" }]
    ]);
    const detail = await provider().fetchPost(ctx, "1581439916041670656");
    expect(detail).not.toBeNull();
    expect(detail!.video?.url).toBe("");
  });
});
