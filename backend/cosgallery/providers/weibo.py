"""微博（Weibo）数据源：匿名游客 Cookie + weibo.com PC Ajax 接口，无需任何个人账号。

上游（全部公网 HTTPS，实测见 source-research/WEIBO-REPORT.md）：
- 铸造游客 Cookie：POST https://visitor.passport.weibo.cn/visitor/genvisitor2
  （移动 Safari UA + 表单），响应是 JSONP 文本，正则取 "sub"/"subp" 拼
  `Cookie: SUB=...; SUBP=...`；缓存 6 小时，ok=-100 时清缓存重铸并重试一次；
- 搜索：GET https://weibo.com/ajax/statuses/search?q=<q>&page=<N>[&xsort=hot]
  -> { ok: 1, statuses: [...约 44~49 条], total_number }；hot 传 xsort=hot，
  latest / search 不传 xsort（默认按时间）；
- 详情：GET https://weibo.com/ajax/statuses/show?id=<纯数字 mid> -> 顶层就是帖子字段（ok=1）；
  ok=0（该微博不存在）或缺 id 返回 None，其它 ok 抛 UpstreamError。

查询词与过滤规则完全复用 X 源（providers/x.py）：
- hot / latest：从 QUERY_POOLS 按分区取查询词池轮换，keywords 用 join_query 追加；
- search：用户关键词 + keywords，再用 build_search_query 补 cosplay / 分区游戏名；
- 过滤：matchText = 清洗后的正文 + 所有话题标签，用 X 的 acceptsTweet 语义（_accept）判定；
  跳过 isAd 广告帖、没有图片/视频的纯文字帖，按 post_id 去重。

翻页游标（对外不透明）：
- hot / latest：`"{queryPoolIndex}|{page}"`（如 `0|2`），初始 cursor=None = (0, 1)；
  当前 query 还有下一页（statuses 非空且 page < MAX_PAGE）→ `{index}|{page+1}`，
  否则切下一个 query `{index+1}|1`，池用尽 next_cursor=None；
- search：页码字符串（如 `2`，初始 None = 第 1 页），statuses 非空且 page < 20 → `{page+1}`。
一次 feed 最多请求上游 MAX_REQUESTS_PER_FEED=3 次：过滤后帖子数 < MIN_PAGE_POSTS(8)
且还有下一页/下一个 query 就继续请求，直到凑够 8 条或游标耗尽。

媒体防盗链：*.sinaimg.cn 与 f.video.weibocdn.com 必须带 `Referer: https://weibo.com/`，
且不返回 ACAO —— 图片只能走 /api/image?stream=1 流式透传（services.ImageService 加 Referer），
视频走 /api/video（VIDEO_HOSTS 加 f.video.weibocdn.com），下载走 /api/download。
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import datetime
from html import unescape
from typing import Any, Final
from urllib.parse import urlsplit

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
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
from .x import (
    COSPLAY_ID,
    COSPLAY_NAME,
    GAME_ALIASES,
    GAME_ORDER,
    QUERY_POOLS,
    _accept,
    build_search_query,
)

logger = logging.getLogger(__name__)

VISITOR_URL: Final[str] = "https://visitor.passport.weibo.cn/visitor/genvisitor2"
SEARCH_URL: Final[str] = "https://weibo.com/ajax/statuses/search"
SHOW_URL: Final[str] = "https://weibo.com/ajax/statuses/show"

#: 微博图片/视频 CDN 只认这个 Referer（无 Referer 或第三方 Referer 一律 403）
WEIBO_REFERER: Final[str] = "https://weibo.com/"

#: 铸造游客 Cookie 用移动 Safari UA（PC UA 会被访客系统拒绝）
MOBILE_USER_AGENT: Final[str] = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
VISITOR_ORIGIN: Final[str] = "https://visitor.passport.weibo.cn"
VISITOR_REFERER: Final[str] = (
    "https://visitor.passport.weibo.cn/visitor/visitor?entry=sinawap&a=enter"
    "&url=https%3A%2F%2Fm.weibo.cn%2F"
)
VISITOR_RETURN_URL: Final[str] = "https://m.weibo.cn/"

#: 搜索接口单页约 44~49 条；最多翻到第 20 页（再往后没有意义且容易被风控）
MAX_PAGE: Final[int] = 20

#: 过滤后一页少于该条数就继续翻页（说明当前 query 命中率太低）
MIN_PAGE_POSTS: Final[int] = 8

#: 每次 feed 最多请求上游的次数（含切换 query / 翻页）
MAX_REQUESTS_PER_FEED: Final[int] = 3

#: 游客 Cookie 缓存 TTL（6 小时）
GUEST_TTL_SECONDS: Final[float] = 6 * 60 * 60

#: 标题最大长度（第一行正文截断）
TITLE_MAX_LENGTH: Final[int] = 80

_GUEST_KEY: Final[str] = "weibo:guest"

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SEARCH = SourceSpec("search", "搜索")
#: 分区来源顺序与 X 源一致：hot 在前（默认来源）、latest 其后、search 放最后
_SOURCES: Final[tuple[SourceSpec, ...]] = (_HOT, _LATEST, _SEARCH)

#: Cosplay 综合分区别名（与 X 源一致）
_COSPLAY_ALIASES: Final[tuple[str, ...]] = ("cosplay", "cos", "综合", "コスプレ")

#: 10 个分区（9 个游戏 + cosplay 综合），游戏定义与 X 源完全一致
_GAMES: Final[tuple[GameSpec, ...]] = (
    *( 
        GameSpec(id=game_id, name=game_id, aliases=GAME_ALIASES[game_id], sources=_SOURCES)
        for game_id in GAME_ORDER
    ),
    GameSpec(
        id=COSPLAY_ID,
        name=COSPLAY_NAME,
        aliases=_COSPLAY_ALIASES,
        sources=_SOURCES,
    ),
)

#: 游标：hot/latest 是 "{queryIndex}|{page}"，search 是纯页码
_PAGE_CURSOR: Final[re.Pattern[str]] = re.compile(r"([0-9]+)\|([1-9][0-9]*)")
_PLAIN_PAGE_CURSOR: Final[re.Pattern[str]] = re.compile(r"[1-9][0-9]*")

#: genvisitor2 的 JSONP 文本里取 sub / subp
_SUB_PATTERN: Final[re.Pattern[str]] = re.compile(r'"sub"\s*:\s*"([^"]+)"')
_SUBP_PATTERN: Final[re.Pattern[str]] = re.compile(r'"subp"\s*:\s*"([^"]+)"')

#: 正文里的话题：#话题#（最多 30 字符，不含空白与 #）
_TOPIC_PATTERN: Final[re.Pattern[str]] = re.compile(r"#([^#\s]{1,30})#")
_SUPERTOPIC_SUFFIX: Final[str] = "[超话]"

#: 正文清洗：零宽字符 / <br> / HTML 标签
_ZERO_WIDTH: Final[re.Pattern[str]] = re.compile(r"[\u200b-\u200f\u2060\ufeff]")
_BR: Final[re.Pattern[str]] = re.compile(r"<br\s*/?>", re.IGNORECASE)
_TAG: Final[re.Pattern[str]] = re.compile(r"<[^>]+>")

#: 图片规格优先级（pic_infos[pid] 内的键）：largest 是原图，其次 original / large / mw2000
_IMAGE_SIZES: Final[tuple[str, ...]] = ("largest", "original", "large", "mw2000")
#: 只接受 https 的 sinaimg.cn 图片地址（/api/image 白名单只放行该后缀）
_IMAGE_SUFFIX: Final[str] = ".sinaimg.cn"

#: 视频直链优先级（media_info 内的键），实测部分值是 http://，需换成 https://
_VIDEO_URL_KEYS: Final[tuple[str, ...]] = (
    "mp4_hd_url",
    "stream_url_hd",
    "stream_url",
    "mp4_sd_url",
)

#: 游客 Cookie 缓存：模块级（进程内共享）+ 时间戳 + 单飞锁
_guest_cache: dict[str, tuple[str, float]] = {}
_guest_lock: asyncio.Lock | None = None


def reset_guest_cache() -> None:
    """清空游客 Cookie 缓存（测试用）。"""

    _guest_cache.clear()


def _get_guest_lock() -> asyncio.Lock:
    """按需创建单飞锁（进程内共享，避免并发重复铸造游客 Cookie）。"""

    global _guest_lock
    if _guest_lock is None:
        _guest_lock = asyncio.Lock()
    return _guest_lock


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _to_int(value: Any) -> int | None:
    """宽进严出地转 int（微博很多计数字段是字符串）；非法/负数返回 None。"""

    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = int(value)
    elif isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        try:
            number = int(float(raw))
        except ValueError:
            return None
    else:
        return None
    return number if number >= 0 else None


def _is_sinaimg(url: str) -> bool:
    """是否是 https 的 sinaimg.cn 图片地址（/api/image 白名单只放行这些主机）。"""

    if not url.startswith("https://"):
        return False
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return False
    return host.endswith(_IMAGE_SUFFIX) or host == _IMAGE_SUFFIX.lstrip(".")


# ---------------------------------------------------------------------------
# 正文 / 标签 / 作者 / 时间
# ---------------------------------------------------------------------------
def _clean(value: str) -> str:
    return _ZERO_WIDTH.sub("", value).strip()


def _html_to_text(value: str) -> str:
    """text 是富文本 HTML：<br> -> 换行、剥标签、解码实体。"""

    if not value:
        return ""
    return unescape(_TAG.sub("", _BR.sub("\n", value)))


def _plain_text(status: dict[str, Any]) -> str:
    """正文纯文本：优先 text_raw（PC 接口自带的纯文本），否则清洗 text HTML。"""

    raw = status.get("text_raw")
    if isinstance(raw, str) and raw.strip():
        return _clean(raw)
    return _clean(_html_to_text(_text(status.get("text"))))


def _screen_name(status: dict[str, Any]) -> str:
    user = status.get("user")
    return _text(user.get("screen_name")) if isinstance(user, dict) else ""


def _avatar_url(status: dict[str, Any]) -> str:
    """作者头像：avatar_hd > avatar_large > profile_image_url（统一成 https，非 https 丢弃）。

    线上这三个字段都带 Expires/ssig 签名参数，原样透传即可（图片仍走 /api/image 流式中转）。
    """

    user = status.get("user")
    if not isinstance(user, dict):
        return ""
    for key in ("avatar_hd", "avatar_large", "profile_image_url"):
        url = _text(user.get(key))
        if not url:
            continue
        if url.startswith("//"):
            url = "https:" + url
        elif url.startswith("http://"):
            url = "https://" + url[len("http://") :]
        if url.startswith("https://"):
            return url
    return ""


def _author_info(status: dict[str, Any]) -> dict[str, Any] | None:
    """作者档案：uid（idstr）/ 昵称 / 头像（微博没有简介、认证标签与等级数值）。"""

    return make_author_info(
        uid=_user_id(status),
        nickname=_screen_name(status),
        avatar=_avatar_url(status),
    )


def _user_id(status: dict[str, Any]) -> str:
    user = status.get("user")
    if not isinstance(user, dict):
        return ""
    for key in ("idstr", "id"):
        raw = user.get(key)
        if raw is None or isinstance(raw, bool):
            continue
        text = str(raw).strip()
        if text.isascii() and text.isdigit():
            return text
    return ""


def _status_id(status: dict[str, Any]) -> str:
    """帖子 id：idstr（或 mid / id），必须是纯 ASCII 数字（契约 §4.4）。"""

    for key in ("idstr", "mid", "id"):
        raw = status.get(key)
        if raw is None or isinstance(raw, bool):
            continue
        text = str(raw).strip()
        if text.isascii() and text.isdigit():
            return text
    return ""


def _post_url(status: dict[str, Any], post_id: str) -> str:
    """帖子地址：https://weibo.com/{uid}/{mblogid}，缺 mblogid 退回 detail 链接。"""

    bid = _text(status.get("mblogid"))
    uid = _user_id(status)
    if bid and uid:
        return f"https://weibo.com/{uid}/{bid}"
    return f"https://weibo.com/detail/{post_id}"


