"""Bilibili 专栏（图文）数据源：匿名 buvid Cookie + 专栏搜索 + 详情页 __INITIAL_STATE__ 解析。

上游（全部公网 HTTPS，字段见 source-research 记录与 docs 契约）：
- 匿名游客 Cookie：GET https://api.bilibili.com/x/frontend/finger/spi -> {code:0,data:{b_3,b_4}}，
  拼成 `Cookie: buvid3=<b_3>; buvid4=<b_4>; b_nut=<unix秒>`；内存缓存 6 小时（单飞锁）；
  搜索返回 HTTP 非 2xx / 非 JSON / code 为 -352 / -509 / -412 时清缓存重铸并重试一次，仍失败抛
  UpstreamError；
- 专栏搜索：GET https://api.bilibili.com/x/web-interface/search/type
  ?search_type=article&keyword=<q>&page=<1..50>&order=<click|pubdate>
  -> {code:0,data:{page,pagesize:20,numResults,numPages,result:[...]}}；
  hot -> order=click（最多点击），latest / search -> order=pubdate；
- 专栏详情：GET https://www.bilibili.com/read/cv<cv_id>/?from=search（跟随重定向到 /opus/<opus_id>），
  HTML 内 `window.__INITIAL_STATE__={...}` 的 .detail 就是 opus 详情对象（用 JSONDecoder.raw_decode
  做括号配对提取，不用正则）；解析不到时用最终 URL 里的 opus_id 调 opus/detail API 兜底，仍失败则
  整条降级：feed 仍用搜索结果的封面/摘要构造帖子，post_detail 返回 None（路由 404）。

查询词与过滤规则完全复用 X 源（providers/x.py）：
- hot / latest：从 QUERY_POOLS 按分区取查询词池轮换，keywords 用 join_query 追加；
- search：用户关键词 + keywords，再用 build_search_query 补 cosplay / 分区游戏名；
- 过滤：预筛选文本 = 清洗后的 title + desc + 从二者提取的 #话题#，用 X 的 _accept 判定；
  详情拿到后再用 title + desc + 正文 + tags 合并校验；跳过非 article、重复 post_id、无图条目。

翻页游标（对外不透明）：
- hot / latest：`"{queryPoolIndex}|{page}|{offset}"`（page 从 1 起，offset 是本页下一个待处理下标），
  初始 cursor=None = `0|1|0`；
- search：`"{page}|{offset}"`，初始 cursor=None = `1|0`；
- 一次 feed 最多请求上游 MAX_REQUESTS_PER_FEED=3 次：凑够 MIN_PAGE_POSTS(8) 条即停，
  next_cursor 指向当前页剩余 offset；整页用尽仍不足 8 条则翻下一页（page < numPages 且 < 50），
  否则切下一个 query，池用尽 next_cursor=None。queryIndex 超出查询池时返回空页（不抛错）。

图片：CDN i0~i3.hdslb.com（.hdslb.com 后缀）无需 Referer、带 ACAO 且强缓存，前端直连；
/api/image 与 /api/download 仍按 IMAGE_WHITELIST["bilibili"] 放行（收藏缩略图/下载兜底用）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from html import unescape
from typing import Any, Final

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from ..utils import join_query, matches_keywords, normalize_keywords
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    make_author_info,
    make_content,
    make_detail,
    make_image,
    make_post,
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

API_BASE: Final[str] = "https://api.bilibili.com"
FINGER_URL: Final[str] = f"{API_BASE}/x/frontend/finger/spi"
SEARCH_URL: Final[str] = f"{API_BASE}/x/web-interface/search/type"
OPUS_DETAIL_URL: Final[str] = f"{API_BASE}/x/polymer/web-dynamic/v1/opus/detail"
VIEWINFO_URL: Final[str] = f"{API_BASE}/x/article/viewinfo"
#: 作者名片接口（专栏搜索 / viewinfo 都不带作者头像，只能按 mid 补一次名片）
CARD_URL: Final[str] = f"{API_BASE}/x/web-interface/card"
READ_URL: Final[str] = "https://www.bilibili.com/read/cv{cv_id}/?from=search"

#: 搜索接口要求带搜索页 Referer（缺 Referer 容易触发风控）
SEARCH_REFERER: Final[str] = "https://search.bilibili.com/"

#: 专栏搜索单页固定 20 条；B 站搜索最多翻到第 50 页
PAGE_SIZE: Final[int] = 20
MAX_PAGE: Final[int] = 50

#: 过滤后一页少于该条数就继续翻页（说明当前 query 命中率太低）
MIN_PAGE_POSTS: Final[int] = 8

#: 每次 feed 最多请求上游搜索的次数（含翻页 / 切换 query）
MAX_REQUESTS_PER_FEED: Final[int] = 3

#: 详情小批量并发取（每批最多 4 条，命中 MIN_PAGE_POSTS 就停）
DETAIL_BATCH: Final[int] = 4

#: 来源 -> 搜索排序（order 参数）：热门=最多点击，最新/搜索=最新发布
SOURCE_ORDERS: Final[dict[str, str]] = {"hot": "click", "latest": "pubdate"}
SEARCH_ORDER: Final[str] = "pubdate"

#: 游客 Cookie / 详情缓存 TTL（6 小时）；详情失败只短缓存 5 分钟，避免持续打上游
GUEST_TTL_SECONDS: Final[float] = 6 * 60 * 60
DETAIL_TTL_SECONDS: Final[float] = 6 * 60 * 60
DETAIL_FAILURE_TTL_SECONDS: Final[float] = 5 * 60
#: 作者头像缓存 TTL（6 小时）；拿不到只短缓存 5 分钟
AVATAR_TTL_SECONDS: Final[float] = 6 * 60 * 60
AVATAR_FAILURE_TTL_SECONDS: Final[float] = 5 * 60
#: 一次 feed 最多按 mid 补几次头像（作者多于该数时其余帖子只留 uid/昵称，不拖慢列表）
MAX_FEED_AVATAR_LOOKUPS: Final[int] = 8

#: 标题最大长度（与微博一致，按码点截断）
TITLE_MAX_LENGTH: Final[int] = 80

#: 搜索 code：风控 / 未带 Cookie / 频率限制 -> 清缓存重铸 Cookie 重试一次
RISK_CODES: Final[frozenset[int]] = frozenset({-352, -509, -412})

_GUEST_KEY: Final[str] = "bilibili:guest"

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SEARCH = SourceSpec("search", "搜索")
#: 分区来源顺序与 X / 微博一致：hot 在前（默认来源）、latest 其后、search 放最后
_SOURCES: Final[tuple[SourceSpec, ...]] = (_HOT, _LATEST, _SEARCH)

#: Cosplay 综合分区别名（与 X / 微博一致）
_COSPLAY_ALIASES: Final[tuple[str, ...]] = ("cosplay", "cos", "综合", "コスプレ")

#: 10 个分区（9 个游戏 + cosplay 综合），游戏定义与 X / 微博完全一致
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

#: 游标：hot/latest 是 "{queryIndex}|{page}|{offset}"，search 是 "{page}|{offset}"
_PAGE_CURSOR: Final[re.Pattern[str]] = re.compile(r"([0-9]+)\|([1-9][0-9]*)\|([0-9]+)")
_SEARCH_CURSOR: Final[re.Pattern[str]] = re.compile(r"([1-9][0-9]*)\|([0-9]+)")

#: 页面里的 window.__INITIAL_STATE__ 与 /opus/<id> 地址
_STATE_PATTERN: Final[re.Pattern[str]] = re.compile(r"window\.__INITIAL_STATE__\s*=\s*")
_OPUS_URL: Final[re.Pattern[str]] = re.compile(r"/opus/([0-9]+)")

#: 正文话题：#话题#（最多 30 字符，不含空白与 #）
_TOPIC_PATTERN: Final[re.Pattern[str]] = re.compile(r"#([^#\s]{1,30})#")
_SUPERTOPIC_SUFFIX: Final[str] = "[超话]"

#: 文本清洗：HTML 标签 / 零宽字符
_TAG: Final[re.Pattern[str]] = re.compile(r"<[^>]+>")
_ZERO_WIDTH: Final[re.Pattern[str]] = re.compile(r"[\u200b-\u200f\u2060\ufeff]")

#: 游客 Cookie 缓存（模块级，进程内共享）+ 单飞锁
_guest_cache: dict[str, tuple[str, float]] = {}
_guest_lock: asyncio.Lock | None = None

#: 详情缓存（cv_id -> (归一化详情, 过期时间)）+ 逐条单飞锁
_detail_cache: dict[str, tuple[dict[str, Any] | None, float]] = {}
_detail_locks: dict[str, asyncio.Lock] = {}

#: 作者头像缓存（mid -> (头像地址或空串, 过期时间)）+ 逐 mid 单飞锁
_avatar_cache: dict[str, tuple[str, float]] = {}
_avatar_locks: dict[str, asyncio.Lock] = {}


def reset_guest_cache() -> None:
    """清空游客 Cookie 缓存（测试用）。"""

    _guest_cache.clear()


def reset_detail_cache() -> None:
    """清空专栏详情缓存与单飞锁（测试用）。"""

    _detail_cache.clear()
    _detail_locks.clear()


def reset_avatar_cache() -> None:
    """清空作者头像缓存与单飞锁（测试用）。"""

    _avatar_cache.clear()
    _avatar_locks.clear()


def _avatar_lock(key: str) -> asyncio.Lock:
    """每个 mid 一个单飞锁（同一作者的多个帖子只补一次名片）。"""

    lock = _avatar_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _avatar_locks[key] = lock
    return lock


def _get_guest_lock() -> asyncio.Lock:
    """按需创建单飞锁（避免并发重复铸造匿名 Cookie）。"""

    global _guest_lock
    if _guest_lock is None:
        _guest_lock = asyncio.Lock()
    return _guest_lock


def _detail_lock(key: str) -> asyncio.Lock:
    """每条专栏一个单飞锁（并发取同一条详情只打一次上游）。"""

    lock = _detail_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _detail_locks[key] = lock
    return lock


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _to_int(value: Any) -> int | None:
    """宽进严出地转 int（B 站很多计数字段是字符串）；非法 / 负数返回 None。"""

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


def _digits(value: Any) -> str:
    """纯 ASCII 数字 ID（cv 专栏 id / opus id），否则空串。"""

    if value is None or isinstance(value, bool):
        return ""
    text = str(value).strip()
    return text if text.isascii() and text.isdigit() else ""


def post_url(post_id: str) -> str:
    """专栏地址：https://www.bilibili.com/read/cv<post_id>。"""

    pid = _digits(post_id)
    return f"https://www.bilibili.com/read/cv{pid}" if pid else ""


