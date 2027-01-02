"""领域常量：应用信息、缓存 TTL、分页上限与图片域名白名单（契约 §5 §6）。"""

from __future__ import annotations

from typing import Final

#: 二步筛选关键词上限：归一化去重后最多 20 个、每个不超过 64 字符
MAX_KEYWORDS: Final[int] = 20
MAX_KEYWORD_LENGTH: Final[int] = 64

#: feed 搜索关键词（keyword）最大长度：trim 后不超过 100 字符
MAX_SEARCH_KEYWORD_LENGTH: Final[int] = 100

#: 帖子 ID 规则（契约 §4.4）：纯 ASCII 数字或森空岛安全字符
NUMERIC_POST_ID_PROVIDERS: Final[frozenset[str]] = frozenset(
    {"miyoushe", "kuro", "hoyolab", "weibo", "bilibili", "x"}
)

#: 应用展示名（/api/meta 的 app 字段）
APP_NAME: Final[str] = "Cos 画廊"

#: API 语义版本（X-API-Version 响应头与 /api/meta 的 api_version 字段）
API_VERSION: Final[str] = "1"

#: /api/feed 允许的最大图片张数（count 参数上限）
MAX_COUNT: Final[int] = 500

#: 图片代理地址最大长度（SSRF 加固）
MAX_URL_LENGTH: Final[int] = 2048

#: 翻页游标最大长度（防御异常超长参数；X 的 GraphQL cursor 实测 428 字符，
#: 复合游标 "{queryPoolIndex}|{X cursor}" 会更长，所以留到 2048）
MAX_CURSOR_LENGTH: Final[int] = 2048

#: /api/download 单文件体积上限：20 MB
DOWNLOAD_MAX_BYTES: Final[int] = 20 * 1024 * 1024

#: 帖子 ID 最大长度
MAX_POST_ID_LENGTH: Final[int] = 64

#: 图片域名白名单（按 provider 分组，契约 §6）：
#: provider -> (完整主机名, 域名后缀)
IMAGE_WHITELIST: Final[dict[str, tuple[frozenset[str], tuple[str, ...]]]] = {
    "miyoushe": (
        frozenset({"upload-bbs.miyoushe.com", "upload-bbs.mihoyo.com"}),
        (".miyoushe.com", ".mihoyo.com"),
    ),
    "skland": (
        frozenset({"bbs.hycdn.cn", "assets.skland.com"}),
        (".hycdn.cn",),
    ),
    "kuro": (
        frozenset({"prod-alicdn-community.kurobbs.com"}),
        (".kurobbs.com",),
    ),
    "qq": (
        # 发帖人头像（poster.icon.iconUrl —— author_info.avatar）两个线上主机都放行：
        # thirdqq.qlogo.cn 与 qqchannel-profile-*.file.myqcloud.com
        frozenset(
            {
                "channel.qpic.cn",
                "channelr.photo.store.qq.com",
                "thirdqq.qlogo.cn",
                "qqchannel-profile-1251316161.file.myqcloud.com",
            }
        ),
        (".qpic.cn",),
    ),
    # 微博图片 CDN（wx1~wx4）：必须带 Referer: https://weibo.com/ 才 200 且不回 ACAO，
    # 所以 /api/image 对 weibo 强制流式透传（不能 302 直连）
    "weibo": (
        frozenset(
            {
                "wx1.sinaimg.cn",
                "wx2.sinaimg.cn",
                "wx3.sinaimg.cn",
                "wx4.sinaimg.cn",
            }
        ),
        (".sinaimg.cn",),
    ),
    # Bilibili 专栏图片 CDN（i0~i3.hdslb.com）：无需 Referer、带 ACAO 且强缓存，前端默认直连；
    # 这里放行是为了收藏缩略图（/api/image?stream=1）、下载兜底与 /api/download
    "bilibili": (
        frozenset({"i0.hdslb.com", "i1.hdslb.com", "i2.hdslb.com", "i3.hdslb.com"}),
        (".hdslb.com",),
    ),
    "hoyolab": (
        frozenset({"upload-os-bbs.hoyolab.com"}),
        (".hoyolab.com",),
    ),
}

#: 上游请求默认 UA（各源通用；森空岛/库街区/HoYoLAB 对空 UA 更敏感）
DEFAULT_USER_AGENT: Final[str] = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