def _created_at(status: dict[str, Any]) -> int:
    """created_at 形如 "Fri Jan 01 10:00:58 +0800 2027"，解析为 Unix 秒。"""

    text = _text(status.get("created_at"))
    if not text:
        return 0
    try:
        moment = datetime.strptime(text, "%a %b %d %H:%M:%S %z %Y")
    except ValueError:
        return 0
    return int(moment.timestamp())


def _add_tag(tags: list[str], seen: set[str], value: Any) -> None:
    if not isinstance(value, str):
        return
    text = value.strip()
    if text.endswith(_SUPERTOPIC_SUFFIX):
        text = text[: -len(_SUPERTOPIC_SUFFIX)].strip()
    if not text or text in seen:
        return
    seen.add(text)
    tags.append(text)


def _tags(status: dict[str, Any]) -> list[str]:
    """话题标签：topic_struct[].topic_title + 正文里的 #话题#（去 [超话]、去重）。"""

    tags: list[str] = []
    seen: set[str] = set()
    topics = status.get("topic_struct")
    if isinstance(topics, list):
        for entry in topics:
            if isinstance(entry, dict):
                _add_tag(tags, seen, entry.get("topic_title"))
    for match in _TOPIC_PATTERN.finditer(_plain_text(status)):
        _add_tag(tags, seen, match.group(1))
    return tags


