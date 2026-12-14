# The sandbox SciCode's steps run in: `bun run quality --suite scicode` builds it on first use as
# llm-super-bench-scicode:1 (or build it yourself: docker build -t llm-super-bench-scicode:1 quality/scicode/sandbox).
#
# It holds Python, the libraries SciCode's problems are allowed to use, and SciCode's own `scicode`
# package (Apache-2.0) at a fixed commit, for its test-data reader (scicode.parse.parse) and its
# comparison helpers (scicode.compare.cmp), which the test cases call. Nothing else.
# Each step runs in a new container with no network, 4 GB of memory, 2 CPUs and a read-only disk.
FROM python:3.11-slim

ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN pip install "numpy<3" scipy sympy h5py matplotlib

# SciCode at the commit this tool was checked against. --no-deps: its other dependencies are for
# calling model APIs, which the sandbox never does.
ARG SCICODE_COMMIT=e3158ea011d4235245a547460d3688d7ccbf9900
RUN pip install --no-deps "https://github.com/scicode-bench/SciCode/archive/${SCICODE_COMMIT}.tar.gz"

# scicode.parse.parse imports Hugging Face `datasets` at the top for a function the tests never call.
# Make that import optional instead of installing `datasets` and everything it pulls in.
COPY patch_parse.py /tmp/patch_parse.py
RUN python /tmp/patch_parse.py && rm /tmp/patch_parse.py && python -c "from scicode.parse.parse import process_hdf5_to_tuple; import scicode.compare.cmp"

RUN useradd --create-home --uid 10001 runner
USER runner