# ---------------------------------------------------------------------------
# 文本 / 标签 / 图片
# ---------------------------------------------------------------------------
def _clean_html(value: Any) -> str:
    """剥 HTML 标签（搜索标题里的 <em class="keyword">）、解实体、压空白。"""

    text = _text(value)
    if not text:
        return ""
    text = _TAG.sub("", text)
    text = _ZERO_WIDTH.sub("", unescape(text))
    return " ".join(text.split())


def _clean_title(value: Any) -> str:
    return _clean_html(value)[:TITLE_MAX_LENGTH]


def _topic_tags(*values: Any) -> list[str]:
    """从若干文本里提取 B 站 #话题#（去 [超话] 后缀、去空、去重、保序）。"""

    tags: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = _text(value)
        if not text:
            continue
        for match in _TOPIC_PATTERN.finditer(text):
            tag = match.group(1).strip()
            if tag.endswith(_SUPERTOPIC_SUFFIX):
                tag = tag[: -len(_SUPERTOPIC_SUFFIX)].strip()
            if not tag or tag in seen:
                continue
            seen.add(tag)
            tags.append(tag)
    return tags


def _merge_tags(*groups: Any) -> list[str]:
    """合并多组标签（去空、去重、保序）。"""

    tags: list[str] = []
    seen: set[str] = set()
    for group in groups:
        if not isinstance(group, (list, tuple)):
            continue
        for entry in group:
            tag = _text(entry)
            if not tag or tag in seen:
                continue
            seen.add(tag)
            tags.append(tag)
    return tags


