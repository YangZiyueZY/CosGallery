"""pytest 公共 fixture：完全隔离（tmp_path）+ 假上游（httpx.MockTransport）。

- 每个用例用独立 tmp_path 构造 Settings(base_dir=tmp_path)，SQLite 缓存也只写临时目录；
 - 全部 provider 的上游（米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB / X-Proxy）
   与图片 CDN 全部由 FakeUpstream 应答，
  测试进程**不产生任何外网连接**；
- proxy 置空，避免误走真实代理。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote

import httpx
import pytest
import pytest_asyncio

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from cosgallery.app import create_app  # noqa: E402
from cosgallery.config import Settings  # noqa: E402
from cosgallery.services import AppContext  # noqa: E402

#: 假图片字节（1x1 PNG）
IMAGE_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

MIYOUSHE_HOST = "bbs-api.mihoyo.com"
SKLAND_HOST = "zonai.skland.com"
KURO_HOST = "api.kurobbs.com"
HOYOLAB_HOST = "bbs-api-os.hoyolab.com"
X_PROXY_HOST = "x-proxy.test"
X_PROXY_BASE = f"https://{X_PROXY_HOST}"

SKLAND_TOKEN = "0123456789abcdef0123456789abcdef"

#: 假视频帖 / 假 STS 凭证 / 假 VOD（全部固定值，便于独立复算签名）
KURO_VIDEO_ID = "00d9067ff63971f1816ce7e6d47b0102"
KURO_VIDEO_POST_ID = "1570099999999999999"
KURO_VIDEO_COVER = "https://prod-alicdn-community.kurobbs.com/forum/k-video-cover.jpg"
VOD_REGION = "cn-shanghai"
VOD_HOST = f"vod.{VOD_REGION}.aliyuncs.com"
VOD_ACCESS_KEY_ID = "STSFAKEACCESSKEYID"
VOD_ACCESS_KEY_SECRET = "FakeAccessKeySecretForTests"
VOD_SECURITY_TOKEN = "FakeSecurityTokenForTests"
VOD_PLAY_URL = "https://prod-alicdn-community.kurobbs.com/video/k-video-1080.mp4"
VOD_PLAY_URL_LOW = "https://prod-alicdn-community.kurobbs.com/video/k-video-720.mp4"
VOD_PLAY_URL_HLS = "https://prod-alicdn-community.kurobbs.com/video/k-video.m3u8"
VOD_PLAY_URL_HLS_SD = "https://prod-alicdn-community.kurobbs.com/video/k-video-sd.m3u8"


def vod_signature(params: dict[str, str], secret: str = VOD_ACCESS_KEY_SECRET) -> str:
    """独立复算阿里云 RPC HMAC-SHA1 签名（与 provider 实现分开写）。"""

    canonical = "&".join(
        f"{quote(str(key), safe='~')}={quote(str(value), safe='~')}"
        for key, value in sorted(params.items())
    )
    string_to_sign = "GET&%2F&" + quote(canonical, safe="~")
    digest = hmac.new(
        (secret + "&").encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha1
    ).digest()
    return base64.b64encode(digest).decode("ascii")


def kuro_play_auth(*, padded: bool = True) -> str:
    """构造 refreshPlayCode 的 playAuth（base64 的 STS 凭证 JSON）。"""

    meta = {
        "AccessKeyId": VOD_ACCESS_KEY_ID,
        "AccessKeySecret": VOD_ACCESS_KEY_SECRET,
        "SecurityToken": VOD_SECURITY_TOKEN,
        "Region": VOD_REGION,
        "PlayDomain": "prod-alicdn-community.kurobbs.com",
        "VideoMeta": {
            "VideoId": KURO_VIDEO_ID,
            "CoverURL": KURO_VIDEO_COVER,
            "Duration": "12.345",
        },
    }
    encoded = base64.b64encode(json.dumps(meta).encode("utf-8")).decode("ascii")
    return encoded if padded else encoded.rstrip("=")


def miyoushe_image_url(tag: str, index: int, sub: int = 0) -> str:
    return f"https://upload-bbs.miyoushe.com/upload/{tag}/{index:03d}-{sub:02d}.jpg"


def miyoushe_topics() -> list[dict[str, Any]]:
    """米游社帖子标签（列表项 / 详情 outer 的 topics[]，取 name）。"""

    return [
        {"id": 547, "name": "Cosplay"},
        {"id": 736, "name": "cos正片"},
    ]


def miyoushe_list_payload(
    count: int = 4,
    *,
    images_per_post: int = 2,
    last_id: Any = 2,
    is_last: bool = False,
    start: int = 0,
) -> dict[str, Any]:
    items = []
    for i in range(start, start + count):
        urls = [miyoushe_image_url("hot", i, j) for j in range(images_per_post)]
        items.append(
            {
                "post": {
                    "post_id": 80000000 + i,
                    "subject": f"米游社作品 {i}",
                    "content": f"米游社正文 {i}",
                    "images": urls,
                    "cover": urls[0] if urls else "",
                    "created_at": 1796000000 + i,
                },
                "user": {"nickname": f"米游社作者{i}"},
                "topics": miyoushe_topics(),
            }
        )
    return {"retcode": 0, "data": {"list": items, "last_id": last_id, "is_last": is_last}}


def miyoushe_search_payload(
    count: int = 2, *, last_id: Any = None, is_last: bool = True
) -> dict[str, Any]:
    return {
        "retcode": 0,
        "data": {
            "posts": [
                {
                    "post": {
                        "post_id": 81000000 + i,
                        "subject": f"搜索结果 {i}",
                        "content": f"米游社搜索正文 {i}",
                        "images": [miyoushe_image_url("search", i)],
                        "cover": miyoushe_image_url("search", i),
                        "created_at": 1796100000 + i,
                    },
                    "user": {"nickname": "搜索作者"},
                    "topics": miyoushe_topics(),
                }
                for i in range(count)
            ],
            "last_id": last_id,
            "is_last": is_last,
        },
    }


def miyoushe_detail_payload(
    post_id: str = "80000000", *, forum_id: int = 49
) -> dict[str, Any]:
    urls = [miyoushe_image_url("detail", 0), miyoushe_image_url("detail", 1)]
    return {
        "retcode": 0,
        "data": {
            "post": {
                "post": {
                    "post_id": post_id,
                    "f_forum_id": forum_id,
                    "subject": "米游社详情标题",
                    "content": '{"describe":"正文描述"}',
                    "images": urls,
                    "created_at": 1796000000,
                },
                "forum": {"id": forum_id, "name": "COS"},
                "user": {"nickname": "详情作者", "uid": "123"},
                "stat": {"view_num": 100, "like_num": 20, "reply_num": 5},
                "topics": miyoushe_topics(),
                "vod_list": [],
                "image_list": [
                    {"url": urls[0], "width": 2160, "height": 3840},
                    {"url": urls[1], "width": 1080, "height": 1920},
                ],
            }
        },
    }


#: 米游社视频帖假数据（view_type=5 + vod_list.resolutions；1080P 存在时应被选中）
MIYOUSHE_VIDEO_POST_ID = "80180572"
MIYOUSHE_VIDEO_COVER = "https://upload-bbs.miyoushe.com/upload/video/cover-1080.jpg"
MIYOUSHE_VOD_URLS = {
    "480P": "https://prod-vod-sign.miyoushe.com/vod-480?auth_key=480",
    "720P": "https://prod-vod-sign.miyoushe.com/vod-720?auth_key=720",
    "1080P": "https://prod-vod-sign.miyoushe.com/vod-1080?auth_key=1080",
    "2K": "https://prod-vod-sign.miyoushe.com/vod-2k?auth_key=2k",
}
#: 档位 -> (width, height, bitrate)
MIYOUSHE_VOD_SPECS: dict[str, tuple[int, int, int]] = {
    "480P": (480, 854, 536331),
    "720P": (720, 1280, 1906749),
    "1080P": (1080, 1920, 5565122),
    "2K": (1440, 2560, 9309276),
}
MIYOUSHE_VIDEO_DURATION_MS = 19967


def miyoushe_vod_list(definitions: tuple[str, ...] = ("480P", "720P", "1080P", "2K")) -> list[dict[str, Any]]:
    """一根 vod（duration 是毫秒；resolutions 按 definition 给出可用的 mp4 档位）。"""

    return [
        {
            "id": "2130244518715330560",
            "duration": MIYOUSHE_VIDEO_DURATION_MS,
            "cover": MIYOUSHE_VIDEO_COVER,
            "resolutions": [
                {
                    "url": MIYOUSHE_VOD_URLS[name],
                    "definition": name,
                    "height": MIYOUSHE_VOD_SPECS[name][1],
                    "width": MIYOUSHE_VOD_SPECS[name][0],
                    "bitrate": MIYOUSHE_VOD_SPECS[name][2],
                    "size": "1338617",
                    "format": "MP4",
                }
                for name in definitions
            ],
            "view_num": 18378,
            "transcoding_status": 2,
            "review_status": 2,
        }
    ]


def miyoushe_video_item(
    *,
    post_id: str = MIYOUSHE_VIDEO_POST_ID,
    definitions: tuple[str, ...] = ("480P", "720P", "1080P", "2K"),
) -> dict[str, Any]:
    """列表项 / 详情 outer 的公共主体（视频帖：post.images 为空，image_list[0] 是封面）。"""

    return {
        "post": {
            "post_id": post_id,
            "f_forum_id": 49,
            "subject": "米游社视频作品",
            "content": '{"describe":"视频帖正文"}',
            "view_type": 5,
            "images": [],
            "cover": MIYOUSHE_VIDEO_COVER,
            "created_at": 1796000000,
        },
        "forum": {"id": 49, "name": "COS"},
        "user": {"nickname": "米游社视频作者"},
        "stat": {"view_num": 18378, "like_num": 100, "reply_num": 2},
        "topics": [{"id": 736, "name": "cos正片"}, {"id": 762, "name": "令人心动的COS"}],
        "vod_list": miyoushe_vod_list(definitions),
        "image_list": [
            {"url": MIYOUSHE_VIDEO_COVER, "width": 1080, "height": 1920, "format": "png"}
        ],
    }


def miyoushe_video_list_payload(
    *, definitions: tuple[str, ...] = ("480P", "720P", "1080P", "2K")
) -> dict[str, Any]:
    return {
        "retcode": 0,
        "data": {
            "list": [miyoushe_video_item(definitions=definitions)],
            "last_id": 2,
            "is_last": False,
        },
    }


def miyoushe_video_detail_payload(
    *,
    post_id: str = MIYOUSHE_VIDEO_POST_ID,
    definitions: tuple[str, ...] = ("480P", "720P", "1080P", "2K"),
) -> dict[str, Any]:
    return {
        "retcode": 0,
        "data": {"post": miyoushe_video_item(post_id=post_id, definitions=definitions)},
    }


def skland_caption(index: int = 0) -> list[dict[str, Any]]:
    """森空岛 item.caption 是富文本块数组（provider 要拼成纯文本 text）。"""

    return [
        {"bold": False, "kind": "text", "text": {"text": f"森空岛正文 {index}"}},
        {"kind": "text", "text": {"text": " 尾巴"}},
    ]


def skland_tags() -> list[dict[str, Any]]:
    return [{"id": 1645, "name": "创作者应援"}, {"id": 192, "name": "赫拉格"}]


def skland_feed_payload(
    count: int = 3, *, has_more: bool = True, page_token: str = "tok-page-2"
) -> dict[str, Any]:
    items = []
    for i in range(count):
        url = f"https://bbs.hycdn.cn/image/common/2026120{i}/sk{i}.webp"
        items.append(
            {
                "item": {
                    "id": str(6540000 + i),
                    "title": f"森空岛作品 {i}",
                    "imageList": [
                        {"url": url, "width": "8144", "height": "5424", "format": "webp"}
                    ],
                    "caption": skland_caption(i),
                    "publishedAtTs": str(1796000000 + i),
                    "cover": {"url": url},
                },
                "user": {
                    "id": str(4390000000000 + i),
                    "nickname": f"森空岛作者{i}",
                    "avatar": f"https://bbs.hycdn.cn/asset/avatar/sk{i}.webp",
                    "profile": f"森空岛简介 {i}",
                },
                "tags": skland_tags(),
            }
        )
    return {
        "code": 0,
        "data": {
            "list": items,
            "pageToken": page_token if has_more else "",
            "hasMore": has_more,
        },
    }


def skland_item_payload(post_id: str = "6540000") -> dict[str, Any]:
    url = "https://bbs.hycdn.cn/image/common/20261208/sk-detail.webp"
    return {
        "code": 0,
        "data": {
            "item": {
                "id": post_id,
                "title": "森空岛详情标题",
                "imageList": [
                    {"url": url, "width": "8144", "height": "5424", "format": "webp"}
                ],
                "caption": skland_caption(9),
                "publishedAtTs": "1796500000",
            },
            "user": {
                "id": "4390000000099",
                "nickname": "森空岛详情作者",
                "avatar": "https://bbs.hycdn.cn/asset/avatar/sk-detail.webp",
                "profile": "森空岛详情简介",
            },
            "tags": skland_tags(),
            "itemRts": {"liked": "949", "commented": "8"},
        },
    }


def skland_search_payload(
    count: int = 2, *, has_more: bool = True, page_token: str = "2"
) -> dict[str, Any]:
    """森空岛搜索：item 结构与 feed 相同（imageList / title / caption），条目带 tags[]。"""

    items = []
    for i in range(count):
        url = f"https://bbs.hycdn.cn/image/common/2026125{i}/sk-search{i}.webp"
        items.append(
            {
                "item": {
                    "id": str(6570000 + i),
                    "title": f"森空岛搜索结果 {i}",
                    "imageList": [
                        {"url": url, "width": "2048", "height": "3640", "format": "webp"}
                    ],
                    "caption": skland_caption(i),
                    "publishedAtTs": str(1797000000 + i),
                    "tagIds": [1645, 192],
                },
                "user": {"nickname": f"森空岛搜索作者{i}"},
                "tags": skland_tags(),
            }
        )
    return {
        "code": 0,
        "data": {
            "list": items,
            "pageToken": page_token if has_more else "",
            "pageSize": 10,
            "hasMore": has_more,
        },
    }


def kuro_search_payload(*, has_next: bool = True, page: int = 1) -> dict[str, Any]:
    """库街区搜索：标题/正文带 <em> 高亮标签、topicList 标签、无图帖应被跳过。"""

    image = "https://prod-alicdn-community.kurobbs.com/forum/k-search.jpg"
    video_cover = "https://prod-alicdn-community.kurobbs.com/forum/k-search-video.jpg"
    posts = [
        {
            "postId": str(1574960234655563700 + page * 10),
            "postTitle": f"到底是选<em>COS</em>心月狐还是<em>COS</em>绯雪呢 {page}",
            "postType": 1,
            "postContent": f"好难选 <em>cos</em> 正文 {page}",
            "imgContent": [{"url": image, "imgWidth": 1441, "imgHeight": 1920}],
            "topicList": [{"topicId": 90, "topicName": "Cosplay"}],
            "createTimestamp": "1796000000000",
            "userName": "库街区搜索作者",
            "userId": "27100001",
            "userHeadUrl": "https://prod-alicdn-community.kurobbs.com/newHead/k-search.png",
            "userLevel": 0,
        },
        {
            "postId": str(1574960234655563800 + page * 10),
            "postTitle": "库街区搜索视频帖",
            "postType": 2,
            "videoId": KURO_VIDEO_ID,
            "imgContent": [],
            "coverImages": [{"url": video_cover, "imgWidth": 720, "imgHeight": 1280}],
            "topicList": [{"topicId": 130, "topicName": "清宵"}],
            "createTimestamp": "1796000000001",
            "userName": "库街区搜索视频作者",
            "userId": "27100002",
            "userHeadUrl": "https://prod-alicdn-community.kurobbs.com/newHead/k-search-video.png",
        },
        {
            "postId": str(1574960234655563900 + page * 10),
            "postTitle": "纯文字帖（无图应跳过）",
            "postType": 1,
            "postContent": "没有图的帖子",
            "imgContent": [],
            "topicList": [],
            "createTimestamp": "1796000000002",
            "userName": "库街区文字作者",
        },
    ]
    return {"code": 200, "data": {"postList": posts, "hasNext": has_next}}


def kuro_list_payload(count: int = 2, *, has_next: bool = True) -> dict[str, Any]:
    posts = []
    for i in range(count):
        url = f"https://prod-alicdn-community.kurobbs.com/forum/k{i}.jpg"
        posts.append(
            {
                "postId": str(1570000000000000000 + i),
                "postTitle": f"库街区作品 {i}",
                "postContent": f"库街区正文 {i}",
                # 线上普通图文帖的 postType 是 1（不是 0）：provider 必须归一化为 0
                "postType": 1,
                "imgContent": [{"url": url, "imgWidth": 1441, "imgHeight": 1920}],
                "topicList": [{"topicId": 90, "topicName": "Cosplay"}],
                "createTimestamp": str(1796000000000 + i),
                "userName": f"库街区作者{i}",
                "userId": str(27100000 + i),
                "userHeadUrl": f"https://prod-alicdn-community.kurobbs.com/newHead/k{i}.png",
                "userLevel": 6,
                "likeCount": 19054,
                "commentCount": 325,
                "browseCount": "38388",
            }
        )
    return {"code": 200, "data": {"postList": posts, "hasNext": 1 if has_next else 0}}


def kuro_detail_payload(post_id: str = "1570000000000000000") -> dict[str, Any]:
    image_url = "https://prod-alicdn-community.kurobbs.com/forum/k-detail.jpg"
    return {
        "code": 200,
        "data": {
            "postDetail": {
                "id": post_id,
                "postTitle": "库街区详情标题",
                "postContent": [
                    {
                        "contentType": 2,
                        "url": image_url,
                        "imgWidth": 1441,
                        "imgHeight": 1920,
                    },
                    {"contentType": 1, "content": "库街区详情正文"},
                ],
                "topicList": [
                    {"topicId": 90, "topicName": "Cosplay"},
                    {"topicId": 405, "topicName": "清宵"},
                ],
                "createTimestamp": "1796000000000",
                "userName": "库街区详情作者",
                "postUserId": "27100099",
                "headCodeUrl": "https://prod-alicdn-community.kurobbs.com/newHead/k-detail.png",
                "userLevel": 0,
                "likeCount": 19054,
                "commentCount": 325,
                "browseCount": "38388",
            }
        },
    }


def kuro_video_list_payload() -> dict[str, Any]:
    """视频帖 + 普通图文帖混合的列表（视频帖 imgContent 为空，只有 coverImages）。"""

    normal_image = "https://prod-alicdn-community.kurobbs.com/forum/k-normal.jpg"
    posts = [
        {
            "postId": KURO_VIDEO_POST_ID,
            "postTitle": "库街区视频作品",
            "postType": 2,
            "videoId": KURO_VIDEO_ID,
            "imgContent": [],
            "imgCount": 0,
            "coverImages": [
                {"url": KURO_VIDEO_COVER, "imgWidth": 720, "imgHeight": 1280}
            ],
            "createTimestamp": "1796000000000",
            "userName": "库街区视频作者",
            "likeCount": 11,
            "commentCount": 2,
            "browseCount": "300",
        },
        {
            "postId": "1570000000000000001",
            "postTitle": "库街区图文作品",
            "postType": 0,
            "imgContent": [
                {"url": normal_image, "imgWidth": 1441, "imgHeight": 1920}
            ],
            "imgCount": 1,
            "createTimestamp": "1796000000001",
            "userName": "库街区图文作者",
            "likeCount": 12,
            "commentCount": 3,
            "browseCount": "400",
        },
    ]
    return {"code": 200, "data": {"postList": posts, "hasNext": 0}}


def kuro_video_detail_payload(post_id: str = KURO_VIDEO_POST_ID) -> dict[str, Any]:
    """视频帖详情：只有 videoId + coverImages，没有播放地址。"""

    return {
        "code": 200,
        "data": {
            "postDetail": {
                "id": post_id,
                "postTitle": "库街区视频详情标题",
                "postType": 2,
                "videoId": KURO_VIDEO_ID,
                # 上游这两个宽高是字符串且经常是错的，provider 应优先用播放信息
                "videoWidth": "360",
                "videoHeight": "640",
                "coverImages": [
                    {"url": KURO_VIDEO_COVER, "imgWidth": 720, "imgHeight": 1280}
                ],
                "postContent": [{"contentType": 1, "content": "库街区视频正文"}],
                "createTimestamp": "1796000000000",
                "userName": "库街区视频作者",
                "likeCount": 100,
                "commentCount": 2,
                "browseCount": "3000",
            }
        },
    }


def vod_play_payload() -> dict[str, Any]:
    """阿里云 VOD GetPlayInfo 的成功响应：低清 mp4 / 高清 m3u8 / 高清 mp4。"""

    return {
        "RequestId": "fake-vod-request",
        "VideoBase": {
            "VideoId": KURO_VIDEO_ID,
            "Title": "fake video",
            "Duration": "12.345",
            "CoverURL": KURO_VIDEO_COVER,
        },
        "PlayInfoList": {
            "PlayInfo": [
                {
                    "PlayURL": VOD_PLAY_URL_LOW,
                    "Width": "720",
                    "Height": "1280",
                    "Duration": "12.345",
                    "Format": "mp4",
                    "Bitrate": "800",
                },
                {
                    "PlayURL": VOD_PLAY_URL_HLS,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "12.345",
                    "Format": "m3u8",
                    "Bitrate": "2400",
                },
                {
                    "PlayURL": VOD_PLAY_URL,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "12.345",
                    "Format": "mp4",
                    "Bitrate": "2000",
                },
            ]
        },
    }


def vod_play_payload_hls_only() -> dict[str, Any]:
    """只有 HLS 转码的视频（线上约两成）：PlayInfoList 全是 m3u8。"""

    return {
        "RequestId": "fake-vod-request",
        "VideoBase": {
            "VideoId": KURO_VIDEO_ID,
            "Title": "fake hls video",
            "Duration": "16.3664",
            "CoverURL": KURO_VIDEO_COVER,
        },
        "PlayInfoList": {
            "PlayInfo": [
                {
                    "PlayURL": VOD_PLAY_URL_HLS_SD,
                    "Width": "720",
                    "Height": "1280",
                    "Duration": "16.3664",
                    "Format": "m3u8",
                    "Bitrate": "1655",
                },
                {
                    "PlayURL": VOD_PLAY_URL_HLS,
                    "Width": "1080",
                    "Height": "1920",
                    "Duration": "16.3664",
                    "Format": "m3u8",
                    "Bitrate": "3127",
                },
            ]
        },
    }


#: HoYoLAB 假数据（帖子 ID / 话题 ID / 游戏 ID 全部固定）
HOYOLAB_POST_ID = "47065045"
HOYOLAB_VIDEO_POST_ID = "47065100"
HOYOLAB_TOPIC_ID = 358
#: HoYoLAB 作者档案（列表项 / 详情 wrapper 的 user 同构）
HOYOLAB_AUTHOR: dict[str, Any] = {
    "uid": "346757878",
    "avatar_url": "https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg",
    "introduce": "HoYoLAB 作者简介",
    "certification": {"type": 0, "icon_url": "", "desc": "Coser"},
    "level_exp": {"level": 0, "exp": 0},
}
HOYOLAB_TOPIC_ID_2 = 942
HOYOLAB_TOPIC_ID_HSR = 418333


def hoyolab_image_url(tag: str, index: int, sub: int = 0) -> str:
    return f"https://upload-os-bbs.hoyolab.com/upload/{tag}/{index:03d}-{sub:02d}.webp"


def hoyolab_item(
    *,
    post_id: str,
    title: str,
    images: list[dict[str, Any]] | None = None,
    image_urls: list[str] | None = None,
    created_at: int = 1791849283,
    nickname: str = "HoYoLAB 作者",
    game_id: int = 2,
    view_type: int = 0,
    stat: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """一条 HoYoLAB 列表项：image_list（带尺寸）与 post.images（纯 URL）二选一。"""

    post: dict[str, Any] = {
        "post_id": post_id,
        "subject": title,
        "game_id": game_id,
        "view_type": view_type,
        "created_at": created_at,
        # 列表项 content 与详情同样是 JSON describe（provider 要做兼容解析）
        "content": json.dumps({"describe": f"HoYoLAB 正文 {post_id}", "imgs": []}),
    }
    if image_urls is not None:
        post["images"] = image_urls
    item: dict[str, Any] = {
        "post": post,
        "user": {**HOYOLAB_AUTHOR, "nickname": nickname},
        "stat": stat or {"like_num": 12, "reply_num": 3, "view_num": 456},
        "topics": [{"id": HOYOLAB_TOPIC_ID, "name": "Cosplay"}],
    }
    if images is not None:
        item["image_list"] = images
    return item


def hoyolab_search_payload(
    *, is_last: bool = False, next_offset: int | None = 2
) -> dict[str, Any]:
    """搜索第 1 页：普通帖 + 视频帖（view_type=5）+ 只有纯 URL 图片的帖。"""

    images = [
        {
            "url": hoyolab_image_url("search", 0),
            "width": 2268,
            "height": 3024,
            "format": "WEBP",
        },
        {
            "url": hoyolab_image_url("search", 0, 1),
            "width": 1080,
            "height": 1920,
            "format": "WEBP",
        },
    ]
    url_only = hoyolab_image_url("search", 2)
    items = [
        hoyolab_item(
            post_id=HOYOLAB_POST_ID,
            title="原神 <hoyolab>cosplay</hoyolab> 精选",
            images=images,
            created_at=1791849283,
        ),
        hoyolab_item(
            post_id=HOYOLAB_VIDEO_POST_ID,
            title="原神 cosplay 视频",
            images=[],
            view_type=5,
        ),
        hoyolab_item(
            post_id="47065051",
            title="纯 URL 图片帖",
            image_urls=[url_only, url_only],
            created_at=1791849999,
        ),
    ]
    return {
        "retcode": 0,
        "message": "OK",
        "data": {"list": items, "is_last": is_last, "next_offset": next_offset},
    }


def hoyolab_search_page2_payload() -> dict[str, Any]:
    """搜索第 2 页（到底）：is_last=True、next_offset=None。"""

    images = [{"url": hoyolab_image_url("search", 1), "width": 1200, "height": 1600}]
    return {
        "retcode": 0,
        "message": "OK",
        "data": {
            "list": [
                hoyolab_item(
                    post_id="47065046",
                    title="第二页 cosplay",
                    images=images,
                    created_at=1791850000,
                )
            ],
            "is_last": True,
            "next_offset": None,
        },
    }


def hoyolab_video_only_payload(
    *, is_last: bool = False, next_offset: int | None = 2
) -> dict[str, Any]:
    """整页都是视频帖（用来验证「最多继续翻 3 页」的保护）。"""

    return {
        "retcode": 0,
        "message": "OK",
        "data": {
            "list": [
                hoyolab_item(
                    post_id=HOYOLAB_VIDEO_POST_ID,
                    title="原神 cosplay 视频",
                    images=[],
                    view_type=5,
                )
            ],
            "is_last": is_last,
            "next_offset": next_offset,
        },
    }


def hoyolab_topic_payload(
    *, last_id: str = "topic-next", is_last: bool = True, game_id: int = 2
) -> dict[str, Any]:
    """话题帖：正常帖 + 视频帖 + 另一个游戏的帖子（话题源应过滤掉后两帖）。"""

    images = [
        {"url": hoyolab_image_url("topic", 0), "width": 2268, "height": 3024},
        {"url": hoyolab_image_url("topic", 0, 1), "width": 1500, "height": 2000},
    ]
    other_game = 6 if game_id != 6 else 2
    items = [
        hoyolab_item(
            post_id="47065060",
            title="话题 <hoyolab>cosplay</hoyolab> 帖",
            images=images,
            game_id=game_id,
            created_at=1791860000,
        ),
        hoyolab_item(
            post_id="47065101",
            title="话题视频帖",
            images=[],
            game_id=game_id,
            view_type=5,
        ),
        hoyolab_item(
            post_id="47065061",
            title="其他游戏的帖子",
            images=[
                {"url": hoyolab_image_url("topic", 1), "width": 1000, "height": 1000}
            ],
            game_id=other_game,
        ),
    ]
    return {
        "retcode": 0,
        "message": "OK",
        "data": {"list": items, "is_last": is_last, "last_id": last_id},
    }


def hoyolab_topic_payloads() -> dict[int, dict[str, Any]]:
    """按 topic_id 索引的假话题响应（358 / 942 属原神，418333 属星穹铁道）。"""

    return {
        HOYOLAB_TOPIC_ID: hoyolab_topic_payload(game_id=2),
        HOYOLAB_TOPIC_ID_2: hoyolab_topic_payload(game_id=2),
        HOYOLAB_TOPIC_ID_HSR: hoyolab_topic_payload(game_id=6),
    }


def hoyolab_detail_payload(post_id: str = HOYOLAB_POST_ID) -> dict[str, Any]:
    images = [
        {
            "url": hoyolab_image_url("detail", 0),
            "width": 2268,
            "height": 3024,
            "format": "WEBP",
        },
        {
            "url": hoyolab_image_url("detail", 1),
            "width": 1080,
            "height": 1920,
            "format": "WEBP",
        },
    ]
    return {
        "retcode": 0,
        "message": "OK",
        "data": {
            "post": {
                "post": {
                    "post_id": post_id,
                    "subject": "原神 <hoyolab>cosplay</hoyolab> 详情",
                    "game_id": 2,
                    "view_type": 2,
                    "created_at": 1791849283,
                    "content": json.dumps(
                        {
                            "describe": "详情正文描述",
                            "imgs": [image["url"] for image in images],
                        }
                    ),
                },
                "user": {**HOYOLAB_AUTHOR, "nickname": "Kaguya"},
                "stat": {"like_num": 12, "reply_num": 3, "view_num": 456},
                "image_list": images,
                "game": {"game_id": 2, "game_name": "Genshin Impact"},
                "classification": {"type": 1},
                "topics": [{"id": HOYOLAB_TOPIC_ID, "name": "Cosplay"}],
            }
        },
    }


def hoyolab_video_detail_payload(
    post_id: str = HOYOLAB_VIDEO_POST_ID,
) -> dict[str, Any]:
    """视频帖详情：image_list 为空，但详情照常返回（不 502）。"""

    return {
        "retcode": 0,
        "message": "OK",
        "data": {
            "post": {
                "post": {
                    "post_id": post_id,
                    "subject": "原神 cosplay 视频帖",
                    "game_id": 2,
                    "view_type": 5,
                    "created_at": 1791849283,
                    "content": json.dumps({"describe": "视频帖正文", "imgs": []}),
                },
                "user": {**HOYOLAB_AUTHOR, "nickname": "Kaguya"},
                "stat": {"like_num": 1, "reply_num": 0, "view_num": 2},
                "image_list": [],
                "game": {"game_id": 2, "game_name": "Genshin Impact"},
            }
        },
    }


#: X-Proxy 假数据（帖子 ID / 媒体路径全部固定）
X_PHOTO_TWEET_ID = "212445527935824700"
X_VIDEO_TWEET_ID = "2124455279358248001"
X_SENSITIVE_TWEET_ID = "2124455279358248101"
X_PLAIN_TWEET_ID = "2124455279358248201"
X_NO_COS_TWEET_ID = "2124455279358248301"
X_WUWA_TWEET_ID = "2124455279358248401"
X_BA_TWEET_ID = "2124455279358248501"
X_OTHER_GAME_TWEET_ID = "2124455279358248601"
X_TAG_COS_TWEET_ID = "2124455279358248701"
X_SILVER_COS_TWEET_ID = "2124455279358248801"
X_SILVER_NO_COS_TWEET_ID = "2124455279358248901"
X_MISSING_TWEET_ID = "2124455279358249999"


def x_photo_media(
    tag: str, index: int = 0, *, width: int = 1200, height: int = 1600
) -> dict[str, Any]:
    """X-Proxy 的图片媒体项（src 是相对路径）。"""

    return {
        "type": "photo",
        "src": f"/media/pbs.twimg.com/media/{tag}-{index}?format=jpg&name=large",
        "poster": None,
        "original": f"/media/pbs.twimg.com/media/{tag}-{index}?format=jpg&name=orig",
        "width": width,
        "height": height,
        "durationMs": None,
        "alt": "",
    }


def x_video_media(
    tag: str = "v0",
    *,
    width: int = 720,
    height: int = 1280,
    duration_ms: int | None = 12345,
    with_poster: bool = True,
) -> dict[str, Any]:
    """X-Proxy 的视频媒体项：src 是 mp4 直链、poster 是封面图（都为相对路径）。"""

    return {
        "type": "video",
        "src": f"/media/video.twimg.com/ext_tw_video/{tag}/pu/vid/720x1280/{tag}.mp4",
        "poster": f"/media/pbs.twimg.com/amplify_video_thumb/{tag}.jpg" if with_poster else None,
        "original": f"https://video.twimg.com/ext_tw_video/{tag}/pu/vid/720x1280/{tag}.mp4",
        "width": width,
        "height": height,
        "durationMs": duration_ms,
        "alt": "",
    }


def x_tweet(
    *,
    tweet_id: str,
    text: str,
    screen_name: str = "coser",
    name: str | None = None,
    media: list[dict[str, Any]] | None = None,
    created_at: str = "2026-12-10T16:01:46.000Z",
    sensitive: bool = False,
    stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """一条 X-Proxy 的 Tweet（字段与线上一致）。"""

    return {
        "id": tweet_id,
        "url": f"https://x.com/{screen_name}/status/{tweet_id}",
        "createdAt": created_at,
        "text": text,
        "lang": "ja",
        "author": {
            "name": name if name is not None else f"X 作者 {screen_name}",
            "screenName": screen_name,
            "avatar": f"/media/pbs.twimg.com/profile_images/{screen_name}.jpg",
            "verified": False,
        },
        "stats": stats
        or {
            "replies": 3,
            "reposts": 12,
            "likes": 2150,
            "quotes": 4,
            "bookmarks": 9,
            "views": "64.6K",
        },
        "media": list(media or []),
        "quoted": None,
        "replyTo": None,
        "sensitive": sensitive,
        "pinned": False,
    }


def x_search_payload(
    tweets: list[dict[str, Any]] | None = None,
    *,
    query: str = "",
    product: str = "Top",
    cursor: str | None = None,
) -> dict[str, Any]:
    return {
        "query": query,
        "product": product,
        "tweets": list(tweets or []),
        "cursor": cursor,
        "source": "graphql",
    }


def x_tweet_page(tweet: dict[str, Any]) -> dict[str, Any]:
    return {"tweet": tweet, "replies": []}


def x_search_tweets() -> list[dict[str, Any]]:
    """默认搜索结果：10 条原神 cosplay 图片帖 + 各种应被过滤/分类的帖子。

    - 视频帖（post_type=2）、sensitive 帖、纯文字帖、无 cos 帖都应被跳过；
    - 鸣潮 / 蔚蓝档案 / 其他游戏的 cos 帖不属原神分区；
    - 末尾重复一条 id（同响应内必须去重）。
    """

    tweets = [
        x_tweet(
            tweet_id=f"2124455279358247{i:02d}",
            text=f"Genshin cosplay 原神コス {i} &amp; more\n第二行不参与标题",
            screen_name=f"coser{i}",
            media=[x_photo_media(f"gs{i}", 0), x_photo_media(f"gs{i}", 1)],
        )
        for i in range(10)
    ]
    tweets.extend(
        [
            x_tweet(
                tweet_id=X_VIDEO_TWEET_ID,
                text="原神 cosplay 動画 #原神",
                screen_name="videocoser",
                media=[x_video_media("gv0")],
            ),
            x_tweet(
                tweet_id=X_SENSITIVE_TWEET_ID,
                text="原神 cosplay 敏感内容",
                media=[x_photo_media("sens", 0)],
                sensitive=True,
            ),
            x_tweet(
                tweet_id=X_PLAIN_TWEET_ID,
                text="原神 cosplay 没有配图",
                media=[],
            ),
            x_tweet(
                tweet_id=X_NO_COS_TWEET_ID,
                text="今日はいい天気ですね",
                media=[x_photo_media("nocos", 0)],
            ),
            x_tweet(
                tweet_id=X_WUWA_TWEET_ID,
                text="鳴潮 cosplayer コスプレ",
                media=[x_photo_media("wuwa", 0)],
            ),
            x_tweet(
                tweet_id=X_BA_TWEET_ID,
                text="#BlueArchive cosplay ブルアカ",
                media=[x_photo_media("ba", 0)],
            ),
            x_tweet(
                tweet_id=X_OTHER_GAME_TWEET_ID,
                text="碧蓝航线 cosplay 企业",
                media=[x_photo_media("other", 0)],
            ),
            x_tweet(
                tweet_id=X_TAG_COS_TWEET_ID,
                text="#cos #コスプレ 今日のコーデ",
                media=[x_photo_media("tag", 0)],
            ),
            x_tweet(
                tweet_id=X_SILVER_COS_TWEET_ID,
                text="白银之城 cosplay SilverPalace シルバーパレス",
                media=[x_photo_media("silver", 0)],
            ),
            x_tweet(
                tweet_id=X_SILVER_NO_COS_TWEET_ID,
                text="白银之城 新角色 PV",
                media=[x_photo_media("silver-nocos", 0)],
            ),
            dict(tweets[0]),  # 同一次响应里的重复 id
        ]
    )
    return tweets


def x_tweets_by_id() -> dict[str, dict[str, Any]]:
    return {tweet["id"]: x_tweet_page(tweet) for tweet in x_search_tweets()}


#: 微博假数据主机（PC Ajax 接口在 weibo.com，游客 Cookie 在 visitor.passport.weibo.cn）
WEIBO_HOST = "weibo.com"
WEIBO_VISITOR_HOST = "visitor.passport.weibo.cn"
WEIBO_GUEST_SUB = "_2AkMfakeGUESTSUB"
WEIBO_GUEST_SUBP = "0033WrSXqPxfM72fakeSUBP"
WEIBO_GUEST_COOKIE = f"SUB={WEIBO_GUEST_SUB}; SUBP={WEIBO_GUEST_SUBP}"
#: genvisitor2 的真实响应形状（JSONP 文本）
WEIBO_VISITOR_BODY = (
    "window.visitor_gray_callback && visitor_gray_callback("
    '{"retcode":20000000,"msg":"succ","data":'
    '{"sub":"' + WEIBO_GUEST_SUB + '","subp":"' + WEIBO_GUEST_SUBP + '",'
    '"next":"cross_domain","tid":"01AeGhFake","new_tid":true}});')

#: 默认页里的微博帖子（16 位纯数字 idstr）
WEIBO_PHOTO_IDS = [f"53824890667036{i:02d}" for i in range(10)]
WEIBO_VIDEO_POST_ID = "5382464629637618"
WEIBO_AD_POST_ID = "5382489066703700"
WEIBO_PLAIN_POST_ID = "5382489066703701"
WEIBO_NO_COS_POST_ID = "5382489066703702"
WEIBO_WUWA_POST_ID = "5382489066703703"
WEIBO_RETWEET_POST_ID = "5382489066703704"
WEIBO_OTHER_GAME_POST_ID = "5382489066703705"
WEIBO_TAG_COS_POST_ID = "5382489066703706"
WEIBO_MISSING_POST_ID = "5382489066703999"
WEIBO_VIDEO_COVER = "https://wx3.sinaimg.cn/orj480/wb-video-cover.jpg"


def weibo_pic_info(
    pid: str, *, wx: int = 1, width: int = 1080, height: int = 1920
) -> dict[str, Any]:
    """pic_infos[pid]：与线上 PC 接口一致（largest 是原图，其余是各档规格）。"""

    base = f"https://wx{wx}.sinaimg.cn"
    return {
        "thumbnail": {"url": f"{base}/wap180/{pid}.jpg", "width": 146, "height": 180},
        "bmiddle": {"url": f"{base}/wap360/{pid}.jpg", "width": 360, "height": 640},
        "large": {"url": f"{base}/orj960/{pid}.jpg", "width": width, "height": height},
        "original": {"url": f"{base}/orj1080/{pid}.jpg", "width": width, "height": height},
        "largest": {"url": f"{base}/large/{pid}.jpg", "width": width, "height": height},
        "mw2000": {"url": f"{base}/mw2000/{pid}.jpg", "width": width, "height": height},
    }


def weibo_pics(pids: list[str], **kwargs: Any) -> dict[str, dict[str, Any]]:
    return {pid: weibo_pic_info(pid, **kwargs) for pid in pids}


def weibo_video_page(
    *,
    page_pic: Any = WEIBO_VIDEO_COVER,
    object_id: str = "1034:5382464328106018",
    duration: int = 21,
) -> dict[str, Any]:
    """page_info：video 帖（media_info 直链实测是 http://，provider 必须换成 https://）。"""

    stream = "http://f.video.weibocdn.com/o0/wb-video.mp4?label=mp4_720p"
    return {
        "object_type": "video",
        "type": 11,
        "object_id": object_id,
        "page_pic": page_pic,
        "media_info": {
            "stream_url": stream,
            "stream_url_hd": stream,
            "mp4_hd_url": stream,
            "mp4_sd_url": "http://f.video.weibocdn.com/o0/wb-video-sd.mp4?label=mp4_sd",
            "duration": duration,
            "media_id": "5382464328106018",
        },
    }


