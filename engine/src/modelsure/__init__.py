"""ModelSure: find out whether a cheaper or newer model is safe to switch to, on your own traffic.

The package is organised as a pipeline. ``ingest`` and ``importers`` turn traffic into stored
requests, ``store`` keeps them, ``eval`` freezes benchmarks and compares models, ``worker`` runs
that work as jobs, and ``cli`` puts a terminal in front of all of it.
"""

__version__ = "0.1.0a1"

from modelsure.sdk import flush, init, shutdown, wrap

__all__ = ["__version__", "flush", "init", "shutdown", "wrap"]