def _image_url(value: Any) -> str:
    """B 站图片地址归一化：//i0.hdslb.com/... 与 http://i0.hdslb.com/... 一律转 https://。"""

    text = _text(value)
    if not text:
        return ""
    if text.startswith("//"):
        text = "https:" + text
    elif text.startswith("http://"):
        text = "https://" + text[len("http://") :]
    return text if text.startswith("https://") else ""


def _image(value: Any, width: Any = None, height: Any = None) -> dict[str, Any] | None:
    return make_image(_image_url(value), width, height)


# ---------------------------------------------------------------------------
# 搜索响应解析
# ---------------------------------------------------------------------------
def _search_item_id(item: Any) -> str:
    return _digits(item.get("id")) if isinstance(item, dict) else ""


def _is_article(item: dict[str, Any]) -> bool:
    """只收专栏（type == "article"）；type 缺失时按 article 处理。"""

    kind = _text(item.get("type")).lower()
    return not kind or kind == "article"


def _search_title(item: dict[str, Any]) -> str:
    return _clean_title(item.get("title"))


def _search_desc(item: dict[str, Any]) -> str:
    return _clean_html(item.get("desc"))


def _search_cover(item: dict[str, Any]) -> list[dict[str, Any]]:
    """搜索结果的 image_urls（实测只有 1 张封面，元素是 //i0.hdslb.com/... 字符串）。"""

    raw = item.get("image_urls")
    if not isinstance(raw, list):
        return []
    images: list[dict[str, Any]] = []
    for entry in raw:
        url = entry.get("url") if isinstance(entry, dict) else entry
        image = _image(url)
        if image is not None:
            images.append(image)
    return images


def _prescreen_ok(item: Any, partition: str) -> bool:
    """预筛选（还没有正文）：title + desc + 从二者提取的 #话题#，按分区 _accept 判定。"""

    if not isinstance(item, dict):
        return False
    if not _is_article(item) or not _search_item_id(item):
        return False
    title = _search_title(item)
    desc = _search_desc(item)
    match_text = f"{title} {desc} {' '.join(_topic_tags(title, desc))}".strip()
    return _accept(match_text, partition)


# ---------------------------------------------------------------------------
# 详情（opus）解析
# ---------------------------------------------------------------------------
def _extract_initial_state(html: str) -> dict[str, Any] | None:
    """从页面 HTML 取 window.__INITIAL_STATE__ 的 JSON 对象。

    用 JSONDecoder.raw_decode 从第一个 { 起做括号配对（尊重字符串与转义），不用脆弱正则。
    """

    if not isinstance(html, str) or not html:
        return None
    match = _STATE_PATTERN.search(html)
    if match is None:
        return None
    index = html.find("{", match.end())
    if index == -1:
        return None
    try:
        value, _end = json.JSONDecoder().raw_decode(html, index)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _opus_id_from_url(url: str) -> str:
    match = _OPUS_URL.search(url or "")
    return match.group(1) if match else ""


def _module(modules: list[Any], module_type: str) -> dict[str, Any] | None:
    for module in modules:
        if isinstance(module, dict) and module.get("module_type") == module_type:
            return module
    return None


def _paragraph_text(paragraph: dict[str, Any]) -> str:
    """para_type=1 文本段：text.nodes[].word.words 拼接。"""

    text = paragraph.get("text")
    if not isinstance(text, dict):
        return ""
    nodes = text.get("nodes")
    if not isinstance(nodes, list):
        return ""
    words: list[str] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        word = node.get("word")
        value = _text(word.get("words")) if isinstance(word, dict) else ""
        if not value:
            value = _text(node.get("words"))
        if value:
            words.append(value)
    return unescape("".join(words)).strip()


def _paragraph_images(paragraph: dict[str, Any]) -> list[dict[str, Any]]:
    """para_type=2 图片段：pic.pics[].url/width/height。"""

    pic = paragraph.get("pic")
    if not isinstance(pic, dict):
        return []
    pics = pic.get("pics")
    if not isinstance(pics, list):
        return []
    images: list[dict[str, Any]] = []
    for entry in pics:
        if not isinstance(entry, dict):
            continue
        image = _image(entry.get("url"), entry.get("width"), entry.get("height"))
        if image is not None:
            images.append(image)
    return images