def weibo_status(
    *,
    status_id: str,
    text_raw: str,
    screen_name: str = "coser",
    uid: str = "9000000001",
    mblogid: str | None = None,
    pic_ids: list[str] | None = None,
    pic_infos: dict[str, dict[str, Any]] | None = None,
    page_info: dict[str, Any] | None = None,
    retweeted: dict[str, Any] | None = None,
    topic_struct: list[dict[str, Any]] | None = None,
    is_ad: Any = False,
    created_at: str = "Fri Jan 01 10:00:58 +0800 2027",
    text: str = "",
    attitudes: int = 12,
    comments: int = 3,
) -> dict[str, Any]:
    """一条微博 status（字段与线上 PC /ajax/statuses/* 一致）。"""

    status: dict[str, Any] = {
        "id": int(status_id),
        "idstr": status_id,
        "mid": status_id,
        "mblogid": mblogid if mblogid is not None else f"wb{status_id[-7:]}",
        "created_at": created_at,
        "text_raw": text_raw,
        "text": text,
        "user": {
            "id": int(uid),
            "idstr": uid,
            "screen_name": screen_name,
            "avatar_hd": f"https://tvax4.sinaimg.cn/avatar/{uid}_hd.jpg",
            "avatar_large": f"https://tvax4.sinaimg.cn/avatar/{uid}_large.jpg",
            "profile_image_url": f"https://tvax4.sinaimg.cn/avatar/{uid}_50.jpg",
        },
        "pic_ids": list(pic_ids or []),
        "pic_infos": dict(pic_infos or {}),
        "topic_struct": list(topic_struct or []),
        "isAd": is_ad,
        "attitudes_count": attitudes,
        "comments_count": comments,
    }
    if page_info is not None:
        status["page_info"] = page_info
    if retweeted is not None:
        status["retweeted_status"] = retweeted
    return status


