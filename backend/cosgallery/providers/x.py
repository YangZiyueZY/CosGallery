"""X（Twitter）数据源：统一走自建 X-Proxy，cosgallery 不直连 x.com、不保存 X Cookie。

上游（X-Proxy，默认部署在 https://x.ailian.kdns.fr，本地开发 http://127.0.0.1:8787）：
- 搜索 GET {COS_X_PROXY_BASE}/api/search?q=<raw query>&f=top|latest&cursor=<cursor>
  -> { query, product, tweets[], cursor, source }，单页固定 20 条；
  三种来源：hot -> f=top、latest -> f=latest、search -> f=latest（用用户关键词，
  自动补 cosplay 与分区游戏名，cursor 直接透传上游原始值，不做复合编码）；
- 详情 GET {COS_X_PROXY_BASE}/api/tweet/{id} -> { tweet, replies, ... }，404 = 不存在；
- 媒体地址是相对路径（/media/pbs.twimg.com/...），必须用 COS_X_PROXY_BASE 拼成绝对地址；
  浏览器直连 X-Proxy 取图，所以 X 不加入 IMAGE_WHITELIST（/api/image 不代理 X 媒体）。

搜索依赖 X-Proxy 里的登录 Cookie（线上已配置）；Cookie 失效时 X-Proxy 返回非 2xx，
本 provider 统一映射 UpstreamError -> 路由 502，绝不崩。

过滤规则：
- hasCos：正文含 cosplay / cosplayer / cos（拉丁词边界）/ コスプレ / コスプレイヤー；
- 游戏分区：hasCos 且命中该分区任一别名/话题；
- cosplay 综合：hasCos 且不含 9 个游戏的任一别名/话题（其他游戏允许）；
- 跳过 sensitive=true、没有可用媒体的纯文字帖、重复 id。

翻页游标（对外不透明）：`"{queryPoolIndex}|{X cursor}"`，如 `"0|DAAD..."`；
空 cursor 写作 `"0|"`。每次 feed 最多请求 X-Proxy 3 次：当前 query 页过滤后帖子太少
（< 8）就继续同 query 下一页，用尽 cursor 则切下一个 query（空 cursor），全部用尽则 next_cursor=None。
"""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime, timezone
from html import unescape
from typing import Any, Final
from urllib.parse import quote

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT
from ..errors import InvalidCursorError, UpstreamError
from ..utils import join_query, normalize_keywords
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    filter_page,
    make_author_info,
    make_content,
    make_detail,
    make_image,
    make_post,
    make_video,
    make_video_detail,
)

logger = logging.getLogger(__name__)

SEARCH_PATH: Final[str] = "/api/search"
TWEET_PATH: Final[str] = "/api/tweet/{post_id}"

#: X 单页固定 20 条（X-Proxy 原样透传，传更大的 count 无效）
PAGE_SIZE: Final[int] = 20

#: 过滤后一页少于该条数就继续翻页（说明当前 query 命中率太低）
MIN_PAGE_POSTS: Final[int] = 8

#: 每次 feed 最多请求 X-Proxy 的次数（含切换 query）
MAX_REQUESTS_PER_FEED: Final[int] = 3

#: 来源 -> X 搜索排序（f 参数）：热门=Top，最新=Latest
SOURCE_PRODUCTS: Final[dict[str, str]] = {"hot": "top", "latest": "latest"}

#: 搜索来源固定用 f=latest（要最新结果，而不是 Top 的旧爆款）
SEARCH_PRODUCT: Final[str] = "latest"

#: 搜索时若关键词里没有 cos 词，自动补这个（保证结果仍落在 Cos 画廊）
COS_QUERY_TERM: Final[str] = "cosplay"

#: 正文 hashtag（#cosplay / #原神 / #コスプレ …）
_HASHTAG: Final[re.Pattern[str]] = re.compile(r"#(\w+)")

#: 综合分区（固定排在 9 个游戏之后）
COSPLAY_ID: Final[str] = "cosplay"
COSPLAY_NAME: Final[str] = "Cosplay 综合"

#: 9 个游戏分区的固定顺序（/api/meta 与前端筛选行的唯一来源）
GAME_ORDER: Final[tuple[str, ...]] = (
    "原神",
    "绝区零",
    "星穹铁道",
    "鸣潮",
    "终末地",
    "白银之城",
    "异环",
    "蔚蓝档案",
    "明日方舟",
)