def _opus_body(content: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    """MODULE_TYPE_CONTENT.module_content.paragraphs[] -> (正文, 图片)。"""

    paragraphs = content.get("paragraphs")
    if not isinstance(paragraphs, list):
        return "", []
    texts: list[str] = []
    images: list[dict[str, Any]] = []
    for paragraph in paragraphs:
        if not isinstance(paragraph, dict):
            continue
        if _to_int(paragraph.get("para_type")) == 2:
            images.extend(_paragraph_images(paragraph))
            continue
        text = _paragraph_text(paragraph)
        if text:
            texts.append(text)
    return "\n".join(texts).strip(), images


def _opus_cover(module: dict[str, Any]) -> list[dict[str, Any]]:
    """MODULE_TYPE_TOP.module_top.display.album.pics[] -> 封面图列表。"""

    module_top = module.get("module_top")
    display = module_top.get("display") if isinstance(module_top, dict) else None
    album = display.get("album") if isinstance(display, dict) else None
    pics = album.get("pics") if isinstance(album, dict) else None
    if not isinstance(pics, list):
        return []
    images: list[dict[str, Any]] = []
    for entry in pics:
        if not isinstance(entry, dict):
            continue
        image = _image(entry.get("url"), entry.get("width"), entry.get("height"))
        if image is not None:
            images.append(image)
    return images


def _opus_topics(module: dict[str, Any]) -> list[str]:
    """MODULE_TYPE_TOPIC 里的主题名（结构不固定，宽松取 name / topic_name）。"""

    topic = module.get("module_topic")
    if not isinstance(topic, dict):
        return []
    tags: list[str] = []
    for key in ("topics", "list", "items"):
        entries = topic.get(key)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            name = _text(entry.get("name")) or _text(entry.get("topic_name"))
            if name:
                tags.append(name)
    name = _text(topic.get("name"))
    if name:
        tags.append(name)
    return tags


def _opus_stats(module: dict[str, Any]) -> dict[str, int]:
    """MODULE_TYPE_STAT.module_stat -> {likes, comments, views}（该模块没有 view）。"""

    stat = module.get("module_stat")
    if not isinstance(stat, dict):
        return {"likes": 0, "comments": 0, "views": 0}

    def count(key: str) -> int:
        entry = stat.get(key)
        if not isinstance(entry, dict):
            return 0
        return _to_int(entry.get("count")) or 0

    return {"likes": count("like"), "comments": count("comment"), "views": 0}


def _parse_opus_detail(detail: Any, fallback_id: str) -> dict[str, Any] | None:
    """opus 详情对象 -> 归一化中间结构（feed 与 detail 共用）；取不到 cv id 返回 None。"""

    if not isinstance(detail, dict):
        return None
    basic = detail.get("basic") if isinstance(detail.get("basic"), dict) else {}
    post_id = _digits(basic.get("rid_str")) or _digits(fallback_id)
    if not post_id:
        return None
    modules = detail.get("modules") if isinstance(detail.get("modules"), list) else []

    title = ""
    title_module = _module(modules, "MODULE_TYPE_TITLE")
    if title_module is not None:
        module_title = title_module.get("module_title")
        if isinstance(module_title, dict):
            title = _clean_title(module_title.get("text"))

    author = ""
    author_mid = ""
    author_face = ""
    created_at = 0
    author_module = _module(modules, "MODULE_TYPE_AUTHOR")
    if author_module is not None:
        module_author = author_module.get("module_author")
        if isinstance(module_author, dict):
            author = _text(module_author.get("name"))
            author_mid = _digits(module_author.get("mid"))
            author_face = _text(module_author.get("face"))
            created_at = _to_int(module_author.get("pub_ts")) or 0

    cover_images: list[dict[str, Any]] = []
    top_module = _module(modules, "MODULE_TYPE_TOP")
    if top_module is not None:
        cover_images = _opus_cover(top_module)

    text = ""
    images: list[dict[str, Any]] = []
    content_module = _module(modules, "MODULE_TYPE_CONTENT")
    if content_module is not None:
        module_content = content_module.get("module_content")
        if isinstance(module_content, dict):
            text, images = _opus_body(module_content)
    if not images:
        images = list(cover_images)

    stats = {"likes": 0, "comments": 0, "views": 0}
    stat_module = _module(modules, "MODULE_TYPE_STAT")
    if stat_module is not None:
        stats = _opus_stats(stat_module)

    tags: list[str] = []
    topic_module = _module(modules, "MODULE_TYPE_TOPIC")
    if topic_module is not None:
        tags = _opus_topics(topic_module)

    return {
        "post_id": post_id,
        "title": title,
        "author": author,
        "mid": author_mid,
        # opus 详情的 MODULE_TYPE_AUTHOR.module_author.face 就是作者头像；
        # 拿不到（页面壳 / viewinfo 降级）时由调用方按 mid 补一次名片接口
        "avatar": author_face,
        "created_at": created_at,
        "text": text,
        "images": images,
        "tags": tags,
        "stats": stats,
    }


# ---------------------------------------------------------------------------
# 列表 / 详情归一化
# ---------------------------------------------------------------------------
def _post_title(search_title: str, detail: dict[str, Any] | None, text: str, author: str) -> str:
    """标题：搜索标题 -> 详情标题 -> 正文第一行 -> @author。"""

    if search_title:
        return search_title
    detail_title = _text(detail.get("title")) if isinstance(detail, dict) else ""
    if detail_title:
        return detail_title
    lines = (text or "").splitlines()
    first = " ".join(lines[0].split()) if lines else ""
    if first:
        return first[:TITLE_MAX_LENGTH]
    return f"@{author}" if author else ""


def _normalize_feed_post(
    item: Any, detail: dict[str, Any] | None, partition: str
) -> dict[str, Any] | None:
    """一条搜索结果（+ 详情）-> 契约里的 posts[] 元素；不收录返回 None。"""

    if not isinstance(item, dict):
        return None
    post_id = _search_item_id(item)
    if not post_id or not _is_article(item):
        return None
    search_title = _search_title(item)
    desc = _search_desc(item)
    info: dict[str, Any] = detail if isinstance(detail, dict) else {}
    detail_text = _text(info.get("text"))
    detail_title = _clean_title(info.get("title"))
    text = detail_text or desc
    author = _text(info.get("author")) or _text(item.get("author"))
    # 作者档案：专栏搜索只给 author/mid，头像在详情（opus.module_author.face）或名片接口里
    author_mid = _digits(info.get("mid")) or _digits(item.get("mid"))
    author_avatar = _text(info.get("avatar"))
    created_at = _to_int(info.get("created_at")) or _to_int(item.get("pubdate")) or 0
    topic_tags = _topic_tags(search_title, desc, detail_text, detail_title)
    detail_tags = [tag for tag in (info.get("tags") or []) if isinstance(tag, str)]
    match_text = " ".join(
        [
            search_title,
            desc,
            detail_title,
            detail_text,
            " ".join(topic_tags),
            " ".join(detail_tags),
        ]
    ).strip()
    if not _accept(match_text, partition):
        return None
    detail_images = [
        image for image in (info.get("images") or []) if isinstance(image, dict)
    ]
    images = detail_images or _search_cover(item)
    if not images:
        return None
    tags = _merge_tags(topic_tags, detail_tags)
    return make_post(
        provider="bilibili",
        post_id=post_id,
        post_url=post_url(post_id),
        title=_post_title(search_title, info or None, text, author),
        author=author,
        created_at=created_at,
        cover=images[0]["url"],
        images=images,
        post_type=0,
        video=None,
        tags=tags,
        text=text,
        author_info=make_author_info(
            uid=author_mid, nickname=author, avatar=author_avatar
        ),
    )


def _filter_page_with_desc(page: FeedPage, terms: list[str], descs: dict[str, str]) -> FeedPage:
    """keywords 返回前校验：与 Worker 一致，把搜索 desc 拼进匹配文本（不写进 post.text）。"""

    if not terms:
        return page
    posts: list[dict[str, Any]] = []
    for post in page.posts:
        desc = descs.get(str(post.get("post_id", "")), "")
        text = _text(post.get("text"))
        probe = dict(post)
        if desc and desc not in text:
            probe["text"] = f"{desc} {text}".strip()
        if matches_keywords(probe, terms):
            posts.append(post)
    return FeedPage(posts=posts, next_cursor=page.next_cursor, has_more=page.has_more)


def _normalize_detail(info: dict[str, Any]) -> dict[str, Any]:
    """归一化详情 -> 契约里的单帖详情（§4.4）。"""

    post_id = _text(info.get("post_id"))
    text = _text(info.get("text"))
    images = [image for image in (info.get("images") or []) if isinstance(image, dict)]
    author = _text(info.get("author"))
    title = _clean_title(info.get("title")) or _post_title("", info, text, author)
    tags = _merge_tags(_topic_tags(info.get("title"), text), info.get("tags"))
    return make_detail(
        provider="bilibili",
        post_id=post_id,
        post_url=post_url(post_id),
        title=title,
        author=author,
        created_at=_to_int(info.get("created_at")) or 0,
        content=make_content(text=text, images=images),
        images=images,
        stats=info.get("stats"),
        video=None,
        tags=tags,
        author_info=make_author_info(
            uid=_digits(info.get("mid")),
            nickname=author,
            avatar=_text(info.get("avatar")),
        ),
    )


# ---------------------------------------------------------------------------
# 游标
# ---------------------------------------------------------------------------
def _parse_cursor(cursor: str | None) -> tuple[int, int, int]:
    """解析 hot/latest 的 "{queryIndex}|{page}|{offset}"；首页（None）为 (0, 1, 0)。"""

    if cursor is None:
        return 0, 1, 0
    text = str(cursor).strip()
    if not text:
        return 0, 1, 0
    match = _PAGE_CURSOR.fullmatch(text)
    if match is None:
        raise InvalidCursorError("翻页游标无效")
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def _parse_search_cursor(cursor: str | None) -> tuple[int, int]:
    """解析 search 的 "{page}|{offset}"；首页（None）为 (1, 0)。"""

    if cursor is None:
        return 1, 0
    text = str(cursor).strip()
    if not text:
        return 1, 0
    match = _SEARCH_CURSOR.fullmatch(text)
    if match is None:
        raise InvalidCursorError("翻页游标无效")
    return int(match.group(1)), int(match.group(2))


def _has_next_page(page: int, num_pages: int, items: list[Any]) -> bool:
    """当前 query 是否还有下一页（numPages 缺失时按「本页满 20 条」推断）。"""

    if page >= MAX_PAGE:
        return False
    if num_pages > 0:
        return page < num_pages
    return len(items) >= PAGE_SIZE


class BilibiliProvider:
    """Bilibili 专栏（图文）数据源：匿名 buvid Cookie + 专栏搜索 + 详情页 state 解析。"""

    id: str = "bilibili"
    name: str = "Bilibili"
    image_hosts, image_suffixes = IMAGE_WHITELIST["bilibili"]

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
        order = SOURCE_ORDERS.get(source)
        if order is None:
            raise UpstreamError(f"暂不支持该来源：{source}")
        pool = QUERY_POOLS.get(game.id)
        if not pool:
            raise UpstreamError(f"暂不支持该游戏：{game.name}")
        index, page, offset = _parse_cursor(cursor)
        if index >= len(pool) or page > MAX_PAGE:
            return FeedPage(posts=[], next_cursor=None, has_more=False)

        seen: set[str] = set()
        descs: dict[str, str] = {}
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            items, num_pages = await self._search_page(
                join_query(pool[index], terms), page, order
            )
            offset, _enough = await self._collect(items, offset, game.id, seen, posts, descs)
            more_pages = _has_next_page(page, num_pages, items)
            if offset < len(items):
                next_cursor = f"{index}|{page}|{offset}"
            elif more_pages:
                next_cursor = f"{index}|{page + 1}|0"
            elif index + 1 < len(pool):
                next_cursor = f"{index + 1}|1|0"
            else:
                next_cursor = None  # 全部 query 用尽
            if len(posts) >= MIN_PAGE_POSTS:
                break
            if more_pages:
                page += 1
                offset = 0
                continue
            if index + 1 < len(pool):
                index += 1
                page = 1
                offset = 0
                continue
            next_cursor = None
            break
        result = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        # 返回前校验：只保留命中全部用户关键词的帖子；分页 / 游标沿用上面原有逻辑
        page_result = _filter_page_with_desc(result, terms, descs)
        await self._fill_feed_avatars(page_result.posts)
        return page_result

    async def _search_feed(
        self,
        game: GameSpec,
        keyword: str,
        cursor: str | None,
        terms: list[str],
    ) -> FeedPage:
        """按用户关键词搜索（order=pubdate）；游标是 "{page}|{offset}"。"""

        query = build_search_query(game, join_query(keyword, terms))
        if not query:
            raise UpstreamError("请指定搜索内容")
        page, offset = _parse_search_cursor(cursor)
        if page > MAX_PAGE:
            return FeedPage(posts=[], next_cursor=None, has_more=False)

        seen: set[str] = set()
        descs: dict[str, str] = {}
        posts: list[dict[str, Any]] = []
        next_cursor: str | None = None
        requests = 0
        while requests < MAX_REQUESTS_PER_FEED:
            requests += 1
            items, num_pages = await self._search_page(query, page, SEARCH_ORDER)
            offset, _enough = await self._collect(items, offset, game.id, seen, posts, descs)
            more_pages = _has_next_page(page, num_pages, items)
            if offset < len(items):
                next_cursor = f"{page}|{offset}"
            elif more_pages:
                next_cursor = f"{page + 1}|0"
            else:
                next_cursor = None
            if len(posts) >= MIN_PAGE_POSTS:
                break
            if more_pages:
                page += 1
                offset = 0
                continue
            next_cursor = None
            break
        result = FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))
        page_result = _filter_page_with_desc(result, terms, descs)
        await self._fill_feed_avatars(page_result.posts)
        return page_result

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        pid = _digits(post_id)
        if not pid:
            return None
        info = await self._detail_for(pid)
        if info is None:
            return None
        if not _text(info.get("avatar")):
            # 详情拿不到头像（页面壳 / viewinfo 降级）时，按 mid 补一次名片接口
            avatar = await self._avatar_for_mid(_digits(info.get("mid")))
            if avatar:
                info = {**info, "avatar": avatar}
        return _normalize_detail(info)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部：列表 -----------------------------------------------------
    async def _search_page(
        self, query: str, page: int, order: str
    ) -> tuple[list[Any], int]:
        """请求一页专栏搜索；返回 (result[], numPages)。"""

        params: dict[str, Any] = {
            "search_type": "article",
            "keyword": query,
            "page": page,
            "order": order,
        }
        body = await self._api_json(SEARCH_URL, params)
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        raw = data.get("result")
        items = raw if isinstance(raw, list) else []
        num_pages = _to_int(data.get("numPages")) or 0
        return items, num_pages

    async def _collect(
        self,
        items: list[Any],
        offset: int,
        partition: str,
        seen: set[str],
        posts: list[dict[str, Any]],
        descs: dict[str, str] | None = None,
    ) -> tuple[int, bool]:
        """从 offset 起处理本页结果（预筛选 -> 取详情 -> 构造帖子）；返回 (新 offset, 是否已够 8 条)。"""

        index = offset
        while index < len(items) and len(posts) < MIN_PAGE_POSTS:
            batch: list[tuple[int, dict[str, Any]]] = []
            scan = index
            while scan < len(items) and len(batch) < DETAIL_BATCH:
                item = items[scan]
                if _prescreen_ok(item, partition):
                    batch.append((scan, item))
                scan += 1
            if not batch:
                index = scan  # 本窗口没有候选：预筛选不通过的直接跳过
                continue
            details = await asyncio.gather(
                *(self._detail_for(_search_item_id(item)) for _idx, item in batch)
            )
            consumed = index
            for (idx, item), detail in zip(batch, details, strict=False):
                consumed = idx + 1
                post = _normalize_feed_post(item, detail, partition)
                if post is None:
                    continue
                post_id = post["post_id"]
                if post_id in seen:
                    continue
                seen.add(post_id)
                if descs is not None:
                    descs[post_id] = _search_desc(item)
                posts.append(post)
                if len(posts) >= MIN_PAGE_POSTS:
                    break
            index = consumed
        return index, len(posts) >= MIN_PAGE_POSTS

    # ---- 内部：详情 -----------------------------------------------------
    async def _avatar_for_mid(self, mid: str) -> str:
        """按作者 mid 取头像（名片接口 x/web-interface/card）；缓存 6 小时，拿不到返回空串。

        专栏搜索与 viewinfo 都不返回作者头像，只能补这一次请求；失败不影响列表/详情返回。
        """

        key = _digits(mid)
        if not key:
            return ""
        cached = _avatar_cache.get(key)
        if cached is not None and cached[1] > time.monotonic():
            return cached[0]
        async with _avatar_lock(key):
            cached = _avatar_cache.get(key)
            if cached is not None and cached[1] > time.monotonic():
                return cached[0]
            avatar = ""
            payload = await self._try_json(
                CARD_URL, {"mid": key}, await self._optional_cookie()
            )
            if isinstance(payload, dict) and payload.get("code") in (0, None):
                data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
                card = data.get("card") if isinstance(data.get("card"), dict) else {}
                avatar = _text(card.get("face"))
            ttl = AVATAR_TTL_SECONDS if avatar else AVATAR_FAILURE_TTL_SECONDS
            _avatar_cache[key] = (avatar, time.monotonic() + ttl)
            return avatar

    async def _fill_feed_avatars(self, posts: list[dict[str, Any]]) -> None:
        """给 feed 里缺头像的帖子按 mid 补头像（同一作者只补一次，最多 MAX_FEED_AVATAR_LOOKUPS 人）。"""

        mids: list[str] = []
        for post in posts:
            info = post.get("author_info")
            if not isinstance(info, dict) or _text(info.get("avatar")):
                continue
            mid = _digits(info.get("uid"))
            if not mid or mid in mids:
                continue
            mids.append(mid)
            if len(mids) >= MAX_FEED_AVATAR_LOOKUPS:
                break
        if not mids:
            return
        avatars = await asyncio.gather(*(self._avatar_for_mid(mid) for mid in mids))
        by_mid = dict(zip(mids, avatars, strict=False))
        for post in posts:
            info = post.get("author_info")
            if not isinstance(info, dict) or _text(info.get("avatar")):
                continue
            avatar = by_mid.get(_digits(info.get("uid")), "")
            if avatar:
                info["avatar"] = avatar

    async def _detail_for(self, cv_id: str) -> dict[str, Any] | None:
        """带 TTL 缓存 + 单飞锁的专栏详情（失败缓存时间更短，避免持续打上游）。"""

        if not cv_id:
            return None
        cached = _detail_cache.get(cv_id)
        if cached is not None and cached[1] > time.monotonic():
            return cached[0]
        async with _detail_lock(cv_id):
            cached = _detail_cache.get(cv_id)
            if cached is not None and cached[1] > time.monotonic():
                return cached[0]
            detail = await self._fetch_detail(cv_id)
            ttl = DETAIL_TTL_SECONDS if detail is not None else DETAIL_FAILURE_TTL_SECONDS
            _detail_cache[cv_id] = (detail, time.monotonic() + ttl)
            return detail

    async def _fetch_detail(self, cv_id: str) -> dict[str, Any] | None:
        """拉专栏详情页并解析 __INITIAL_STATE__.detail；失败用最终 URL 的 opus_id 调 API 兜底。"""

        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Referer": SEARCH_REFERER,
        }
        cookie = await self._optional_cookie()
        if cookie:
            headers["Cookie"] = cookie
        try:
            async with self._semaphore:
                response = await self._client.get(READ_URL.format(cv_id=cv_id), headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("Bilibili 专栏详情请求异常 cv%s：%s", cv_id, exc)
            return None
        if response.status_code != 200:
            logger.warning("Bilibili 专栏详情失败 cv%s：HTTP %s", cv_id, response.status_code)
            return await self._fetch_view_info(cv_id)
        state = _extract_initial_state(response.text)
        detail = state.get("detail") if isinstance(state, dict) else None
        info = _parse_opus_detail(detail, cv_id)
        if info is not None:
            return info
        opus_id = _opus_id_from_url(str(response.url))
        if not opus_id:
            # 跳转壳 / 无 detail：先用 viewinfo 构造封面级详情（与 Worker 降级链一致）
            return await self._fetch_view_info(cv_id)
        logger.info("Bilibili 专栏 cv%s 页面无 detail，改用 opus/detail 兜底", cv_id)
        info = await self._fetch_opus_detail(opus_id, cv_id)
        if info is not None:
            return info
        return await self._fetch_view_info(cv_id)

    async def _fetch_view_info(self, cv_id: str) -> dict[str, Any] | None:
        """article/viewinfo 兜底：只能构造封面级详情（无正文），失败返回 None。"""

        payload = await self._try_json(
            VIEWINFO_URL, {"id": cv_id}, await self._optional_cookie()
        )
        if payload is None:
            return None
        code = payload.get("code")
        if code not in (0, None):
            logger.warning("Bilibili viewinfo 返回 code=%s（cv%s）", code, cv_id)
            return None
        data = payload.get("data")
        if not isinstance(data, dict):
            return None
        images: list[dict[str, Any]] = []
        for key in ("image_urls", "origin_image_urls"):
            raw = data.get(key)
            if not isinstance(raw, list):
                continue
            for entry in raw:
                url = entry.get("url") if isinstance(entry, dict) else entry
                image = _image(url)
                if image is not None:
                    images.append(image)
            if images:
                break
        title = _clean_title(data.get("title"))
        if not title and not images:
            return None
        stats_raw = data.get("stats") if isinstance(data.get("stats"), dict) else {}
        return {
            "post_id": cv_id,
            "title": title,
            "author": _text(data.get("author_name")),
            "mid": _digits(data.get("mid")),
            # viewinfo 不带作者头像（只有封面级信息），头像由调用方按 mid 补名片
            "avatar": "",
            "created_at": _to_int(data.get("ctime"))
            or _to_int(data.get("publish_time"))
            or 0,
            "text": "",
            "images": images,
            "tags": [],
            "stats": {
                "likes": _to_int(stats_raw.get("like")) or 0,
                "comments": _to_int(stats_raw.get("reply")) or 0,
                "views": _to_int(stats_raw.get("view")) or 0,
            },
        }

    async def _fetch_opus_detail(self, opus_id: str, cv_id: str) -> dict[str, Any] | None:
        params = {"timezone_offset": "-480", "id": opus_id}
        payload = await self._try_json(OPUS_DETAIL_URL, params, await self._optional_cookie())
        if payload is None:
            return None
        code = payload.get("code")
        if code not in (0, None):
            logger.warning("Bilibili opus/detail 返回 code=%s（cv%s）", code, cv_id)
            return None
        data = payload.get("data")
        item = data.get("item") if isinstance(data, dict) else None
        return _parse_opus_detail(item, cv_id)

    # ---- 内部：请求 / 匿名 Cookie ---------------------------------------
    async def _api_json(self, url: str, params: dict[str, Any]) -> dict[str, Any]:
        """带匿名 buvid Cookie 的 GET；非 2xx / 非 JSON / 风控 code 时重铸 Cookie 重试一次。"""

        cookie = await self._guest_cookie()
        for attempt in (0, 1):
            payload = await self._try_json(url, params, cookie)
            if payload is None:
                if attempt == 0:
                    cookie = await self._guest_cookie(force=True)
                    continue
                raise UpstreamError()
            code = payload.get("code")
            if code in (0, None):
                return payload
            if code in RISK_CODES and attempt == 0:
                logger.warning("Bilibili 接口风控 code=%s：%s，重铸 Cookie 后重试", code, url)
                cookie = await self._guest_cookie(force=True)
                continue
            logger.warning("Bilibili 接口返回 code=%s：%s", code, url)
            raise UpstreamError()
        raise UpstreamError()  # pragma: no cover - 循环内必然 return / raise

    async def _try_json(
        self, url: str, params: dict[str, Any], cookie: str
    ) -> dict[str, Any] | None:
        """发一次 GET 并解析 JSON；HTTP 非 200 / 非 JSON / 非对象一律返回 None。"""

        try:
            async with self._semaphore:
                response = await self._client.get(
                    url, params=params, headers=self._api_headers(cookie)
                )
        except httpx.HTTPError as exc:
            logger.warning("Bilibili 接口请求异常 %s：%s", url, exc)
            return None
        if response.status_code != 200:
            logger.warning("Bilibili 接口失败 %s：HTTP %s", url, response.status_code)
            return None
        try:
            body = response.json()
        except ValueError:
            logger.warning("Bilibili 返回非 JSON：%s", url)
            return None
        if not isinstance(body, dict):
            logger.warning("Bilibili 返回了非对象 JSON：%s", url)
            return None
        return body

    def _api_headers(self, cookie: str = "") -> dict[str, str]:
        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "application/json",
            "Referer": SEARCH_REFERER,
        }
        if cookie:
            headers["Cookie"] = cookie
        return headers

    async def _optional_cookie(self) -> str:
        """详情链路用：匿名 Cookie 拿不到也不影响降级，返回空串。"""

        try:
            return await self._guest_cookie()
        except UpstreamError:
            return ""

    async def _guest_cookie(self, *, force: bool = False) -> str:
        """取匿名 buvid Cookie：内存缓存 6 小时；force=True 强制重铸（单飞）。"""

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
        """GET finger/spi 取 b_3 / b_4，拼 buvid3 / buvid4 / b_nut（无需登录）。"""

        try:
            async with self._semaphore:
                response = await self._client.get(FINGER_URL, headers=self._api_headers())
        except httpx.HTTPError as exc:
            logger.warning("Bilibili 匿名 Cookie 获取异常：%s", exc)
            raise UpstreamError() from exc
        if response.status_code != 200:
            logger.warning("Bilibili 匿名 Cookie 获取失败：HTTP %s", response.status_code)
            raise UpstreamError()
        try:
            body = response.json()
        except ValueError as exc:
            logger.warning("Bilibili 匿名 Cookie 响应非 JSON")
            raise UpstreamError() from exc
        if not isinstance(body, dict) or body.get("code") not in (0, None):
            logger.warning("Bilibili 匿名 Cookie 响应异常")
            raise UpstreamError()
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        buvid3 = _text(data.get("b_3"))
        buvid4 = _text(data.get("b_4"))
        if not buvid3:
            logger.warning("Bilibili 匿名 Cookie 缺少 b_3")
            raise UpstreamError()
        parts = [f"buvid3={buvid3}"]
        if buvid4:
            parts.append(f"buvid4={buvid4}")
        parts.append(f"b_nut={int(time.time())}")
        return "; ".join(parts)
