# backend 测试说明

离线测试套件：**不访问任何真实外网**（三个 provider 的上游与图片 CDN 全部由
`httpx.MockTransport` 应答），每个用例使用独立 `tmp_path`，SQLite 缓存只写临时目录。

## 运行

```bash
cd backend
python3 -m pytest -q          # 全量
python3 -m pytest tests/test_providers.py -q
```

## 覆盖范围

| 文件 | 覆盖 |
|---|---|
| `test_health_meta.py` | /api/health、/api/meta（五源游戏/来源）、统一响应头、CORS 白名单、文档接口、已裁剪接口 404 |
| `test_feed_posts.py` | /api/feed 五源统一形状、count 截断、cursor 透传、缓存 HIT/BYPASS、/api/posts 五源详情与 400/404 |
| `test_providers.py` | 米游社参数映射、森空岛 token 缓存 + 签名复算 + 401 重试、库街区 devCode/表单/重试 |
| `test_hoyolab.py` | HoYoLAB 话题/搜索解析、视频/图文过滤、代理与图片白名单 |
| `test_x.py` | X (Twitter) 10 分区/2 排序、近义+话题查询、过滤/综合排除、视频与媒体映射、长游标、X-Proxy 错误 |
| `test_keywords.py` | 服务端二步筛选 keywords：归一化/400、各源改走搜索与 query 拼接、返回前 AND 校验、游标沿用、缓存键隔离、响应回显 |
| `test_cache.py` | SQLite 缓存 TTL、SWR、单飞、STALE-ERROR 降级、refresh 旁路、清理 |
| `test_ratelimit.py` | 429 + Retry-After + X-RateLimit-*、health 豁免、可信代下的 per-IP 隔离 |
| `test_security.py` | 图片 SSRF 白名单（协议/端口/userinfo/反斜杠/空格/超长）、重定向拒绝、非图片拒绝、下载 attachment 与体积上限 |
| `test_project_contract.py` | 工厂模式（无模块级 app）、旧模块已删除、pyproject 依赖声明 |

## 真实网络冒烟（手动，不参与 pytest）

```bash
cd backend
python3 -m cosgallery --port 8984          # 8974 可能被前端 mock 占用
curl -s 'http://127.0.0.1:8984/api/meta' | head -c 400
curl -s 'http://127.0.0.1:8984/api/feed?provider=miyoushe&game=原神&source=hot&count=12' | head -c 400
curl -s 'http://127.0.0.1:8984/api/feed?provider=skland&game=终末地&source=latest' | head -c 400
curl -s 'http://127.0.0.1:8984/api/feed?provider=kuro&game=鸣潮&source=latest' | head -c 400
# HoYoLAB / X 需要代理（HoYoLAB 用本机 7897；X 先跑 X-Proxy 8787）
COS_HOYOLAB_PROXY=http://127.0.0.1:7897 COS_X_PROXY_BASE=http://127.0.0.1:8787 python3 -m cosgallery --port 8984
```