#: 分区 -> 过滤/分类用别名（大小写不敏感；拉丁别名按词边界匹配，中文按子串匹配）
GAME_ALIASES: Final[dict[str, tuple[str, ...]]] = {
    "原神": ("原神", "genshin", "genshinimpact", "原神コス", "原神cos"),
    "绝区零": (
        "绝区零",
        "絕區零",
        "绝区",
        "絕區",
        "zenlesszonezero",
        "zenless",
        "zzz",
        "zzzero",
        "ゼンレスゾーンゼロ",
    ),
    "星穹铁道": (
        "星穹铁道",
        "星穹鐵道",
        "崩坏星穹铁道",
        "崩壞星穹鐵道",
        "星铁",
        "星鐵",
        "honkaistarrail",
        "honkaistairail",
        "starrail",
        "hsr",
        "スターレイル",
    ),
    "鸣潮": ("鸣潮", "鳴潮", "wutheringwaves", "wuwa"),
    "终末地": ("终末地", "終末地", "endfield", "arknightsendfield", "エンドフィールド"),
    "白银之城": (
        "白银之城",
        "白银城",
        "白銀之城",
        "白銀の城",
        "silverpalace",
        "silver palace",
        "실버팰리스",
        "シルバーパレス",
    ),
    "异环": ("异环", "異環", "neverness to everness", "neverness-to-everness", "nte"),
    "蔚蓝档案": ("蔚蓝档案", "蔚藍檔案", "碧蓝档案", "碧藍檔案", "bluearchive", "ブルアカ", "ブルーアーカイブ"),
    "明日方舟": ("明日方舟", "arknights", "アークナイツ"),
}

#: 分区 -> 搜索 query 池（按顺序轮换；支持 #话题 搜索）
QUERY_POOLS: Final[dict[str, tuple[str, ...]]] = {
    "原神": (
        "#cosplay #原神",
        "cosplay 原神",
        "#cosplay #GenshinImpact",
        "GenshinImpact cosplay",
        "原神 コスプレ",
    ),
    "绝区零": (
        "#cosplay #绝区零",
        "cosplay 绝区零",
        "#cosplay #ZenlessZoneZero",
        "#cosplay #zzzero",
        "ZenlessZoneZero cosplay",
        "ゼンレスゾーンゼロ コスプレ",
    ),
    "星穹铁道": (
        "#cosplay #星穹铁道",
        "cosplay 星穹铁道",
        "#cosplay #HonkaiStarRail",
        "HonkaiStarRail cosplay",
        "スターレイル コスプレ",
    ),
    "鸣潮": (
        "#cosplay #鸣潮",
        "cosplay 鸣潮",
        "#cosplay #WutheringWaves",
        "WutheringWaves cosplay",
        "鳴潮 コスプレ",
    ),
    "终末地": (
        "#cosplay #终末地",
        "cosplay 终末地",
        "#cosplay #ArknightsEndfield",
        "Endfield cosplay",
        "エンドフィールド コスプレ",
    ),
    "白银之城": (
        "#cosplay #白银之城",
        "cosplay 白银之城",
        "#cosplay #SilverPalace",
        "SilverPalace cosplay",
        "#cosplay #白銀の城",
        "#cosplay #실버팰리스",
    ),
    "异环": (
        "#cosplay #异环",
        "cosplay 异环",
        "#cosplay #NTE",
        "NTE cosplay",
    ),
    "蔚蓝档案": (
        "#cosplay #蔚蓝档案",
        "cosplay 蔚蓝档案",
        "#cosplay #BlueArchive",
        "BlueArchive cosplay",
        "ブルアカ コスプレ",
    ),
    "明日方舟": (
        "#cosplay #明日方舟",
        "cosplay 明日方舟",
        "#cosplay #Arknights",
        "Arknights cosplay",
        "アークナイツ コスプレ",
    ),
    COSPLAY_ID: ("cosplay", "#cosplay", "cos", "#cos #cosplay", "#cosplay cos"),
}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SEARCH = SourceSpec("search", "搜索")
#: 分区来源顺序 = 前端默认顺序（hot 是默认来源，search 放最后）
_SOURCES: Final[tuple[SourceSpec, ...]] = (_HOT, _LATEST, _SEARCH)

