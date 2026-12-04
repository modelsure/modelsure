"""Container health check: is this ModelSure process doing its job?

Servers (``all``, ``api``, ``ingest``) are asked ``GET /healthz`` on the port their mode listens
on. A worker has no port, so it is healthy when it can reach the database it takes jobs from.
Exit status 0 means healthy, 1 means not; one line on stderr says why.
"""

from __future__ import annotations

import os
import sys
import urllib.error
import urllib.request

TIMEOUT_S = 4.0


def check_server(mode: str) -> str | None:
    if mode == "ingest":
        port = os.environ.get("MODELSURE_SERVER__INGEST_PORT", "4318")
    else:
        port = os.environ.get("MODELSURE_SERVER__PORT", "4000")
    url = f"http://127.0.0.1:{port}/healthz"
    try:
        with urllib.request.urlopen(url, timeout=TIMEOUT_S) as response:
            return None if response.status == 200 else f"{url} answered {response.status}"
    except urllib.error.HTTPError as error:
        return f"{url} answered {error.code}"
    except OSError as error:
        return f"{url} did not answer: {error}"


def check_worker() -> str | None:
    from sqlalchemy import text

    from modelsure.config import load_settings
    from modelsure.store.repo import create_db_engine

    engine = create_db_engine(load_settings().resolved_database_url)
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception as error:
        return f"database unreachable: {error.__class__.__name__}"
    finally:
        engine.dispose()
    return None


def main() -> int:
    mode = os.environ.get("MODELSURE_MODE", "all").strip().lower()
    problem = check_worker() if mode == "worker" else check_server(mode)
    if problem:
        print(f"unhealthy: {problem}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
