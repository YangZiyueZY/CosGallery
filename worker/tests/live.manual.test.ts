/**
 * 真实上游联调（默认跳过）：LIVE=1 pnpm exec vitest run tests/live.manual.test.ts
 * 需要外网可直连 bbs-api.mihoyo.com / zonai.skland.com / api.kurobbs.com。
 */

import { describe, expect, it } from "vitest";
import { KuroProvider, KURO_GAMES } from "../src/providers/kuro";
import { MiyousheProvider, MIYOUSHE_GAMES } from "../src/providers/miyoushe";
import { SklandProvider, SKLAND_GAMES } from "../src/providers/skland";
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
});
