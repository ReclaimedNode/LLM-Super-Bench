"""
Downloads MMMU-Pro (standard, 10 options) from the Parquet files Hugging Face publishes for it, and writes
quality/mmmu-pro/data.jsonl and quality/mmmu-pro/images/ in the shape `bun run quality` reads.

`bun run quality:fetch mmmu-pro` runs this (with `uv run --with pyarrow` when uv is installed). The dataset
viewer's picture links are refused for this dataset, so the pictures are taken from the Parquet files instead.

Each row is written with the dataset's own fields and values; only each picture is replaced by the file it was
saved to: {"file": "images/<row>_<n>.<ext>"}.

    python3 from_parquet.py <output folder>          (needs pyarrow; HF_TOKEN is used if set)
"""

import json
import os
import pathlib
import shutil
import sys
import tempfile
import urllib.parse
import urllib.request

DATASET = "MMMU/MMMU_Pro"
CONFIG = "standard (10 options)"
SPLIT = "test"
IMAGES = [f"image_{k}" for k in range(1, 8)]


def request(url):
    headers = {"User-Agent": "llm-super-bench"}
    token = os.environ.get("HF_TOKEN", "").strip()
    if token and urllib.parse.urlparse(url).hostname in ("huggingface.co", "datasets-server.huggingface.co"):
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, headers=headers)


def quote_url(url):
    # The listed URLs hold spaces and brackets ("standard (10 options)"); a request needs them encoded.
    # Escapes already there stay as they are: the revision is written refs%2Fconvert%2Fparquet on purpose.
    parts = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit(parts._replace(path=urllib.parse.quote(parts.path, safe="/%")))


def parquet_urls():
    api = "https://datasets-server.huggingface.co/parquet?dataset=" + urllib.parse.quote(DATASET, safe="")
    with urllib.request.urlopen(request(api), timeout=60) as r:
        files = json.load(r)["parquet_files"]
    urls = [f["url"] for f in files if f.get("config") == CONFIG and f.get("split") == SPLIT]
    # 0000.parquet, 0001.parquet, ...: the dataset's own row order.
    return sorted(urls, key=lambda u: u.rsplit("/", 1)[-1])


def download(url, dest):
    with urllib.request.urlopen(request(quote_url(url)), timeout=120) as r, open(dest, "wb") as out:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        last = -1
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            if total:
                pct = done * 100 // total
                if pct // 10 != last:
                    last = pct // 10
                    print(f"  {dest.name}: {pct}% of {total / 1e6:.0f} MB", flush=True)


def extension(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:2] == b"BM":
        return "bmp"
    return "png"


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    try:
        import pyarrow.parquet as pq
    except ImportError:
        print("This needs pyarrow: install uv (brew install uv) and run bun run quality:fetch mmmu-pro again.", file=sys.stderr)
        return 3
    out_dir = pathlib.Path(sys.argv[1])
    images_new = out_dir / "images.new"
    shutil.rmtree(images_new, ignore_errors=True)
    images_new.mkdir(parents=True)
    rows_out = []
    with tempfile.TemporaryDirectory() as tmp:
        urls = parquet_urls()
        if not urls:
            print(f"No Parquet files listed for {DATASET} ({CONFIG}, {SPLIT}).", file=sys.stderr)
            return 1
        index = 0
        for n, url in enumerate(urls):
            path = pathlib.Path(tmp) / f"{n:04d}.parquet"
            print(f"Downloading part {n + 1} of {len(urls)}", flush=True)
            download(url, path)
            table = pq.read_table(path)
            for row in table.to_pylist():
                for k, field in enumerate(IMAGES, start=1):
                    value = row.get(field)
                    if value is None:
                        continue
                    data = value.get("bytes") if isinstance(value, dict) else None
                    if not data:
                        print(f"Row {index} {field} has no picture data.", file=sys.stderr)
                        return 1
                    name = f"images/{index}_{k}.{extension(data)}"
                    (out_dir / name.replace("images/", "images.new/", 1)).write_bytes(data)
                    row[field] = {"file": name}
                rows_out.append(row)
                index += 1
            path.unlink()
    text = "".join(json.dumps(r, ensure_ascii=False, default=str) + "\n" for r in rows_out)
    (out_dir / "data.jsonl.new").write_text(text, encoding="utf-8")
    shutil.rmtree(out_dir / "images", ignore_errors=True)
    images_new.rename(out_dir / "images")
    print(f"Wrote {len(rows_out)} rows and their pictures.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
