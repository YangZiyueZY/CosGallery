"""SPEC 8.7（v2）：定时任务 CRUD、时间校验、count 可省略（0 = 全部）与到点触发。"""

from __future__ import annotations

import asyncio
import re
from datetime import datetime

ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")

VALID = {"game": "原神", "kind": "日榜", "time": "08:30", "count": 10}
TOTAL_IMAGES = 12  # conftest 默认假上游


async def test_create_schedule(api):
    response = await api.client.post("/api/schedules", json=VALID)
    assert response.status_code == 201, response.text
    item = response.json()

    assert isinstance(item["id"], int)
    assert item["game"] == "原神"
    assert item["kind"] == "日榜"
    assert item["time"] == "08:30"
    assert item["count"] == 10
    assert item["download"] is True
    assert item["enabled"] is True
    assert item["last_run"] is None
    assert item["last_status"] is None
    assert ISO_RE.match(item["created_at"])

    # 创建后调度器内存中已加载
    assert item["id"] in api.ctx.scheduler._schedules


async def test_create_schedule_count_optional(api):
    """count 省略或 0 = 全部图片（v2 无上限）。"""

    omitted = await api.client.post(
        "/api/schedules", json={"game": "原神", "kind": "热门", "time": "07:15"}
    )
    assert omitted.status_code == 201, omitted.text
    assert omitted.json()["count"] == 0  # 0 表示全部

    zero = await api.client.post(
        "/api/schedules",
        json={"game": "原神", "kind": "热门", "time": "07:16", "count": 0},
    )
    assert zero.status_code == 201
    assert zero.json()["count"] == 0

    big = await api.client.post(
        "/api/schedules",
        json={"game": "原神", "kind": "热门", "time": "07:17", "count": 999},
    )
    assert big.status_code == 201
    assert big.json()["count"] == 999  # 不再限制 1–30


async def test_create_schedule_normalizes_alias_and_defaults(api):
    response = await api.client.post(
        "/api/schedules",
        json={"game": "op", "kind": "热门", "time": "07:15", "count": 3},
    )
    assert response.status_code == 201
    item = response.json()
    assert item["game"] == "原神"
    assert item["download"] is True  # download 默认 true
    assert item["enabled"] is True


async def test_schedule_rejects_bad_kind(api):
    for kind in ("精品", "搜索"):
        response = await api.client.post(
            "/api/schedules", json={**VALID, "kind": kind}
        )
        assert response.status_code == 400, kind
        assert response.json()["detail"] == "定时任务仅支持榜单类来源"


async def test_schedule_rejects_bad_time(api):
    for bad in ("24:00", "8:30", "08:60", "08-30", "", "08:30:00"):
        response = await api.client.post("/api/schedules", json={**VALID, "time": bad})
        assert response.status_code == 400, bad
        assert "时间格式" in response.json()["detail"]


async def test_schedule_rejects_bad_count(api):
    """负数非法；0 与省略合法（= 全部）。"""

    for bad in (-1, -30):
        response = await api.client.post("/api/schedules", json={**VALID, "count": bad})
        assert response.status_code == 400, bad
        assert "数量必须为正整数" in response.json()["detail"]


async def test_schedule_rejects_unknown_game(api):
    response = await api.client.post("/api/schedules", json={**VALID, "game": "塞尔达"})
    assert response.status_code == 400
    assert "暂不支持该游戏" in response.json()["detail"]


async def test_schedule_list_sorted_by_time(api):
    late = (
        await api.client.post("/api/schedules", json={**VALID, "time": "09:00"})
    ).json()
    early = (
        await api.client.post("/api/schedules", json={**VALID, "time": "07:15"})
    ).json()
    listing = (await api.client.get("/api/schedules")).json()
    assert [item["id"] for item in listing["items"]] == [early["id"], late["id"]]


async def test_patch_schedule(api):
    created = (await api.client.post("/api/schedules", json=VALID)).json()

    response = await api.client.patch(
        f"/api/schedules/{created['id']}", json={"enabled": False}
    )
    assert response.status_code == 200
    patched = response.json()
    assert patched["enabled"] is False
    assert patched["time"] == "08:30"  # 未提交字段不变
    assert patched["count"] == 10
    # 禁用后调度器内存里不再有该任务
    assert created["id"] not in api.ctx.scheduler._schedules

    response = await api.client.patch(
        f"/api/schedules/{created['id']}",
        json={"time": "23:59", "count": 5, "download": False, "enabled": True},
    )
    assert response.status_code == 200
    updated = response.json()
    assert updated["time"] == "23:59"
    assert updated["count"] == 5
    assert updated["download"] is False
    assert updated["enabled"] is True
    assert updated["id"] == created["id"]

    assert (await api.client.get("/api/schedules")).json()["items"][0] == updated


