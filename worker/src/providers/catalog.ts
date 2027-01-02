/** provider 注册表 + /api/meta 载荷构建。 */

import { CacheApiStringCache, LayeredStringCache, MemoryStringCache, type StringCache } from "../lib/stringcache";
import type {
  ChannelDescriptor,
  FeedPage,
  GameDescriptor,
  PostDetail,
  Provider,
  ProviderContext,
  RootChannelDescriptor
} from "./base";
import { HoyolabProvider } from "./hoyolab";
import { KuroProvider } from "./kuro";
import { MiyousheProvider } from "./miyoushe";
import { QqProvider } from "./qq";
import { SklandProvider } from "./skland";
import { WeiboProvider } from "./weibo";
import { BilibiliProvider } from "./bilibili";
import { XProvider } from "./x";

export const MAX_COUNT = 500;

export interface ProviderOptions {
  /** 共享的字符串缓存（Cache API + 内存）；测试可注入内存实现。 */
  stringCache?: StringCache;
  /** 森空岛预置 token（env SKLAND_TOKEN）。 */
  sklandToken?: string;
  /** X-Proxy 基址（env X_PROXY_BASE）；为空时 X provider 请求抛错，但 meta 里仍然列出。 */
  xProxyBase?: string;
  /** X 媒体基址（env X_MEDIA_BASE）；为空时跟随 xProxyBase。 */
  xMediaBase?: string;
  /** B 站 EdgeOne relay 基址（env BILI_RELAY_URL）；为空或缺少 secret 时直连 B 站。 */
  biliRelayUrl?: string;
  /** B 站 EdgeOne relay 共享密钥（env BILI_RELAY_SECRET）；绝不硬编码。 */
  biliRelaySecret?: string;
}

export function createProviders(options: ProviderOptions = {}): Provider[] {
  const cache = options.stringCache ?? defaultStringCache();
  return [
    new MiyousheProvider(),
    new SklandProvider({ store: cache, seedToken: options.sklandToken ?? "" }),
    new KuroProvider({ store: cache }),
    new QqProvider(),
    // 微博：复用共享字符串缓存存游客 SUB/SUBP（key 'weibo:guest'，TTL 6h）。
    new WeiboProvider({ store: cache }),
    // Bilibili 专栏：复用共享字符串缓存存游客 buvid（key 'bilibili:guest'）与详情 JSON
    // （key 'bilibili:detail:<cv>'），TTL 均为 6h；配置了 EdgeOne relay 时上游走中转。
    new BilibiliProvider({
      store: cache,
      relayUrl: options.biliRelayUrl ?? "",
      relaySecret: options.biliRelaySecret ?? ""
    }),
    new HoyolabProvider(),
    new XProvider({ base: options.xProxyBase ?? "", mediaBase: options.xMediaBase ?? "" })
  ];
}

let sharedStringCache: StringCache | null = null;

/** 生产默认：内存 L0 + Cache API L1（同一 isolate 内复用）。 */
export function defaultStringCache(): StringCache {
  if (sharedStringCache) return sharedStringCache;
  const layers: StringCache[] = [new MemoryStringCache()];
  const cachesApi = (globalThis as { caches?: CacheStorage }).caches;
  if (cachesApi && cachesApi.default) {
    layers.push(new CacheApiStringCache(cachesApi.default));
  }
  sharedStringCache = new LayeredStringCache(layers);
  return sharedStringCache;
}

export function providerMap(providers: Provider[]): Map<string, Provider> {
  return new Map(providers.map((provider) => [provider.id, provider]));
}

export function getProvider(providers: Provider[], id: string): Provider | undefined {
  return providers.find((provider) => provider.id === id);
}

export function defaultGame(provider: Provider): GameDescriptor {
  const first = provider.games[0];
  if (!first) throw new Error(`provider ${provider.id} 未配置游戏`);
  return first;
}

export interface MetaGame {
  id: string;
  name: string;
  aliases: string[];
  sources: { id: string; label: string }[];
  /** 该游戏下的分区 / 频道枚举（B 档兼容加字段；无则省略）。 */
  channels?: ChannelDescriptor[];
}

export interface MetaProvider {
  id: string;
  name: string;
  games: MetaGame[];
}

export interface MetaPayload {
  app: string;
  version: string;
  api_version: string;
  providers: MetaProvider[];
  limits: { max_count: number; default_count: number | null };
  /** 全量分区 / 频道枚举（B 档兼容加字段；静态表，附带 provider / game 归属）。 */
  channels: RootChannelDescriptor[];
}

export function buildMetaPayload(
  providers: Provider[],
  options: { app?: string; version?: string; apiVersion?: string } = {}
): MetaPayload {
  const channels: RootChannelDescriptor[] = [];
  return {
    app: options.app ?? "Cos 画廊",
    version: options.version ?? "1.0.0",
    api_version: options.apiVersion ?? "1",
    providers: providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      games: provider.games.map((game) => {
        const entry: MetaGame = {
          id: game.id,
          name: game.name,
          aliases: [...game.aliases],
          sources: game.sources.map((source) => ({ id: source.id, label: source.label }))
        };
        const gameChannels = game.channels ?? [];
        if (gameChannels.length > 0) {
          entry.channels = gameChannels.map((channel) => ({ ...channel }));
          for (const channel of gameChannels) {
            channels.push({ ...channel, provider: provider.id, game: game.id });
          }
        }
        return entry;
      })
    })),
    limits: { max_count: MAX_COUNT, default_count: null },
    channels
  };
}

export type { FeedPage, PostDetail, ProviderContext };