def weibo_search_payload(
    statuses: list[dict[str, Any]] | None = None, *, total: int | None = None
) -> dict[str, Any]:
    items = list(statuses or [])
    return {"ok": 1, "statuses": items, "total_number": total if total is not None else len(items)}


def weibo_default_statuses() -> list[dict[str, Any]]:
    """默认搜索页：10 条原神 cos 图帖 + 视频 / 转发帖 + 各种应被跳过或归到别区的帖子。"""

    statuses: list[dict[str, Any]] = []
    for i in range(10):
        pids = [f"wbpic{i}a", f"wbpic{i}b"]
        if i == 0:
            # 3 图，且 pic_infos 的 dict 顺序与 pic_ids 相反：必须按 pic_ids 顺序取图
            pids = ["wbpic0a", "wbpic0b", "wbpic0c"]
            infos = {pid: weibo_pic_info(pid) for pid in reversed(pids)}
        else:
            infos = weibo_pics(pids)
        statuses.append(
            weibo_status(
                status_id=WEIBO_PHOTO_IDS[i],
                text_raw=f"#原神[超话]# 原神 cosplay 原神コス {i}\n第二行不参与标题",
                screen_name=f"coser{i}",
                pic_ids=pids,
                pic_infos=infos,
                topic_struct=[{"topic_title": "原神"}],
                attitudes=100 + i,
                comments=1 + i,
            )
        )
    statuses.extend(
        [
            weibo_status(
                status_id=WEIBO_VIDEO_POST_ID,
                text_raw="原神 cosplay 動画 #原神",
                screen_name="videocoser",
                page_info=weibo_video_page(),
                topic_struct=[{"topic_title": "原神"}],
            ),
            weibo_status(
                status_id=WEIBO_RETWEET_POST_ID,
                text_raw="转发微博",
                screen_name="reposter",
                retweeted=weibo_status(
                    status_id="5382489066703800",
                    text_raw="原神 cosplay 原帖 #原神#",
                    screen_name="original",
                    pic_ids=["wbrt0"],
                    pic_infos=weibo_pics(["wbrt0"]),
                ),
            ),
            weibo_status(
                status_id=WEIBO_AD_POST_ID,
                text_raw="原神 cosplay 广告",
                is_ad=True,
                pic_ids=["wbad"],
                pic_infos=weibo_pics(["wbad"]),
            ),
            weibo_status(
                status_id=WEIBO_PLAIN_POST_ID,
                text_raw="原神 cosplay 没有配图",
            ),
            weibo_status(
                status_id=WEIBO_NO_COS_POST_ID,
                text_raw="今日はいい天気ですね",
                pic_ids=["wbnocos"],
                pic_infos=weibo_pics(["wbnocos"]),
            ),
            weibo_status(
                status_id=WEIBO_WUWA_POST_ID,
                text_raw="鳴潮 cosplayer コスプレ",
                pic_ids=["wbwuwa"],
                pic_infos=weibo_pics(["wbwuwa"]),
            ),
            weibo_status(
                status_id=WEIBO_OTHER_GAME_POST_ID,
                text_raw="碧蓝航线 cosplay 企业",
                pic_ids=["wbother"],
                pic_infos=weibo_pics(["wbother"]),
            ),
            weibo_status(
                status_id=WEIBO_TAG_COS_POST_ID,
                text_raw="#cos #コスプレ 今日のコーデ",
                pic_ids=["wbtagcos"],
                pic_infos=weibo_pics(["wbtagcos"]),
            ),
            dict(statuses[0]),  # 同一次响应里的重复 id
        ]
    )
    return statuses