async def test_patch_schedule_to_all(api):
    """PATCH count=0 表示改为「全部」，不再报错。"""

    created = (await api.client.post("/api/schedules", json=VALID)).json()
    response = await api.client.patch(f"/api/schedules/{created['id']}", json={"count": 0})
    assert response.status_code == 200
    assert response.json()["count"] == 0


async def test_patch_schedule_validation_and_404(api):
    created = (await api.client.post("/api/schedules", json=VALID)).json()

    bad_time = await api.client.patch(
        f"/api/schedules/{created['id']}", json={"time": "25:00"}
    )
    assert bad_time.status_code == 400
    assert "时间格式" in bad_time.json()["detail"]

    bad_count = await api.client.patch(
        f"/api/schedules/{created['id']}", json={"count": -3}
    )
    assert bad_count.status_code == 400
    assert "数量必须为正整数" in bad_count.json()["detail"]

    missing = await api.client.patch("/api/schedules/999999", json={"enabled": False})
    assert missing.status_code == 404
    assert missing.json()["detail"] == "定时任务不存在"


async def test_delete_schedule(api):
    created = (await api.client.post("/api/schedules", json=VALID)).json()
    response = await api.client.delete(f"/api/schedules/{created['id']}")
    assert response.status_code == 204
    assert (await api.client.get("/api/schedules")).json()["items"] == []

    again = await api.client.delete(f"/api/schedules/{created['id']}")
    assert again.status_code == 404
    assert again.json()["detail"] == "定时任务不存在"


async def test_scheduler_tick_fires_once_per_minute(api):
    now = datetime.now().astimezone()
    clock = now.strftime("%H:%M")
    created = (
        await api.client.post(
            "/api/schedules",
            json={"game": "原神", "kind": "热门", "time": clock, "count": 2, "download": True},
        )
    ).json()

    fired = await api.ctx.scheduler.tick(now=now)
    assert created["id"] in fired

    # 同一分钟再次 tick 不会重复触发
    assert await api.ctx.scheduler.tick(now=now) == []

    # 触发后生成下载任务并跑完，last_status=ok
    for _ in range(300):
        tasks = (await api.client.get("/api/tasks")).json()["items"]
        if tasks and tasks[0]["status"] in {"done", "error"}:
            break
        await asyncio.sleep(0.02)
    else:  # pragma: no cover - 超时才算失败
        raise AssertionError("定时任务没有产生下载任务")

    schedule = (await api.client.get("/api/schedules")).json()["items"][0]
    assert schedule["last_status"] == "ok"
    assert ISO_RE.match(schedule["last_run"])
    assert (await api.client.get("/api/downloads")).json()["total"] == 2


async def test_scheduler_tick_count_omitted_downloads_all(api):
    """count 省略（存 0）= 该来源全部图片。"""

    now = datetime.now().astimezone()
    clock = now.strftime("%H:%M")
    created = (
        await api.client.post(
            "/api/schedules",
            json={"game": "原神", "kind": "热门", "time": clock, "download": True},
        )
    ).json()
    assert created["count"] == 0

    fired = await api.ctx.scheduler.tick(now=now)
    assert created["id"] in fired

    for _ in range(300):
        tasks = (await api.client.get("/api/tasks")).json()["items"]
        if tasks and tasks[0]["status"] in {"done", "error"}:
            break
        await asyncio.sleep(0.02)
    else:  # pragma: no cover
        raise AssertionError("定时任务没有产生下载任务")

    tasks = (await api.client.get("/api/tasks")).json()["items"]
    assert tasks[0]["total"] == TOTAL_IMAGES
    assert tasks[0]["status"] == "done"
    assert (await api.client.get("/api/downloads")).json()["total"] == TOTAL_IMAGES


async def test_scheduler_ignores_disabled_and_other_times(api):
    now = datetime.now().astimezone()
    clock = now.strftime("%H:%M")
    disabled = (
        await api.client.post(
            "/api/schedules",
            json={**VALID, "time": clock, "enabled": False},
        )
    ).json()
    assert await api.ctx.scheduler.tick(now=now) == []
    assert disabled["enabled"] is False
    assert (await api.client.get("/api/tasks")).json()["items"] == []


async def test_schedule_last_run_same_minute_not_refired(api):
    now = datetime.now().astimezone()
    clock = now.strftime("%H:%M")
    created = (
        await api.client.post(
            "/api/schedules",
            json={"game": "原神", "kind": "热门", "time": clock, "count": 1, "download": False},
        )
    ).json()
    # 模拟“本分钟已执行过”
    await api.ctx.db.set_schedule_result(created["id"], now.isoformat(timespec="seconds"), "ok")
    await api.ctx.scheduler.refresh()

    assert await api.ctx.scheduler.tick(now=now) == []