_GAMES: Final[tuple[GameSpec, ...]] = (
    *(
        GameSpec(id=game_id, name=game_id, aliases=GAME_ALIASES[game_id], sources=_SOURCES)
        for game_id in GAME_ORDER
    ),
    GameSpec(
        id=COSPLAY_ID,
        name=COSPLAY_NAME,
        aliases=("cosplay", "cos", "综合", "コスプレ"),
        sources=_SOURCES,
    ),
)

#: hasCos 的关键词（拉丁形式还要过词边界，见 has_cos）
_COS_TERMS: Final[tuple[str, ...]] = ("cosplay", "cosplayer", "コスプレ", "コスプレイヤー")

#: 拉丁别名（只含 ASCII 字母数字与空格/连字符/下划线）：按词边界匹配，
#: 并额外按「去掉分隔符」的形式再匹配一次；含中日文的别名走子串匹配
_LATIN_ALIAS: Final[re.Pattern[str]] = re.compile(r"^[a-z0-9][a-z0-9\s\-_]*$")
_SEPARATORS: Final[re.Pattern[str]] = re.compile(r"[\s\-_]+")

#: 计数后缀（views 可能是 "64.6K" / "1.2M" 这类字符串）
_COUNT_SUFFIXES: Final[dict[str, float]] = {
    "k": 1_000,
    "m": 1_000_000,
    "b": 1_000_000_000,
    "万": 10_000,
    "亿": 100_000_000,
}

_VIDEO_TYPES: Final[frozenset[str]] = frozenset({"video", "gif"})


def post_url(post_id: str) -> str:
    pid = str(post_id or "").strip()
    return f"https://x.com/i/status/{pid}" if pid else ""


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