def weibo_statuses_by_id() -> dict[str, dict[str, Any]]:
    """详情（/ajax/statuses/show）可取的帖子：外层帖 + 转发内层帖。"""

    by_id: dict[str, dict[str, Any]] = {}
    for status in weibo_default_statuses():
        by_id[status["idstr"]] = status
        inner = status.get("retweeted_status")
        if isinstance(inner, dict):
            by_id.setdefault(inner["idstr"], inner)
    return by_id


#: Bilibili 假数据主机（搜索 / 匿名 Cookie 在 api.bilibili.com，专栏详情页在 www.bilibili.com）
BILIBILI_API_HOST = "api.bilibili.com"
BILIBILI_WEB_HOST = "www.bilibili.com"
BILIBILI_B3 = "FAKE-buvid3-3-9f2c"
BILIBILI_B4 = "FAKE-buvid4-4-7a1e"
BILIBILI_GUEST_COOKIE = f"buvid3={BILIBILI_B3}; buvid4={BILIBILI_B4}"
BILIBILI_REFERER = "https://search.bilibili.com/"
#: 默认搜索页里的专栏（cv id 都是 10 位纯数字）
BILIBILI_PHOTO_IDS = [f"90000000{i:02d}" for i in range(10)]
BILIBILI_NON_ARTICLE_ID = "9000000101"
BILIBILI_NO_COS_ID = "9000000102"
BILIBILI_WUWA_ID = "9000000103"
BILIBILI_OTHER_GAME_ID = "9000000104"
BILIBILI_SILVER_ID = "9000000105"
BILIBILI_DEGRADE_ID = "9000000106"
BILIBILI_DETAIL_ONLY_ID = "9000000107"
BILIBILI_NO_IMAGE_ID = "9000000100"
BILIBILI_HSR_ID = "9000000108"
BILIBILI_MISSING_ID = "9000000999"


