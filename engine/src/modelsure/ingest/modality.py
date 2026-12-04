"""Which requests are not text in, text out.

ModelSure tests text answers. A workload that makes images or video, or that needs a picture to
answer, cannot be tested by replaying its text, and a comparison that tried would be wrong with
confidence. So every request is classified at ingest, the label is stored as the tag
``modelsure.modality``, and non-text requests never keep a body for a benchmark.

The signals, strongest first: what the answer is (a media URL, inline image data), what the
caller asked for (``modalities``, ``response_format`` for images, an image-generation call), what
the input holds (image, audio or video parts), and the model id (well-known media models).
"""

from __future__ import annotations

import re
from typing import Any

from modelsure.ingest.record import RequestRecord

TAG = "modelsure.modality"
TEXT = "text"
MODALITIES = (TEXT, "image", "video", "audio", "mixed")

_MEDIA_URL = re.compile(
    r"^\s*(?:https?|gs|s3)://\S+?\.(?:(?P<image>png|jpe?g|webp|gif|bmp|tiff?|heic|avif)"
    r"|(?P<video>mp4|mov|webm|mkv|avi|m4v)|(?P<audio>mp3|wav|ogg|flac|m4a|aac|opus))"
    r"(?:\?\S*)?\s*$",
    re.IGNORECASE,
)
_DATA_URL = re.compile(r"^\s*data:(?P<kind>image|video|audio)/", re.IGNORECASE)

# Model families that only make media. Matched anywhere in the id, after any provider prefix.
_MEDIA_MODELS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "video",
        re.compile(
            r"(?:^|[/:._-])(?:veo|sora|seedance|kling|runway|gen-?[34]|pika|hailuo|wan2?\.?\d"
            r"|ltx-?video|hunyuan-?video|cogvideo|mochi|ray-?2)",
            re.IGNORECASE,
        ),
    ),
    (
        "image",
        re.compile(
            r"(?:^|[/:._-])(?:dall-?e|gpt-image|imagen|seedream|flux|stable-?diffusion|sdxl|sd3"
            r"|midjourney|ideogram|recraft|nova-canvas|titan-image|playground-v"
            r"|image(?:-preview|-generation)?$)",
            re.IGNORECASE,
        ),
    ),
    (
        "audio",
        re.compile(
            r"(?:^|[/:._-])(?:tts|whisper|eleven|nova-sonic|audio|realtime)(?:[/:._-]|$)",
            re.IGNORECASE,
        ),
    ),
)


def detect(record: RequestRecord, hint: str | None = None) -> str:
    """The modality of one request. ``hint`` is what the source format said, if anything."""
    if hint in MODALITIES and hint != TEXT:
        return hint
    answer = record.response_content or ""
    match = _MEDIA_URL.match(answer)
    if match:
        return next(kind for kind, value in match.groupdict().items() if value)
    data = _DATA_URL.match(answer)
    if data:
        return data.group("kind").lower()
    wanted = record.params.get("modalities")
    if isinstance(wanted, list):
        made = {str(m).lower() for m in wanted} - {TEXT}
        if made:
            return "audio" if made == {"audio"} else "image" if made == {"image"} else "mixed"
    model = record.model.rsplit("/", 1)[-1] if "/" in record.model else record.model
    for kind, pattern in _MEDIA_MODELS:
        if pattern.search(model) or pattern.search(record.model):
            return kind
    if any(m.get("media") for m in record.messages or []):
        return "mixed"
    return TEXT


def classify(record: RequestRecord, hint: str | None = None) -> None:
    """Set ``record.modality`` and the ``modelsure.modality`` tag for anything not plain text."""
    record.modality = detect(record, hint)
    if record.modality != TEXT:
        record.tags[TAG] = record.modality


def hint_from(value: Any) -> str | None:
    """Read a source's own media hint (a call type or output kind) as a modality, if it has one."""
    text = str(value or "").lower()
    for kind in ("video", "image", "audio", "speech", "transcription"):
        if kind in text:
            return {"speech": "audio", "transcription": "audio"}.get(kind, kind)
    return None