def _title(text: str, status: dict[str, Any]) -> str:
    """标题：清洗后正文第一行（截断 80 字符）；空则退 @screen_name。"""

    lines = text.splitlines()
    first = " ".join(lines[0].split()) if lines else ""
    if first:
        return first[:TITLE_MAX_LENGTH]
    name = _screen_name(status)
    return f"@{name}" if name else ""


def _is_ad(status: dict[str, Any]) -> bool:
    """广告帖（isAd 可能是 true / 1 / "1"）。"""

    value = status.get("isAd")
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value == 1
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes"}
    return False


# ---------------------------------------------------------------------------
# 图片 / 视频
# ---------------------------------------------------------------------------
def _pic_image(status: dict[str, Any], pid: str) -> dict[str, Any] | None:
    """pic_infos[pid] 按 largest / original / large / mw2000 取一张图。"""

    infos = status.get("pic_infos")
    info = infos.get(pid) if isinstance(infos, dict) else None
    if not isinstance(info, dict):
        return None
    for size in _IMAGE_SIZES:
        entry = info.get(size)
        if not isinstance(entry, dict):
            continue
        url = _text(entry.get("url"))
        if not _is_sinaimg(url):
            continue
        return make_image(url, _to_int(entry.get("width")), _to_int(entry.get("height")))
    return None


