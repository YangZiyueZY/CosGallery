"""库街区（kuro / 鸣潮）数据源：随机 devCode 游客态，无需登录。

配方（附录 D，已实测）：
- header 名必须驼峰 devCode，且与 distinct_id 同为客户端自生成 32 位随机串；
- token 可为空串，source=h5，version=4.0.0；
- 列表 POST /forum/list 表单 gameId/forumId/searchType/pageIndex/pageSize；
  searchType=3 最新，=1 推荐（热门）；
- 详情 POST /forum/getPostDetail 表单 postId/isOnlyPublisher/showOrderType；
- 图片：列表 imgContent[]，详情 postContent[] 里 contentType==2 的条目。
- 搜索 POST /forum/search/v2/post 表单 keyword/gameId/forumId/pageSize/pageIndex，
  响应 data.{postList, hasNext}；标题与正文带 <em> 高亮标签，必须清掉 HTML；
- 帖子标签：topicList[].topicName → 契约的 tags[]；正文 postContent → text（纯文本）；
- 上游 postType：1=图文、2=视频（不是 0），归一化为契约的 0/2；无任何媒体的纯文字帖跳过；
- 视频帖：列表 postType=2 且 imgContent 为空（只有 coverImages），详情带 videoId
  但没有播放地址。播放地址要两步取：
    1. POST /forum/video/refreshPlayCode 表单 videoId → data.playAuth（base64 的 STS 凭证）；
    2. 用 STS 凭证签名调阿里云 VOD GetPlayInfo（HMAC-SHA1，见 video_signature）。
  任何一步失败都只降级为「没有播放地址」，绝不让详情接口 5xx。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import random
import re
import string
import uuid
from datetime import datetime, timezone
from html import unescape
from typing import Any, Final
from urllib.parse import quote

import httpx

from ..config import Settings
from ..constants import DEFAULT_USER_AGENT, IMAGE_WHITELIST
from ..errors import InvalidCursorError, UpstreamError
from ..utils import SEARCH_KEYWORD_BASE, join_query, normalize_keywords
from .base import (
    FeedPage,
    GameSpec,
    ProviderMeta,
    SourceSpec,
    clean_images,
    filter_page,
    make_author_info,
    make_detail,
    make_image,
    make_post,
    make_video,
    make_video_detail,
)

logger = logging.getLogger(__name__)

HOST: Final[str] = "https://api.kurobbs.com"
LIST_PATH: Final[str] = "/forum/list"
SEARCH_PATH: Final[str] = "/forum/search/v2/post"
DETAIL_PATH: Final[str] = "/forum/getPostDetail"
VIDEO_REFRESH_PATH: Final[str] = "/forum/video/refreshPlayCode"

#: 阿里云 VOD 录制/播放信息接口（区域来自 playAuth 的 Region）
VOD_HOST_TEMPLATE: Final[str] = "https://vod.{region}.aliyuncs.com/"
VOD_API_VERSION: Final[str] = "2017-03-21"

#: 视频帖的 postType（图文帖为 0）
VIDEO_POST_TYPE: Final[int] = 2

#: 上游单页条数（最新流实测 10~20 均可）
PAGE_SIZE: Final[int] = 20

#: 来源 -> 上游 searchType（实测 3=最新、1=推荐）
SEARCH_TYPES: Final[dict[str, int]] = {"hot": 1, "latest": 3}

#: 需要换 devCode 重试的上游错误码（token 失效 / 服务器外部错误）
RETRY_CODES: Final[frozenset[int]] = frozenset({102, 220})

#: 详情接口「帖子不存在」的错误码（上游统一返回参数错误）
NOT_FOUND_CODES: Final[frozenset[int]] = frozenset({10000})

#: code=10000 判定为帖子不存在时 msg 中允许出现的通用参数错误提示（详情接口参数已预校验）
_NOT_FOUND_PARAM_MSGS: Final[frozenset[str]] = frozenset({"参数错误", "参数有误", "参数不合法"})

_ASCII_PAGE_INDEX: Final[re.Pattern[str]] = re.compile(r"[1-9][0-9]*")

#: 游戏 -> (gameId, forumId)
_GAME_ARGS: Final[dict[str, tuple[int, int]]] = {"鸣潮": (3, 17)}

_HOT = SourceSpec("hot", "热门")
_LATEST = SourceSpec("latest", "最新")
_SEARCH = SourceSpec("search", "搜索")

_GAMES: Final[tuple[GameSpec, ...]] = (
    GameSpec(
        id="鸣潮",
        name="鸣潮",
        aliases=("Wuthering Waves", "鸣", "mc"),
        sources=(_HOT, _LATEST, _SEARCH),
    ),
)


def post_url(post_id: str) -> str:
    pid = str(post_id or "").strip()
    return f"https://www.kurobbs.com/mc/post/{pid}" if pid else ""


def _random_dev_code() -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(random.choices(alphabet, k=32))


def video_signature(params: dict[str, Any], access_key_secret: str) -> str:
    """阿里云 RPC 签名（HMAC-SHA1 / SignatureVersion=1.0，附录实测）。"""

    canonical = "&".join(
        f"{quote(str(key), safe='~')}={quote(str(value), safe='~')}"
        for key, value in sorted(params.items())
    )
    string_to_sign = "GET&%2F&" + quote(canonical, safe="~")
    digest = hmac.new(
        (str(access_key_secret) + "&").encode("utf-8"),
        string_to_sign.encode("utf-8"),
        hashlib.sha1,
    ).digest()
    return base64.b64encode(digest).decode("ascii")


def decode_play_auth(play_auth: Any) -> dict[str, Any] | None:
    """base64 解码 refreshPlayCode 的 playAuth（可缺 padding），失败返回 None。"""

    text = str(play_auth or "").strip()
    if not text:
        return None
    padded = text + "=" * (-len(text) % 4)
    try:
        raw = base64.b64decode(padded)
        meta = json.loads(raw.decode("utf-8"))
    except ValueError:  # binascii.Error / JSONDecodeError / UnicodeDecodeError 都是 ValueError
        return None
    return meta if isinstance(meta, dict) else None


def _vod_region(meta: dict[str, Any]) -> str | None:
    """校验 playAuth 里的 Region（只允许字母数字与连字符，防主机名注入）。"""

    region = str(meta.get("Region") or "").strip().lower()
    if not region or not region.replace("-", "").isalnum():
        return None
    return region


class KuroProvider:
    """库街区（鸣潮）数据源。"""

    id: str = "kuro"
    name: str = "库街区"
    image_hosts, image_suffixes = IMAGE_WHITELIST["kuro"]

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._dev_code = _random_dev_code()
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(settings.timeout)),
            headers=self._headers(),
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
        game_id, forum_id = _GAME_ARGS[game.name]
        page_index = _page_index(cursor)
        # search：用户搜索词 + 关键词；其它来源带关键词时改走搜索接口（cosplay + 关键词），
        # 分页/游标沿用搜索接口（pageSize=20、pageIndex、hasNext），保留 gameId/forumId。
        if source == "search":
            page = await self._search_page(
                game_id, forum_id, join_query(keyword, terms), page_index
            )
            return filter_page(page, terms)
        if terms:
            page = await self._search_page(
                game_id, forum_id, join_query(SEARCH_KEYWORD_BASE, terms), page_index
            )
            return filter_page(page, terms)
        form = {
            "gameId": game_id,
            "forumId": forum_id,
            "searchType": SEARCH_TYPES[source],
            "pageIndex": page_index,
            "pageSize": PAGE_SIZE,
        }
        data = await self._post(LIST_PATH, form)
        if data is None:
            raise UpstreamError("库街区列表接口返回异常")
        return self._page_from(data, page_index)

    async def _search_page(
        self, game_id: int, forum_id: int, keyword: str, page_index: int
    ) -> FeedPage:
        """搜索：/forum/search/v2/post（pageIndex 1 起翻页，hasNext 决定是否还有下一页）。"""

        text = (keyword or "").strip()
        if not text:
            raise UpstreamError("请指定搜索内容")
        form = {
            "keyword": text,
            "gameId": game_id,
            "forumId": forum_id,
            "pageSize": PAGE_SIZE,
            "pageIndex": page_index,
        }
        data = await self._post(SEARCH_PATH, form)
        if data is None:
            raise UpstreamError("库街区搜索接口返回异常")
        return self._page_from(data, page_index)

    def _page_from(self, data: dict[str, Any], page_index: int) -> FeedPage:
        items = data.get("postList") if isinstance(data.get("postList"), list) else []
        posts = [
            post for post in (self._normalize_post(item) for item in items) if post is not None
        ]
        # 空页（全被过滤成纯文字帖）直接收尾，避免上游 hasNext 恒为真时无限翻页
        has_next = _has_next(data.get("hasNext")) and bool(posts)
        next_cursor = str(page_index + 1) if has_next else None
        return FeedPage(posts=posts, next_cursor=next_cursor, has_more=bool(next_cursor))

    async def post_detail(self, post_id: str) -> dict[str, Any] | None:
        form = {"postId": post_id, "isOnlyPublisher": 0, "showOrderType": 2}
        data = await self._post(DETAIL_PATH, form, allow_not_found=True)
        if data is None:
            return None
        detail = data.get("postDetail")
        if not isinstance(detail, dict):
            return None
        return await self._normalize_detail(detail, post_id)

    async def aclose(self) -> None:
        await self._client.aclose()

    # ---- 内部 -----------------------------------------------------------
    def _headers(self) -> dict[str, str]:
        return {
            "devCode": self._dev_code,
            "distinct_id": self._dev_code,
            "source": "h5",
            "version": "4.0.0",
            "token": "",
            "channelId": "10",
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "Origin": "https://www.kurobbs.com",
            "Referer": "https://www.kurobbs.com/",
            "User-Agent": DEFAULT_USER_AGENT,
        }

    async def _post(
        self,
        path: str,
        form: dict[str, Any],
        *,
        allow_not_found: bool = False,
    ) -> dict[str, Any] | None:
        payload = await self._send(path, form)
        if payload is None:
            return None
        status, body = payload
        code = body.get("code")
        if status in {401, 403} or code in RETRY_CODES:
            # 设备串失效：换一个新 devCode 重试一次
            logger.info("库街区请求被拒（HTTP %s code=%s），换 devCode 重试一次", status, code)
            self._dev_code = _random_dev_code()
            self._client.headers = self._headers()
            payload = await self._send(path, form)
            if payload is None:
                return None
            status, body = payload
            code = body.get("code")
        if allow_not_found and code in NOT_FOUND_CODES and _is_missing_post_msg(body):
            return None
        if status != 200 or code != 200:
            logger.warning("库街区接口失败 %s：HTTP %s code=%s", path, status, code)
            raise UpstreamError()
        data = body.get("data")
        return data if isinstance(data, dict) else None

    async def _send(
        self, path: str, form: dict[str, Any]
    ) -> tuple[int, dict[str, Any]] | None:
        try:
            async with self._semaphore:
                response = await self._client.post(HOST + path, data=form)
        except httpx.HTTPError as exc:
            logger.warning("库街区请求异常 %s：%s", path, exc)
            raise UpstreamError() from exc
        try:
            body = response.json()
        except ValueError:
            body = {}
        return response.status_code, body if isinstance(body, dict) else {}

    # ---- 内部：视频播放地址（两步取，全程降级不抛错）--------------------
    async def _play_auth_meta(self, video_id: str) -> dict[str, Any] | None:
        """第 1 步：refreshPlayCode 换 playAuth 并解码出 STS 凭证。"""

        try:
            async with self._semaphore:
                response = await self._client.post(
                    HOST + VIDEO_REFRESH_PATH, data={"videoId": video_id}
                )
        except httpx.HTTPError as exc:
            logger.warning("库街区取播放凭证异常 %s：%s", video_id, exc)
            return None
        if response.status_code != 200:
            logger.warning("库街区取播放凭证失败 %s：HTTP %s", video_id, response.status_code)
            return None
        try:
            body = response.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict) or body.get("code") != 200:
            code = body.get("code") if isinstance(body, dict) else None
            logger.warning("库街区取播放凭证失败 %s：code=%s", video_id, code)
            return None
        data = body.get("data")
        play_auth = data.get("playAuth") if isinstance(data, dict) else None
        meta = decode_play_auth(play_auth)
        if meta is None:
            logger.warning("库街区播放凭证解析失败 %s", video_id)
        return meta

    async def _play_info(self, video_id: str) -> dict[str, Any] | None:
        """取播放信息：先要 mp4 直链，没有（仅转码出 HLS 的帖）再退 m3u8。"""

        if not video_id:
            return None
        meta = await self._play_auth_meta(video_id)
        if meta is None:
            return None
        info = await self._query_vod(video_id, meta, "mp4")
        if info is None:
            info = await self._query_vod(video_id, meta, "hls")
        if info is None:
            logger.warning("库街区视频没有可用播放地址 %s", video_id)
        return info

    async def _query_vod(
        self, video_id: str, meta: dict[str, Any], formats: str = "mp4"
    ) -> dict[str, Any] | None:
        """第 2 步：用 STS 凭证调阿里云 VOD GetPlayInfo。"""

        region = _vod_region(meta)
        access_key_id = _text(meta.get("AccessKeyId"))
        access_key_secret = _text(meta.get("AccessKeySecret"))
        security_token = _text(meta.get("SecurityToken"))
        if not region or not access_key_id or not access_key_secret or not security_token:
            logger.warning("库街区播放凭证字段不全 %s", video_id)
            return None
        params: dict[str, Any] = {
            "Action": "GetPlayInfo",
            "Version": VOD_API_VERSION,
            "Format": "JSON",
            "SignatureMethod": "HMAC-SHA1",
            "SignatureVersion": "1.0",
            "SignatureNonce": str(uuid.uuid4()),
            "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "VideoId": video_id,
            "SecurityToken": security_token,
            "AccessKeyId": access_key_id,
            "ResultType": "Multiple",
            "Formats": formats,
            "StreamType": "video",
        }
        params["Signature"] = video_signature(params, access_key_secret)
        url = VOD_HOST_TEMPLATE.format(region=region)
        try:
            async with self._semaphore:
                response = await self._client.get(url, params=params)
        except httpx.HTTPError as exc:
            logger.warning("阿里云 VOD 请求异常 %s：%s", video_id, exc)
            return None
        if response.status_code != 200:
            logger.warning("阿里云 VOD 返回 HTTP %s：%s", response.status_code, video_id)
            return None
        try:
            body = response.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict) or body.get("Code"):
            code = body.get("Code") if isinstance(body, dict) else None
            logger.warning("阿里云 VOD 返回错误 %s：code=%s formats=%s", video_id, code, formats)
            return None
        return _pick_play_info(body.get("PlayInfoList"), formats)

    # ---- 归一化 ---------------------------------------------------------
    @staticmethod
    def _normalize_post(item: Any) -> dict[str, Any] | None:
        if not isinstance(item, dict):
            return None
        post_id = str(item.get("postId") or "").strip()
        if not post_id:
            return None
        post_type = _post_type_of(item)
        images = _images(item.get("imgContent"))
        covers = _images(item.get("coverImages"))
        video_id = _text(item.get("videoId"))
        video = None
        cover = images[0]["url"] if images else ""
        if post_type == VIDEO_POST_TYPE or video_id:
            # 视频帖列表里 imgContent 为空：用封面兜底一张图，画廊才不会整帖消失
            if not images and covers:
                images = [covers[0]]
            cover_image = covers[0] if covers else (images[0] if images else None)
            if cover_image is not None:
                cover = cover_image["url"]
            video = make_video(
                video_id=video_id,
                cover=cover,
                width=cover_image["width"] if cover_image is not None else None,
                height=cover_image["height"] if cover_image is not None else None,
            )
            post_type = VIDEO_POST_TYPE if video is not None else 0
        if not images:
            # 纯文字帖（没有任何图片/封面）在画廊里无法展示，直接跳过
            return None
        created_ms = item.get("createTimestamp")
        try:
            created_at = int(created_ms) // 1000 if created_ms is not None else 0
        except (TypeError, ValueError):
            created_at = 0
        return make_post(
            provider="kuro",
            post_id=post_id,
            post_url=post_url(post_id),
            title=_clean_text(item.get("postTitle")),
            author=item.get("userName"),
            created_at=created_at,
            cover=cover,
            images=images,
            post_type=post_type,
            video=video,
            tags=_topic_names(item.get("topicList")),
            text=_clean_text(item.get("postContent")),
            author_info=_author_info(item),
        )

    async def _normalize_detail(
        self, detail: dict[str, Any], post_id: str
    ) -> dict[str, Any]:
        raw_content = detail.get("postContent")
        content: list[dict[str, Any]] = []
        images: list[dict[str, Any]] = []
        if isinstance(raw_content, list):
            for entry in raw_content:
                if not isinstance(entry, dict):
                    continue
                try:
                    content_type = int(entry.get("contentType") or 0)
                except (TypeError, ValueError):
                    content_type = 0
                if content_type == 2:
                    image = make_image(
                        entry.get("url"), entry.get("imgWidth"), entry.get("imgHeight")
                    )
                    if image is not None:
                        images.append(image)
                        content.append(
                            {
                                "type": "image",
                                "url": image["url"],
                                "width": image["width"],
                                "height": image["height"],
                            }
                        )
                elif content_type == 1:
                    text = _clean_text(_text_of(entry))
                    if text:
                        content.append({"type": "text", "text": text})
        created_ms = detail.get("createTimestamp")
        try:
            created_at = int(created_ms) // 1000 if created_ms is not None else 0
        except (TypeError, ValueError):
            created_at = 0
        video = await self._detail_video(detail)
        return make_detail(
            provider="kuro",
            post_id=post_id,
            post_url=post_url(post_id),
            title=_clean_text(detail.get("postTitle")),
            author=detail.get("userName"),
            created_at=created_at,
            content=content,
            images=images,
            stats={
                "likes": detail.get("likeCount"),
                "comments": detail.get("commentCount"),
                "views": detail.get("browseCount"),
            },
            video=video,
            tags=_topic_names(detail.get("topicList")),
            author_info=_author_info(detail),
        )

    async def _detail_video(self, detail: dict[str, Any]) -> dict[str, Any] | None:
        """详情里的 video 对象：宽高优先用播放信息，取不到播放地址则 url 为空串。"""

        video_id = _text(detail.get("videoId"))
        if not video_id:
            return None
        covers = _images(detail.get("coverImages"))
        cover = covers[0] if covers else None
        play = await self._play_info(video_id)
        width = _first_int(
            play.get("width") if play else None,
            cover["width"] if cover else None,
            detail.get("videoWidth"),
        )
        height = _first_int(
            play.get("height") if play else None,
            cover["height"] if cover else None,
            detail.get("videoHeight"),
        )
        return make_video_detail(
            video_id=video_id,
            cover=cover["url"] if cover else "",
            width=width,
            height=height,
            duration=play.get("duration") if play else None,
            url=play.get("url") if play else "",
        )


def _text_of(entry: dict[str, Any]) -> str:
    raw = entry.get("content")
    if not isinstance(raw, str) or not raw.strip():
        children = entry.get("children")
        if isinstance(children, list):
            parts = [
                str(child.get("content") or "").strip()
                for child in children
                if isinstance(child, dict) and child.get("content")
            ]
            return "\n".join(part for part in parts if part)
        return ""
    return raw.strip()


def _images(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    return clean_images(
        [
            make_image(
                entry.get("url") if isinstance(entry, dict) else None,
                entry.get("imgWidth") if isinstance(entry, dict) else None,
                entry.get("imgHeight") if isinstance(entry, dict) else None,
            )
            for entry in raw
        ]
    )


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


_HTML_TAG: Final[re.Pattern[str]] = re.compile(r"<[^>]*>")


def _clean_text(value: Any) -> str:
    """去掉搜索高亮 <em> 与其它 HTML 标签、解 HTML 实体（标题 / 正文纯文本）。"""

    if not isinstance(value, str):
        return ""
    return unescape(_HTML_TAG.sub("", value)).strip()


def _topic_names(raw: Any) -> list[str]:
    """帖子标签：topicList[].topicName → 契约的 tags[]。"""

    if not isinstance(raw, list):
        return []
    return [
        entry["topicName"]
        for entry in raw
        if isinstance(entry, dict) and isinstance(entry.get("topicName"), str)
    ]


def _page_index(cursor: str | None) -> int:
    """翻页游标（pageIndex，正整数页码）；非法游标抛 InvalidCursorError。"""

    if cursor is None:
        return 1
    text = str(cursor).strip()
    if not text:
        return 1
    if not _ASCII_PAGE_INDEX.fullmatch(text):
        raise InvalidCursorError("翻页游标无效")
    return int(text)


def _is_missing_post_msg(body: dict[str, Any]) -> bool:
    """收敛 code=10000：仅帖子不存在提示或通用「参数错误」按 404 处理，其余当上游错误。"""

    msg = str(body.get("msg") or body.get("message") or "").strip().lower()
    if msg in _NOT_FOUND_PARAM_MSGS:
        return True
    return any(kw in msg for kw in ("不存在", "已删除", "未找到", "not found", "not exist", "deleted"))


def _has_next(value: Any) -> bool:
    """上游 hasNext：布尔 / 0-1 / "true"-"false" 都要认。"""

    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() not in {"", "0", "false"}


def _post_type_of(item: dict[str, Any]) -> int:
    """上游 postType → 契约的 0/2。

    实测：列表与搜索里图文帖是 1（不是 0），视频帖是 2；其余脏值一律按图文处理。
    """

    try:
        value = int(item.get("postType") or 0)
    except (TypeError, ValueError):
        return 0
    return VIDEO_POST_TYPE if value == VIDEO_POST_TYPE else 0


def _int_of(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _first_int(*values: Any) -> int | None:
    for value in values:
        number = _int_of(value)
        if number is not None:
            return number
    return None


def _seconds(value: Any) -> int | None:
    """时长（上游是 "12.345" 这类字符串）→ 整数秒。"""

    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number < 0 or number != number:  # NaN
        return None
    return int(round(number))


def _pick_play_info(listing: Any, formats: str = "mp4") -> dict[str, Any] | None:
    """从 VOD PlayInfoList 里挑分辨率最大的目标格式（mp4 / m3u8）；没有就返回 None。"""

    expected = "m3u8" if formats == "hls" else formats
    entries: Any = None
    if isinstance(listing, dict):
        entries = listing.get("PlayInfo")
    elif isinstance(listing, list):
        entries = listing
    if isinstance(entries, dict):
        entries = [entries]
    if not isinstance(entries, list):
        return None

    best: dict[str, Any] | None = None
    best_area = -1
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        url = _text(entry.get("PlayURL"))
        fmt = _text(entry.get("Format")).lower()
        if not url or (fmt and fmt != expected):
            continue
        width = _int_of(entry.get("Width"))
        height = _int_of(entry.get("Height"))
        area = (width or 0) * (height or 0)
        if best is None or area > best_area:
            best = {
                "url": url,
                "width": width,
                "height": height,
                "duration": _seconds(entry.get("Duration")),
            }
            best_area = area
    return best


def _author_info(source: dict[str, Any]) -> dict[str, Any] | None:
    """作者档案：userName / userId / userHeadUrl / userLevel。

    列表项用 userHeadUrl + userId；详情里同义字段是 headCodeUrl + postUserId
    （详情没有 userHeadUrl，两个都查一遍即可）。level 为 0 表示未评级，不输出。
    """

    level: int | None = None
    raw_level = source.get("userLevel")
    if isinstance(raw_level, bool):
        level = None
    elif isinstance(raw_level, (int, float)):
        level = int(raw_level)
    elif isinstance(raw_level, str) and raw_level.strip().isdigit():
        level = int(raw_level.strip())
    if level is not None and level <= 0:
        level = None
    avatar = source.get("userHeadUrl") or source.get("headCodeUrl")
    uid = source.get("userId") or source.get("postUserId")
    return make_author_info(
        uid=uid,
        nickname=source.get("userName"),
        avatar=avatar,
        level=level,
    )
