"""作者头像主机白名单回归（C2 卡片头像）。

画廊卡片（PostCard / PhotoCard）与详情右栏（InfoPanel）的作者头像都走 `/api/image`
（`frontend/src/api/client.ts` 的 `thumbUrlFor` / `imageUrlFor`：weibo / skland 强制 `stream=1`，
其余按 `imageMode` 直连或 302）。因此各源 `author_info.avatar` 的线上主机必须在白名单里，
并且后端 `constants.py` 与 Worker `lib/images.ts` 两份白名单必须逐条一致 —— 否则同一张头像
在两端只有一边能出图，卡片会莫名其妙退回「首字圆牌」。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from cosgallery.constants import IMAGE_WHITELIST
from cosgallery.security import provider_for_host, validate_image_url

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_IMAGES = REPO_ROOT / "worker" / "src" / "lib" / "images.ts"

#: 各源 `author_info.avatar` 的线上主机（口径见 docs/API.md v1.8「各源字段可用性」）。
#: 每条都是「前端会把这张头像交给 /api/image 或直接 <img> 的地址」的真实形态。
AVATAR_URLS: dict[str, tuple[str, ...]] = {
    "miyoushe": (
        "https://upload-bbs.miyoushe.com/upload/avatar/274632377.png",
        # feed-v2 fixture / 线上常见：社区头像在 bbs-static 上
        "https://bbs-static.miyoushe.com/communityweb/avatar/avatar40002.png",
    ),
    "weibo": (
        # avatar_hd → avatar_large → profile_image_url：tvax*.sinaimg.cn
        "https://tvax4.sinaimg.cn/avatar/9000000001_hd.jpg",
        "https://tvax1.sinaimg.cn/crop.0.0.996.996.180/006abc123gy1.jpg",
        "https://face5.sinaimg.cn/avatar/9000000001.jpg",
    ),
    "skland": (
        "https://bbs.hycdn.cn/asset/avatar/sk0.webp",
        "https://assets.skland.com/avatar/sk.png",
    ),
    "kuro": (
        "https://prod-alicdn-community.kurobbs.com/newHead/k0.png",
        "https://img.kurobbs.com/head/k0.png",
    ),
    "qq": (
        # poster.icon.iconUrl / iconUrl640 / iconUrl140 的两个线上主机
        "https://thirdqq.qlogo.cn/g?b=oidb&k=yueyu&s=100",
        "https://qqchannel-profile-1251316161.file.myqcloud.com/avatar/100",
    ),
    "hoyolab": ("https://upload-os-bbs.hoyolab.com/avatar/hoyolab-author.jpg",),
    "bilibili": (
        # 名片接口 data.card.face / opus module_author.face
        "https://i0.hdslb.com/bfs/face/7654321.jpg",
        "https://i2.hdslb.com/bfs/face/member/noface.jpg",
    ),
}


def _avatar_cases() -> list[tuple[str, str]]:
    return [(provider, url) for provider, urls in AVATAR_URLS.items() for url in urls]


@pytest.mark.parametrize("provider,url", _avatar_cases())
def test_avatar_host_is_whitelisted(provider: str, url: str) -> None:
    """头像地址必须过得了 /api/image 的白名单校验（按源分组与并集两种调用方式）。"""

    assert validate_image_url(url, provider) == url
    assert validate_image_url(url) == url
    host = url.split("//", 1)[1].split("/", 1)[0].split(":", 1)[0]
    assert provider_for_host(host) == provider


@pytest.mark.parametrize("provider,url", _avatar_cases())
def test_avatar_url_keeps_query_for_cdn_processing(provider: str, url: str) -> None:
    """带 OSS 处理参数 / 尺寸后缀的头像地址（前端 withThumb 追加）仍要被放行。"""

    if provider in {"weibo"}:
        sized = url
    elif provider in {"bilibili"}:
        sized = f"{url}@96w.webp"
    elif provider == "qq":
        sized = url
    else:
        sized = f"{url}?x-oss-process=image/resize,w_96,h_144/format,webp/quality,q_60"
    assert validate_image_url(sized, provider) == sized


def test_x_avatar_is_not_proxied() -> None:
    """X 的头像走 X-Proxy /media/*，由浏览器直连，不进 /api/image 白名单（免得开 SSRF 口子）。"""

    assert "x" not in IMAGE_WHITELIST
    with pytest.raises(ValueError):
        validate_image_url("https://x.ailian.kdns.fr/media/pbs.twimg.com/profile_images/a.jpg")


def _worker_policy() -> dict[str, tuple[set[str], set[str]]]:
    """从 worker/src/lib/images.ts 的 IMAGE_HOST_POLICY 里抠出各源 exact / suffixes。"""

    text = WORKER_IMAGES.read_text(encoding="utf-8")
    # 每个规则块：`provider: "x", ... \n  }`（字段缩进 4 空格，块尾缩进 2 空格的 } 唯一）
    blocks = re.findall(r'provider:\s*"([a-z0-9_]+)",(.*?)\n  \}', text, re.S)
    out: dict[str, tuple[set[str], set[str]]] = {}
    for name, body in blocks:
        exact = re.search(r"exact:\s*\[(.*?)\]", body, re.S)
        suffixes = re.search(r"suffixes:\s*\[(.*?)\]", body, re.S)
        out[name] = (
            set(re.findall(r'"([^"]+)"', exact.group(1))) if exact else set(),
            set(re.findall(r'"([^"]+)"', suffixes.group(1))) if suffixes else set(),
        )
    assert out, f"解析不到 worker 白名单，检查 {WORKER_IMAGES} 的结构是否变了"
    return out


def _covers(host: str, hosts: set[str], suffixes: set[str]) -> bool:
    if host in hosts:
        return True
    return any(host == suffix.lstrip(".") or host.endswith(suffix) for suffix in suffixes)


def test_backend_and_worker_whitelists_agree() -> None:
    """两端白名单必须等价（按源分组 + 主机覆盖关系），否则头像只有一个端能出图。"""

    worker = _worker_policy()
    assert set(worker) == set(IMAGE_WHITELIST)
    for provider, (hosts, suffixes) in IMAGE_WHITELIST.items():
        w_hosts, w_suffixes = worker[provider]
        assert set(suffixes) == w_suffixes, f"{provider} 的域名后缀两端不一致"
        for host in sorted(hosts):
            assert _covers(host, w_hosts, w_suffixes), f"worker 白名单缺 {provider}: {host}"
        for host in sorted(w_hosts):
            assert _covers(host, set(hosts), set(suffixes)), f"backend 白名单缺 {provider}: {host}"


@pytest.mark.parametrize("provider", sorted(AVATAR_URLS))
def test_every_avatar_url_passes_the_other_side_rule(provider: str) -> None:
    """逐个源交叉验证：后端白名单放行的头像主机，Worker 那份也必须放行（反之亦然）。"""

    worker = _worker_policy()
    w_hosts, w_suffixes = worker[provider]
    hosts, suffixes = IMAGE_WHITELIST[provider]
    for url in AVATAR_URLS[provider]:
        host = url.split("//", 1)[1].split("/", 1)[0]
        assert _covers(host, set(hosts), set(suffixes))
        assert _covers(host, w_hosts, w_suffixes)