def _pic_images(status: dict[str, Any]) -> list[dict[str, Any]]:
    """按 pic_ids 数组顺序取图（pic_infos 的 dict 顺序不保证是上传顺序）。"""

    ids = status.get("pic_ids")
    if not isinstance(ids, list) or not isinstance(status.get("pic_infos"), dict):
        return []
    images: list[dict[str, Any]] = []
    seen: set[str] = set()
    for pid in ids:
        key = str(pid or "").strip()
        if not key or key in seen:
            continue
        seen.add(key)
        image = _pic_image(status, key)
        if image is not None:
            images.append(image)
    return images


def _page_pic(page: dict[str, Any]) -> dict[str, Any]:
    """page_info.page_pic：可能是字符串或 {url,width,height} 对象。"""

    raw = page.get("page_pic")
    url, width, height = "", None, None
    if isinstance(raw, dict):
        url = _text(raw.get("url"))
        width = _to_int(raw.get("width"))
        height = _to_int(raw.get("height"))
    elif isinstance(raw, str):
        url = raw.strip()
    if not _is_sinaimg(url):
        url, width, height = "", None, None
    return {"url": url, "width": width, "height": height}


def _video_of(status: dict[str, Any]) -> dict[str, Any] | None:
    """视频帖检测 + 直链/封面/时长；非视频返回 None。"""

    page = status.get("page_info")
    if not isinstance(page, dict):
        return None
    media = page.get("media_info") if isinstance(page.get("media_info"), dict) else None
    object_type = _text(page.get("object_type")).lower()
    type_field = page.get("type")
    is_video = (
        media is not None
        or object_type == "video"
        or type_field == 11
        or str(type_field) == "11"
    )
    if not is_video:
        return None
    url = ""
    if media is not None:
        for key in _VIDEO_URL_KEYS:
            candidate = _text(media.get(key))
            if candidate:
                url = candidate
                break
    if url.startswith("http://"):
        url = "https://" + url[len("http://") :]
    if not url.startswith("https://"):
        url = ""
    pic = _page_pic(page)
    duration = _to_int(media.get("duration")) if media is not None else None
    media_id = _text(media.get("media_id")) if media is not None else ""
    return {
        "id": _text(page.get("object_id")) or media_id,
        "cover": pic["url"],
        "width": pic["width"],
        "height": pic["height"],
        "duration": duration,
        "url": url,
    }


def _has_media(status: dict[str, Any]) -> bool:
    return bool(_pic_images(status)) or _video_of(status) is not None


