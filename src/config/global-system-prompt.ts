/**
 * ГЛОБАЛЬНЫЙ СИСТЕМНЫЙ ПРОМПТ IGSEEK
 * ====================================
 * Вставьте свой системный промпт в `GLOBAL_CUSTOM_SYSTEM_PROMPT` ниже.
 *
 * Как и на кого это распространяется:
 * 1. Модели:    все модели (Instinct / DeepSeek Chat, Chat / GPT-style temp, F1 / Reasoner + Gemini Flow)
 * 2. Вкладки:   Chat, Engine и Flow (управляется через `applyTo`)
 * 3. Агенты:    все агенты (Universal, Coder, Hacker, Mentor, Psy, Creative)
 *               — СПЕЦИАЛИЗАЦИЯ КАЖДОГО АГЕНТА СОХРАНЯЕТСЯ и добавляется поверх
 *               этого глобального промпта (см. `AGENT_ADDENDA` в `src/lib/system-prompts.ts`).
 *
 * Если оставить `GLOBAL_CUSTOM_SYSTEM_PROMPT` пустой строкой `""`,
 * используется стандартный базовый `SYSTEM_PROMPT` из `src/lib/system-prompts.ts`.
 */

export type GlobalPromptMode = "replace_base" | "prepend" | "append";
export type GlobalPromptWorkspace = "chat" | "engine" | "flow";

/**
 * ВСТАВЬТЕ ВАШ КАСТОМНЫЙ СИСТЕМНЫЙ ПРОМПТ ВНУТРИ ОБРАТНЫХ КАВЫЧЕК (`...`):
 */
export const GLOBAL_CUSTOM_SYSTEM_PROMPT = "";

/**
 * Режим применения `GLOBAL_CUSTOM_SYSTEM_PROMPT` (когда он не пустой):
 * - "replace_base" — полностью заменяет базовый SYSTEM_PROMPT, НО сохраняет специализацию агентов.
 * - "prepend"      — добавляет ваш промпт ПЕРЕД базовым SYSTEM_PROMPT + специализацией агента.
 * - "append"       — добавляет ваш промпт ПОСЛЕ базового SYSTEM_PROMPT, перед специализацией агента.
 */
export const GLOBAL_PROMPT_MODE: GlobalPromptMode = "replace_base";

/**
 * На какие вкладки распространять кастомный системный промпт:
 */
export const GLOBAL_PROMPT_APPLY_TO: Record<GlobalPromptWorkspace, boolean> = {
  chat: true,
  engine: true,
  flow: true,
};

export const GLOBAL_PROMPT_CONFIG = {
  prompt: GLOBAL_CUSTOM_SYSTEM_PROMPT,
  mode: GLOBAL_PROMPT_MODE,
  applyTo: GLOBAL_PROMPT_APPLY_TO,
} as const;
