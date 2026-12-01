# Changelog

## [0.1.1] - 2026-12-01

- Document `pi update --extensions` for upgrading the extension.

## [0.1.0] - 2026-12-01

- Add the `cysuo` provider (`https://api.cysuo.com/v1`, OpenAI Chat Completions).
- API key from `/login cysuo` or `CYSUO_API_KEY`.
- Models:
  - `deepseek-v4.1-flash` (default): thinking `off` / `high` / `max`, text and image input, 1M context, 393,216 max output tokens.
  - `ernie-5.1`: thinking `off` / `high`, text input, 122,880 context, 65,536 max output tokens.
  - `glm-5.3`: always thinks, `low` / `high` / `max`, text input, 1M context, 131,072 max output tokens.
- Prices from the Guangzhou route with the most calls per model.
- ernie-5.1's `input token limit is N` error is reported to Pi as a context overflow, so Pi compacts and retries.
