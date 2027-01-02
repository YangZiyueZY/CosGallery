/**
 * 各数据源作者头像（v1.8）：除米游社外的 7 个 provider 都把上游已有的作者头像
 * 透出到 author_info.avatar，前端详情头像卡不再只剩「首字圆牌」。
 *
 * 每个 provider 一股：feed 一条帖子 → 断言 author_info（uid/nickname/avatar 及该源独有的字段）。
 * 上游字段来源见 docs/API.md「各源字段可用性」；拿不到的字段一律不编造。
 */
import { describe, expect, it } from "vitest";
import { MemoryStringCache } from "../src/lib/stringcache";
import type { FetchLike, FeedQuery, GameDescriptor, Provider, ProviderContext } from "../src/providers/base";
import { SklandProvider } from "../src/providers/skland";
import { KuroProvider } from "../src/providers/kuro";
import { QqProvider } from "../src/providers/qq";
import { WeiboProvider } from "../src/providers/weibo";
import { HoyolabProvider } from "../src/providers/hoyolab";
import { XProvider } from "../src/providers/x";
import { BilibiliProvider } from "../src/providers/bilibili";

const NOW_MS = 1796634034000;
const SKLAND_TOKEN = "0123456789abcdef0123456789abcdef";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** 假上游：按 URL 归路由，统一记录请求日志。 */
function makeContext(respond: (url: URL, init?: RequestInit) => Response) {
  const calls: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push(input);
    return respond(new URL(input), init);
  };
  const ctx: ProviderContext = { fetch, timeoutMs: 5000, now: () => NOW_MS };
  return { calls, ctx };
}

function queryFor(provider: Provider, source: string, gameIndex = 0): FeedQuery {
  const game: GameDescriptor = provider.games[gameIndex]!;
  return { game, source, keyword: "", cursor: null };
}

describe.each([
  ["skland", () => new SklandProvider({ store: new MemoryStringCache(), seedToken: SKLAND_TOKEN }), "latest"],
  ["kuro", () => new KuroProvider({ store: new MemoryStringCache() }), "latest"],
  ["qq", () => new QqProvider(), "latest"],
  ["weibo", () => new WeiboProvider(), "hot"],
  ["hoyolab", () => new HoyolabProvider(), "topic"],
  ["x", () => new XProvider({ base: "https://x-proxy.test" }), "hot"]
])("%s feed 透出 author_info（含头像）", (_name, makeProvider, source) => {
  it("author_info 带 avatar / nickname，且不含未接入的 B 档字段", async () => {
    const provider = (makeProvider as () => Provider)();
    const query = queryFor(provider, source as string);
    const { ctx } = makeContext((url) => upstream(url));
    const page = await provider.fetchFeed(ctx, query);
    expect(page.posts.length).toBeGreaterThan(0);
    const post = page.posts[0]!;
    const info = post.author_info;
    expect(info, JSON.stringify(post)).toBeDefined();
    const avatar = String(info?.avatar ?? "");
    expect(avatar.startsWith(AVATAR_PREFIX[provider.id]!), JSON.stringify(info)).toBe(true);
    expect(info?.nickname).toBe(post.author);
    // 其余 B 档字段这些源仍未接入（缺失 = 未知）
    expect(post.copyright).toBeUndefined();
    expect(post.is_ai).toBeUndefined();
    expect(post.forum).toBeUndefined();
  });
});

/** 各源作者头像的地址前缀（上游真实字段，见 docs/API.md「各源字段可用性」）。 */
const AVATAR_PREFIX: Record<string, string> = {
  skland: "https://bbs.hycdn.cn/asset/avatar/",
  kuro: "https://prod-alicdn-community.kurobbs.com/newHead/",
  qq: "https://thirdqq.qlogo.cn/",
  weibo: "https://tvax4.sinaimg.cn/avatar/",
  hoyolab: "https://upload-os-bbs.hoyolab.com/avatar/",
  x: "https://x-proxy.test/media/pbs.twimg.com/profile_images/"
};

