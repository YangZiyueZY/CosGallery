#!/usr/bin/env python3
"""真实链路验收脚本（SPEC v2 第 9 节）——针对已运行的真实服务 + 真实代理。

用法：
    python3 tests/live_check.py                       # 默认 http://127.0.0.1:8973
    python3 tests/live_check.py --base http://127.0.0.1:8973 --download-count 3

v2 重点：
- feed 不带 count 返回该来源「全部」图片（响应 count=null，不 clamp），与 count=3 对比；
- /api/image 流式返回真实字节，data/cache 与 data/downloads 不产生新增文件；
- count=3 下载落盘到 done，/media 可取且字节一致；
- 收藏幂等；image_mode 可切换并即时反映到 /api/config 与 /api/meta；
- /api/stats 无 cache 字段；旧接口 DELETE /api/cache 已移除（404/405）。

只创建「可回收」的数据：本次的下载记录、收藏、定时任务在结束前用 DELETE 接口清除，
并核对 favorites / downloads / schedules 计数与 config 回到基线。
注意：脚本不会触碰他人留下的既有数据（如 id=1 的收藏、id=4 的定时任务），
只删除自己创建的 id。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

import httpx

RESULTS: list[tuple[str, bool, str]] = []

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = PROJECT_ROOT / "data"


def record(name: str, ok: bool, detail: str = "") -> bool:
    RESULTS.append((name, ok, detail))
    flag = "PASS" if ok else "FAIL"
    print(f"[{flag}] {name}" + (f" :: {detail}" if detail else ""), flush=True)
    return ok


def check(name: str, condition: bool, detail: str = "") -> bool:
    return record(name, condition, detail)


def disk_files(root: Path) -> dict[str, int]:
    """目录内文件的 {相对路径: 大小}，用于断言「没有新增落盘文件」。"""

    out: dict[str, int] = {}
    if not root.exists():
        return out
    for path in sorted(root.rglob("*")):
        try:
            if path.is_file():
                out[str(path.relative_to(root))] = path.stat().st_size
        except OSError:
            continue
    return out


def dedupe_count(posts: list[dict[str, Any]]) -> int:
    seen: set[str] = set()
    for post in posts:
        for url in post.get("images") or []:
            if isinstance(url, str) and url:
                seen.add(url)
    return len(seen)


def is_cdn_url(url: str) -> bool:
    host = (httpx.URL(url).host or "").lower()
    return url.startswith("https://") and (
        host in {"upload-bbs.miyoushe.com", "upload-bbs.mihoyo.com"}
        or host.endswith(".miyoushe.com")
        or host.endswith(".mihoyo.com")
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="cosgallery v2 真实链路验收")
    parser.add_argument("--base", default="http://127.0.0.1:8973")
    parser.add_argument("--download-count", type=int, default=3)
    parser.add_argument("--timeout", type=float, default=60.0)
    args = parser.parse_args(argv)

    base = args.base.rstrip("/")
    created_download_ids: list[int] = []
    created_schedule_ids: list[int] = []
    created_favorite_ids: list[int] = []
    original_config: dict[str, Any] = {}
    original_mode = "direct"

    with httpx.Client(base_url=base, timeout=args.timeout, follow_redirects=True) as client:
        # ---- 0. 基线 ---------------------------------------------------
        try:
            baseline = client.get("/api/stats").json()
        except Exception as exc:  # 服务未启动
            print(f"[FAIL] 无法连接 {base}：{exc}")
            return 2
        baseline_favorites = int(baseline["favorites"])
        baseline_downloads = int(baseline["downloads"])
        baseline_schedules = int(baseline["schedules"])
        print(
            f"基线：favorites={baseline_favorites} downloads={baseline_downloads} "
            f"schedules={baseline_schedules}",
            flush=True,
        )
        cache_before = disk_files(DATA_DIR / "cache")
        downloads_before = disk_files(DATA_DIR / "downloads")

        # ---- 1. health / meta ------------------------------------------
        health = client.get("/api/health")
        body = health.json() if health.status_code == 200 else {}
        check(
            "GET /api/health -> 200 + status=ok",
            health.status_code == 200 and body.get("status") == "ok",
            f"HTTP {health.status_code} {json.dumps(body, ensure_ascii=False)[:100]}",
        )
        check(
            "health.version == 1.0.0 且 now 带时区",
            body.get("version") == "1.0.0" and "T" in str(body.get("now", "")),
            str(body.get("now")),
        )

        meta = client.get("/api/meta")
        meta_body = meta.json()
        check("GET /api/meta -> 200", meta.status_code == 200)
        check(
            "meta.limits 无图片上限（max_images=null, unlimited=true）",
            meta_body.get("limits") == {"max_images": None, "unlimited": True},
            json.dumps(meta_body.get("limits"), ensure_ascii=False),
        )
        config = meta_body.get("config") or {}
        check(
            "meta.config 含 image_mode 且无 max_images/cache_dir",
            config.get("image_mode") in {"direct", "proxy"}
            and "max_images" not in config
            and "cache_dir" not in config,
            json.dumps(config, ensure_ascii=False),
        )
        check(
            "meta.config.proxy 为真实代理（7897）",
            str(config.get("proxy", "")).startswith("http"),
            str(config.get("proxy")),
        )

        # ---- 2. feed：count 省略 = 全部图片 ---------------------------
        feed_all = client.get("/api/feed", params={"game": "原神", "kind": "热门"})
        feed_body = feed_all.json() if feed_all.status_code == 200 else {}
        images = feed_body.get("images") or []
        posts = feed_body.get("posts") or []
        check("GET /api/feed（不带 count）-> 200", feed_all.status_code == 200, f"HTTP {feed_all.status_code}")
        check(
            "feed.count 为 null（省略 = 全部，不 clamp）",
            feed_body.get("count") is None,
            f"count={feed_body.get('count')}",
        )
        expected = dedupe_count(posts)
        check(
            f"feed 返回该来源全部图片（posts={len(posts)} images={len(images)} 去重预期={expected}）",
            bool(images) and len(images) == expected,
            f"images={len(images)} expected={expected}",
        )
        check(
            "全部图片数 > 24（证明不再受旧上限约束）",
            len(images) > 24,
            f"images={len(images)}",
        )
        real_urls = [image["url"] for image in images]
        check(
            "图片 URL 均来自米游社 CDN（https）",
            bool(real_urls) and all(is_cdn_url(url) for url in real_urls),
            real_urls[0] if real_urls else "",
        )
        check(
            "feed 条目字段齐全（url/post_id/title/author/created_at）",
            bool(images)
            and all(
                {"url", "post_id", "title", "author", "created_at"} <= set(image)
                for image in images[:3]
            ),
            json.dumps(images[0], ensure_ascii=False)[:160] if images else "",
        )

        feed_three = client.get(
            "/api/feed", params={"game": "原神", "kind": "热门", "count": 3}
        ).json()
        check(
            "count=3 截取 3 张（与全部同一份原始 posts）",
            feed_three.get("count") == 3 and len(feed_three.get("images") or []) == 3,
            f"count={feed_three.get('count')} images={len(feed_three.get('images') or [])}",
        )

        cached_again = client.get("/api/feed", params={"game": "原神", "kind": "热门"}).json()
        check(
            "第二次 feed 命中缓存（cached=true）",
            cached_again.get("cached") is True,
            f"cached={cached_again.get('cached')}",
        )
        refreshed = client.get(
            "/api/feed", params={"game": "原神", "kind": "热门", "refresh": 1}
        ).json()
        check(
            "refresh=1 跳过缓存（cached=false）",
            refreshed.get("cached") is False,
            f"cached={refreshed.get('cached')}",
        )

        if not real_urls:
            record("后续真实图片校验", False, "feed 没有图片，无法继续")
            return 1
        image_url = real_urls[0]

        # ---- 3. /api/image 流式 + 不落盘 ------------------------------
        cache_before_img = disk_files(DATA_DIR / "cache")
        downloads_before_img = disk_files(DATA_DIR / "downloads")
        proxied = client.get("/api/image", params={"url": image_url})
        ctype = proxied.headers.get("content-type", "")
        check(
            "GET /api/image -> 200 且 Content-Type image/*",
            proxied.status_code == 200 and ctype.startswith("image/"),
            f"HTTP {proxied.status_code} {ctype} {len(proxied.content)}B",
        )
        check(
            "代理图片是真实字节（>1KB）",
            len(proxied.content) > 1024,
            f"{len(proxied.content)}B",
        )
        check(
            "流式透传不缓存：Cache-Control 为 no-store",
            proxied.headers.get("cache-control") == "no-store",
            proxied.headers.get("cache-control", "(缺失)"),
        )
        check(
            "/api/image 不落盘：data/cache 与 data/downloads 无新增文件",
            disk_files(DATA_DIR / "cache") == cache_before_img
            and disk_files(DATA_DIR / "downloads") == downloads_before_img,
            f"cache +{len(disk_files(DATA_DIR / 'cache')) - len(cache_before_img)} "
            f"downloads +{len(disk_files(DATA_DIR / 'downloads')) - len(downloads_before_img)}",
        )
        if proxied.headers.get("content-length"):
            check(
                "Content-Length 与字节数一致（上游透传）",
                int(proxied.headers["content-length"]) == len(proxied.content),
                f"{proxied.headers['content-length']} vs {len(proxied.content)}",
            )

        bad_image = client.get("/api/image", params={"url": "https://example.com/a.jpg"})
        check(
            "白名单外图片地址 -> 400 中文 detail",
            bad_image.status_code == 400
            and bad_image.json().get("detail") == "不支持的图片地址",
            f"HTTP {bad_image.status_code}",
        )

        # ---- 4. 下载：count=3 到 done --------------------------------
        created = client.post(
            "/api/download",
            json={"game": "原神", "kind": "热门", "count": args.download_count},
        )
        check(
            "POST /api/download(count=3) -> 202 + task_id",
            created.status_code == 202 and bool(created.json().get("task_id")),
            f"HTTP {created.status_code} {json.dumps(created.json(), ensure_ascii=False)[:120]}",
        )
        task_id = created.json().get("task_id", "")
        task: dict[str, Any] = {}
        deadline = time.monotonic() + max(args.timeout, 60.0)
        while task_id and time.monotonic() < deadline:
            task = client.get(f"/api/tasks/{task_id}").json()
            if task.get("status") in {"done", "error"}:
                break
            time.sleep(0.5)
        check(
            "下载任务轮询至 done（done=3, failed=0）",
            task.get("status") == "done"
            and int(task.get("done") or 0) == args.download_count
            and int(task.get("failed") or 0) == 0,
            f"status={task.get('status')} done={task.get('done')} failed={task.get('failed')}",
        )

        downloaded_urls = set(real_urls[: args.download_count])
        downloads = client.get("/api/downloads", params={"limit": 100}).json()
        our_items = [
            item for item in downloads.get("items", []) if item.get("image_url") in downloaded_urls
        ]
        check(
            "下载记录出现在 /api/downloads（url 指向 /media/ 且中文已编码）",
            len(our_items) == args.download_count
            and all(item["url"].startswith("/media/") for item in our_items),
            f"新增记录 {len(our_items)} 条",
        )
        media_ok = True
        media_detail = []
        for item in our_items:
            created_download_ids.append(int(item["id"]))
            media = client.get(item["url"])
            ok = (
                media.status_code == 200
                and media.headers.get("content-type", "").startswith("image/")
                and len(media.content) == int(item["size"])
            )
            media_ok = media_ok and ok
            media_detail.append(f"{item['name']}: {media.status_code} {len(media.content)}B/{item['size']}B")
        check("/media 可取且字节与记录一致", media_ok and bool(our_items), "; ".join(media_detail))

        # ---- 5. 收藏幂等 ---------------------------------------------
        fav_payload = {
            "image_url": image_url,
            "post_id": images[0].get("post_id"),
            "title": images[0].get("title"),
            "author": images[0].get("author"),
            "game": "原神",
            "kind": "热门",
        }
        before_fav = client.get("/api/favorites").json()
        fav_existed = any(
            item["image_url"] == image_url for item in before_fav.get("items", [])
        )
        first = client.post("/api/favorites", json=fav_payload)
        check(
            "POST /api/favorites -> 201（或已存在时 200 幂等）",
            first.status_code in (200, 201),
            f"HTTP {first.status_code} id={first.json().get('id')}",
        )
        if first.status_code == 201:
            created_favorite_ids.append(int(first.json()["id"]))
        repeat = client.post("/api/favorites", json=fav_payload)
        check(
            "重复收藏幂等（200 + 同一 id）",
            repeat.status_code == 200 and repeat.json().get("id") == first.json().get("id"),
            f"HTTP {repeat.status_code} id={repeat.json().get('id')}",
        )
        listing = client.get("/api/favorites").json()
        check(
            "GET /api/favorites 含该收藏",
            any(item["image_url"] == image_url for item in listing.get("items", [])),
            f"total={listing.get('total')}",
        )
        if created_favorite_ids:
            deleted = client.delete(f"/api/favorites/{created_favorite_ids[0]}")
            check("DELETE /api/favorites/{id} -> 204", deleted.status_code == 204, f"HTTP {deleted.status_code}")
            missing = client.delete(f"/api/favorites/{created_favorite_ids[0]}")
            check(
                "重复删除收藏 -> 404 + 中文 detail",
                missing.status_code == 404 and missing.json().get("detail") == "收藏不存在",
                f"HTTP {missing.status_code}",
            )
            created_favorite_ids.clear()
        elif fav_existed:
            record("DELETE /api/favorites/{id}", True, "该收藏为既有数据，保留不动（不删他人 id）")

        # ---- 6. 定时任务 CRUD（enabled=false，不会触发）--------------
        schedule_payload = {
            "game": "原神",
            "kind": "日榜",
            "time": "04:17",
            "download": False,
            "enabled": False,
        }
        schedule = client.post("/api/schedules", json=schedule_payload)
        check(
            "POST /api/schedules（count 省略）-> 201 且 count=0（全部）",
            schedule.status_code == 201 and schedule.json().get("count") == 0,
            f"HTTP {schedule.status_code} {json.dumps(schedule.json(), ensure_ascii=False)[:120] if schedule.status_code == 201 else schedule.text[:120]}",
        )
        if schedule.status_code == 201:
            created_schedule_ids.append(int(schedule.json()["id"]))
            patched = client.patch(f"/api/schedules/{created_schedule_ids[-1]}", json={"count": 5})
            check(
                "PATCH /api/schedules/{id} count=5",
                patched.status_code == 200 and patched.json().get("count") == 5,
                f"HTTP {patched.status_code}",
            )
            to_all = client.patch(f"/api/schedules/{created_schedule_ids[-1]}", json={"count": 0})
            check(
                "PATCH count=0 表示全部（不报错）",
                to_all.status_code == 200 and to_all.json().get("count") == 0,
                f"HTTP {to_all.status_code} count={to_all.json().get('count') if to_all.status_code == 200 else '?'}",
            )
            bad_time = client.post("/api/schedules", json={**schedule_payload, "time": "24:99"})
            check(
                "非法时间 -> 400 中文 detail",
                bad_time.status_code == 400 and "时间格式" in bad_time.text,
                f"HTTP {bad_time.status_code}",
            )

        # ---- 7. image_mode 切换 --------------------------------------
        original_config = client.get("/api/config").json()
        original_mode = str(original_config.get("image_mode") or "direct")
        toggled = "proxy" if original_mode == "direct" else "direct"
        put_mode = client.put("/api/config", json={"image_mode": toggled})
        check(
            f"PUT /api/config image_mode={toggled} -> 200 立即生效",
            put_mode.status_code == 200 and put_mode.json().get("image_mode") == toggled,
            f"HTTP {put_mode.status_code} mode={put_mode.json().get('image_mode') if put_mode.status_code == 200 else '?'}",
        )
        got_mode = client.get("/api/config").json()
        meta_mode = (client.get("/api/meta").json().get("config") or {}).get("image_mode")
        check(
            "GET /api/config 与 /api/meta 同步反映 image_mode",
            got_mode.get("image_mode") == toggled and meta_mode == toggled,
            f"config={got_mode.get('image_mode')} meta={meta_mode}",
        )
        feed_after_mode = client.get("/api/feed", params={"game": "原神", "kind": "热门", "count": 3})
        check(
            "切换 image_mode 后 feed 仍正常（200）",
            feed_after_mode.status_code == 200,
            f"HTTP {feed_after_mode.status_code}",
        )
        bad_mode = client.put("/api/config", json={"image_mode": "thumbnail"})
        check(
            "非法 image_mode -> 400 中文 detail",
            bad_mode.status_code == 400 and "direct" in bad_mode.text,
            f"HTTP {bad_mode.status_code}",
        )
        restored_mode = client.put("/api/config", json={"image_mode": original_mode})
        check(
            f"恢复 image_mode={original_mode}",
            restored_mode.status_code == 200
            and restored_mode.json().get("image_mode") == original_mode,
            f"mode={restored_mode.json().get('image_mode') if restored_mode.status_code == 200 else '?'}",
        )

        # ---- 8. stats 无 cache / 旧接口移除 --------------------------
        stats = client.get("/api/stats").json()
        check(
            "stats 无 cache 字段（仅 favorites/downloads/schedules/download_bytes/uptime）",
            set(stats) == {"favorites", "downloads", "schedules", "download_bytes", "uptime"},
            json.dumps(sorted(stats), ensure_ascii=False),
        )
        old_cache = client.delete("/api/cache")
        check(
            "DELETE /api/cache 已移除（404/405）",
            old_cache.status_code in (404, 405),
            f"HTTP {old_cache.status_code} {old_cache.text[:80]}",
        )

        # ---- 9. 清理 + 核对 ------------------------------------------
        for download_id in created_download_ids:
            response = client.delete(f"/api/downloads/{download_id}")
            check(f"清理下载记录 #{download_id} -> 204", response.status_code == 204, f"HTTP {response.status_code}")
        for schedule_id in created_schedule_ids:
            response = client.delete(f"/api/schedules/{schedule_id}")
            check(f"清理定时任务 #{schedule_id} -> 204", response.status_code == 204, f"HTTP {response.status_code}")
        for favorite_id in created_favorite_ids:
            response = client.delete(f"/api/favorites/{favorite_id}")
            check(f"清理收藏 #{favorite_id} -> 204", response.status_code == 204, f"HTTP {response.status_code}")

        final = client.get("/api/stats").json()
        check(
            "收尾核对：favorites/downloads/schedules 计数回到基线",
            int(final["favorites"]) == baseline_favorites
            and int(final["downloads"]) == baseline_downloads
            and int(final["schedules"]) == baseline_schedules,
            f"favorites {baseline_favorites}->{final['favorites']} "
            f"downloads {baseline_downloads}->{final['downloads']} "
            f"schedules {baseline_schedules}->{final['schedules']}",
        )
        final_config = client.get("/api/config").json()
        check(
            "收尾核对：config 与原始值一致",
            all(final_config.get(key) == original_config.get(key) for key in original_config),
            f"image_mode={final_config.get('image_mode')} proxy={final_config.get('proxy')}",
        )
        # data/cache 是 v1 遗留目录，v2 不再读写：整个链路跑完不应有任何新增
        check(
            "data/cache 无新增文件（图片不落盘）",
            disk_files(DATA_DIR / "cache") == cache_before,
            f"{len(cache_before)} -> {len(disk_files(DATA_DIR / 'cache'))}",
        )

    passed = sum(1 for _, ok, _ in RESULTS if ok)
    total = len(RESULTS)
    print(f"\n=== 真实链路：{passed}/{total} 通过 ===", flush=True)
    if passed != total:
        print("失败项：", flush=True)
        for name, ok, detail in RESULTS:
            if not ok:
                print(f"  - {name} :: {detail}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
