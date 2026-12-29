# cosgallery 后端

Cos 画廊公开只读 FastAPI 后端（契约 v1.3，见 `../docs/API-CONTRACT.md`）。

## 安装

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt   # 或 pip install -e '.[dev]'
```

## 启动

```bash
./run.sh                 # 默认 0.0.0.0:8973
python -m cosgallery --host 0.0.0.0 --port 8973
# 或使用已安装的 console script
cosgallery --port 8973
```

## 测试与 lint

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -p no:cacheprovider -q
ruff check cosgallery tests
```

## 同步打包文档

`/api/docs.md` 优先读取包内 `cosgallery/data/API.md`。仓库 `docs/API.md` 更新后执行：

```bash
python3 scripts/sync_docs.py
```

## 配置

所有运行参数通过环境变量配置（前缀 `COS_`，如 `COS_PORT`、`COS_PROXY`、`COS_HOYOLAB_PROXY`、`COS_X_PROXY_BASE`、`COS_DOWNLOAD_MAX_BYTES`），详见 `cosgallery/config.py`。