/** 假上游路由：按 URL 片段返回各源的最小样本（含作者头像字段）。 */
function upstream(url: URL): Response {
  const path = url.pathname;
  const href = url.toString();
  // 森空岛
  if (path === "/web/v1/auth/refresh") return json({ code: 0, data: { token: SKLAND_TOKEN } });
  if (path === "/web/v2/home/index" || path === "/web/v2/search/item") {
    return json({
      code: 0,
      data: {
        list: [
          {
            item: {
              id: "6546680",
              title: "终末地 Cos 图集",
              caption: "cos 正文",
              imageList: [{ url: "https://bbs.hycdn.cn/1.webp", width: 8144, height: 5424 }],
              publishedAtTs: 1796634034
            },
            user: {
              id: "4390462480679",
              nickname: "集之祈",
              avatar: "https://bbs.hycdn.cn/asset/avatar/sk.webp",
              profile: "企鹅：000000"
            },
            tags: [{ id: 1, name: "Cosplay" }]
          }
        ],
        pageToken: "",
        hasMore: false
      }
    });
  }
  // 库街区
  if (path === "/forum/list" || path === "/forum/search/v2/post") {
    return json({
      code: 200,
      msg: "OK",
      data: {
        postList: [
          {
            postId: "1570000000000000000",
            postTitle: "鸣潮 cos 图集",
            postContent: "cos 正文",
            postType: 1,
            imgContent: [
              { url: "https://prod-alicdn-community.kurobbs.com/forum/k0.jpg", imgWidth: 1441, imgHeight: 1920 }
            ],
            userName: "漂泊者",
            userId: "27132306",
            userHeadUrl: "https://prod-alicdn-community.kurobbs.com/newHead/aki/feibi.png",
            userLevel: 6,
            createTimestamp: "1796000000000"
          }
        ],
        hasNext: 0
      }
    });
  }
  // QQ 频道
  if (href.includes("GetChannelTimelineFeeds")) {
    return json({
      retcode: 0,
      message: "",
      data: {
        vecFeed: [
          {
            id: "B_abc123_X60",
            title: { contents: [{ text_content: { text: "分享图片" } }] },
            contents: { contents: [{ text_content: { text: "刻晴 COS 正片一组" } }] },
            poster: {
              nick: "旅行者",
              id: "144115221081687699",
              icon: { iconUrl: "https://thirdqq.qlogo.cn/g?b=oidb&k=abc&s=100", iconUrl140: null, iconUrl640: null }
            },
            createTime: "1796634034",
            channelInfo: { guild_number: "yuanshen" },
            images: [{ picUrl: "https://channel.qpic.cn/psc?/channel/a!/b=&bo=1", width: 1080, height: 1440 }],
            topic_contents: [{ topic_name: "#原神cos#" }],
            videos: [],
            total_like: { like_count: 12 },
            commentCount: 3,
            visitorInfo: { viewCount: 456 }
          }
        ],
        feedAttchInfo: "",
        isFinish: 1
      }
    });
  }
  // 微博
  if (href.includes("genvisitor2")) {
    return new Response('visitor_gray_callback({"retcode":20000000,"msg":"succ","data":{"sub":"_2AkMfake","subp":"0033fake"}})', {
      status: 200,
      headers: { "Content-Type": "text/javascript; charset=utf-8" }
    });
  }
  if (path === "/ajax/statuses/search") {
    const pid = "005Pmttsgy1ikhv79000a";
    return json({
      ok: 1,
      statuses: [
        {
          id: 5382489066703600,
          idstr: "5382489066703600",
          mid: "5382489066703600",
          mblogid: "RyBUSs700",
          created_at: "Fri Jan 01 10:00:58 +0800 2027",
          text_raw: "原神 cosplay 出图 #原神# #cosplay#",
          user: {
            id: 9000000001,
            idstr: "9000000001",
            screen_name: "Cos 玩家",
            avatar_hd: "https://tvax4.sinaimg.cn/avatar/9000000001_hd.jpg",
            avatar_large: "https://tvax4.sinaimg.cn/avatar/9000000001_large.jpg",
            profile_image_url: "https://tvax4.sinaimg.cn/avatar/9000000001_50.jpg"
          },
          pic_ids: [pid],
          pic_infos: {
            [pid]: {
              largest: { url: "https://wx1.sinaimg.cn/large/" + pid + ".jpg", width: 1200, height: 1600 }
            }
          },
          topic_struct: [{ topic_title: "原神" }],
          attitudes_count: 2150,
          comments_count: 3,
          isAd: 0
        }
      ],
      total_number: 1
    });
  }
  // HoYoLAB
  if (path === "/community/painter/wapi/topic/post/new" || path === "/community/search/wapi/search/post") {
    return json({
      retcode: 0,
      message: "OK",
      data: {
        list: [
          {
            post: {
              post_id: "47065045",
              subject: "周末 cosplay 出图",
              content: JSON.stringify({ describe: "cosplay 正文", imgs: [] }),
              game_id: 2,
              view_type: 2,
              created_at: 1791849283
            },
            user: {
              uid: "346757878",
              nickname: "旅行者",
              avatar_url: "https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg",
              introduce: "coser 简介",
              certification: { type: 0, icon_url: "", desc: "Coser" },
              level_exp: { level: 0, exp: 0 }
            },
            stat: { like_num: 10, reply_num: 2, view_num: 300 },
            topics: [{ id: 1, name: "Cosplay" }],
            image_list: [
              { url: "https://upload-os-bbs.hoyolab.com/a.webp", width: 2268, height: 3024, format: "WEBP" }
            ]
          }
        ],
        is_last: true,
        last_id: "0"
      }
    });
  }
  // X-Proxy
  if (path === "/api/search") {
    return json({
      query: "cosplay",
      product: "Top",
      cursor: "",
      tweets: [
        {
          id: "212445527935824700",
          url: "https://x.com/coser/status/212445527935824700",
          createdAt: "2026-12-10T16:01:46.000Z",
          text: "#cosplay #原神 出图",
          lang: "ja",
          author: {
            name: "X 作者",
            screenName: "coser",
            avatar: "/media/pbs.twimg.com/profile_images/coser.jpg",
            verified: false
          },
          stats: { replies: 3, reposts: 12, likes: 2150, quotes: 4, bookmarks: 9, views: "64.6K" },
          media: [
            {
              type: "photo",
              src: "/media/pbs.twimg.com/media/photo.jpg?name=large",
              width: 1200,
              height: 1600
            }
          ],
          quoted: null,
          replyTo: null,
          sensitive: false
        }
      ]
    });
  }
  throw new Error("未预期的上游请求：" + href);
}