def _resolve_content(status: dict[str, Any]) -> tuple[str, list[str], dict[str, Any]]:
    """正文 / 标签 / 媒体来源：外层没有图片或视频时展开转发内层。"""

    text = _plain_text(status)
    tags = _tags(status)
    inner = status.get("retweeted_status")
    if isinstance(inner, dict) and not _has_media(status) and _has_media(inner):
        inner_text = _plain_text(inner)
        if inner_text:
            name = _screen_name(inner) or "原博主"
            text = f"{text}\n// @{name}: {inner_text}".strip()
        seen = set(tags)
        for tag in _tags(inner):
            _add_tag(tags, seen, tag)
        return text, tags, inner
    return text, tags, status


# ---------------------------------------------------------------------------
# 列表 / 详情归一化
# ---------------------------------------------------------------------------
def _normalize_feed_post(status: Any, partition: str) -> dict[str, Any] | None:
    """一条微博 status -> 契约里的 posts[] 元素；不收录返回 None。"""

    if not isinstance(status, dict):
        return None
    if _is_ad(status):
        return None
    post_id = _status_id(status)
    if not post_id:
        return None
    text, tags, media_status = _resolve_content(status)
    match_text = f"{text} {' '.join(tags)}".strip()
    if not _accept(match_text, partition):
        return None

    video = _video_of(media_status)
    images = _pic_images(media_status)
    common: dict[str, Any] = {
        "provider": "weibo",
        "post_id": post_id,
        "post_url": _post_url(status, post_id),
        "title": _title(text, status),
        "author": _screen_name(status),
        "created_at": _created_at(status),
        "tags": tags,
        "text": text,
        "author_info": _author_info(status),
    }
    if video is not None:
        # 视频帖（含「图片 + 视频」混合帖）：images 只放封面，post_type=2
        cover, width, height = video["cover"], video["width"], video["height"]
        if not cover:
            if not images:
                return None
            cover, width, height = (
                images[0]["url"],
                images[0]["width"],
                images[0]["height"],
            )
        image = make_image(cover, width, height)
        if image is None:
            return None
        return make_post(
            **common,
            cover=cover,
            images=[image],
            post_type=2,
            video=make_video(
                video_id=video["id"] or post_id,
                cover=cover,
                width=width,
                height=height,
            ),
        )
    if not images:
        return None
    return make_post(
        **common,
        cover=images[0]["url"],
        images=images,
        post_type=0,
        video=None,
    )


def _normalize_detail(status: dict[str, Any], fallback_id: str) -> dict[str, Any]:
    """一条微博 status -> 契约里的详情（§4.4）。"""

    post_id = _status_id(status) or fallback_id
    text, tags, media_status = _resolve_content(status)
    images = _pic_images(media_status)
    video = _video_of(media_status)
    video_detail: dict[str, Any] | None = None
    if video is not None:
        cover, width, height = video["cover"], video["width"], video["height"]
        if not cover and images:
            cover, width, height = (
                images[0]["url"],
                images[0]["width"],
                images[0]["height"],
            )
        video_detail = make_video_detail(
            video_id=video["id"] or post_id,
            cover=cover,
            width=width,
            height=height,
            duration=video["duration"],
            url=video["url"],
        )
    return make_detail(
        provider="weibo",
        post_id=post_id,
        post_url=_post_url(status, post_id),
        title=_title(text, status),
        author=_screen_name(status),
        created_at=_created_at(status),
        content=make_content(text=text, images=images),
        images=images,
        stats={
            "likes": _to_int(status.get("attitudes_count")),
            "comments": _to_int(status.get("comments_count")),
            "views": 0,
        },
        video=video_detail,
        tags=tags,
        author_info=_author_info(status),
    )


# ---------------------------------------------------------------------------
# 游标
# ---------------------------------------------------------------------------
def _parse_page_cursor(cursor: str | None, pool_size: int) -> tuple[int, int]:
    """解析 hot/latest 的复合游标 "{queryIndex}|{page}"；首页（None）为 (0, 1)。"""

    if cursor is None:
        return 0, 1
    text = str(cursor).strip()
    if not text:
        return 0, 1
    match = _PAGE_CURSOR.fullmatch(text)
    if match is None:
        raise InvalidCursorError("翻页游标无效")
    index = int(match.group(1))
    page = int(match.group(2))
    if index >= pool_size:
        raise InvalidCursorError("翻页游标无效")
    return index, page


