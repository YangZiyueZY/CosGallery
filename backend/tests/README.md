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
| `test_health_meta.py` | /api/health、/api/meta（三源游戏/来源）、统一响应头、CORS 白名单、文档接口、已裁剪接口 404 |
| `test_feed_posts.py` | /api/feed 三源统一形状、count 截断、cursor 透传、缓存 HIT/BYPASS、/api/posts 三源详情与 400/404 |
| `test_providers.py` | 米游社参数映射、森空岛 token 缓存 + 签名复算 + 401 重试、库街区 devCode/表单/重试 |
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
```