class XProvider:
    """X（Twitter）数据源：搜索 / 详情全部走自建 X-Proxy。"""

    id: str = "x"
    name: str = "X (Twitter)"
    #: X 媒体由浏览器直连 X-Proxy，不进 /api/image 白名单
    image_hosts: frozenset[str] = frozenset()
    image_suffixes: tuple[str, ...] = ()

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=self._headers(),
            # X-Proxy 自己出网（本地开发 base 是 127.0.0.1:8787），不能再套 COS_PROXY
            proxy=None,
            follow_redirects=True,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    # ---- 协议实现 -------------------------------------------------------
    def list_meta(self) -> ProviderMeta:
        return ProviderMeta(id=self.id, name=self.name, games=_GAMES)

    @property
    def base_url(self) -> str:
        """X-Proxy 基地址（COS_X_PROXY_BASE，去掉末尾斜杠；空串 = 未配置）。"""

        return _text(getattr(self._settings, "x_proxy_base", "")).rstrip("/")

    @property
    def media_base(self) -> str:
        """媒体基址：COS_X_MEDIA_BASE 优先，未设置则跟随 API 基址。"""

        explicit = _text(getattr(self._settings, "x_media_base", "")).rstrip("/")
        return explicit or self.base_url

    async def feed(
        self,
        game: GameSpec,
        source: str,
        *,
        keyword: str = "",
        cursor: str | None = None,
        keywords: list[str] | None = None,
    ) -> FeedPage:
        terms = normalize_keywords(keywords)
        # hot / latest 的搜索词由分区的 query 池轮换决定；search 用用户关键词
        if source == "search":
            return await self._search_feed(game, keyword, cursor, terms)
        product = SOURCE_PRODUCTS.get(source)
        if product is None:
            raise UpstreamError(f"暂不支持该来源：{source}")
        pool = QUERY_POOLS.get(game.id)
        if not pool:
            raise UpstreamError(f"暂不支持该游戏：{game.name}")
        index, upstream_cursor = _parse_cursor(cursor, len(pool))
        base = self._base()
        media_base = self.media_base

        seen: set[str] = set()
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            # query 池每条 query 都追加用户关键词（空格连接），如 "#cosplay #原神 胡桃"
            params: dict[str, Any] = {
                "q": join_query(pool[index], terms),
                "f": product,
            }
            if upstream_cursor:
                params["cursor"] = upstream_cursor
            payload = await self._get(base, SEARCH_PATH, params)
            page_posts = _normalize_feed_posts(media_base, payload.get("tweets"), game.id)
            # 同一次响应（以及跨页）内按 tweet id 去重
            fresh: list[dict[str, Any]] = []
            for post in page_posts:
                post_id = post["post_id"]
                if post_id in seen:
                    continue
                seen.add(post_id)
                fresh.append(post)
            posts.extend(fresh)

            advanced = _text(payload.get("cursor"))
            if advanced and advanced == upstream_cursor:
                advanced = ""  # 上游游标没推进：当作到底，避免前端死循环
            enough = len(page_posts) >= MIN_PAGE_POSTS
            if advanced:
                next_cursor = f"{index}|{advanced}"
                if enough:
                    break
                upstream_cursor = advanced
                continue
            if index + 1 >= len(pool):
                next_cursor = None  # 全部 query 用尽
                break
            next_cursor = f"{index + 1}|"
            if enough:
                break
            index += 1
            upstream_cursor = ""
        page = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        # 返回前校验：只保留命中全部用户关键词的帖子；分页/游标沿用上面原有逻辑
        return filter_page(page, terms)

    async def _search_feed(
        self,
        game: GameSpec,
        keyword: str,
        cursor: str | None,
        keywords: list[str] | None = None,
    ) -> FeedPage:
        """按用户关键词搜索（f=latest，cursor 直接透传 X-Proxy 的原始游标）。

        keywords 追加在用户关键词之后，再走 build_search_query 的 cosplay/游戏名补全。
        """

        terms = normalize_keywords(keywords)
        query = build_search_query(game, join_query(keyword, terms))
        if not query:
            raise UpstreamError("请指定搜索内容")
        base = self._base()
        media_base = self.media_base
        cursor_value = _text(cursor)
        if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cursor_value):
            raise InvalidCursorError("翻页游标无效")
        seen: set[str] = set()
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            params: dict[str, Any] = {"q": query, "f": SEARCH_PRODUCT}
            if cursor_value:
                params["cursor"] = cursor_value
            payload = await self._get(base, SEARCH_PATH, params)
            for post in _normalize_feed_posts(media_base, payload.get("tweets"), game.id):
                post_id = post["post_id"]
                if post_id in seen:
                    continue
                seen.add(post_id)
                posts.append(post)
            advanced = _text(payload.get("cursor"))
            if advanced and advanced == cursor_value:
                advanced = ""  # 上游游标没推进：当作到底，避免前端死循环
            # 本页过滤后为空 -> 继续往后翻（最多 MAX_REQUESTS_PER_FEED 次请求）
            if posts or not advanced:
                next_cursor = advanced or None
                break
            cursor_value = advanced
        else:
            # 预算用尽且一直过滤空：把当前上游 cursor 透出，前端还能继续翻
            next_cursor = cursor_value or None
        page = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        # 返回前校验：只保留命中全部用户关键词的帖子；不因 0 命中额外翻页
        return filter_page(page, terms)

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        pid = str(post_id or "").strip()
        if not pid:
            return None
        base = self._base()
        media_base = self.media_base
        payload = await self._get(
            base,
            TWEET_PATH.format(post_id=quote(pid, safe="")),
            None,
            allow_not_found=True,
        )
        if payload is None:
            return None
        tweet = payload.get("tweet")
        if not isinstance(tweet, dict):
            return None
        return _normalize_detail(media_base, tweet, pid)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部：请求 -----------------------------------------------------
    def _headers(self) -> dict[str, str]:
        return {"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"}

    def _base(self) -> str:
        base = self.base_url
        if not base:
            raise UpstreamError("未配置 X-Proxy（COS_X_PROXY_BASE）")
        return base

    async def _get(
        self,
        base: str,
        path: str,
        params: dict[str, Any] | None,
        *,
        allow_not_found: bool = False,
    ) -> dict[str, Any] | None:
        try:
            async with self._semaphore:
                response = await self._client.get(
                    base + path, params=params or None
                )
        except httpx.HTTPError as exc:
            logger.warning("X-Proxy 请求异常 %s：%s", path, exc)
            raise UpstreamError() from exc
        if response.status_code == 404 and allow_not_found:
            return None
        if response.status_code != 200:
            logger.warning("X-Proxy 接口失败 %s：HTTP %s", path, response.status_code)
            raise UpstreamError()
        try:
            body = response.json()
        except ValueError as exc:
            logger.warning("X-Proxy 返回非 JSON：%s", path)
            raise UpstreamError() from exc
        if not isinstance(body, dict):
            logger.warning("X-Proxy 返回了非对象 JSON：%s", path)
            raise UpstreamError()
        return body