def _parse_search_cursor(cursor: str | None) -> int:
    """解析 search 的页码游标；首页（None）为 1。"""

    if cursor is None:
        return 1
    text = str(cursor).strip()
    if not text:
        return 1
    if _PLAIN_PAGE_CURSOR.fullmatch(text) is None:
        raise InvalidCursorError("翻页游标无效")
    return int(text)


# ---------------------------------------------------------------------------
# 上游响应解析
# ---------------------------------------------------------------------------
def _statuses_of(body: dict[str, Any]) -> list[Any]:
    """搜索响应里的 statuses 数组（顶层为准，兼容 data.statuses）。"""

    raw = body.get("statuses")
    if not isinstance(raw, list):
        data = body.get("data")
        raw = data.get("statuses") if isinstance(data, dict) else None
    return raw if isinstance(raw, list) else []


def _extract_status(body: dict[str, Any]) -> dict[str, Any] | None:
    """详情响应：顶层就是 status（兼容 data 包装）；取不到带 id 的 status 返回 None。"""

    if _status_id(body):
        return body
    data = body.get("data")
    if isinstance(data, dict) and _status_id(data):
        return data
    return None


def _parse_visitor_cookie(text: str) -> str:
    """genvisitor2 的 JSONP 文本 -> Cookie 串（SUB + SUBP）。"""

    sub = _SUB_PATTERN.search(text or "")
    subp = _SUBP_PATTERN.search(text or "")
    if sub is None or subp is None:
        return ""
    return f"SUB={sub.group(1)}; SUBP={subp.group(1)}"