def bilibili_image_url(
    tag: str, index: int = 0, *, scheme: str = "//", host: int = 0
) -> str:
    """B 站图片地址：搜索封面是 //i0.hdslb.com/...，详情 pic 是 http://i0.hdslb.com/...。"""

    return f"{scheme}i{host}.hdslb.com/bfs/article/{tag}-{index}.jpg"


def bilibili_search_item(
    cv_id: str,
    *,
    title: str,
    desc: str,
    author: str = "bili作者",
    pubdate: int = 1795000000,
    image_urls: list[str] | None = None,
    view: int = 1000,
    like: int = 100,
    reply: int = 5,
    kind: str = "article",
) -> dict[str, Any]:
    """一条专栏搜索结果（字段与线上 search_type=article 一致）。"""

    return {
        "type": kind,
        "id": cv_id,
        "mid": 123456,
        "title": title,
        "desc": desc,
        "author": author,
        "pubdate": pubdate,
        "pub_time": pubdate,
        "image_urls": list(image_urls or []),
        "view": view,
        "like": like,
        "reply": reply,
        "category_id": 1,
        "category_name": "专栏",
        "is_official": False,
        "is_rk1": False,
        "is_fold": False,
        "is_comment": True,
        "template_id": 4,
        "sub_type": 0,
    }


def bilibili_search_payload(
    items: list[dict[str, Any]], *, page: int = 1, num_pages: int = 1
) -> dict[str, Any]:
    return {
        "code": 0,
        "message": "OK",
        "data": {
            "page": page,
            "pagesize": 20,
            "numResults": len(items),
            "numPages": num_pages,
            "result": list(items),
        },
    }


def bilibili_paragraph_text(text: str) -> dict[str, Any]:
    """MODULE_TYPE_CONTENT 的文本段（para_type=1，text.nodes[].word.words）。"""

    return {
        "para_type": 1,
        "text": {
            "nodes": [
                {"type": "TEXT_NODE_TYPE_WORD", "word": {"words": text, "style": {}}}
            ]
        },
    }


def bilibili_paragraph_images(pics: list[dict[str, Any]]) -> dict[str, Any]:
    """MODULE_TYPE_CONTENT 的图片段（para_type=2，pic.pics[]）。"""

    return {"para_type": 2, "pic": {"pics": list(pics)}}


def bilibili_opus_detail(
    cv_id: str,
    *,
    opus_id: str = "1000000000000000001",
    title: str = "专栏标题",
    author: str = "bili作者",
    pub_ts: int = 1796000000,
    paragraphs: list[dict[str, Any]] | None = None,
    topics: list[str] | None = None,
    cover: list[dict[str, Any]] | None = None,
    like: int = 12,
    comment: int = 3,
) -> dict[str, Any]:
    """opus 详情对象（与 opus/detail 的 data.item 同构，也是页面 __INITIAL_STATE__.detail）。"""

    modules: list[dict[str, Any]] = [
        {"module_type": "MODULE_TYPE_TITLE", "module_title": {"text": title}},
        {
            "module_type": "MODULE_TYPE_AUTHOR",
            "module_author": {
                "name": author,
                "mid": 123456,
                "face": "https://i0.hdslb.com/bfs/face/author.jpg",
                "pub_ts": str(pub_ts),
                "pub_time": "2027-01-01 10:00:00",
            },
        },
        {
            "module_type": "MODULE_TYPE_STAT",
            "module_stat": {
                "like": {"count": like},
                "comment": {"count": comment},
                "favorite": {"count": 1},
                "coin": {"count": 0},
                "forward": {"count": 0},
            },
        },
    ]
    if cover:
        modules.append(
            {
                "module_type": "MODULE_TYPE_TOP",
                "module_top": {"display": {"album": {"pics": list(cover)}}},
            }
        )
    if topics:
        modules.append(
            {
                "module_type": "MODULE_TYPE_TOPIC",
                "module_topic": {"topics": [{"name": name} for name in topics]},
            }
        )
    modules.append(
        {
            "module_type": "MODULE_TYPE_CONTENT",
            "module_content": {"paragraphs": list(paragraphs or [])},
        }
    )
    return {
        "id_str": opus_id,
        "type": "DYNAMIC_TYPE_WORD",
        "basic": {
            "comment_id_str": str(1000 + int(cv_id[-4:])),
            "rid_str": cv_id,
            "uid": 123456,
            "title": f"{title} - 哔哩哔哩",
        },
        "modules": modules,
    }


