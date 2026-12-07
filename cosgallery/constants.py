"""领域常量：应用信息、游戏、来源、上游接口与图片白名单。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

APP_NAME: Final[str] = "米游社 Cos 画廊"

#: 米游社社区接口前缀
API_BASE: Final[str] = "https://bbs-api.mihoyo.com/post/wapi/"

#: 上游请求头（图片源站已实测无 Referer 也返回 200，仍带上更稳妥）
UPSTREAM_HEADERS: Final[dict[str, str]] = {
    "User-Agent": "Mozilla/5.0",
    "Referer": "https://bbs.mihoyo.com/",
    "Accept": "application/json, text/plain, */*",
}

#: 列表接口单页请求量（尽量一次取更多；上游榜单实际仍按 ~20 条返回）
UPSTREAM_PAGE_SIZE: Final[int] = 50

#: 搜索接口单页请求量
UPSTREAM_SEARCH_SIZE: Final[int] = 50


@dataclass(frozen=True, slots=True)
class GameInfo:
    """一个米游社游戏分区。"""

    name: str
    gids: int
    forum_id: int
    aliases: tuple[str, ...] = ()


#: 顺序与 /api/meta 中 games 字段一致
GAMES: Final[tuple[GameInfo, ...]] = (
    GameInfo("原神", 2, 49, ("OP", "欧泡", "原", "圆")),
    GameInfo("崩坏3", 1, 4, ("崩崩崩", "崩坏三", "崩三", "崩坏3rd")),
    GameInfo("星穹铁道", 6, 62, ("星穹", "崩铁", "铁道", "星铁")),
    GameInfo("大别野", 5, 47, ("DBY",)),
    GameInfo("绝区零", 8, 65, ("绝零", "绝区", "0")),
)

#: 六个榜单来源（不含搜索）
SOURCES: Final[tuple[str, ...]] = ("热门", "最新", "日榜", "周榜", "月榜", "精品")

#: 搜索来源名
SEARCH_SOURCE: Final[str] = "搜索"

#: 全部可用来源
ALL_SOURCES: Final[tuple[str, ...]] = SOURCES + (SEARCH_SOURCE,)

#: 榜单来源 -> 上游 getImagePostList 的 type 参数
RANK_TYPES: Final[dict[str, int]] = {"日榜": 1, "周榜": 2, "月榜": 3}

#: 精品接口不支持的游戏
GOOD_UNSUPPORTED_GAMES: Final[frozenset[str]] = frozenset({"原神", "星穹铁道"})

#: 定时任务允许的来源（不许精品/搜索）
SCHEDULE_KINDS: Final[tuple[str, ...]] = ("热门", "最新", "日榜", "周榜", "月榜")

#: 图片白名单：完整主机名
IMAGE_HOST_ALLOWLIST: Final[frozenset[str]] = frozenset(
    {"upload-bbs.miyoushe.com", "upload-bbs.mihoyo.com"}
)

#: 图片白名单：域名后缀（*.miyoushe.com / *.mihoyo.com）
IMAGE_HOST_SUFFIXES: Final[tuple[str, ...]] = (".miyoushe.com", ".mihoyo.com")

#: 图片扩展名白名单
IMAGE_EXTENSIONS: Final[frozenset[str]] = frozenset({".jpg", ".jpeg", ".png", ".webp", ".gif"})

#: 图片来源模式：direct（前端直连源站）/ proxy（后端流式透传）
IMAGE_MODES: Final[tuple[str, ...]] = ("direct", "proxy")

#: 默认图片来源模式
DEFAULT_IMAGE_MODE: Final[str] = "direct"

#: 游戏 -> 米游社原帖页面路径 slug（https://www.miyoushe.com/<slug>/article/<post_id>）
POST_SLUGS: Final[dict[str, str]] = {
    "原神": "ys",
    "崩坏3": "bh3",
    "星穹铁道": "sr",
    "大别野": "dby",
    "绝区零": "zzz",
}

#: 原帖页面模板
POST_URL_TEMPLATE: Final[str] = "https://www.miyoushe.com/{slug}/article/{post_id}"

#: 当前 API 语义版本（通过 X-API-Version 响应头与 /api/meta 暴露；
#: 未来若出现不兼容变更，将并行提供 /api/v2 而不是就地改 /api 的语义）
API_VERSION: Final[str] = "1"

#: 原帖 URL 前缀（文档/示例用）
POST_URL_HOST: Final[str] = "https://www.miyoushe.com"

#: 上游「帖子不存在/已删除」的 retcode（映射为 404 而非 502）
POST_MISSING_RETCODES: Final[frozenset[int]] = frozenset({1101, 1102})

#: 单帖详情接口的错误文案
POST_NOT_FOUND: Final[str] = "帖子不存在或已删除"

#: 论坛 ID -> 游戏名（帖子详情按 f_forum_id 反查游戏，用于拼原帖地址）
FORUM_TO_GAME: Final[dict[int, str]] = {game.forum_id: game.name for game in GAMES}

#: game_id(gids) -> 游戏名（forum 字段缺失时的兜底）
GAME_ID_TO_GAME: Final[dict[int, str]] = {game.gids: game.name for game in GAMES}

_GAME_LOOKUP: Final[dict[str, GameInfo]] = {
    key.lower(): game
    for game in GAMES
    for key in (game.name, *game.aliases)
}


def resolve_game(name: str | None) -> GameInfo | None:
    """按名称/别名解析游戏（大小写不敏感）。"""

    if not name:
        return None
    return _GAME_LOOKUP.get(str(name).strip().lower())


def game_names() -> list[str]:
    """全部游戏规范名（meta 用）。"""

    return [game.name for game in GAMES]


def post_url(game_name: str | None, post_id: str | None) -> str:
    """拼出米游社原帖页面地址；游戏未知或帖子号非法时返回空串。"""

    pid = str(post_id or "").strip()
    if not pid.isdigit():
        return ""
    slug = POST_SLUGS.get(str(game_name or "").strip())
    if slug is None:
        return ""
    return POST_URL_TEMPLATE.format(slug=slug, post_id=pid)
