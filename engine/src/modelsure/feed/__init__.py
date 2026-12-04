"""The signed public model feed: models, list prices, price changes and retirement dates.

    from modelsure.feed import load_feed

    feed = load_feed()                      # network, then cache, then the bundled copy
    feed.find("openai/gpt-4o-2024-11-20")   # Model(id="gpt-4o", ...)
    feed.price("gemini-3.6-flash")          # Price(input_per_m=0.75, output_per_m=3.75, ...)
    feed.upcoming(within_days=45)           # [Event(kind="price_change", ...), ...]
    feed.replacements("gpt-4.1-mini")       # ["gpt-6-luna"]

The feed is built in the public model-feed repository and published at
https://modelsure.dev/feed/v1/models.json with a detached Ed25519 signature.
"""

from modelsure.feed.loader import FEED_URL, FeedError, load_bundled, load_feed
from modelsure.feed.model import Event, Feed, FeedFormatError, Model, Price, PricePoint

__all__ = [
    "FEED_URL",
    "Event",
    "Feed",
    "FeedError",
    "FeedFormatError",
    "Model",
    "Price",
    "PricePoint",
    "load_bundled",
    "load_feed",
]