class WeiboProvider:
    """微博数据源：匿名游客 Cookie + weibo.com PC Ajax 搜索/详情接口。"""

    id: str = "weibo"
    name: str = "微博"
    image_hosts, image_suffixes = IMAGE_WHITELIST["weibo"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            proxy=(settings.proxy or "").strip() or None,
            follow_redirects=True,
            transport=transport,
        )
        self._semaphore = asyncio.Semaphore(int(settings.concurrency))

    # ---- 协议实现 -------------------------------------------------------
    def list_meta(self) -> ProviderMeta:
        return ProviderMeta(id=self.id, name=self.name, games=_GAMES)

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
        if source == "search":
            return await self._search_feed(game, keyword, cursor, terms)
        if source not in {"hot", "latest"}:
            raise UpstreamError(f"暂不支持该来源：{source}")
        pool = QUERY_POOLS.get(game.id)
        if not pool:
            raise UpstreamError(f"暂不支持该游戏：{game.name}")
        index, page = _parse_page_cursor(cursor, len(pool))
        hot = source == "hot"

        seen: set[str] = set()
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            statuses = await self._search_page(
                join_query(pool[index], terms), page, hot=hot
            )
            _collect(posts, seen, statuses, game.id)
            if statuses and page < MAX_PAGE:
                next_cursor = f"{index}|{page + 1}"
                if len(posts) >= MIN_PAGE_POSTS:
                    break
                page += 1
                continue
            if index + 1 >= len(pool):
                next_cursor = None  # 全部 query 用尽
                break
            next_cursor = f"{index + 1}|1"
            if len(posts) >= MIN_PAGE_POSTS:
                break
            index += 1
            page = 1
        result = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        # 返回前校验：只保留命中全部用户关键词的帖子；分页/游标沿用上面原有逻辑
        return filter_page(result, terms)

    async def _search_feed(
        self,
        game: GameSpec,
        keyword: str,
        cursor: str | None,
        terms: list[str],
    ) -> FeedPage:
        """按用户关键词搜索（不传 xsort，默认按时间）；游标就是页码字符串。"""

        query = build_search_query(game, join_query(keyword, terms))
        if not query:
            raise UpstreamError("请指定搜索内容")
        page = _parse_search_cursor(cursor)
        seen: set[str] = set()
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            statuses = await self._search_page(query, page, hot=False)
            _collect(posts, seen, statuses, game.id)
            if statuses and page < MAX_PAGE:
                next_cursor = str(page + 1)
                if len(posts) >= MIN_PAGE_POSTS:
                    break
                page += 1
                continue
            next_cursor = None
            break
        result = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        return filter_page(result, terms)

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        pid = str(post_id or "").strip()
        if not pid:
            return None
        body = await self._api_json(SHOW_URL, {"id": pid}, allow_missing=True)
        if not isinstance(body, dict):
            return None
        status = _extract_status(body)
        if status is None:
            return None
        return _normalize_detail(status, pid)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部：请求 -----------------------------------------------------
    async def _search_page(
        self, query: str, page: int, *, hot: bool
    ) -> list[Any]:
        params: dict[str, Any] = {"q": query, "page": page}
        if hot:
            params["xsort"] = "hot"
        body = await self._api_json(SEARCH_URL, params)
        return _statuses_of(body or {})

    async def _api_json(
        self,
        url: str,
        params: dict[str, Any],
        *,
        allow_missing: bool = False,
    ) -> dict[str, Any] | None:
        """带游客 Cookie 的 GET；ok=-100 时重铸 Cookie 重试一次。"""

        cookie = await self._guest_cookie()
        for attempt in (0, 1):
            response = await self._get(url, params, cookie)
            if response.status_code in {400, 404} and allow_missing:
                return None  # 详情：id 不合法 / 帖子不存在
            if response.status_code != 200:
                logger.warning("微博接口失败 %s：HTTP %s", url, response.status_code)
                raise UpstreamError()
            try:
                body = response.json()
            except ValueError as exc:
                logger.warning("微博返回非 JSON：%s", url)
                raise UpstreamError() from exc
            if not isinstance(body, dict):
                logger.warning("微博返回了非对象 JSON：%s", url)
                raise UpstreamError()
            ok = body.get("ok")
            if ok == 1 or ok is None:
                return body
            if ok == -100 and attempt == 0:
                # 游客 Cookie 失效：清缓存重铸后重试一次
                cookie = await self._guest_cookie(force=True)
                continue
            if ok == 0 and allow_missing:
                return None  # {"ok":0,"message":"该微博不存在"}
            logger.warning("微博接口返回 ok=%s：%s", ok, url)
            raise UpstreamError()
        raise UpstreamError()  # pragma: no cover - 循环内必然 return/raise

    async def _get(
        self, url: str, params: dict[str, Any], cookie: str
    ) -> httpx.Response:
        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "application/json",
            "Referer": WEIBO_REFERER,
            "Cookie": cookie,
        }
        try:
            async with self._semaphore:
                return await self._client.get(url, params=params, headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("微博接口请求异常 %s：%s", url, exc)
            raise UpstreamError() from exc

    async def _guest_cookie(self, *, force: bool = False) -> str:
        """取游客 Cookie：内存缓存 6 小时；force=True 强制重铸（单飞）。"""

        cached = _guest_cache.get(_GUEST_KEY)
        if not force and cached is not None and cached[1] > time.monotonic():
            return cached[0]
        async with _get_guest_lock():
            cached = _guest_cache.get(_GUEST_KEY)
            if not force and cached is not None and cached[1] > time.monotonic():
                return cached[0]
            cookie = await self._mint_guest_cookie()
            _guest_cache[_GUEST_KEY] = (cookie, time.monotonic() + GUEST_TTL_SECONDS)
            return cookie

    async def _mint_guest_cookie(self) -> str:
        """POST genvisitor2 铸造匿名游客 SUB/SUBP（无需登录、无需浏览器）。"""

        stamp = str(int(time.time() * 1000))
        form = {
            "cb": "visitor_gray_callback",
            "ver": "20250916",
            "request_id": stamp,
            "tid": "",
            "from": "weibo",
            "webdriver": "false",
            "rid": stamp,
            "return_url": VISITOR_RETURN_URL,
        }
        headers = {
            "User-Agent": MOBILE_USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Origin": VISITOR_ORIGIN,
            "Referer": VISITOR_REFERER,
        }
        try:
            async with self._semaphore:
                response = await self._client.post(VISITOR_URL, data=form, headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("微博游客 Cookie 铸造失败：%s", exc)
            raise UpstreamError() from exc
        if response.status_code != 200:
            logger.warning("微博游客 Cookie 铸造失败：HTTP %s", response.status_code)
            raise UpstreamError()
        cookie = _parse_visitor_cookie(response.text)
        if not cookie:
            logger.warning("微博游客 Cookie 响应解析失败：%s", response.text[:200])
            raise UpstreamError()
        return cookie


def _collect(
    posts: list[dict[str, Any]],
    seen: set[str],
    statuses: list[Any],
    partition: str,
) -> None:
    """把一页 statuses 归一化后追加进 posts（按 post_id 去重）。"""

    for status in statuses:
        post = _normalize_feed_post(status, partition)
        if post is None:
            continue
        post_id = post["post_id"]
        if post_id in seen:
            continue
        seen.add(post_id)
        posts.append(post)
