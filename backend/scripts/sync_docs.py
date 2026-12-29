#!/usr/bin/env python3
"""把仓库 docs/API.md 同步到打包资源 backend/cosgallery/data/API.md。"""

from pathlib import Path


def main() -> None:
    backend_dir = Path(__file__).resolve().parents[1]
    repo_doc = backend_dir.parent / "docs" / "API.md"
    target = backend_dir / "cosgallery" / "data" / "API.md"
    if not repo_doc.is_file():
        raise SystemExit(f"找不到源文档：{repo_doc}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(repo_doc.read_text(encoding="utf-8"), encoding="utf-8")
    print(f"已同步 {repo_doc} -> {target}")


if __name__ == "__main__":
    main()