def bilibili_state_page(detail: dict[str, Any] | None = None, *, extra: str = "") -> str:
    """专栏详情页 HTML：内嵌 window.__INITIAL_STATE__={...};（detail 为 None 时是没有 detail 的壳）。"""

    state: dict[str, Any] = {"detail": detail} if detail is not None else {"readInfo": {"id": 0}}
    return (
        "<!DOCTYPE html><html><head><title>专栏</title></head><body>"
        + extra
        + "<script>window.__INITIAL_STATE__="
        + json.dumps(state, ensure_ascii=False)
        + ";</script></body></html>"
    )


def bilibili_default_items() -> list[dict[str, Any]]:
    """默认搜索页（20 条）：10 条原神 cos 图帖 + 各类应被跳过 / 归到别区的条目。"""

    items: list[dict[str, Any]] = []
    for i in range(10):
        items.append(
            bilibili_search_item(
                BILIBILI_PHOTO_IDS[i],
                title=f'<em class="keyword">原神</em> cosplay 原神コス {i}',
                desc=f"#原神# 原神 cosplay 摘要 {i}",
                author=f"coser{i}",
                pubdate=1795000000 + i,
                image_urls=[bilibili_image_url(f"gs{i}", 0)],
                view=1000 + i,
                like=100 + i,
                reply=10 + i,
            )
        )
    items.extend(
        [
            bilibili_search_item(
                BILIBILI_NON_ARTICLE_ID,
                title="原神 cosplay 视频投稿",
                desc="#原神# 视频",
                kind="video",
                image_urls=[bilibili_image_url("video", 0)],
            ),
            bilibili_search_item(
                BILIBILI_NO_COS_ID,
                title="今日はいい天気ですね",
                desc="日常随笔专栏，没有相关关键词",
                image_urls=[bilibili_image_url("nocos", 0)],
            ),
            bilibili_search_item(
                BILIBILI_WUWA_ID,
                title="鳴潮 cosplayer コスプレ",
                desc="#鸣潮# 鳴潮 cosplay",
                author="wuwa-coser",
                image_urls=[bilibili_image_url("wuwa", 0)],
            ),
            bilibili_search_item(
                BILIBILI_OTHER_GAME_ID,
                title="碧蓝航线 cosplay 企业",
                desc="碧蓝航线 cosplay",
                image_urls=[bilibili_image_url("other", 0)],
            ),
            bilibili_search_item(
                BILIBILI_SILVER_ID,
                title="白银之城 cosplay SilverPalace",
                desc="#白银之城# cosplay",
                image_urls=[bilibili_image_url("silver", 0)],
            ),
            bilibili_search_item(
                BILIBILI_DEGRADE_ID,
                title="原神 cosplay 详情缺失帖",
                desc="#原神# 原神 cosplay 摘要（详情页 404）",
                author="degrade",
                pubdate=1795100000,
                image_urls=[bilibili_image_url("degrade", 0)],
            ),
            bilibili_search_item(
                BILIBILI_DETAIL_ONLY_ID,
                title="原神 cosplay 详情补图帖",
                desc="#原神# 原神 cosplay 摘要（搜索无封面）",
                author="detail-only",
                pubdate=1795200000,
                image_urls=[],
            ),
            bilibili_search_item(
                BILIBILI_NO_IMAGE_ID,
                title="原神 cosplay 无图帖",
                desc="#原神# 原神 cosplay 无图",
                image_urls=[],
            ),
            bilibili_search_item(
                BILIBILI_HSR_ID,
                title="星穹铁道 cosplay 星铁",
                desc="#星穹铁道# cosplay",
                image_urls=[bilibili_image_url("hsr", 0)],
            ),
            dict(items[0]),  # 同一次响应里的重复 id
        ]
    )
    return items


def bilibili_default_pages() -> dict[str, str]:
    """cv id -> 专栏详情页 HTML（10 条原神帖 + 详情补图帖 + 无图帖有详情，其余 404）。"""

    pages: dict[str, str] = {}
    for i in range(10):
        detail = bilibili_opus_detail(
            BILIBILI_PHOTO_IDS[i],
            opus_id=f"10000000000000{i:05d}",
            title=f"原神 cosplay 原神コス {i}",
            author=f"coser{i}",
            pub_ts=1796000000 + i,
            topics=["原神", "cos正片"],
            cover=[
                {
                    "url": bilibili_image_url(f"gs{i}", 9, scheme="http://"),
                    "width": 1080,
                    "height": 1920,
                }
            ],
            paragraphs=[
                bilibili_paragraph_text(f"原神 cosplay 正文 {i}"),
                bilibili_paragraph_images(
                    [
                        {
                            "url": bilibili_image_url(f"detail{i}", 0, scheme="http://"),
                            "width": 1080,
                            "height": 1920,
                        },
                        {
                            "url": bilibili_image_url(f"detail{i}", 1, scheme="//", host=1),
                            "width": 1080,
                            "height": 1920,
                        },
                    ]
                ),
                bilibili_paragraph_text(f"第二段正文 {i}"),
            ],
            like=100 + i,
            comment=10 + i,
        )
        pages[BILIBILI_PHOTO_IDS[i]] = bilibili_state_page(detail)
    pages[BILIBILI_DETAIL_ONLY_ID] = bilibili_state_page(
        bilibili_opus_detail(
            BILIBILI_DETAIL_ONLY_ID,
            opus_id="1000000000000090001",
            title="原神 cosplay 详情补图帖",
            author="detail-only",
            pub_ts=1795200000,
            paragraphs=[
                bilibili_paragraph_text("原神 cosplay 详情补图帖正文"),
                bilibili_paragraph_images(
                    [
                        {
                            "url": bilibili_image_url("detail-only", 0, scheme="http://"),
                            "width": 1080,
                            "height": 1920,
                        }
                    ]
                ),
            ],
        )
    )
    pages[BILIBILI_NO_IMAGE_ID] = bilibili_state_page(
        bilibili_opus_detail(
            BILIBILI_NO_IMAGE_ID,
            opus_id="1000000000000090002",
            title="原神 cosplay 无图帖",
            author="noimage",
            pub_ts=1795300000,
            paragraphs=[bilibili_paragraph_text("原神 cosplay 无图帖正文")],
        )
    )
    return pages


