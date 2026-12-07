# 测试与验收（tests/）· v2

> 范围：SPEC v2 第 3、5–9 节。本目录是 QA 独占写入区，不修改 `cosgallery/`、`web/`、`README.md`、`pyproject.toml`。
> v2 变更：**移除图片磁盘缓存 / max_images 上限**；图片默认直连源站，proxy 模式走 `/api/image` 流式透传；
> 前端改为「明亮纸感编辑/画册风」+ 壳层导航定身（html/body overflow hidden + `.scroll-area` 滚动）。

## 1. 运行方式

```bash
# 1) 单元/接口测试（不访问真实米游社，全部 tmp_path 隔离 + 假 transport）
python3 -m pytest -q

# 2) 真实链路（需要 8973 已启动 + 真实代理 7897 可用）
python3 tests/live_check.py --base http://127.0.0.1:8973

# 3) UI 验收（chromium headless + CDP，截图到 /tmp/qa-v2）
node tests/ui_check.mjs --base http://127.0.0.1:8973 --out /tmp/qa-v2
```

环境：Python 3.13.5 / pytest 9.2.0 / pytest-asyncio 1.5.0 / node v24.9.0 / Chromium 153。
`pyproject.toml` 已含 `asyncio_mode = "auto"`、`testpaths = ["tests"]`、`pythonpath = ["."]`。

## 2. conftest.py：隔离 + 假上游（v2）

- 每个用例独立 `tmp_path` + `Settings(base_dir=tmp_path, proxy="", image_mode="direct")`；
  `create_app(settings=...)` 只读写该临时目录（`data/app.db`、`data/config.json`、`data/downloads`），
  **绝不产生 `data/cache`**（v2 无图片缓存目录），也不触碰仓库 `data/`。
- 注入点稳定：`monkeypatch.setattr(cosgallery.services, "HoyoClient", lambda s: HoyoClient(s, transport=httpx.MockTransport(fake.handler)))`。
- `FakeUpstream` 同时应答「帖子列表 / 搜索 / 精品 404」与「图片 CDN」：可切换
  `feed_status / feed_retcode / image_status / image_delay / image_bytes / image_content_type / fail_urls`，
  记录 `feed_requests / image_requests` 供缓存命中、单飞、白名单断言。
- 假数据：默认 6 帖 × 2 图 = **12 张**；`LARGE_IMAGE_BYTES` = 300 KiB（验证 64 KiB 分块流式）。
- 磁盘断言工具：`disk_snapshot(root)` / `image_files(root)`（`ApiBundle.snapshot() / .image_files()`），
  用于证明「图片流式代理 / feed 展示不落盘」。
- `ASGITransport` 不跑 lifespan：fixture 显式 `await ctx.ensure_ready()`，teardown `await ctx.stop()`。
- 四个 fixture：`api`（cache_ttl=600）、`api_no_cache`（cache_ttl=0）、`api_factory(**settings)`、`fake_upstream`。

## 3. 用例覆盖（SPEC 第 8 节 v2 九类）