describe("bilibili feed 作者头像", () => {
  it("详情（opus）带 face 时直接用；不带时按 mid 补名片接口并缓存", async () => {
    const cvId = "9200000201";
    const cardCalls: string[] = [];
    const { ctx } = makeContext((url) => {
      const path = url.pathname;
      if (path === "/x/frontend/finger/spi") return json({ code: 0, message: "0", data: { b_3: "B3", b_4: "B4" } });
      if (path === "/x/web-interface/search/type") {
        return json({
          code: 0,
          message: "OK",
          data: {
            page: 1,
            pagesize: 20,
            numResults: 1,
            numPages: 1,
            result: [
              {
                type: "article",
                template_id: 4,
                id: Number(cvId),
                title: "原神 cosplay 名片补头像",
                desc: "原神 cosplay 摘要",
                author: "名片作者",
                mid: 7654321,
                pubdate: 1796634034,
                image_urls: ["//i0.hdslb.com/bfs/article/card.jpg"],
                view: 1200,
                like: 88,
                reply: 6,
                category_id: 174,
                category_name: "原神"
              }
            ]
          }
        });
      }
      if (path === "/x/web-interface/card") {
        cardCalls.push(url.toString());
        return json({
          code: 0,
          message: "OK",
          data: { card: { mid: "7654321", name: "名片作者", face: "https://i0.hdslb.com/bfs/face/7654321.jpg" } }
        });
      }
      throw new Error("未预期的上游请求：" + url.toString());
    });
    const provider = new BilibiliProvider({ store: new MemoryStringCache() });
    const page = await provider.fetchFeed(ctx, queryFor(provider, "hot"));
    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]!.author_info).toEqual({
      uid: "7654321",
      nickname: "名片作者",
      avatar: "https://i0.hdslb.com/bfs/face/7654321.jpg"
    });
    expect(cardCalls).toHaveLength(1);
    // 第二次 feed（同一个 provider / 同一个 store）：头像走缓存（6h），不再打名片接口
    const cached = await provider.fetchFeed(ctx, queryFor(provider, "hot"));
    expect(cached.posts[0]!.author_info?.avatar).toBe("https://i0.hdslb.com/bfs/face/7654321.jpg");
    expect(cardCalls).toHaveLength(1);
  });
});