@dataclass
class FakeUpstream:
    """可编程的假上游：各 provider 的上游接口 + 图片 CDN。"""

    #: 米游社
    miyoushe_list: dict[str, Any] = field(default_factory=miyoushe_list_payload)
    miyoushe_search: dict[str, Any] = field(default_factory=miyoushe_search_payload)
    #: 米游社搜索翻页：按 last_id 命中的响应优先（空串 = 首页）
    miyoushe_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    miyoushe_detail: dict[str, Any] | None = field(default_factory=miyoushe_detail_payload)
    miyoushe_status: int = 200
    miyoushe_retcode: int = 0
    #: 森空岛
    skland_feed: dict[str, Any] = field(default_factory=skland_feed_payload)
    skland_search: dict[str, Any] = field(default_factory=skland_search_payload)
    #: 搜索翻页：按 pageToken 命中的响应优先
    skland_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    skland_item: dict[str, Any] | None = field(default_factory=skland_item_payload)
    skland_unauthorized_once: bool = False
    skland_token_status: int = 200
    #: 库街区
    kuro_list: dict[str, Any] = field(default_factory=kuro_list_payload)
    kuro_search: dict[str, Any] = field(default_factory=kuro_search_payload)
    #: 搜索翻页：按 pageIndex 命中的响应优先
    kuro_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    kuro_detail: dict[str, Any] | None = field(default_factory=kuro_detail_payload)
    kuro_retry_once: bool = False
    #: 库街区视频：refreshPlayCode 的 playAuth 与失败注入
    kuro_play_auth: str | None = None
    kuro_play_auth_status: int = 200
    kuro_play_auth_code: int = 200
    #: 阿里云 VOD：ok / error（错误码）/ empty（空列表）/ http（非 200）
    vod_mode: str = "ok"
    vod_http_status: int = 200
    #: HoYoLAB：搜索首页 / 第 2 页起、按 topic_id 索引的话题响应、详情
    hoyolab_search: dict[str, Any] = field(default_factory=hoyolab_search_payload)
    hoyolab_search_next: dict[str, Any] = field(
        default_factory=hoyolab_search_page2_payload
    )
    hoyolab_topics: dict[int, dict[str, Any]] = field(
        default_factory=hoyolab_topic_payloads
    )
    hoyolab_detail: dict[str, Any] | None = field(default_factory=hoyolab_detail_payload)
    hoyolab_status: int = 200
    hoyolab_retcode: int = 0
    #: X-Proxy（x provider）：默认页 tweets / 按 query 或上游 cursor 定制的响应 / 详情 / 错误注入
    x_search: list[dict[str, Any]] = field(default_factory=x_search_tweets)
    x_search_by_query: dict[str, dict[str, Any]] = field(default_factory=dict)
    x_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    x_details: dict[str, dict[str, Any]] = field(default_factory=x_tweets_by_id)
    x_cursor: str | None = None
    x_status: int = 200
    x_bad_json: bool = False
    #: 微博（weibo provider）：默认搜索页 / 按「q|page」定制的页 / 详情 / 游客 Cookie / 错误注入
    weibo_search: dict[str, Any] = field(
        default_factory=lambda: weibo_search_payload(weibo_default_statuses())
    )
    weibo_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    weibo_statuses: dict[str, dict[str, Any]] = field(default_factory=weibo_statuses_by_id)
    weibo_status: int = 200
    weibo_bad_json: bool = False
    #: 所有微博接口都返回 ok=-100（游客 Cookie 永远失效）
    weibo_expired: bool = False
    #: 只有第一次调用返回 ok=-100（验证重铸 Cookie 后重试一次）
    weibo_expired_once: bool = False
    weibo_visitor_status: int = 200
    weibo_visitor_body: str | None = None
    #: Bilibili（bilibili provider）：搜索页 / 按「keyword|page」定制的页 / 专栏详情页 / 匿名 Cookie / 错误注入
    bilibili_search: dict[str, Any] = field(
        default_factory=lambda: bilibili_search_payload(bilibili_default_items())
    )
    bilibili_search_pages: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: cv id -> 专栏详情页 HTML（/read/cv<id>/ 直接 200）
    bilibili_pages: dict[str, str] = field(default_factory=bilibili_default_pages)
    #: cv id -> opus id（/read/cv<id>/ 302 到 /opus/<opus_id>）
    bilibili_redirects: dict[str, str] = field(default_factory=dict)
    #: opus id -> 专栏页 HTML（无 detail 的跳转壳）
    bilibili_opus_pages: dict[str, str] = field(default_factory=dict)
    #: opus id -> opus/detail API 响应
    bilibili_opus_details: dict[str, dict[str, Any]] = field(default_factory=dict)
    bilibili_viewinfo: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: 作者名片（mid -> x/web-interface/card 的完整响应）；空 = 上游没配这张名片
    bilibili_cards: dict[str, dict[str, Any]] = field(default_factory=dict)
    bilibili_status: int = 200
    bilibili_bad_json: bool = False
    #: 搜索响应的 code（-352 / -509 / -412 是风控）
    bilibili_code: int = 0
    #: 只有第一次搜索返回该 code（验证重铸 Cookie 后重试一次）
    bilibili_code_once: int = 0
    #: finger/spi（匿名 Cookie）的 HTTP 状态
    bilibili_finger_status: int = 200
    #: 图片 CDN
    image_bytes: bytes = IMAGE_BYTES
    image_status: int = 200
    image_content_type: str = "image/jpeg"
    image_content_length: str | None = None
    image_redirect: bool = False
    image_delay: float = 0.0
    #: 通用延迟（列表接口，用于单飞测试）
    feed_delay: float = 0.0
    #: 观测
    requests: list[httpx.Request] = field(default_factory=list)
    skland_token_calls: int = 0
    image_requests: list[httpx.Request] = field(default_factory=list)
    miyoushe_requests: list[httpx.Request] = field(default_factory=list)
    skland_requests: list[httpx.Request] = field(default_factory=list)
    kuro_requests: list[httpx.Request] = field(default_factory=list)
    hoyolab_requests: list[httpx.Request] = field(default_factory=list)
    vod_requests: list[httpx.Request] = field(default_factory=list)
    vod_signatures: list[bool] = field(default_factory=list)
    x_requests: list[httpx.Request] = field(default_factory=list)
    weibo_requests: list[httpx.Request] = field(default_factory=list)
    weibo_visitor_requests: list[httpx.Request] = field(default_factory=list)
    bilibili_requests: list[httpx.Request] = field(default_factory=list)
    bilibili_web_requests: list[httpx.Request] = field(default_factory=list)
    bilibili_finger_requests: list[httpx.Request] = field(default_factory=list)
    bilibili_card_requests: list[httpx.Request] = field(default_factory=list)
    _skland_denied: bool = False
    _kuro_denied: bool = False
    _weibo_denied: bool = False
    _bilibili_denied: bool = False

    @property
    def vod_signature_ok(self) -> bool | None:
        """最近一次 VOD 请求的签名是否通过独立复算校验。"""

        return self.vod_signatures[-1] if self.vod_signatures else None

    def reset(self) -> None:
        self.__init__()  # type: ignore[misc]

    # ---- MockTransport handler -----------------------------------------
    async def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        host = request.url.host or ""
        if host == MIYOUSHE_HOST:
            return await self._miyoushe(request)
        if host == SKLAND_HOST:
            return await self._skland(request)
        if host == KURO_HOST:
            return await self._kuro(request)
        if host == HOYOLAB_HOST:
            return await self._hoyolab(request)
        if host == X_PROXY_HOST:
            return await self._x(request)
        if host == WEIBO_HOST:
            return await self._weibo(request)
        if host == WEIBO_VISITOR_HOST:
            return await self._weibo_visitor(request)
        if host == BILIBILI_API_HOST:
            return await self._bilibili(request)
        if host == BILIBILI_WEB_HOST:
            return await self._bilibili_web(request)
        if host == VOD_HOST:
            return await self._vod(request)
        return await self._image(request)

    async def _miyoushe(self, request: httpx.Request) -> httpx.Response:
        self.miyoushe_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path.rsplit("/", 1)[-1]
        if self.miyoushe_status != 200:
            return httpx.Response(self.miyoushe_status, text="upstream failure")
        if path == "forumGoodPostFullList":
            return httpx.Response(404, text="not found")
        if self.miyoushe_retcode != 0:
            return httpx.Response(
                200, json={"retcode": self.miyoushe_retcode, "message": "boom", "data": {}}
            )
        if path == "getPostFull":
            if self.miyoushe_detail is None:
                return httpx.Response(
                    200,
                    json={"retcode": 1102, "message": "post not exist", "data": None},
                )
            return httpx.Response(200, json=self.miyoushe_detail)
        if path == "searchPosts":
            last_id = request.url.params.get("last_id") or ""
            return httpx.Response(
                200, json=self.miyoushe_search_pages.get(last_id, self.miyoushe_search)
            )
        return httpx.Response(200, json=self.miyoushe_list)

    async def _skland(self, request: httpx.Request) -> httpx.Response:
        self.skland_requests.append(request)
        path = request.url.path
        if path == "/web/v1/auth/refresh":
            self.skland_token_calls += 1
            if self.skland_token_status != 200:
                return httpx.Response(self.skland_token_status, text="token failure")
            return httpx.Response(200, json={"code": 0, "data": {"token": SKLAND_TOKEN}})
        if self.skland_unauthorized_once and not self._skland_denied:
            self._skland_denied = True
            return httpx.Response(401, json={"code": 10000, "message": "请求异常"})
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        if path == "/web/v2/home/index":
            return httpx.Response(200, json=self.skland_feed)
        if path == "/web/v2/search/item":
            token = request.url.params.get("pageToken") or ""
            return httpx.Response(
                200, json=self.skland_search_pages.get(token, self.skland_search)
            )
        if path == "/web/v2/item":
            if self.skland_item is None:
                return httpx.Response(400, json={"code": 1019, "message": "内容找不到了"})
            return httpx.Response(200, json=self.skland_item)
        return httpx.Response(404, json={"code": 1019, "message": "内容找不到了"})

    async def _kuro(self, request: httpx.Request) -> httpx.Response:
        self.kuro_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path
        if self.kuro_retry_once and not self._kuro_denied:
            self._kuro_denied = True
            return httpx.Response(200, json={"code": 220, "message": "访问令牌不能为空"})
        if path == "/forum/video/refreshPlayCode":
            return self._kuro_play_auth()
        if path == "/forum/list":
            return httpx.Response(200, json=self.kuro_list)
        if path == "/forum/search/v2/post":
            page_index = _form_int(request, "pageIndex", default=1)
            payload = self.kuro_search_pages.get(str(page_index), self.kuro_search)
            return httpx.Response(200, json=payload)
        if path == "/forum/getPostDetail":
            if self.kuro_detail is None:
                return httpx.Response(200, json={"code": 10000, "msg": "参数错误"})
            return httpx.Response(200, json=self.kuro_detail)
        return httpx.Response(404, json={"code": 10000})

    def _kuro_play_auth(self) -> httpx.Response:
        if self.kuro_play_auth_status != 200:
            return httpx.Response(self.kuro_play_auth_status, text="playAuth failure")
        if self.kuro_play_auth_code != 200:
            return httpx.Response(
                200, json={"code": self.kuro_play_auth_code, "msg": "取播放凭证失败"}
            )
        auth = self.kuro_play_auth if self.kuro_play_auth is not None else kuro_play_auth()
        return httpx.Response(200, json={"code": 200, "data": {"playAuth": auth}})

    async def _hoyolab(self, request: httpx.Request) -> httpx.Response:
        self.hoyolab_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        if self.hoyolab_status != 200:
            return httpx.Response(self.hoyolab_status, text="upstream failure")
        if self.hoyolab_retcode != 0:
            return httpx.Response(
                200,
                json={"retcode": self.hoyolab_retcode, "message": "boom", "data": None},
            )
        path = request.url.path
        if path == "/community/post/wapi/getPostFull":
            if self.hoyolab_detail is None:
                return httpx.Response(
                    200, json={"retcode": 0, "message": "OK", "data": {}}
                )
            return httpx.Response(200, json=self.hoyolab_detail)
        if path == "/community/painter/wapi/topic/post/new":
            topic_id = _int_param(request, "topic_id")
            payload = self.hoyolab_topics.get(topic_id)
            if payload is None:
                payload = {
                    "retcode": 0,
                    "message": "OK",
                    "data": {"list": [], "is_last": True, "last_id": "0"},
                }
            return httpx.Response(200, json=payload)
        if path == "/community/search/wapi/search/post":
            page_num = _int_param(request, "page_num", default=1)
            payload = self.hoyolab_search if page_num == 1 else self.hoyolab_search_next
            return httpx.Response(200, json=payload)
        return httpx.Response(404, json={"retcode": 404, "message": "not found"})

    async def _x(self, request: httpx.Request) -> httpx.Response:
        self.x_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        if self.x_status != 200:
            return httpx.Response(self.x_status, text="x-proxy failure")
        if self.x_bad_json:
            return httpx.Response(200, text="<html>not json</html>")
        path = request.url.path
        if path == "/api/search":
            params = request.url.params
            query = params.get("q", "")
            cursor = params.get("cursor") or ""
            payload = self.x_search_pages.get(cursor) if cursor else None
            if payload is None:
                payload = self.x_search_by_query.get(query)
            if payload is None:
                payload = x_search_payload(
                    self.x_search,
                    query=query,
                    product="Top" if params.get("f") == "top" else "Latest",
                    cursor=self.x_cursor,
                )
            return httpx.Response(200, json=payload)
        if path.startswith("/api/tweet/"):
            tweet_id = path.rsplit("/", 1)[-1]
            page = self.x_details.get(tweet_id)
            if page is None:
                return httpx.Response(404, text="not found")
            return httpx.Response(200, json=page)
        return httpx.Response(404, text="not found")

    async def _weibo(self, request: httpx.Request) -> httpx.Response:
        self.weibo_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        if self.weibo_status != 200:
            return httpx.Response(self.weibo_status, text="weibo failure")
        if self.weibo_bad_json:
            return httpx.Response(200, text="<html>not json</html>")
        if self.weibo_expired or (self.weibo_expired_once and not self._weibo_denied):
            self._weibo_denied = True
            return httpx.Response(
                200, json={"ok": -100, "url": "https://weibo.com/login.php?url=x"}
            )
        path = request.url.path
        if path == "/ajax/statuses/search":
            params = request.url.params
            key = f"{params.get('q', '')}|{params.get('page', '1')}"
            return httpx.Response(200, json=self.weibo_search_pages.get(key, self.weibo_search))
        if path == "/ajax/statuses/show":
            status = self.weibo_statuses.get(request.url.params.get("id", ""))
            if status is None:
                return httpx.Response(
                    200, json={"ok": 0, "message": "该微博不存在", "error_code": 20101}
                )
            return httpx.Response(200, json={"ok": 1, **status})
        return httpx.Response(404, text="not found")

    async def _weibo_visitor(self, request: httpx.Request) -> httpx.Response:
        """genvisitor2：铸造匿名游客 SUB/SUBP（响应是 JSONP 文本）。"""

        self.weibo_visitor_requests.append(request)
        if self.weibo_visitor_status != 200:
            return httpx.Response(self.weibo_visitor_status, text="visitor failure")
        return httpx.Response(
            200,
            text=self.weibo_visitor_body or WEIBO_VISITOR_BODY,
            headers={"content-type": "text/javascript; charset=utf-8"},
        )

    async def _vod(self, request: httpx.Request) -> httpx.Response:
        self.vod_requests.append(request)
        params = dict(request.url.params)
        actual = params.pop("Signature", "")
        self.vod_signatures.append(actual == vod_signature(params))
        if self.vod_http_status != 200:
            return httpx.Response(self.vod_http_status, text="vod failure")
        if not self.vod_signatures[-1]:
            return httpx.Response(
                400, json={"Code": "SignatureDoesNotMatch", "Message": "bad signature"}
            )
        if self.vod_mode == "hls_only":
            # 真机行为：没有 mp4 时 Aliyun 直接 404；hls 才有 PlayInfoList
            if params.get("Formats") == "mp4":
                return httpx.Response(
                    404, json={"Code": "InvalidVideo.NotFound", "Message": "no mp4"}
                )
            return httpx.Response(200, json=vod_play_payload_hls_only())
        if self.vod_mode == "error":
            return httpx.Response(
                200,
                json={
                    "Code": "InvalidSecurityToken.Expired",
                    "Message": "The security token you provided has expired.",
                    "RequestId": "fake-vod-request",
                },
            )
        if self.vod_mode == "empty":
            return httpx.Response(
                200,
                json={"RequestId": "fake-vod-request", "PlayInfoList": {"PlayInfo": []}},
            )
        return httpx.Response(200, json=vod_play_payload())

    async def _bilibili(self, request: httpx.Request) -> httpx.Response:
        """api.bilibili.com：匿名 Cookie（finger/spi）、专栏搜索、opus/detail 兜底。"""

        self.bilibili_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path
        if path == "/x/frontend/finger/spi":
            self.bilibili_finger_requests.append(request)
            if self.bilibili_finger_status != 200:
                return httpx.Response(self.bilibili_finger_status, text="finger failure")
            return httpx.Response(
                200,
                json={"code": 0, "message": "0", "data": {"b_3": BILIBILI_B3, "b_4": BILIBILI_B4}},
            )
        if path == "/x/web-interface/search/type":
            if self.bilibili_status != 200:
                return httpx.Response(self.bilibili_status, text="bilibili failure")
            if self.bilibili_bad_json:
                return httpx.Response(200, text="<html>not json</html>")
            if self.bilibili_code_once and not self._bilibili_denied:
                self._bilibili_denied = True
                return httpx.Response(
                    200,
                    json={"code": self.bilibili_code_once, "message": "风控", "data": None},
                )
            if self.bilibili_code != 0:
                return httpx.Response(
                    200,
                    json={"code": self.bilibili_code, "message": "风控", "data": None},
                )
            params = request.url.params
            key = f"{params.get('keyword', '')}|{params.get('page', '1')}"
            return httpx.Response(
                200, json=self.bilibili_search_pages.get(key, self.bilibili_search)
            )
        if path == "/x/polymer/web-dynamic/v1/opus/detail":
            payload = self.bilibili_opus_details.get(request.url.params.get("id", ""))
            if payload is None:
                return httpx.Response(
                    200, json={"code": -404, "message": "啥都木有", "data": None}
                )
            return httpx.Response(200, json=payload)
        if path == "/x/article/viewinfo":
            payload = self.bilibili_viewinfo.get(request.url.params.get("id", ""))
            if payload is None:
                return httpx.Response(
                    200, json={"code": 62002, "message": "稿件不可见", "data": None}
                )
            return httpx.Response(200, json=payload)
        if path == "/x/web-interface/card":
            self.bilibili_card_requests.append(request)
            payload = self.bilibili_cards.get(request.url.params.get("mid", ""))
            if payload is None:
                return httpx.Response(
                    200, json={"code": -404, "message": "啥都木有", "data": None}
                )
            return httpx.Response(200, json=payload)
        return httpx.Response(404, text="not found")

    async def _bilibili_web(self, request: httpx.Request) -> httpx.Response:
        """www.bilibili.com：专栏详情页 /read/cv<id>/（200 HTML 或 302 到 /opus/<opus_id>）。"""

        self.bilibili_web_requests.append(request)
        if self.feed_delay:
            await asyncio.sleep(self.feed_delay)
        path = request.url.path
        match = re.fullmatch(r"/read/cv([0-9]+)/?", path)
        if match is not None:
            cv_id = match.group(1)
            opus_id = self.bilibili_redirects.get(cv_id)
            if opus_id:
                return httpx.Response(
                    302,
                    headers={
                        "location": f"https://{BILIBILI_WEB_HOST}/opus/{opus_id}?from=search"
                    },
                )
            page = self.bilibili_pages.get(cv_id)
            if page is None:
                return httpx.Response(404, text="not found")
            return httpx.Response(
                200, text=page, headers={"content-type": "text/html; charset=utf-8"}
            )
        match = re.fullmatch(r"/opus/([0-9]+)", path)
        if match is not None:
            page = self.bilibili_opus_pages.get(match.group(1))
            if page is None:
                return httpx.Response(404, text="not found")
            return httpx.Response(
                200, text=page, headers={"content-type": "text/html; charset=utf-8"}
            )
        return httpx.Response(404, text="not found")


    async def _image(self, request: httpx.Request) -> httpx.Response:
        self.image_requests.append(request)
        if self.image_delay:
            await asyncio.sleep(self.image_delay)
        if self.image_redirect:
            return httpx.Response(
                302, headers={"location": "https://127.0.0.1/internal.jpg"}
            )
        if self.image_status != 200:
            return httpx.Response(self.image_status, content=b"image boom")
        headers = {"content-type": self.image_content_type}
        if self.image_content_length is not None:
            headers["content-length"] = self.image_content_length
        return httpx.Response(200, content=self.image_bytes, headers=headers)


