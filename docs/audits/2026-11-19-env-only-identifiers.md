# Environment-only Telegram and LLM connection settings

Telegram chat authorization/delivery reads TELEGRAM_CHAT_ID only. Legacy config
loading and chat-ID persistence were removed. Setup no longer offers the JSON
chat-ID field. user-config.json no longer contains telegramChatId, llmBaseUrl or
llmModel; config.js no longer copies the latter two into environment variables.
LLM_MODEL and LLM_BASE_URL remain environment configuration for existing LLM use.

Verified the existing .env chat ID was configured and matched the prior JSON
value without exposing credentials. Telegram mocked delivery tests, syntax and
diff checks passed. Existing unrelated trading-config edits are preserved.
