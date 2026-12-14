"""Makes scicode.parse.parse's `from datasets import load_dataset` optional. Run once, at image build."""
import importlib.util
import pathlib

spec = importlib.util.find_spec("scicode.parse.parse")
path = pathlib.Path(spec.origin)
text = path.read_text(encoding="utf-8")
old = "from datasets import load_dataset\n"
if old not in text:
    raise SystemExit("scicode/parse/parse.py has changed; check the import of datasets by hand")
path.write_text(text.replace(old, "try:\n    from datasets import load_dataset\nexcept ImportError:\n    load_dataset = None\n", 1), encoding="utf-8")
print("patched", path)