def _int_param(request: httpx.Request, name: str, default: int = 0) -> int:
    try:
        return int(request.url.params.get(name, default))
    except (TypeError, ValueError):
        return default


def _form_int(request: httpx.Request, name: str, default: int = 1) -> int:
    """读取 x-www-form-urlencoded 表单里的整数字段（库街区的 POST 表单）。"""

    try:
        values = parse_qs(request.content.decode()).get(name)
    except (UnicodeDecodeError, AttributeError):
        return default
    if not values:
        return default
    try:
        return int(values[0])
    except (TypeError, ValueError):
        return default


@dataclass
class ApiBundle:
    """一个用例的隔离环境。"""

    client: httpx.AsyncClient
    app: Any
    settings: Settings
    upstream: FakeUpstream
    tmp_path: Path

    @property
    def ctx(self) -> AppContext:
        return self.app.state.ctx


BASE_SETTINGS: dict[str, Any] = {
    "proxy": "",
    # X provider 的 X-Proxy 基地址（测试里所有出站都走 MockTransport，不会联网）
    "x_proxy_base": X_PROXY_BASE,
    "timeout": 5.0,
    "concurrency": 4,
    "feed_ttl": 600,
    "post_ttl": 1800,
    "meta_ttl": 600,
    # 测试默认给足配额，避免用例之间互相触发限流
    "rate_limit_capacity": 10000,
    "rate_limit_refill_per_sec": 10000.0,
}


def make_settings(base_dir: Path, **overrides: Any) -> Settings:
    kwargs = dict(BASE_SETTINGS)
    kwargs.update(overrides)
    return Settings(base_dir=base_dir, **kwargs)


async def build_bundle(
    tmp_path: Path, upstream: FakeUpstream, **overrides: Any
) -> tuple[ApiBundle, Callable[[], Any]]:
    settings = make_settings(tmp_path, **overrides)
    app = create_app(settings, transport=httpx.MockTransport(upstream.handler))
    await app.state.ctx.ensure_ready()
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    )
    bundle = ApiBundle(
        client=client, app=app, settings=settings, upstream=upstream, tmp_path=tmp_path
    )

    async def cleanup() -> None:
        await client.aclose()
        await app.state.ctx.stop()

    return bundle, cleanup


@pytest.fixture
def fake_upstream() -> FakeUpstream:
    return FakeUpstream()


@pytest_asyncio.fixture
async def api(tmp_path: Path, fake_upstream: FakeUpstream):
    bundle, cleanup = await build_bundle(tmp_path, fake_upstream)
    try:
        yield bundle
    finally:
        await cleanup()


@pytest_asyncio.fixture
async def api_factory(tmp_path: Path, fake_upstream: FakeUpstream):
    """按需构造多个隔离应用（可覆盖任意 Settings 字段）。"""

    cleanups: list[Callable[[], Any]] = []

    async def _make(**overrides: Any) -> ApiBundle:
        base = tmp_path / f"env{len(cleanups)}"
        bundle, cleanup = await build_bundle(base, fake_upstream, **overrides)
        cleanups.append(cleanup)
        return bundle

    try:
        yield _make
    finally:
        for cleanup in cleanups:
            await cleanup()
