/**
 * 真实上游联调（默认跳过）：LIVE=1 pnpm exec vitest run tests/live.manual.test.ts
 * 需要外网可直连 bbs-api.mihoyo.com / zonai.skland.com / api.kurobbs.com；
 * X 走自建 X-Proxy（X_PROXY_BASE，缺省用线上部署地址）。
 */

import { describe, expect, it } from "vitest";
import { KuroProvider, KURO_GAMES } from "../src/providers/kuro";
import { MiyousheProvider, MIYOUSHE_GAMES } from "../src/providers/miyoushe";
import { SklandProvider, SKLAND_GAMES } from "../src/providers/skland";
import { XProvider, X_GAMES } from "../src/providers/x";
import { MemoryStringCache } from "../src/lib/stringcache";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const live = env.LIVE === "1";

const context = { fetch: (input: string, init?: RequestInit) => fetch(input, init), timeoutMs: 20000 };

describe.skipIf(!live)("真实上游联调（手动）", () => {
  it("米游社：原神热门返回帖子与图片直链", async () => {
    const page = await new MiyousheProvider().fetchFeed(context, {
      game: MIYOUSHE_GAMES[0]!,
      source: "hot",
      keyword: "",
      cursor: null
    });
    expect(page.posts.length).toBeGreaterThan(0);
    const withImages = page.posts.find((post) => post.images.length > 0);
    expect(withImages).toBeDefined();
    expect(withImages!.images[0]!.url.startsWith("https://")).toBe(true);
    expect(withImages!.post_url).toContain("miyoushe.com");
  }, 30000);

  it("森空岛：终末地最新（游客 token + 签名）", async () => {
    const provider = new SklandProvider({ store: new MemoryStringCache() });
    const page = await provider.fetchFeed(context, {
      game: SKLAND_GAMES.find((game) => game.id === "终末地")!,
      source: "latest",
      keyword: "",
      cursor: null
    });
    expect(page.posts.length).toBeGreaterThan(0);
    expect(page.posts[0]!.post_url).toContain("skland.com/article");
  }, 30000);

  it("森空岛：终末地热门（sortType=1）与最新（sortType=2）都能取到帖子", async () => {
    const provider = new SklandProvider({ store: new MemoryStringCache() });
    const game = SKLAND_GAMES.find((item) => item.id === "终末地")!;
    const hot = await provider.fetchFeed(context, { game, source: "hot", keyword: "", cursor: null });
    const latest = await provider.fetchFeed(context, { game, source: "latest", keyword: "", cursor: null });

    // 人工核对用证据（LIVE=1 时输出）
    console.log(
      "[live] skland 终末地 热门:",
      JSON.stringify({ posts: hot.posts.length, images: hot.posts.reduce((n, p) => n + p.image_count, 0), first: hot.posts[0]?.title })
    );
    console.log(
      "[live] skland 终末地 最新:",
      JSON.stringify({ posts: latest.posts.length, images: latest.posts.reduce((n, p) => n + p.image_count, 0), first: latest.posts[0]?.title })
    );

    expect(hot.posts.length).toBeGreaterThan(0);
    expect(latest.posts.length).toBeGreaterThan(0);
    expect(hot.posts[0]!.title.length).toBeGreaterThan(0);
    expect(latest.posts[0]!.title.length).toBeGreaterThan(0);
  }, 30000);

  it("库街区：鸣潮最新（devCode 头 + 表单）", async () => {
    const provider = new KuroProvider({ store: new MemoryStringCache() });
    const page = await provider.fetchFeed(context, {
      game: KURO_GAMES[0]!,
      source: "latest",
      keyword: "",
      cursor: null
    });
    expect(page.posts.length).toBeGreaterThan(0);
    expect(page.posts[0]!.post_url).toContain("kurobbs.com");
  }, 30000);

  it("X：原神热门（经 X-Proxy）+ 详情（媒体地址绝对化）", async () => {
    const proxyBase = env.X_PROXY_BASE ?? "https://x.ailian.kdns.fr";
    const provider = new XProvider({ base: proxyBase });
    const page = await provider.fetchFeed(context, {
      game: X_GAMES.find((item) => item.id === "原神")!,
      source: "hot",
      keyword: "",
      cursor: null
    });
    console.log(
      "[live] x 原神热门:",
      JSON.stringify({ posts: page.posts.length, cursor: page.next_cursor?.length, first: page.posts[0]?.title })
    );
    expect(page.posts.length).toBeGreaterThan(0);
    expect(page.posts[0]!.post_url).toContain("x.com/");
    expect(page.posts[0]!.cover.startsWith(proxyBase + "/media/")).toBe(true);

    const detail = await provider.fetchPost(context, page.posts[0]!.post_id);
    expect(detail).not.toBeNull();
    expect(detail!.content.length).toBeGreaterThan(0);
  }, 60000);
});
