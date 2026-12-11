"""Vibe's own ACP entrypoint with the version-checked Hermes extension installed."""

from __future__ import annotations

from pathlib import Path
import sys
import types

plugin_dir = Path(__file__).resolve().parent
package = types.ModuleType("hermes_vibe_acp")
package.__path__ = [str(plugin_dir)]
sys.modules.setdefault("hermes_vibe_acp", package)

from hermes_vibe_acp.vibe3_extension import main

main()
