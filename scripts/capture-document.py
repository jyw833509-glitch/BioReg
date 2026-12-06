"""Use the existing official downloader; emit complete public PDF extraction, never a summary."""
import importlib.util
import json
import sys
from pathlib import Path
sys.stdout.reconfigure(encoding='utf-8')

spec = importlib.util.spec_from_file_location('official_audit', Path(__file__).with_name('audit-official-fields.py'))
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)
result = audit.collect(sys.argv[1], full_text=True, force=True)
print(json.dumps(result, ensure_ascii=False))
