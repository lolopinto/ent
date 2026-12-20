from typing import Any, TextIO

# set in runner.Runner.__init__
metadata: Any | None = None
connection: Any | None = None
# set in Runner.progressive_sql
output_buffer: TextIO | None = None
# dev branch schema support (set in Runner.__init__)
schema_name: str | None = None
include_public: bool | None = None


def dev_schema() -> str | None:
    # Some projects explicitly target public for normal database bootstrap.
    return schema_name if schema_name and schema_name != "public" else None