describe("各源 author_info 的源特有字段", () => {
  it("森空岛 introduce 取 user.profile；库街区 level 取 userLevel（0 不输出）；HoYoLAB 认证 + 等级", async () => {
    const skland = new SklandProvider({ store: new MemoryStringCache(), seedToken: SKLAND_TOKEN });
    const sk = await skland.fetchFeed(
      makeContext((url) => upstream(url)).ctx,
      queryFor(skland, "latest")
    );
    expect(sk.posts[0]!.author_info).toEqual({
      uid: "4390462480679",
      nickname: "集之祈",
      avatar: "https://bbs.hycdn.cn/asset/avatar/sk.webp",
      introduce: "企鹅：000000"
    });

    const kuro = new KuroProvider({ store: new MemoryStringCache() });
    const ku = await kuro.fetchFeed(makeContext((url) => upstream(url)).ctx, queryFor(kuro, "latest"));
    expect(ku.posts[0]!.author_info).toEqual({
      uid: "27132306",
      nickname: "漂泊者",
      avatar: "https://prod-alicdn-community.kurobbs.com/newHead/aki/feibi.png",
      level: 6
    });

    const hoyolab = new HoyolabProvider();
    const hy = await hoyolab.fetchFeed(
      makeContext((url) => upstream(url)).ctx,
      queryFor(hoyolab, "topic")
    );
    expect(hy.posts[0]!.author_info).toEqual({
      uid: "346757878",
      nickname: "旅行者",
      avatar: "https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg",
      introduce: "coser 简介",
      certification: "Coser"
    });
  });

  it("X 的 tweet.author 没有 uid：author_info 只有 nickname + avatar（不编造 uid）", async () => {
    const provider = new XProvider({ base: "https://x-proxy.test" });
    const page = await provider.fetchFeed(
      makeContext((url) => upstream(url)).ctx,
      queryFor(provider, "hot")
    );
    expect(page.posts[0]!.author_info).toEqual({
      nickname: "X 作者",
      avatar: "https://x-proxy.test/media/pbs.twimg.com/profile_images/coser.jpg"
    });
  });

  it("微博 avatars 走 avatar_hd 优先；没有简介 / 认证 / 等级字段", async () => {
    const provider = new WeiboProvider();
    const page = await provider.fetchFeed(
      makeContext((url) => upstream(url)).ctx,
      queryFor(provider, "hot")
    );
    expect(page.posts[0]!.author_info).toEqual({
      uid: "9000000001",
      nickname: "Cos 玩家",
      avatar: "https://tvax4.sinaimg.cn/avatar/9000000001_hd.jpg"
    });
  });

  it("QQ 频道取 poster.icon.iconUrl；没有简介 / 认证 / 等级", async () => {
    const provider = new QqProvider();
    const page = await provider.fetchFeed(
      makeContext((url) => upstream(url)).ctx,
      queryFor(provider, "latest")
    );
    expect(page.posts[0]!.author_info).toEqual({
      uid: "144115221081687699",
      nickname: "旅行者",
      avatar: "https://thirdqq.qlogo.cn/g?b=oidb&k=abc&s=100"
    });
  });
});
