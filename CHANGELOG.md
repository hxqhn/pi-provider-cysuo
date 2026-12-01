# Changelog

## [0.1.2] - 2026-12-01

- After `/login`, select `cysuo/deepseek-v4.1-flash` (or keep the current cysuo model) and save it as the default model in `settings.json`, as Ctrl+S in `/model` does, so new sessions start on it even when other providers are configured. When no model was selected, Pi still prints its `no default model is configured` line first; it is built into Pi.
- At startup and on `/new`, select the saved cysuo default model when Pi started on another provider's model because the extension provider was not yet counted as configured ([earendil-works/pi#8810](https://github.com/earendil-works/pi/issues/8810)). Skipped when `--model`, `--provider` or `--models` is given, model scoping is active, or the session already has messages.
- Show the provider as `Cysuo` in `/login` and each model by its id only in `/model`.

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
