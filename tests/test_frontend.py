"""SPEC 8.8 + 7.1/7.2（v2）：node --check + 前端静态契约（直连源站 / 定身壳层 / 无外链）。

静态检查只读 web/，不修改前端代码（QA 只写 tests/）。
"""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB = PROJECT_ROOT / "web"

NODE = shutil.which("node")

EXTERNAL_MARKERS = (
    "//cdn",
    "https://cdn",
    "http://cdn",
    "unpkg.com",
    "jsdelivr",
    "googleapis",
    "fonts.gstatic",
    "bootstrapcdn",
)


def css_block(css: str, selector: str) -> str:
    """取出某个选择器（精确文本）的声明块；找不到返回空串。"""

    pattern = re.compile(r"(?m)^\s*" + re.escape(selector) + r"\s*\{([^}]*)\}")
    match = pattern.search(css)
    return match.group(1) if match else ""


def js_function(js: str, name: str) -> str:
    """粗略提取 function name(...) { ... } 的函数体（按大括号配对）。"""

    start = js.find(f"function {name}(")
    if start < 0:
        return ""
    brace = js.find("{", start)
    if brace < 0:
        return ""
    depth = 0
    for index in range(brace, len(js)):
        char = js[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return js[start : index + 1]
    return ""


@pytest.mark.skipif(NODE is None, reason="环境没有 node")
def test_node_check_app_js():
    result = subprocess.run(
        [NODE, "--check", str(WEB / "app.js")],
        capture_output=True,
        text=True,
        cwd=str(PROJECT_ROOT),
        timeout=60,
    )
    assert result.returncode == 0, result.stderr


def test_index_html_shell_structure():
    """SPEC 7.2：index.html 必须包含 .app > .masthead + .scroll-area 壳层。"""

    html = (WEB / "index.html").read_text(encoding="utf-8")

    assert 'lang="zh-CN"' in html
    assert 'name="viewport"' in html and "width=device-width" in html
    assert "viewport-fit=cover" in html  # 移动端安全区
    assert 'type="module"' in html and 'src="/app.js"' in html
    assert 'href="/style.css"' in html
    assert 'href="/favicon.svg"' in html
    assert 'class="app"' in html
    assert 'class="masthead"' in html
    assert 'class="scroll-area"' in html

    # 结构顺序：.app 先出现，masthead 次之，scroll-area 再次（内容只能放在滚动区）
    assert html.index('class="app"') < html.index('class="masthead"') < html.index(
        'class="scroll-area"'
    )
    # masthead 与 scroll-area 必须是 .app 的直接子元素（在 .app 之后、.scroll-area 的 main 之前）
    assert html.index('class="scroll-area"') < html.index('<main')

    # 灯箱 / 抽屉 / toast 为 fixed 覆盖层，位于壳层之外
    for overlay in ("lightbox", "drawer", "toasts"):
        assert f'id="{overlay}"' in html, overlay

    # 页面数据（img / 脚本 / 样式）不得引用外链
    for line in html.splitlines():
        if "<script" in line or "<link" in line or "<img" in line:
            assert "http://" not in line and "https://" not in line, line
    lowered = html.lower()
    for marker in EXTERNAL_MARKERS:
        assert marker not in lowered, marker


def test_style_css_navigation_hold():
    """SPEC 7.2：html/body overflow hidden + .app 100dvh + .scroll-area 唯一滚动容器。"""

    css = (WEB / "style.css").read_text(encoding="utf-8")

    shell = css_block(css, "html, body")
    assert shell, "缺少 html, body 规则"
    assert re.search(r"height:\s*100%", shell)
    assert re.search(r"overflow:\s*hidden", shell)
    assert re.search(r"overscroll-behavior:\s*none", shell)

    app = css_block(css, ".app")
    assert app, "缺少 .app 规则"
    assert re.search(r"height:\s*100dvh", app)
    assert re.search(r"display:\s*flex", app)
    assert re.search(r"flex-direction:\s*column", app)

    masthead = css_block(css, ".masthead")
    assert masthead, "缺少 .masthead 规则"
    assert re.search(r"flex:\s*0 0 auto", masthead)

    scroll = css_block(css, ".scroll-area")
    assert scroll, "缺少 .scroll-area 规则"
    assert re.search(r"flex:\s*1 1 auto", scroll)
    assert re.search(r"min-height:\s*0", scroll)
    assert re.search(r"overflow-y:\s*auto", scroll)
    assert re.search(r"overscroll-behavior:\s*contain", scroll)

    # 安全区与减少动效
    assert "env(safe-area-inset" in css
    assert "prefers-reduced-motion" in css


def test_style_css_design_tokens():
    """SPEC 7.1：编辑部/画册风设计 token。"""

    css = (WEB / "style.css").read_text(encoding="utf-8")

    for token, value in (
        ("--paper", "#F4F0E8"),
        ("--paper-2", "#FBF8F2"),
        ("--ink", "#16130F"),
        ("--line", "#DED5C6"),
        ("--accent", "#C0392B"),
        ("--night", "#100E0C"),
    ):
        assert token in css, token
        assert value.lower() in css.lower(), (token, value)

    assert "Noto Serif SC" in css
    assert "ui-monospace" in css
    assert "columns:" in css  # 瀑布流
    assert "break-inside: avoid" in css
    assert ":focus-visible" in css
    assert "outline: 2px solid var(--accent)" in css
    assert "@media" in css
    # SPEC 7.6 断点 900 / 1100 / 1440（实现用 max-width: 1099/1439 表示同一分界）
    assert "@media (max-width: 900px)" in css
    assert "1099px" in css or "1100px" in css
    assert "1439px" in css or "1440px" in css
    # 无外链字体 / 背景图
    assert "@import" not in css
    for marker in EXTERNAL_MARKERS:
        assert marker not in css.lower(), marker


def test_app_js_direct_source_images():
    """SPEC 6.3/7.4：列表图片 direct 模式直连源站；/api/image 只作 proxy 兜底。"""

    js = (WEB / "app.js").read_text(encoding="utf-8")

    image_src = js_function(js, "imageSrc")
    assert image_src, "缺少 imageSrc()"
    assert "/api/image?url=" in image_src
    assert "state.imageMode === 'proxy'" in image_src
    # 直连分支直接返回源站 URL
    assert re.search(r"return\s+url\s*;", image_src)
    # 代码里只有这一个 /api/image 引用点（注释中的说明除外；不会在列表渲染处额外套代理）
    code_only = re.sub(r"/\*.*?\*/", "", js, flags=re.S)
    code_lines = [line.split("//", 1)[0] for line in code_only.splitlines()]
    api_image_lines = [line for line in code_lines if "/api/image" in line]
    assert len(api_image_lines) == 1, api_image_lines

    # 卡片渲染使用 imageSrc(item.url)，带上懒加载/异步解码/无 referrer
    assert "imageSrc(item.url)" in js
    assert 'loading="lazy"' in js
    assert 'decoding="async"' in js
    assert 'referrerpolicy="no-referrer"' in js

    # 图片地址本身来自 API 的 url 字段（源站 https URL），不是后端相对路径
    assert re.search(r"imageSrc\(item\.url\)", js)


def test_app_js_no_image_cache_calls():
    """v2 移除图片缓存：前端不得残留 /api/cache、cache_dir、max_images 调用。"""

    js = (WEB / "app.js").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")

    for text, name in ((js, "app.js"), (html, "index.html")):
        assert "/api/cache" not in text, name
        assert "cache_dir" not in text, name
        assert "max_images" not in text, name
        assert "图片缓存" not in text, name
        assert "清缓存" not in text, name


def test_app_js_routes_and_endpoints():
    js = (WEB / "app.js").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")

    for route in ("gallery", "favorites", "downloads", "schedules", "settings"):
        assert f"'{route}'" in js, route
        assert f'href="#/{route}"' in html, route
    assert "location.hash" in js
    assert "hashchange" in js
    for endpoint in (
        "/api/feed",
        "/api/favorites",
        "/api/downloads",
        "/api/schedules",
        "/api/config",
        "/api/tasks",
        "/api/stats",
    ):
        assert endpoint in js, endpoint
    lower = js.lower()
    assert "lightbox" in lower
    assert "skeleton" in lower or "骨架" in js
    assert "empty" in lower or "空" in js


def test_app_js_count_omitted_means_all():
    """SPEC 6.2：数量选择「全部」时不发送 count 参数。"""

    js = (WEB / "app.js").read_text(encoding="utf-8")

    assert re.search(r"\{ value: null, label: '全部' \}", js)
    # count 只在非 null 时进入查询串
    assert re.search(r"if \(count !== null && count !== undefined && Number\(count\) > 0\) params\.set\('count'", js)
    # 设置页/下载页也提供「全部」
    assert "全部" in js
    assert "count: null" in js


def test_app_js_original_post_link():
    """每张图都能跳回米游社原帖：卡片快捷入口 + 灯箱按钮 + O 快捷键。"""

    js = (WEB / "app.js").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")

    assert 'data-act="post"' in js
    assert "item.post_url" in js
    assert "dom.lbPost" in js
    assert "lbPost" in html and "#i-post" in html
    assert "i-post" in html  # 图标已内联进 sprite


def test_app_js_mobile_drawer_and_scroll_lock():
    js = (WEB / "app.js").read_text(encoding="utf-8")

    assert "drawer" in js
    assert "lockScroll" in js and "unlockScroll" in js
    assert "scrollTop" in js  # 记录/恢复滚动位置
    assert "is-locked" in js
    assert "Escape" in js or "Esc" in js
    assert "ArrowLeft" in js and "ArrowRight" in js


def test_favicon_svg():
    svg = (WEB / "favicon.svg").read_text(encoding="utf-8")
    assert svg.lstrip().startswith("<svg")
    assert "http://www.w3.org/2000/svg" in svg


def test_web_files_present():
    for name in ("index.html", "style.css", "app.js", "favicon.svg"):
        path = WEB / name
        assert path.is_file(), name
        assert path.stat().st_size > 200, name


def test_gallery_post_card_masonry():
    """画廊 = 一帖一卡的瀑布流：卡片是瀑布流项，帖内图片在卡片里横向成排。"""

    js = (WEB / "app.js").read_text(encoding="utf-8")
    css = (WEB / "style.css").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")

    # 分组：按 post_id 归并，组内按接口顺序排
    assert "function groupCards(cards)" in js
    assert "item.post_id" in js
    # 一个帖子 = 一张卡片（data-post 用于跨页合并）
    assert "function postCardHTML(" in js
    assert 'class="post-card" data-post="' in js
    assert "post-head__no" in js and " · 同一帖" in js  # 「N 张 · 同一帖」标记
    # 卡内图片只保留位次角标，不再重复标题
    assert "photo-card__seq" in js and "photo-card__seq" in css

    # 瀑布流容器：多列 columns + 卡片不被切断
    assert ".masonry--posts" in css
    masonry = css_block(css, ".masonry--posts")
    assert "columns:" in masonry
    card = css_block(css, ".post-card")
    assert "break-inside: avoid" in card
    # 卡内图片横向两列；单图占满整行
    media = css_block(css, ".post-card__media")
    assert "grid-template-columns: repeat(2" in media
    assert '.post-card[data-count="1"] .post-card__media' in css
    # 旧的「图版网格」实现已移除
    assert "post-panel" not in js and "post-panel" not in css
    assert ".post-grid" not in css

    # 首屏骨架与瀑布流一致
    assert 'class="masonry"' in html
    assert "sk-card" in html
