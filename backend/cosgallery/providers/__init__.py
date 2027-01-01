"""数据源实现包：miyoushe / skland / kuro / qq / weibo / bilibili / hoyolab / x。"""

from __future__ import annotations

from typing import Any

import httpx

from ..config import Settings
from .base import FeedPage, GameSpec, Provider, ProviderMeta, SourceSpec, flatten_images
from .bilibili import BilibiliProvider
from .hoyolab import HoyolabProvider
from .kuro import KuroProvider
from .miyoushe import MiyousheProvider
from .qq import QqProvider
from .skland import SklandProvider
from .weibo import WeiboProvider
from .x import XProvider

__all__ = [
    "BilibiliProvider",
    "FeedPage",
    "GameSpec",
    "HoyolabProvider",
    "KuroProvider",
    "MiyousheProvider",
    "Provider",
    "ProviderMeta",
    "QqProvider",
    "SklandProvider",
    "SourceSpec",
    "WeiboProvider",
    "XProvider",
    "build_providers",
    "flatten_images",
]

#: provider 展示顺序（/api/meta 与 /api/feed 默认值）
PROVIDER_ORDER: tuple[str, ...] = (
    "miyoushe",
    "skland",
    "kuro",
    "qq",
    "weibo",
    "bilibili",
    "hoyolab",
    "x",
)

_PROVIDER_CLASSES: dict[str, type] = {
    "miyoushe": MiyousheProvider,
    "skland": SklandProvider,
    "kuro": KuroProvider,
    "qq": QqProvider,
    "weibo": WeiboProvider,
    "bilibili": BilibiliProvider,
    "hoyolab": HoyolabProvider,
    "x": XProvider,
}


def build_providers(
    settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
) -> dict[str, Any]:
    """按固定顺序构造全部 provider 实例（测试可注入 MockTransport）。"""

    return {
        name: _PROVIDER_CLASSES[name](settings, transport=transport)
        for name in PROVIDER_ORDER
    }