| # | 类别 | 文件 | 关键断言（v2） |
| --- | --- | --- | --- |
| 1 | health/meta | `test_health_meta.py` | `limits == {max_images: null, unlimited: true}`；config 仅 6 键（proxy/timeout/cache_ttl/concurrency/**image_mode**/download_dir），**无 max_images/cache_dir**；404/422 中文 detail |
| 2 | feed | `test_feed.py` | **count 省略 = 全部（count=null）**、count=0 = 全部、count=N 截取、**count=999 不 clamp（30 帖×3 图=90 张全返回）**、负数 400、非整数 422、别名/非法游戏/非法来源/精品限制/搜索关键词、`page_size=50`、缓存命中 & refresh & 分键、URL 去重、空结果 200、上游 500/retcode→502、**feed 不落盘** |
| 3 | 收藏 | `test_favorites.py` | 201/字段、重复 POST 200 幂等、列表 id DESC、204/404、空 url 400、tmp DB、stats 计数且**无 cache 字段** |
| 4 | 下载 | `test_downloads.py` | 202+task_id、轮询 done、**count 省略/0 = 全部 12 张**、count=2 截取、负数 400、sha256[:40].jpg 落盘、downloads 字段与 URL 编码、`/media` 字节/Content-Type/Disposition、`..` 与绝对路径穿越 404、删除记录+文件、缺失容忍、单图模式与白名单、空源 400、random 子集/全部、幂等、tasks 列表/404、**落盘只发生在 downloads/** |
| 5 | 配置 | `test_config.py` | GET 结构；PUT proxy/timeout/cache_ttl/concurrency/**image_mode** 内存+落盘（原子写、键集=PERSIST_FIELDS）；非法值 400/422 且文件不变；**image_mode 枚举（含大小写归一 PROXY→proxy，非法 400）**；**旧 max_images/cache_dir：请求被忽略、config.json 被忽略且下次写盘丢弃**；hot 重建 httpx 客户端；**stats 无 cache**；**DELETE /api/cache→404/405**；Settings 默认值/无旧属性/环境变量覆盖 |
| 6 | 图片流式代理 | `test_image_proxy.py` | 7 种非法地址 400、白名单主机 200、Content-Type 透传、`Cache-Control: no-store`、Content-Length 透传、**两次请求都打上游（无本地缓存）且 tmp 目录零新增文件、无 data/cache**、服务层 300 KiB **分块 >1 块且 ≤64 KiB**、HTTP 层结束后 inflight=0、上游 500/超时→502「图片拉取失败，请稍后重试」且无残留、同 URL 并发 5 次只打 1 次上游 |
| 7 | 定时任务 | `test_schedules.py` | 201 字段、别名归一、精品/搜索 400、时间 HH:MM、**count 省略→0（=全部）/0 合法/负数 400/999 不再限制**、列表按时间排序、PATCH 子集/改 0/校验/404、DELETE 204+404、tick 同分钟只触发一次、禁用不触发、last_run 同分钟不重复、**count 省略触发时下载全部 12 张** |
| 8 | 前端静态契约 | `test_frontend.py` | `node --check app.js`；index 含 `.app > .masthead + .scroll-area`、viewport-fit=cover、无外链；CSS `html,body{height:100%;overflow:hidden;overscroll-behavior:none}`、`.app{height:100dvh}`、`.scroll-area{flex:1 1;min-height:0;overflow-y:auto;overscroll-behavior:contain}`、设计 token（#F4F0E8/#C0392B…）、columns 瀑布流、safe-area、reduced-motion、focus-visible；**图片 direct 直连（imageSrc 仅 1 处 /api/image，且只在 proxy 分支）**、lazy/async/no-referrer；**无 /api/cache、cache_dir、max_images**；**「全部」不带 count**（`if (state.count !== null) params.set('count', ...)`）；抽屉/滚动锁/键盘 |
| 9 | 收尾契约 | `test_project_contract.py` | 后端无 nonebot/onebot/alconna/localstore 导入；**除 config.py（旧键忽略）与 routes.py（meta limits）外，后端无 cache_dir/image_cache/cache_bytes 实现**；pyproject 依赖干净；静态托管 `/`、`/app.js`、404 |

## 4. 真实链路 live_check.py（v2）

针对已运行 8973（服务端走真实代理 7897），**48 项检查全通过**：

1. health/meta：`limits` 无上限、config 含 image_mode 且无 legacy 键、proxy=7897；
2. **feed 不带 count**：`count=null`，19 帖 → 56 张全部返回（= posts 去重数），且 >24 证明不受旧上限约束；
   `count=3` 截取 3 张（同一份缓存 posts）；第二次 `cached=true`、`refresh=1` cached=false；
3. **`/api/image` 流式**：真实 JPEG 1,082,950 B、`Cache-Control: no-store`、Content-Length 一致；
   data/cache 与 data/downloads 零新增文件（167→167）；白名单外 400；
4. **count=3 下载至 done**（done=3/failed=0），`/api/downloads` 3 条、`/media` 字节与记录 size 完全一致；
5. 收藏：201 / 重复 200 同 id / 列表含 / 204 删除 / 再删 404；
6. 定时任务：**count 省略 201 且 count=0（全部）**、PATCH 5、PATCH 0、非法时间 400；
7. **image_mode 切换**：direct→proxy 立即反映到 `/api/config` 与 `/api/meta`，feed 仍 200；非法值 400；恢复 direct；
8. stats 无 cache 字段；**DELETE /api/cache → 405**；
9. 清理：只删除本次创建的下载/收藏/定时任务 id（不动既有 id=4 收藏、id=4 定时任务），核对计数与 config 回到基线、data/cache 无新增。

## 5. UI 验收 ui_check.mjs（v2）

chromium headless + CDP（`--remote-debugging-port` + WebSocket），**38 项检查全通过**，截图写入 `/tmp/qa-v2/`：

```
gallery-1440x900.png              gallery-390x844.png
favorites-1440x900.png            favorites-390x844.png
downloads-1440x900.png            downloads-390x844.png
schedules-1440x900.png            schedules-390x844.png
settings-1440x900.png             settings-390x844.png
lightbox-1440x900.png             drawer-open-390x844.png
drawer-closed-390x844.png         gallery-proxy-1440x900.png
filter-row-scrolled-360x800.png   report.json
```

每页（5 路由 × 1440×900 / 390×844）采集：

- **console error / 未捕获异常 / 失败请求 / 外部资源**：全部 0（外部请求白名单 = 本站 + upload-bbs.miyoushe.com 等米游社图片域，无 CDN/字体外链）；
- **无横向溢出**：`documentElement.scrollWidth == innerWidth`；
- **导航定身**：`window.scrollY == 0`、html/body scrollTop == 0、滚动前后 `.masthead` top 不变、滚动只发生在 `.scroll-area`（scrollTop 600）；
- **壳层计算样式**：html/body `overflow: hidden`；
- **图片直连 + 可解码**：`img.currentSrc` 全部来自 upload-bbs.miyoushe.com，`naturalWidth > 0`；
- **数量「全部」**：点击后捕获的 `/api/feed` 请求**不带 `count` 参数**，页面 56 张 == feed images 56；
- **灯箱**：打开（is-open + aria-hidden=false + 锁定 .scroll-area）、图片为原图（与卡片 URL 完全一致、naturalWidth=1834）、标题/`001 / 056`/原图链接、`→` 切换、`Esc` 关闭并解锁；
- **390 抽屉**：初始关闭 → 菜单按钮打开（全屏 x=0/w=390/5 个导航项/aria=false）→ Esc 关闭 → 再开并点击「收藏」跳转且自动关闭；
- **390/360 筛选行**：页面无横向溢出；筛选行 `overflow-x:auto` + mask 渐隐具备，在当前字号下 7 个来源恰好适配（scrollWidth==clientWidth，不触发滚动）；
- **proxy 模式**：设置页点选 Proxy + 保存 → `/api/config.image_mode=proxy` → 画廊图片 `currentSrc` 全部走 `/api/image?url=...` 且可解码 → 切回 Direct 后配置与验收前完全一致；
- **各页形态**：画廊 56 卡/图片可解码；收藏 1 卡（既有数据）；下载页表单（游戏/来源/数量/关键词/随机/开始下载）+ 任务行进度条 100% + 归档网格；定时任务页表单（时间 input）+ 列表行；设置页 4 输入 + 2 单选 + 4 项统计。
- 脚本自带数据准备：创建 1 个单图下载任务（用于下载页进度条/归档），结束（含异常）时删除记录与文件；任何情况下都会把 `image_mode` 恢复为验收前值。

### headless 注意

- 无可见帧时 CSS transition 可能停在起点，脚本用 `Emulation.setEmulatedMedia({prefers-reduced-motion: reduce})` 让终态立即生效（`style.css` 已支持）。
- 稀有字形（如 `◝ ⩊ ◜`、`ദ്ദി` 等 kaomoji）在**本机 headless Chromium 缺字体**时渲染为豆腐块；前端字体栈已含 emoji 回退，属测试机字体缺失，不是前端缺陷（实测 3 条标题受影响）。

## 6. 本轮结果汇总

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 单元/接口 | `python3 -m pytest -q` | **108 passed**（v1 的 19 条 max_images/cache/图片缓存用例已按 v2 重写/删除） |
| 真实链路 | `python3 tests/live_check.py` | **48/48 PASS** |
| UI 验收 | `node tests/ui_check.mjs` | **38/38 PASS**（10 页截图 + 灯箱 + 抽屉 + proxy + 筛选行） |

## 7. 缺陷清单（v2 验收）

| 级别 | 现象 | 复现 | 期望 / 实际 | 截图 |
| --- | --- | --- | --- | --- |
| **P0** | 无 | — | — | — |
| **P1** | 无 | — | — | — |
| P2 | 图片未加载时 `.photo-card__media` 高度为 0（无 `aspect-ratio / min-height` 占位），懒加载/慢网下卡片先塌陷再跳开，proxy 模式尤其明显 | `node tests/ui_check.mjs` 后看 gallery-proxy-1440x900.png（抓图瞬间部分卡片未完成）；或切 proxy 后打开 `#/gallery`，6s 时 32/56 张卡片 media 高度 <5px，30s 后全部展开 | 期望：加载前有稳定占位高度（CSS 占位/骨架），避免 CLS；实际：先塌陷后展开（功能正常，56/56 最终加载成功、0 失败） | `/tmp/qa-v2/gallery-proxy-1440x900.png` |
| P2（观察，非缺陷） | 360–390 宽度下 7 个来源 tab 恰好适配（`scrollWidth==clientWidth`），筛选行横向滚动能力（`overflow-x:auto` + mask 渐隐）存在但不触发 | 360/390 打开 `#/gallery`，把 `#kindTabs.scrollLeft=9999` 后仍为 0 | 期望：更窄屏/更长来源名时按 SPEC 7.6 横向滚动；实际：当前文案下不需要滚动，页面无溢出（能力已具备） | `/tmp/qa-v2/filter-row-scrolled-360x800.png` |
| P2（观察，非缺陷） | 稀有 kaomoji 字形在 headless 缺字体时显示为豆腐块 | 打开 `#/gallery`，设置页/画廊第 7 张标题「心海同人ദ്ദി◝ ⩊ ◜」 | 期望：真实浏览器有 emoji 回退字体；实际：测试机缺字形（前端字体栈已含 emoji 回退，非代码缺陷） | `/tmp/qa-v2/gallery-proxy-1440x900.png` |
| 遗留（主控侧） | `data/cache/` 是 v1 遗留目录（167 个文件），v2 不再读写 | `ls data/cache` | SPEC 5.2：保留原处、可手动删除；验收已证明无新增（live_check 167→167） | — |
| 遗留（主控侧） | 既有测试数据：收藏 id=4、定时任务 id=4（原神·日榜 09:15，24 张、enabled） | `GET /api/favorites`、`GET /api/schedules` | 按指示未删除，等主控处理 | — |

**必须修项：无。** 上述 P2 均为打磨项（推荐给 `.photo-card__media` 加 `min-height` 或 `aspect-ratio` 以消除 CLS），不阻塞 v2 交付。

## 8. 产物与清理

- 截图：`/tmp/qa-v2/{route}-{width}x{height}.png` + lightbox/drawer/proxy/filter-row + report.json；
- pytest 数据全部在 `tmp_path`，跑完即丢；仓库 `data/` 只被真实服务使用；
- live_check 与 ui_check 创建的收藏/下载/定时任务均在脚本内删除，并核对计数与 config 回到基线（当前：favorites=1、downloads=0、schedules=1、image_mode=direct、proxy=7897、data/downloads 为空）。