# ---------------------------------------------------------------------------
# 游标
# ---------------------------------------------------------------------------
def _parse_cursor(cursor: str | None, pool_size: int) -> tuple[int, str]:
    """解析复合游标 "{queryPoolIndex}|{X cursor}"；首页（None）为 (0, "")。"""

    if cursor is None:
        return 0, ""
    text = str(cursor).strip()
    if not text:
        return 0, ""
    index_text, sep, raw = text.partition("|")
    if not sep or not re.fullmatch(r"[0-9]+", index_text):
        raise InvalidCursorError("翻页游标无效")
    index = int(index_text)
    cursor_part = raw.strip()
    if (
        index < 0
        or index >= pool_size
        or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cursor_part)
    ):
        raise InvalidCursorError("翻页游标无效")
    return index, cursor_part


# ---------------------------------------------------------------------------
# 过滤
# ---------------------------------------------------------------------------
def _latin_hit(needle: str, haystack: str) -> bool:
    """needle 是纯 ASCII 拉丁串：前后不能紧邻 ASCII 字母数字（词边界）。"""

    pattern = r"(?<![a-z0-9])" + re.escape(needle) + r"(?![a-z0-9])"
    return re.search(pattern, haystack) is not None


def _tokens(text: str) -> list[str]:
    """按空格/连字符/下划线切词（CJK 连写保持原样）。"""

    return [token for token in _SEPARATORS.split(text) if token]


def _compact_tokens(haystack: str) -> tuple[str, frozenset[int], frozenset[int]]:
    """把正文压成「去分隔符」形式，同时记下每个词的起止位置。"""

    compacted = ""
    starts: set[int] = set()
    ends: set[int] = set()
    for token in _tokens(haystack):
        starts.add(len(compacted))
        compacted += token
        ends.add(len(compacted))
    return compacted, frozenset(starts), frozenset(ends)


def _phrase_hit(
    needle: str, compacted: str, starts: frozenset[int], ends: frozenset[int]
) -> bool:
    """needle（已去分隔符）是否由连续整词拼成（避免拼词造成的误命中）。"""

    if not needle:
        return False
    start = compacted.find(needle)
    while start != -1:
        if start in starts and (start + len(needle)) in ends:
            return True
        start = compacted.find(needle, start + 1)
    return False


def matches_alias(text: str, alias: str) -> bool:
    """正文是否命中某个别名（大小写不敏感；拉丁别名按词边界，中文按子串）。"""

    haystack = (text or "").lower()
    needle = (alias or "").strip().lower()
    if not haystack or not needle:
        return False
    if _LATIN_ALIAS.match(needle):
        if _latin_hit(needle, haystack):
            return True
        # 第二种形式：去掉空格/连字符/下划线再比一次
        # （"neverness to everness" 命中 "neverness-to-everness"、"Genshin Impact" 命中 "GenshinImpact"）
        compacted, starts, ends = _compact_tokens(haystack)
        return _phrase_hit(_SEPARATORS.sub("", needle), compacted, starts, ends)
    return needle in haystack


def has_cos(text: str) -> bool:
    """正文/话题是否含 cos 相关词（cosplay / cosplayer / cos / コスプレ / コスプレイヤー）。"""

    haystack = (text or "").lower()
    if not haystack:
        return False
    if any(term in haystack for term in _COS_TERMS):
        return True
    return _latin_hit("cos", haystack)


def _game_hit(text: str, game_id: str) -> bool:
    return any(matches_alias(text, alias) for alias in GAME_ALIASES.get(game_id, ()))


def _any_game_hit(text: str) -> bool:
    return any(_game_hit(text, game_id) for game_id in GAME_ORDER)


def _accept(text: str, partition: str) -> bool:
    """按分区收帖：游戏分区要命中该游戏，综合分区要「哪个游戏都不命中」。"""

    if not has_cos(text):
        return False
    if partition == COSPLAY_ID:
        return not _any_game_hit(text)
    return _game_hit(text, partition)


