"""Use the existing official downloader; emit complete public PDF extraction, never a summary."""
import importlib.util
import json
import sys
import hashlib
from datetime import datetime, timezone
from pathlib import Path
sys.stdout.reconfigure(encoding='utf-8')

spec = importlib.util.spec_from_file_location('official_audit', Path(__file__).with_name('audit-official-fields.py'))
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)
if len(sys.argv) == 4 and sys.argv[2] == '--file':
    # Networking/redirects/throttling are owned by the existing Node official client.
    url = audit.validate(sys.argv[1])
    data = Path(sys.argv[3]).read_bytes()
    if len(data) > 20_000_000 or not data.startswith(b'%PDF-'):
        raise ValueError('invalid_bounded_official_pdf')
    result = audit.extract_pdf(data, full_text=True)
    result.update(url=url, resolved_url=url, content_sha256=hashlib.sha256(data).hexdigest(),
                  checked_at=datetime.now(timezone.utc).isoformat(), outcome='captured_for_review')
else:
    result = audit.collect(sys.argv[1], full_text=True, force=True)
print(json.dumps(result, ensure_ascii=False))