def build_search_query(game: GameSpec, keyword: str) -> str:
    """搜索查询词：用户关键词 + 必要的 cosplay / 分区游戏名。

    - 关键词里没有 cos 词（cosplay/cos/コスプレ…）就补 " cosplay"；
    - 游戏分区且关键词里没有该分区任一别名，就补 " <分区 id>"（如「原神」）；
    - cosplay 综合分区不补游戏名。补全后仍按分区过滤，结果不会跑出 Cos 画廊。
    """

    raw = _text(keyword)
    if not raw:
        return ""
    parts = [raw]
    if not has_cos(raw):
        parts.append(COS_QUERY_TERM)
    aliases = GAME_ALIASES.get(game.id, ())
    if game.id != COSPLAY_ID and not any(matches_alias(raw, alias) for alias in aliases):
        parts.append(game.id)
    return " ".join(parts)


def _hashtags(text: str) -> list[str]:
    """正文里的 hashtag（去掉 #，去重且保留出现顺序）。"""

    if not text:
        return []
    tags: list[str] = []
    seen: set[str] = set()
    for match in _HASHTAG.finditer(unescape(text)):
        tag = match.group(1).strip()
        if not tag or tag in seen:
            continue
        seen.add(tag)
        tags.append(tag)
    return tags


# ---------------------------------------------------------------------------
# 归一键值
# ---------------------------------------------------------------------------
def media_url(base: str, path: Any) -> str:
    """相对媒体路径 -> 绝对地址（已是 http(s) 的原样返回）。"""

    text = _text(path)
    if not text:
        return ""
    if text.startswith(("http://", "https://")):
        return text
    if not text.startswith("/"):
        text = "/" + text
    return base.rstrip("/") + text


def _media_items(tweet: dict[str, Any]) -> list[dict[str, Any]]:
    raw = tweet.get("media")
    if not isinstance(raw, list):
        return []
    items: list[dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        kind = _text(entry.get("type")).lower()
        if kind == "photo" or kind in _VIDEO_TYPES:
            items.append({**entry, "type": kind})
    return items


def _photo_image(base: str, item: dict[str, Any]) -> dict[str, Any] | None:
    return make_image(
        media_url(base, item.get("src")), item.get("width"), item.get("height")
    )


def _title(tweet: dict[str, Any]) -> str:
    """标题：正文第一行（解码 HTML 实体、压缩空白；空则退 @screenName）。"""

    lines = unescape(_text(tweet.get("text"))).splitlines()
    first = " ".join(lines[0].split()) if lines else ""
    if first:
        return first
    screen_name = _screen_name(tweet)
    return f"@{screen_name}" if screen_name else ""


def _screen_name(tweet: dict[str, Any]) -> str:
    author = tweet.get("author")
    return _text(author.get("screenName")) if isinstance(author, dict) else ""


def _author(tweet: dict[str, Any]) -> str:
    author = tweet.get("author")
    if isinstance(author, dict):
        name = _text(author.get("name"))
        if name:
            return name
    screen_name = _screen_name(tweet)
    return f"@{screen_name}" if screen_name else ""


def _author_info(base: str, tweet: dict[str, Any]) -> dict[str, Any] | None:
    """作者档案：author.{name, screenName, avatar}。

    X-Proxy 的 tweet.author 只有 name / screenName / avatar / verified 四项：
    没有数字 uid（不编造），也没有简介与认证文案；avatar 是 X-Proxy 的 /media/* 相对路径，
    用 media_url 拼成绝对地址（与图片/视频同源，浏览器直连 X-Proxy）。
    """

    author = tweet.get("author")
    if not isinstance(author, dict):
        return None
    return make_author_info(
        nickname=_author(tweet),
        avatar=media_url(base, author.get("avatar")),
    )


def _tweet_url(tweet: dict[str, Any], post_id: str) -> str:
    url = _text(tweet.get("url"))
    if url:
        return url
    screen_name = _screen_name(tweet)
    if screen_name:
        return f"https://x.com/{screen_name}/status/{post_id}"
    return post_url(post_id)


def _created_at(tweet: dict[str, Any]) -> int:
    text = _text(tweet.get("createdAt"))
    if not text:
        return 0
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return 0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(moment.timestamp())


def _seconds(duration_ms: Any) -> int | None:
    try:
        number = float(duration_ms)
    except (TypeError, ValueError):
        return None
    if number < 0 or number != number:  # NaN
        return None
    return int(round(number / 1000))


def parse_count(value: Any) -> int:
    """解析互动数（"64.6K" / "1.2M" / "3,456" / 数字）；解析不出返回 0。"""

    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        return int(value) if value >= 0 else 0
    text = _text(value).replace(",", "").replace(" ", "")
    if not text:
        return 0
    multiplier = _COUNT_SUFFIXES.get(text[-1].lower())
    number_text = text[:-1] if multiplier is not None else text
    try:
        number = float(number_text)
    except ValueError:
        return 0
    if number < 0 or number != number:
        return 0
    return int(round(number * (multiplier or 1)))


# ---------------------------------------------------------------------------
# 列表 / 详情归一化
# ---------------------------------------------------------------------------
def _normalize_feed_posts(
    base: str, raw: Any, partition: str
) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    posts: list[dict[str, Any]] = []
    for tweet in raw:
        post = _normalize_feed_post(base, tweet, partition)
        if post is not None:
            posts.append(post)
    return posts


def _normalize_feed_post(
    base: str, tweet: Any, partition: str
) -> dict[str, Any] | None:
    """一条推文 -> 契约里的 posts[] 元素；不收录返回 None。"""

    if not isinstance(tweet, dict):
        return None
    post_id = _text(tweet.get("id"))
    if not post_id:
        return None
    if tweet.get("sensitive") is True:
        return None
    text = _text(tweet.get("text"))
    if not _accept(text, partition):
        return None

    media = _media_items(tweet)
    tags = _hashtags(text)
    videos = [item for item in media if item["type"] in _VIDEO_TYPES]
    if videos:
        # 视频 / GIF 帖：images 只放封面，post_type=2，绝不混入普通 photo
        item = videos[0]
        poster = media_url(base, item.get("poster"))
        image = make_image(poster, item.get("width"), item.get("height"))
        if image is None:
            return None
        return make_post(
            provider="x",
            post_id=post_id,
            post_url=_tweet_url(tweet, post_id),
            title=_title(tweet),
            author=_author(tweet),
            created_at=_created_at(tweet),
            cover=poster,
            images=[image],
            post_type=2,
            video=make_video(
                video_id=post_id,
                cover=poster,
                width=item.get("width"),
                height=item.get("height"),
            ),
            tags=tags,
            text=text,
            author_info=_author_info(base, tweet),
        )

    images = _dedupe(
        [
            image
            for image in (
                _photo_image(base, item)
                for item in media
                if item["type"] == "photo"
            )
            if image is not None
        ]
    )
    if not images:
        return None
    return make_post(
        provider="x",
        post_id=post_id,
        post_url=_tweet_url(tweet, post_id),
        title=_title(tweet),
        author=_author(tweet),
        created_at=_created_at(tweet),
        cover=images[0]["url"],
        images=images,
        post_type=0,
        video=None,
        tags=tags,
        text=text,
        author_info=_author_info(base, tweet),
    )


def _normalize_detail(
    base: str, tweet: dict[str, Any], fallback_id: str
) -> dict[str, Any]:
    post_id = _text(tweet.get("id")) or fallback_id
    media = _media_items(tweet)
    photos = _dedupe(
        [
            image
            for image in (
                _photo_image(base, item) for item in media if item["type"] == "photo"
            )
            if image is not None
        ]
    )
    video = _detail_video(base, media, post_id)
    stats = tweet.get("stats") if isinstance(tweet.get("stats"), dict) else {}
    text = _text(tweet.get("text"))
    return make_detail(
        provider="x",
        post_id=post_id,
        post_url=_tweet_url(tweet, post_id),
        title=_title(tweet),
        author=_author(tweet),
        created_at=_created_at(tweet),
        content=make_content(text=text, images=photos),
        images=photos,
        stats={
            "likes": stats.get("likes"),
            "comments": stats.get("replies"),
            "views": parse_count(stats.get("views")),
        },
        video=video,
        tags=_hashtags(text),
        author_info=_author_info(base, tweet),
    )


def _detail_video(
    base: str, media: list[dict[str, Any]], post_id: str
) -> dict[str, Any] | None:
    for item in media:
        if item["type"] not in _VIDEO_TYPES:
            continue
        return make_video_detail(
            video_id=post_id,
            cover=media_url(base, item.get("poster")),
            width=item.get("width"),
            height=item.get("height"),
            duration=_seconds(item.get("durationMs")),
            url=media_url(base, item.get("src")),
        )
    return None


def _dedupe(images: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for image in images:
        if image["url"] in seen:
            continue
        seen.add(image["url"])
        unique.append(image)
    return unique


def _int_or_none(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None
